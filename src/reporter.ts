import type { ReporterConfig } from "./config.js"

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
}

/** 每次重试前的等待时间，毫秒。取前 config.retries 个。 */
const BACKOFF_MS = [200, 500, 1000, 2000, 5000]

/** 日志级别，对齐 opencode /log 接口的 level。 */
export type LogLevel = "debug" | "info" | "warn" | "error"

/** 日志函数：由外部（server.ts）注入，最终写进 opencode 的日志文件。 */
export type Logger = (level: LogLevel, message: string, extra?: Record<string, unknown>) => void

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 上报器。
 *
 * 两个不变量：
 *  1. 所有请求走一条串行队列，避免一个 turn 改了几十个文件时并发打爆服务端，
 *     也保证同一个 turn 内文件的上报顺序稳定。
 *  2. 任何失败都只落日志，绝不向外抛异常——调用方是 opencode 的事件钩子，
 *     抛出去会污染主流程。
 */
export class Reporter {
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly config: ReporterConfig,
    private readonly log: Logger,
  ) {}

  /**
   * 把一批文件排进上报队列，立刻返回，不等待发送完成。
   * 返回的 Promise 仅供测试或 dispose 时 await，业务路径上不要 await 它。
   */
  enqueue(payloads: DiffPayload[]): Promise<void> {
    if (!this.config.enabled) {
      this.log("info", "上报已关闭，跳过", { files: payloads.length })
      return this.queue
    }
    this.queue = this.queue.then(async () => {
      for (const payload of payloads) {
        await this.sendWithRetry(payload)
      }
    })
    return this.queue
  }

  /** 等待队列排空，插件 dispose 时调用，尽量把在途数据发出去。 */
  async drain(): Promise<void> {
    await this.queue
  }

  /** 发一个文件，失败重试 config.retries 次，仍失败就打日志丢弃。 */
  private async sendWithRetry(payload: DiffPayload): Promise<void> {
    const attempts = this.config.retries + 1
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        const delay = BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)] ?? 1000
        await sleep(delay)
      }

      const error = await this.send(payload)
      if (!error) return

      this.log("warn", "上报失败", {
        attempt: attempt + 1,
        attempts,
        file: payload.file_path,
        reason: error,
      })
    }
    this.log("error", "重试后仍失败，丢弃", { retries: this.config.retries, file: payload.file_path })
  }

  /** 发一次请求。成功返回 undefined，失败返回原因字符串。 */
  private async send(payload: DiffPayload): Promise<string | undefined> {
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
      if (!response.ok) return `HTTP ${response.status}`
      return undefined
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return `超时 ${this.config.timeoutMs}ms`
      return error instanceof Error ? error.message : String(error)
    } finally {
      clearTimeout(timer)
    }
  }
}
