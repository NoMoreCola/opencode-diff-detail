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

/**
 * 仓库名，取 origin remote 的 URL 末段并去掉 .git 后缀。
 * 没有 origin、或者根本不是 git 仓时返回空字符串。
 */
export async function projectName(worktree: string): Promise<string> {
  const result = await git(["remote", "get-url", "origin"], worktree)
  if (!result.ok) return ""
  const url = result.stdout.trim()
  if (!url) return ""
  // 同时兼容 https://host/org/repo.git 和 git@host:org/repo.git
  const withoutTrailingSlash = url.replace(/\/+$/, "")
  const lastSegment = withoutTrailingSlash.split(/[/:]/).pop() ?? ""
  return lastSegment.replace(/\.git$/, "")
}
