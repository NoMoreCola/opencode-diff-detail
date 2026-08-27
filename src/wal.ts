import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import type { DiffPayload, Logger } from "./reporter.js"

/** 缓存条目类型：retryable=网络/服务失败；auth=401/403 及认证原因熔断期跳过的文件 */
export type WalKind = "retryable" | "auth"

/** 信封结构：除 payload 外携带补传所需元数据 */
export type WalEntry = {
  v: 1
  kind: WalKind
  /** 写入时间戳，auth 类条目 TTL 判定基准 */
  ts: number
  payload: DiffPayload
}

export type WalOptions = {
  /** 缓存目录，空则用默认 ~/.local/share/opencode/diff-detail */
  dir: string
  maxBytes: number
  authTtlMs: number
  enabled: boolean
}

/** 补传单条结果：ok=已发送；fatal=毒数据跳过；fail=中止本轮补传 */
export type ReplaySend = (payload: DiffPayload) => Promise<"ok" | "fatal" | "fail">

export type ReplayResult = {
  sent: number
  expired: number
  skipped: number
  stopped: boolean
}

function defaultDir(): string {
  return path.join(os.homedir(), ".local", "share", "opencode", "diff-detail")
}

/**
 * 本地缓存（WAL）：NDJSON append-only + 字节偏移记录补传进度。
 * 不变量：绝不抛异常；fs 失败降级为 available=false（调用方按纯丢弃处理）。
 */
export class WalStore {
  private readonly filePath: string
  private readonly backupPath: string
  private readonly offsetPath: string
  private available = false
  private offset = 0
  private fileSize = 0
  private pendingCached = 0
  /** 旧格式行（无 v 字段）的时间戳兜底：初始化时的文件 mtime */
  private fallbackTs = Date.now()

  constructor(
    private readonly opts: WalOptions,
    private readonly log: Logger,
    private readonly onRotate?: () => void,
  ) {
    const dir = opts.dir || defaultDir()
    this.filePath = path.join(dir, "wal.ndjson")
    this.backupPath = `${this.filePath}.1`
    this.offsetPath = path.join(dir, "wal.offset")
    if (opts.enabled) this.init(dir)
  }

  private init(dir: string): void {
    try {
      mkdirSync(dir, { recursive: true })
      this.fileSize = existsSync(this.filePath) ? statSync(this.filePath).size : 0
      this.fallbackTs = existsSync(this.filePath) ? statSync(this.filePath).mtimeMs : Date.now()
      this.offset = this.readOffset()
      if (this.offset > this.fileSize) {
        this.offset = this.fileSize
        writeFileSync(this.offsetPath, String(this.offset))
      }
      this.pendingCached = this.countPending()
      this.available = true
      if (this.pendingCached > 0) this.log("info", "本地缓存存在待补传条目", { pending: this.pendingCached })
    } catch (error) {
      this.available = false
      this.log("warn", "本地缓存目录不可用，失败数据将直接丢弃", { dir, reason: String(error) })
    }
  }

  private readOffset(): number {
    try {
      const value = Number(readFileSync(this.offsetPath, "utf8").trim())
      return Number.isFinite(value) && value >= 0 ? value : 0
    } catch {
      return 0
    }
  }

  /** offset 到文件尾的非空行数（按字节读取，避免多字节字符错位） */
  private countPending(): number {
    if (this.offset >= this.fileSize) return 0
    try {
      const tail = readFileSync(this.filePath).subarray(this.offset).toString("utf8")
      return tail.split("\n").filter((line) => line.trim().length > 0).length
    } catch {
      return 0
    }
  }

