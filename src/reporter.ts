import type { ReporterConfig } from "./config.js"
import { WalStore, type WalKind } from "./wal.js"

/** 上报给服务端的请求体，字段名和后端约定死。 */
export type DiffPayload = {
  user_id: string
  file_path: string
  branch_name: string
  project_name: string
  user_name: string
  diff_info: string
  timestamp: number
  log_source: number
  repo: string
}

/** 单次发送的结构化结果：按 HTTP 状态 / 异常类型分类。 */
export type SendResult =
  | { ok: true }
  /** 5xx / 超时 / 网络错误：值得重试 */
  | { ok: false; kind: "retryable"; reason: string }
  /** 4xx（不含 429）：请求本身有问题，重试无意义 */
  | { ok: false; kind: "fatal"; reason: string; httpStatus: number }
  /** 429：服务端限流，按 Retry-After 暂停 */
  | { ok: false; kind: "backpressure"; reason: string; retryAfterMs?: number }

/** 每次重试前的等待时间，毫秒。取前 config.retries 个。 */
const BACKOFF_MS = [200, 500, 1000, 2000, 5000]

/** 日志级别，对齐 opencode /log 接口的 level。 */
export type LogLevel = "debug" | "info" | "warn" | "error"

/**
 * 日志函数：由外部（server.ts）注入，最终写进 opencode 的日志文件。
 */
export type Logger = (level: LogLevel, message: string, extra?: Record<string, unknown>) => void

/**
 * 失败通知函数：由外部（server.ts）注入，用于发送 TUI 通知。
 * variant 决定 toast 颜色（error 红 / warning 黄 / info 蓝）。
 */
export type FailureNotifier = (message: string, variant: "error" | "warning" | "info") => void

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 解析 Retry-After 头：支持秒数与 HTTP-date 两种形式（RFC 9110） */
function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(header)
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now())
  return undefined
}

/**
 * 上报器。
 *
 * 不变量：
 *  1. 所有请求走一条串行队列，避免并发打爆服务端，也保证上报顺序稳定。
 *  2. 任何失败都只落日志/本地缓存，绝不向外抛异常——调用方是 opencode 的事件钩子。
 *  3. 连续失败保护（熔断，阈值/冷却可配置）：避免服务端不可达时每个文件都走满重试。
 *  4. 失败数据进本地缓存（WAL），恢复后自动补传；auth 类条目带 TTL。
 *  5. 服务端 429 时按 Retry-After 全局暂停，与限流策略协作。
 */
export class Reporter {
  private queue: Promise<void> = Promise.resolve()

  // ---- 连续失败保护 ----
  private circuitOpen = false
  private circuitOpenUntil = 0
  /** 最近一次触发失败的原因是否为认证类，决定熔断期跳过条目的 kind */
  private lastFailureAuth = false

  // ---- 失败/成功计数 ----
  private consecutiveFailures = 0
  private consecutiveSuccesses = 0
  /** 未成功送达的文件数（含缓存中待补传的） */
  private totalDroppedFiles = 0
  /** 真正永久丢失的文件数（毒数据丢弃 + 缓存不可用/轮转覆盖 + TTL 过期） */
  private totalLostFiles = 0
  /** 连续成功多少次才认为恢复，重置失败计数 */
  private readonly RECOVERY_SUCCESS_THRESHOLD = 3
  /** 启动后首次成功时补传历史缓存，只做一次 */
  private startupReplayScheduled = false

  // ---- 背压 ----
  /** 背压暂停截止时间戳；在此之前所有发送先等待 */
  private pausedUntil = 0
  /** 单个文件最多为背压原地等待的次数 */
  private readonly MAX_BACKPRESSURE_WAITS = 3
  private readonly DEFAULT_RETRY_AFTER_MS = 2_000
  private readonly MAX_RETRY_AFTER_MS = 300_000

  // ---- 通知限流 ----
  /** 当前 turn 是否已发过失败通知，每次 enqueue() 入口重置 */
  private turnNotificationSent = false
  /** 当前 turn 是否已发过缓存丢弃通知 */
  private turnDropNoticeSent = false
  /** 本轮 turn 被缓存的文件数（#4 通知用） */
  private turnCachedFiles = 0
  private lastRotateNoticeAt = 0

  private readonly wal: WalStore

  constructor(
    private readonly config: ReporterConfig,
    private readonly log: Logger,
    private readonly onFailure?: FailureNotifier,
  ) {
    this.wal = new WalStore(
      {
        dir: config.walDir,
        maxBytes: config.walMaxBytes,
        authTtlMs: config.walAuthTtlMs,
        enabled: config.enabled && config.walEnabled,
      },
      log,
      () => this.notifyRotate(),
    )
  }

  /**
   * 把一批文件排进上报队列，立刻返回，不等待发送完成。
   * 返回的 Promise 仅供测试或 dispose 时 await，业务路径上不要 await 它。
   */
  enqueue(payloads: DiffPayload[]): Promise<void> {
    if (!this.config.enabled) {
      return this.queue
    }
    if (!this.config.url || !this.config.token) {
      this.log("error", "上报配置缺失（url/token 为空），跳过", { files: payloads.length })
      return this.queue
    }
    this.turnNotificationSent = false
    this.turnDropNoticeSent = false
    this.turnCachedFiles = 0
    this.queue = this.queue.then(async () => {
      for (const payload of payloads) {
        await this.sendWithRetry(payload)
      }
    })
    return this.queue
  }

