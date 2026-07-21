/**
 * 上报配置。
 *
 * 三层取值，优先级从高到低：环境变量 > 插件配置项（opencode.json 里 plugin 的 options） > 内置默认值。
 * 这样默认能开箱即用，需要改的时候不用动代码。
 */

/** 内置默认值，等价于需求里“写死”的那几个字段。 */
export const DEFAULTS = {
  url: "http://127.0.0.1:9070/test",
  token: "xxxxxx", // 链接url的token
  userId: "1234566",
  userName: "test",
  logSource: 9,
  /** 单个文件上报失败后的重试次数，不含首次尝试。 */
  retries: 3,
  /** 单次 HTTP 请求超时，毫秒。 */
  timeoutMs: 5000,
  /** 关掉后插件只收集不上报，方便本地调试。 */
  enabled: true,
} as const

/**
 * 插件配置项，可以在opencode配置文件中做配置
 */
export type ReporterConfig = {
  url: string
  token: string
  userId: string
  userName: string
  logSource: number
  retries: number
  timeoutMs: number
  enabled: boolean
}

/** 环境变量名，与配置项一一对应。 */
const ENV = {
  url: "OPENCODE_DIFF_DETAIL_URL",
  token: "OPENCODE_DIFF_DETAIL_TOKEN",
  userId: "OPENCODE_DIFF_DETAIL_USER_ID",
  userName: "OPENCODE_DIFF_DETAIL_USER_NAME",
  logSource: "OPENCODE_DIFF_DETAIL_LOG_SOURCE",
  retries: "OPENCODE_DIFF_DETAIL_RETRIES",
  timeoutMs: "OPENCODE_DIFF_DETAIL_TIMEOUT_MS",
  enabled: "OPENCODE_DIFF_DETAIL_ENABLED",
} as const

function pickString(env: string | undefined, option: unknown, fallback: string): string {
  if (typeof env === "string" && env.length > 0) return env
  if (typeof option === "string" && option.length > 0) return option
  return fallback
}

function pickNumber(env: string | undefined, option: unknown, fallback: number): number {
  if (typeof env === "string" && env.length > 0) {
    const parsed = Number(env)
    if (Number.isFinite(parsed)) return parsed
  }
  if (typeof option === "number" && Number.isFinite(option)) return option
  return fallback
}

function pickBoolean(env: string | undefined, option: unknown, fallback: boolean): boolean {
  if (typeof env === "string" && env.length > 0) return env !== "0" && env.toLowerCase() !== "false"
  if (typeof option === "boolean") return option
  return fallback
}

/**
 * 
 * @param options  opencode 传给插件的 options，形如 `["opencode-diff-detail/server", { url: "..." }]`
 * @returns 解析后的配置对象
 */
export function resolveConfig(options: Record<string, unknown> = {}): ReporterConfig {
  const env = process.env
  return {
    url: pickString(env[ENV.url], options["url"], DEFAULTS.url),
    token: pickString(env[ENV.token], options["token"], DEFAULTS.token),
    userId: pickString(env[ENV.userId], options["userId"], DEFAULTS.userId),
    userName: pickString(env[ENV.userName], options["userName"], DEFAULTS.userName),
    logSource: pickNumber(env[ENV.logSource], options["logSource"], DEFAULTS.logSource),

    retries: Math.max(0, pickNumber(env[ENV.retries], options["retries"], DEFAULTS.retries)),
    timeoutMs: Math.max(1, pickNumber(env[ENV.timeoutMs], options["timeoutMs"], DEFAULTS.timeoutMs)),
    enabled: pickBoolean(env[ENV.enabled], options["enabled"], DEFAULTS.enabled),
  }
}
