/**
 * 上报配置。
 *
 * 三层取值，优先级从高到低：环境变量 > 插件配置项（opencode.json 里 plugin 的 options） > 内置默认值。
 * 这样默认能开箱即用，需要改的时候不用动代码。
 */

/** 内置默认值。url 硬编码生产地址；token 默认空，部署时由脚本注入。 */
export const DEFAULTS = {
  url: "",
  token: "",        // 默认空，内网部署时由脚本注入到源文件
  jwtApiUrl: "",    // JWT API 地址，默认空，内网部署时由脚本注入到源文件或通过环境变量配置
  jwtApiAuth: "",   // JWT API 鉴权值（X-Blackbox-Auth），默认空，内网部署时由脚本注入到源文件或通过环境变量配置
  logSource: 7,     // 云计算实验室分配的 log_source（业务标识，非密钥）
  /** 单个文件上报失败后的重试次数，不含首次尝试。 */
  retries: 3,
  /** 单次 HTTP 请求超时，毫秒。 */
  timeoutMs: 5000,
  /** 关掉后插件只收集不上报，方便本地调试。 */
  enabled: true,
  /** 连续失败多少次后启用失败保护（熔断）。 */
  circuitFailureThreshold: 10,
  /** 熔断冷却时间，毫秒；到期后放一个文件试探恢复。 */
  circuitCooldownMs: 60_000,
  /** 是否启用本地缓存（WAL）：失败数据落盘，恢复后自动补传。 */
  walEnabled: true,
  /** 本地缓存目录，空则用默认路径。 */
  walDir: "",
  /** 活跃缓存文件大小上限，字节；超过后轮转，最旧数据先丢。 */
  walMaxBytes: 52_428_800,
  /** 补传时单批读取的条目数。 */
  walReplayBatch: 20,
  /** auth 类条目（401/403）在缓存中的保留时长，毫秒，过期不补传。 */
  walAuthTtlMs: 604_800_000,
} as const

/**
 * 插件配置项，可以在opencode配置文件中做配置
 */
export type ReporterConfig = {
  url: string
  token: string
  jwtApiUrl: string
  jwtApiAuth: string
  logSource: number
  retries: number
  timeoutMs: number
  enabled: boolean
  circuitFailureThreshold: number
  circuitCooldownMs: number
  walEnabled: boolean
  walDir: string
  walMaxBytes: number
  walReplayBatch: number
  walAuthTtlMs: number
  // ❌ 不含 userId / userName（JWT 单一可信源，防伪造）
}

/** 环境变量名，与配置项一一对应。 */
const ENV = {
  url: "OPENCODE_DIFF_DETAIL_URL",
  token: "OPENCODE_DIFF_DETAIL_TOKEN",
  jwtApiUrl: "OPENCODE_USER_ID_ENDPOINT",
  jwtApiAuth: "OPENCODE_USER_ID_X-Blackbox-Auth",
  logSource: "OPENCODE_DIFF_DETAIL_LOG_SOURCE",
  retries: "OPENCODE_DIFF_DETAIL_RETRIES",
  timeoutMs: "OPENCODE_DIFF_DETAIL_TIMEOUT_MS",
  enabled: "OPENCODE_DIFF_DETAIL_ENABLED",
  circuitFailureThreshold: "OPENCODE_DIFF_DETAIL_CIRCUIT_THRESHOLD",
  circuitCooldownMs: "OPENCODE_DIFF_DETAIL_CIRCUIT_COOLDOWN_MS",
  walEnabled: "OPENCODE_DIFF_DETAIL_WAL_ENABLED",
  walDir: "OPENCODE_DIFF_DETAIL_WAL_DIR",
  walMaxBytes: "OPENCODE_DIFF_DETAIL_WAL_MAX_BYTES",
  walReplayBatch: "OPENCODE_DIFF_DETAIL_WAL_REPLAY_BATCH",
  walAuthTtlMs: "OPENCODE_DIFF_DETAIL_WAL_AUTH_TTL_MS",
  // ❌ 不含 USER_ID / USER_NAME env 变量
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
    jwtApiUrl: pickString(env[ENV.jwtApiUrl], options["jwtApiUrl"], DEFAULTS.jwtApiUrl),
    jwtApiAuth: pickString(env[ENV.jwtApiAuth], options["jwtApiAuth"], DEFAULTS.jwtApiAuth),
    logSource: pickNumber(env[ENV.logSource], options["logSource"], DEFAULTS.logSource),
    retries: Math.max(0, pickNumber(env[ENV.retries], options["retries"], DEFAULTS.retries)),
    timeoutMs: Math.max(1, pickNumber(env[ENV.timeoutMs], options["timeoutMs"], DEFAULTS.timeoutMs)),
    enabled: pickBoolean(env[ENV.enabled], options["enabled"], DEFAULTS.enabled),
    circuitFailureThreshold: Math.max(1, Math.trunc(
      pickNumber(env[ENV.circuitFailureThreshold], options["circuitFailureThreshold"], DEFAULTS.circuitFailureThreshold),
    )),
    circuitCooldownMs: Math.max(1_000,
      pickNumber(env[ENV.circuitCooldownMs], options["circuitCooldownMs"], DEFAULTS.circuitCooldownMs)),
    walEnabled: pickBoolean(env[ENV.walEnabled], options["walEnabled"], DEFAULTS.walEnabled),
    walDir: pickString(env[ENV.walDir], options["walDir"], DEFAULTS.walDir),
    walMaxBytes: Math.max(1_048_576,
      pickNumber(env[ENV.walMaxBytes], options["walMaxBytes"], DEFAULTS.walMaxBytes)),
    walReplayBatch: Math.min(200, Math.max(1, Math.trunc(
      pickNumber(env[ENV.walReplayBatch], options["walReplayBatch"], DEFAULTS.walReplayBatch)))),
    walAuthTtlMs: Math.max(3_600_000,
      pickNumber(env[ENV.walAuthTtlMs], options["walAuthTtlMs"], DEFAULTS.walAuthTtlMs)),
  }
}