  /** 等待队列排空并压缩缓存，插件 dispose 时调用。 */
  async drain(): Promise<void> {
    await this.queue
    this.wal.compact()
  }

  /** 只读状态快照，供日志与调试 */
  status(): {
    circuitOpen: boolean
    consecutiveFailures: number
    pausedUntil: number
    walAvailable: boolean
    walPendingCount: number
    walPendingBytes: number
    totalDroppedFiles: number
    totalLostFiles: number
  } {
    return {
      circuitOpen: this.circuitOpen,
      consecutiveFailures: this.consecutiveFailures,
      pausedUntil: this.pausedUntil,
      walAvailable: this.wal.isAvailable,
      walPendingCount: this.wal.pendingCount,
      walPendingBytes: this.wal.pendingBytes,
      totalDroppedFiles: this.totalDroppedFiles,
      totalLostFiles: this.totalLostFiles,
    }
  }

  /** 发一个文件，按失败类型分别处理；失败收尾走 WAL + 熔断计数。 */
  private async sendWithRetry(payload: DiffPayload): Promise<void> {
    // 连续失败保护检查：启用时直接跳过，落缓存，冷却后尝试恢复
    if (this.circuitOpen) {
      if (Date.now() < this.circuitOpenUntil) {
        this.cacheOrLose(payload, this.lastFailureAuth ? "auth" : "retryable")
        this.notifyCached()
        return
      }
      this.circuitOpen = false
      this.log("info", "失败保护已解除，尝试恢复上报", { file: payload.file_path })
    }

    const attempts = this.config.retries + 1
    let backpressureWaits = 0

    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        const delay = BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)] ?? 1000
        await sleep(delay)
      }
      await this.waitBackpressurePause()

      const result = await this.send(payload)
      if (result.ok) {
        this.handleSuccess()
        return
      }

      if (result.kind === "fatal") {
        this.log("error", "请求被拒绝，不再重试", { httpStatus: result.httpStatus, file: payload.file_path })
        const auth = result.httpStatus === 401 || result.httpStatus === 403
        if (auth) {
          // token 修复后同样的 payload 能成功，进缓存带 TTL 等补传
          this.finalizeFailure(payload, true)
        } else {
          // 其余 4xx 是毒数据，补传也不会成功：直接丢弃，避免缓存被占满
          this.totalDroppedFiles++
          this.totalLostFiles++
          this.log("error", "请求被拒绝且无法补传，永久丢弃", { httpStatus: result.httpStatus, file: payload.file_path })
          this.handleFailure()
        }
        return
      }

      if (result.kind === "backpressure") {
        this.applyBackpressure(result.retryAfterMs)
        if (++backpressureWaits <= this.MAX_BACKPRESSURE_WAITS) {
          attempt--
          continue
        }
        // 等待次数用尽，按可重试失败收尾
        break
      }
      // retryable：进入下一轮退避重试
    }

    this.finalizeFailure(payload, false)
  }

  /** 失败收尾：缓存 + 熔断计数。authReason 决定缓存条目的 kind。 */
  private finalizeFailure(payload: DiffPayload, authReason: boolean): void {
    if (authReason) this.lastFailureAuth = true
    this.cacheOrLose(payload, authReason ? "auth" : "retryable")
    this.handleFailure()
  }

  /** 写入本地缓存；不可用时永久丢弃。缓存条目受 TTL / 容量轮转约束。 */
  private cacheOrLose(payload: DiffPayload, kind: WalKind): void {
    this.totalDroppedFiles++
    this.turnCachedFiles++
    if (this.wal.append(kind, payload)) {
      this.log("warn", "上报失败，已写入本地缓存待补传", { file: payload.file_path, kind })
    } else {
      this.totalLostFiles++
      this.log("error", "上报失败且本地缓存不可用，丢弃", { file: payload.file_path })
    }
  }

  // ---- 背压 ----

  private applyBackpressure(retryAfterMs?: number): void {
    const pause = Math.min(retryAfterMs ?? this.DEFAULT_RETRY_AFTER_MS, this.MAX_RETRY_AFTER_MS)
    const until = Date.now() + pause
    if (until > this.pausedUntil) {
      this.pausedUntil = until
      this.log("info", "服务端限流（429），暂停发送", { pauseMs: pause })
    }
  }

  private async waitBackpressurePause(): Promise<void> {
    const wait = this.pausedUntil - Date.now()
    if (wait > 0) await sleep(wait)
  }

  // ---- 成功 / 失败计数 ----

  /** 单次成功处理：连续成功达阈值才认为恢复，重置失败计数并触发补传 */
  private handleSuccess(): void {
    this.consecutiveSuccesses++
    // 启动后首次成功：补传上次运行遗留的历史缓存（只做一次）
    if (!this.startupReplayScheduled) {
      this.startupReplayScheduled = true
      this.queue = this.queue.then(() => this.runReplay())
    }
    if (this.consecutiveFailures > 0 && this.consecutiveSuccesses >= this.RECOVERY_SUCCESS_THRESHOLD) {
      this.consecutiveFailures = 0
      this.consecutiveSuccesses = 0
      this.circuitOpen = false
      this.log("info", "ES 上报已恢复", {})
      this.queue = this.queue.then(() => this.runReplay())
    }
  }

  /** 重试耗尽后的失败处理：计数、熔断、通知 */
  private handleFailure(): void {
    this.consecutiveFailures++
    this.consecutiveSuccesses = 0

    if (this.consecutiveFailures >= this.config.circuitFailureThreshold && !this.circuitOpen) {
      this.circuitOpen = true
      this.circuitOpenUntil = Date.now() + this.config.circuitCooldownMs
      this.log("error", "连续失败保护已启用，后续文件将写入本地缓存", {
        failures: this.consecutiveFailures,
        cooldownMs: this.config.circuitCooldownMs,
      })
      this.onFailure?.(
        `ES 连续失败 ${this.consecutiveFailures} 次，已进入失败保护；期间改动将缓存到本地，恢复后自动补传`,
        "error",
      )
    }

    // 通知限流：turn 粒度，每个 turn 最多发一次失败通知
    if (this.onFailure && !this.turnNotificationSent) {
      this.turnNotificationSent = true
      const message = this.consecutiveFailures === 1
        ? `ES 上报失败，数据已重试 ${this.config.retries} 次仍未成功，已缓存待补传（详见 opencode 日志）`
        : `ES 连续失败 ${this.consecutiveFailures} 次，请检查网络或 token（详见 opencode 日志）`
      this.onFailure(message, "error")
    }
  }

  // ---- 补传 ----

  /** 补传本地缓存：不限速、单条不重试，一次失败即停等下次恢复。 */
  private async runReplay(): Promise<void> {
    if (!this.wal.isAvailable || this.wal.pendingCount === 0) return
    this.log("info", "开始补传本地缓存", { pending: this.wal.pendingCount })

    let totalExpired = 0
    let totalSkipped = 0
    for (;;) {
      const { sent, expired, skipped, stopped } = await this.wal.replay(this.config.walReplayBatch, async (payload) => {
        await this.waitBackpressurePause()
        const result = await this.send(payload)
        if (result.ok) return "ok"
        if (result.kind === "fatal" && result.httpStatus !== 401 && result.httpStatus !== 403) return "fatal"
        return "fail"
      })
      totalExpired += expired
      totalSkipped += skipped
      if (sent > 0) this.log("info", "补传进度", { sent, remaining: this.wal.pendingCount })
      if (stopped) {
        this.log("warn", "补传中断，等待下次恢复后继续", { remaining: this.wal.pendingCount })
        return
      }
      if (this.wal.pendingCount === 0) break
    }

    const lost = totalExpired + totalSkipped
    this.totalLostFiles += lost
    if (totalExpired > 0) this.log("info", "补传中清理过期认证类条目", { expired: totalExpired })
    this.wal.compact()
    this.log("info", "本地缓存补传完成", { lost })
    this.onFailure?.(
      lost > 0 ? `ES 上报已恢复，补传完成，其中 ${lost} 个文件已过期或无法补传` : "ES 上报已恢复，缓存补传完成",
      "info",
    )
  }

  // ---- 通知 ----

  /** 熔断期间有文件被缓存时的 turn 粒度通知 */
  private notifyCached(): void {
    if (this.onFailure && !this.turnDropNoticeSent && this.circuitOpen) {
      this.turnDropNoticeSent = true
      this.onFailure(
        `失败保护中：本轮 ${this.turnCachedFiles} 个文件已缓存，累计待补传 ${this.wal.pendingCount} 个`,
        "warning",
      )
    }
  }

  /** WAL 轮转通知，每小时最多一次 */
  private notifyRotate(): void {
    const now = Date.now()
    if (now - this.lastRotateNoticeAt < 3_600_000) return
    this.lastRotateNoticeAt = now
    this.onFailure?.("本地缓存已满，最早的缓存已被覆盖", "warning")
  }

  /** 发一次请求，返回结构化结果。绝不抛异常。 */
  private async send(payload: DiffPayload): Promise<SendResult> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs)
    try {
      const response = await fetch(this.config.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          token: this.config.token,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      if (response.ok) return { ok: true }
      if (response.status === 429) {
        return { ok: false, kind: "backpressure", reason: "HTTP 429", retryAfterMs: parseRetryAfter(response.headers.get("retry-after")) }
      }
      if (response.status >= 400 && response.status < 500) {
        return { ok: false, kind: "fatal", reason: `HTTP ${response.status}`, httpStatus: response.status }
      }
      return { ok: false, kind: "retryable", reason: `HTTP ${response.status}` }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return { ok: false, kind: "retryable", reason: `超时 ${this.config.timeoutMs}ms` }
      }
      return { ok: false, kind: "retryable", reason: error instanceof Error ? error.message : String(error) }
    } finally {
      clearTimeout(timer)
    }
  }
}
