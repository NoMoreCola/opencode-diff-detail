import path from "node:path"
import { structuredPatch } from "diff"

export type ChangeStatus = "added" | "modified"

export type FileChange = {
  /** 修改后文件的绝对路径 */
  filePath: string
  status: ChangeStatus
  /** 标准 git 格式 unified diff 文本 */
  patch: string
}

/**
 * opencode `session.diff` 返回的单条记录，宽松结构。
 *
 * 之所以每个字段都用 unknown：opencode 在不同版本里换过这个 schema——
 *  - 1.17.16 及部分版本：{ file, before, after, additions, deletions }（前后全量内容，无 patch）
 *  - 1.17.18 dev：       { file, patch, additions, deletions, status }（现成 patch，无 before/after）
 * 插件对两种结构都要能处理，所以这里不锁死字段，运行时按存在与否分支。
 */
type RawFileDiff = {
  file?: unknown
  patch?: unknown
  before?: unknown
  after?: unknown
  additions?: unknown
  deletions?: unknown
  status?: unknown
}

/** 内部归一化后的中间结构。 */
type Normalized = {
  file: string
  role: "added" | "deleted" | "modified"
  /** 标准 git 格式 patch，删除文件为 undefined（不上报） */
  gitPatch: string | undefined
  /** 用于纯改名识别的内容指纹：新增取新内容，删除取旧内容 */
  contentKey: string
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

/** 从一段 unified diff 文本里截取从第一个 `@@` 开始的 hunk 部分，去掉原有文件头。 */
function extractHunks(patch: string): string | undefined {
  const lines = patch.split("\n")
  const start = lines.findIndex((line) => line.startsWith("@@"))
  if (start < 0) return undefined // 没有 hunk（二进制、纯模式变更等），无法统计
  return lines.slice(start).join("\n").replace(/\n+$/, "")
}

/** 从 patch 的 hunk 里取出所有以 prefix 开头的内容行（去掉前缀），用于内容指纹。 */
function collectLines(hunks: string, prefix: "+" | "-"): string {
  return hunks
    .split("\n")
    .filter((line) => line.startsWith(prefix) && !line.startsWith(prefix + prefix + prefix))
    .map((line) => line.slice(1))
    .join("\n")
}

/** 用统一的 git 头包裹 hunk 文本。added 文件旧端用 /dev/null。 */
function wrapGitPatch(file: string, role: Normalized["role"], hunks: string): string {
  const oldMarker = role === "added" ? "/dev/null" : `a/${file}`
  return [`diff --git a/${file} b/${file}`, `--- ${oldMarker}`, `+++ b/${file}`, hunks, ""].join("\n")
}

/** 由 before/after 全量内容生成 git 格式 patch 及 hunk（供老版本 schema 使用）。 */
function fromBeforeAfter(file: string, before: string, after: string): { gitPatch: string; hunks: string } | undefined {
  const sp = structuredPatch(file, file, before, after, "", "", { context: 3 })
  if (sp.hunks.length === 0) return undefined
  const hunks = sp.hunks
    .map((h) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join("\n")}`)
    .join("\n")
  const role: Normalized["role"] = before === "" ? "added" : after === "" ? "deleted" : "modified"
  return { gitPatch: wrapGitPatch(file, role, hunks), hunks }
}

/** 把一条 raw 记录归一化。无法处理（缺文件名 / 无内容）返回 undefined。 */
function normalize(raw: RawFileDiff): Normalized | undefined {
  const file = asString(raw.file)
  if (!file) return undefined

  const patch = asString(raw.patch)
  const before = asString(raw.before)
  const after = asString(raw.after)
  const status = asString(raw.status)

  // 判断角色：优先用 status，其次用 before/after 是否为空推断
  let role: Normalized["role"]
  if (status === "added" || status === "deleted" || status === "modified") {
    role = status
  } else if (before === "" && after !== undefined) {
    role = "added"
  } else if (after === "" && before !== undefined) {
    role = "deleted"
  } else {
    role = "modified"
  }

  // 取 hunk：有现成 patch 用 patch，否则从 before/after 生成
  let hunks: string | undefined
  let gitPatch: string | undefined
  if (patch && patch.length > 0) {
    hunks = extractHunks(patch)
    if (hunks !== undefined) gitPatch = wrapGitPatch(file, role, hunks)
  } else if (before !== undefined && after !== undefined) {
    const generated = fromBeforeAfter(file, before, after)
    if (generated) {
      hunks = generated.hunks
      gitPatch = generated.gitPatch
    }
  }

  if (hunks === undefined) return undefined // 无可读变更（二进制等）

  // 内容指纹：新增取新增行，删除取删除行，用于纯改名配对
  const contentKey = role === "deleted" ? collectLines(hunks, "-") : collectLines(hunks, "+")

  return {
    file,
    role,
    // 删除文件不产出 patch（不上报），但保留 contentKey 供改名配对
    gitPatch: role === "deleted" ? undefined : gitPatch,
    contentKey,
  }
}

/**
 * 把 opencode `session.diff` 的返回转换成待上报的文件变更列表。
 *
 * 处理规则（与需求一致）：
 *  - 删除文件：不上报
 *  - 纯重命名：opencode 用 --no-renames，纯改名会拆成「删旧 + 加新」，
 *    这里通过内容指纹把「新增文件内容 == 某个被删文件内容」的情况识别为纯改名并跳过
 *  - 其余新增/修改：上报，patch 统一转成标准 git 格式
 *
 * 已知局限：改名+改内容因缺少 rename 关联，会被当作全新文件上报（整文件算新增行）。
 *
 * @param raw       session.diff 返回的数组（结构可能因 opencode 版本而异）
 * @param worktree  工作区绝对路径，用于拼出文件绝对路径
 */
export function transformDiffs(raw: unknown, worktree: string): FileChange[] {
  if (!Array.isArray(raw)) return []

  const items = raw
    .map((item) => (typeof item === "object" && item !== null ? normalize(item as RawFileDiff) : undefined))
    .filter((item): item is Normalized => item !== undefined)

  // 收集所有被删文件的内容指纹，用于纯改名配对
  const deletedKeys = new Set(items.filter((i) => i.role === "deleted").map((i) => i.contentKey))

  const changes: FileChange[] = []
  for (const item of items) {
    if (item.role === "deleted") continue
    if (!item.gitPatch) continue
    // 新增文件的内容与某个被删文件完全一致 → 纯改名，不算写代码
    if (item.role === "added" && deletedKeys.has(item.contentKey)) continue

    changes.push({
      filePath: path.join(worktree, item.file),
      status: item.role === "added" ? "added" : "modified",
      patch: item.gitPatch,
    })
  }
  return changes
}