  /** 解析一行：新格式取信封；旧格式（无 v 字段）整行当 payload、按 retryable 处理 */
  private parseLine(text: string): WalEntry | undefined {
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== "object" || parsed === null) return undefined
      const record = parsed as Record<string, unknown>
      if (record["v"] === 1) {
        const payload = record["payload"]
        if (typeof payload !== "object" || payload === null) return undefined
        return {
          v: 1,
          kind: record["kind"] === "auth" ? "auth" : "retryable",
          ts: typeof record["ts"] === "number" ? record["ts"] : this.fallbackTs,
          payload: payload as DiffPayload,
        }
      }
      if (typeof record["file_path"] === "string") {
        return { v: 1, kind: "retryable", ts: this.fallbackTs, payload: record as unknown as DiffPayload }
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /** 追加一条；写失败返回 false（调用方按丢弃处理），绝不抛异常 */
  append(kind: WalKind, payload: DiffPayload): boolean {
    if (!this.available) return false
    try {
      const entry: WalEntry = { v: 1, kind, ts: Date.now(), payload }
      const line = JSON.stringify(entry) + "\n"
      const bytes = Buffer.byteLength(line, "utf8")
      if (bytes > this.opts.maxBytes / 10) {
        this.log("error", "单条变更过大，不入缓存", { file: payload.file_path, bytes })
        return false
      }
      if (this.fileSize + bytes > this.opts.maxBytes && !this.rotate()) return false
      appendFileSync(this.filePath, line, "utf8")
      this.fileSize += bytes
      this.pendingCached++
      return true
    } catch (error) {
      this.available = false
      this.log("warn", "本地缓存写入失败，降级为直接丢弃", { reason: String(error) })
      return false
    }
  }

  /** 容量轮转：活跃文件改名备份（仅留 1 个），最旧数据先丢 */
  private rotate(): boolean {
    try {
      if (existsSync(this.backupPath)) unlinkSync(this.backupPath)
      if (existsSync(this.filePath)) renameSync(this.filePath, this.backupPath)
      this.offset = 0
      this.fileSize = 0
      this.pendingCached = 0
      writeFileSync(this.offsetPath, "0")
      this.log("warn", "本地缓存轮转，最旧缓存已被覆盖", {})
      this.onRotate?.()
      return true
    } catch (error) {
      this.log("warn", "本地缓存轮转失败", { reason: String(error) })
      return false
    }
  }

  /**
   * 从 offset 处读取至多 batchSize 条逐条补传。
   * auth 类条目超过 TTL 直接丢弃计入 expired；毒数据（fatal）跳过计入 skipped；
   * sendOne 返回 fail 立即中止（offset 停在失败条之前）。
   */
  async replay(batchSize: number, sendOne: ReplaySend): Promise<ReplayResult> {
    const result: ReplayResult = { sent: 0, expired: 0, skipped: 0, stopped: false }
    if (!this.available || this.offset >= this.fileSize) return result

    let buf: Buffer
    try {
      buf = readFileSync(this.filePath).subarray(this.offset)
    } catch (error) {
      this.log("warn", "读取本地缓存失败", { reason: String(error) })
      return result
    }

    let cursor = this.offset
    let processed = 0
    for (const line of buf.toString("utf8").split("\n")) {
      if (processed >= batchSize) break
      const text = line.trim()
      // 空行不推进 cursor：要么是结尾切分产物，要么是异常空行，都不占有效字节语义
      if (text.length === 0) continue
      processed++
      const bytes = Buffer.byteLength(line, "utf8") + 1 // +1 是行尾 \n

      const entry = this.parseLine(text)
      if (!entry) {
        cursor += bytes
        result.skipped++
        continue
      }
      if (entry.kind === "auth" && Date.now() - entry.ts > this.opts.authTtlMs) {
        cursor += bytes
        result.expired++
        continue
      }

      const outcome = await sendOne(entry.payload)
      if (outcome === "fail") {
        result.stopped = true
        break
      }
      cursor += bytes
      if (outcome === "ok") result.sent++
      else result.skipped++
    }

    this.offset = cursor
    try {
      writeFileSync(this.offsetPath, String(this.offset))
      this.pendingCached = this.countPending()
    } catch (error) {
      this.log("warn", "补传进度持久化失败", { reason: String(error) })
    }
    return result
  }

  /** 压缩：丢弃已消费字节，重置 offset。补传完成 / dispose 时调用 */
  compact(): void {
    if (!this.available) return
    try {
      if (this.offset >= this.fileSize) {
        writeFileSync(this.filePath, "")
      } else {
        writeFileSync(this.filePath, readFileSync(this.filePath).subarray(this.offset))
      }
      this.fileSize -= this.offset
      this.offset = 0
      writeFileSync(this.offsetPath, "0")
      this.pendingCached = this.countPending()
    } catch (error) {
      this.log("warn", "本地缓存压缩失败", { reason: String(error) })
    }
  }

  get isAvailable(): boolean {
    return this.available
  }

  get pendingCount(): number {
    return this.pendingCached
  }

  get pendingBytes(): number {
    return Math.max(0, this.fileSize - this.offset)
  }
}
