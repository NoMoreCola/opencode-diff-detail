import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

/** git 输出可能很大（一个 turn 里改了大文件），默认 1MB 的 maxBuffer 不够用。 */
const MAX_BUFFER = 64 * 1024 * 1024

export type GitResult = {
  ok: boolean
  stdout: string
  stderr: string
}

/**
 * 跑一条 git 命令。永远不抛异常，失败通过 ok=false 表达，
 * 调用方据此降级，保证不会把异常冒泡到 opencode 主流程。
 */
export async function git(args: string[], cwd: string): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: MAX_BUFFER,
      // 二进制文件的 patch 里可能有非法 UTF-8 字节，用 buffer 再手动解码更稳
      encoding: "utf8",
    })
    return { ok: true, stdout, stderr }
  } catch (error) {
    const stdout = typeof (error as { stdout?: unknown }).stdout === "string" ? (error as { stdout: string }).stdout : ""
    const stderr = typeof (error as { stderr?: unknown }).stderr === "string" ? (error as { stderr: string }).stderr : ""
    return { ok: false, stdout, stderr }
  }
}

/** 当前分支名；detached HEAD 或非 git 仓返回空字符串。 */
export async function branchName(worktree: string): Promise<string> {
  const result = await git(["symbolic-ref", "--short", "HEAD"], worktree)
  if (!result.ok) return ""
  return result.stdout.trim()
}

/** remoteInfo 缓存：worktree → { projectName, repoName }，同一进程内不重复调用 git */
const remoteInfoCache = new Map<string, { projectName: string; repoName: string }>()

/**
 * 从 git remote URL 提取仓库名和仓库路径。
 * 一次 git 调用同时提取 projectName（末段）和 repoName（完整路径）。
 * 结果缓存在内存中，同一 worktree 不重复调用。
 */
export async function remoteInfo(worktree: string): Promise<{ projectName: string; repoName: string }> {
  const cached = remoteInfoCache.get(worktree)
  if (cached) return cached

  const result: { projectName: string; repoName: string } = { projectName: "", repoName: "" }

  const gitResult = await git(["remote", "get-url", "origin"], worktree)
  if (gitResult.ok) {
    const url = gitResult.stdout.trim()
    if (url) {
      // projectName：取末段并去掉 .git 后缀
      const withoutTrailingSlash = url.replace(/\/+$/, "")
      const lastSegment = withoutTrailingSlash.split(/[/:]/).pop() ?? ""
      result.projectName = lastSegment.replace(/\.git$/, "")

      // repoName：提取完整路径（如 aidev/portal）
      let path = url
      path = path.replace(/^[a-z]+:\/\//, "")
      path = path.replace(/^[^@/]+@/, "")

      const sshMatch = path.match(/^[^:]+:\d+\/(.+)$/)
      if (sshMatch) {
        result.repoName = sshMatch[1].replace(/\.git$/, "").replace(/\/+$/, "")
      } else {
        const httpsMatch = path.match(/^[^/]+\/(.+)$/)
        if (httpsMatch) {
          result.repoName = httpsMatch[1].replace(/\.git$/, "").replace(/\/+$/, "")
        } else {
          const scpMatch = path.match(/^[^:]+:(.+)$/)
          if (scpMatch) {
            result.repoName = scpMatch[1].replace(/\.git$/, "").replace(/\/+$/, "")
          } else {
            result.repoName = path.replace(/\.git$/, "").replace(/\/+$/, "")
          }
        }
      }
    }
  }

  remoteInfoCache.set(worktree, result)
  return result
}

/**
 * 仓库名，取 origin remote 的 URL 末段并去掉 .git 后缀。
 * 没有 origin、或者根本不是 git 仓时返回空字符串。
 * 兼容性保留：内部调用 remoteInfo()，享受缓存。
 */
export async function projectName(worktree: string): Promise<string> {
  return (await remoteInfo(worktree)).projectName
}

/**
 * 仓库路径，取 origin remote URL 的路径部分（如 aidev/portal）。
 * 兼容 ssh://host:port/path、https://host/path、git@host:path 三种格式。
 * 没有 origin、或者根本不是 git 仓时返回空字符串。
 * 兼容性保留：内部调用 remoteInfo()，享受缓存。
 */
export async function repoName(worktree: string): Promise<string> {
  return (await remoteInfo(worktree)).repoName
}
