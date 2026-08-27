import { test, expect, afterEach } from "bun:test"
import { DEFAULTS, resolveConfig } from "../../src/config.js"

const ENV_KEYS = [
  "OPENCODE_DIFF_DETAIL_URL",
  "OPENCODE_DIFF_DETAIL_TOKEN",
  "OPENCODE_DIFF_DETAIL_LOG_SOURCE",
  "OPENCODE_DIFF_DETAIL_RETRIES",
  "OPENCODE_DIFF_DETAIL_TIMEOUT_MS",
  "OPENCODE_DIFF_DETAIL_ENABLED",
  "OPENCODE_DIFF_DETAIL_CIRCUIT_THRESHOLD",
  "OPENCODE_DIFF_DETAIL_CIRCUIT_COOLDOWN_MS",
  "OPENCODE_DIFF_DETAIL_WAL_ENABLED",
  "OPENCODE_DIFF_DETAIL_WAL_DIR",
  "OPENCODE_DIFF_DETAIL_WAL_MAX_BYTES",
  "OPENCODE_DIFF_DETAIL_WAL_REPLAY_BATCH",
  "OPENCODE_DIFF_DETAIL_WAL_AUTH_TTL_MS",
]

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
})

test("默认值：无 env 无 options 时全部取内置默认", () => {
  const config = resolveConfig()
  expect(config.url).toBe("")
  expect(config.retries).toBe(DEFAULTS.retries)
  expect(config.timeoutMs).toBe(DEFAULTS.timeoutMs)
  expect(config.circuitFailureThreshold).toBe(DEFAULTS.circuitFailureThreshold)
  expect(config.circuitCooldownMs).toBe(DEFAULTS.circuitCooldownMs)
  expect(config.walEnabled).toBe(true)
  expect(config.walDir).toBe("")
  expect(config.walMaxBytes).toBe(DEFAULTS.walMaxBytes)
  expect(config.walReplayBatch).toBe(DEFAULTS.walReplayBatch)
  expect(config.walAuthTtlMs).toBe(DEFAULTS.walAuthTtlMs)
})

test("options 覆盖默认值", () => {
  const config = resolveConfig({
    retries: 5,
    circuitFailureThreshold: 20,
    circuitCooldownMs: 120_000,
    walEnabled: false,
    walDir: "/tmp/w",
    walMaxBytes: 1024,
    walReplayBatch: 50,
    walAuthTtlMs: 3600_000,
  })
  expect(config.retries).toBe(5)
  expect(config.circuitFailureThreshold).toBe(20)
  expect(config.circuitCooldownMs).toBe(120_000)
  expect(config.walEnabled).toBe(false)
  expect(config.walDir).toBe("/tmp/w")
  // walMaxBytes 钳制到 ≥1MB
  expect(config.walMaxBytes).toBe(1_048_576)
  expect(config.walReplayBatch).toBe(50)
  expect(config.walAuthTtlMs).toBe(3_600_000)
})

test("env 优先级高于 options", () => {
  process.env["OPENCODE_DIFF_DETAIL_RETRIES"] = "9"
  process.env["OPENCODE_DIFF_DETAIL_CIRCUIT_THRESHOLD"] = "3"
  const config = resolveConfig({ retries: 5, circuitFailureThreshold: 20 })
  expect(config.retries).toBe(9)
  expect(config.circuitFailureThreshold).toBe(3)
})

test("钳制：熔断阈值最小 1、冷却最小 1000ms、TTL 最小 1 小时", () => {
  const config = resolveConfig({
    circuitFailureThreshold: 0,
    circuitCooldownMs: 10,
    walAuthTtlMs: 1000,
    walReplayBatch: 0,
  })
  expect(config.circuitFailureThreshold).toBe(1)
  expect(config.circuitCooldownMs).toBe(1_000)
  expect(config.walAuthTtlMs).toBe(3_600_000)
  expect(config.walReplayBatch).toBe(1)
})

test("钳制：walReplayBatch 上限 200", () => {
  const config = resolveConfig({ walReplayBatch: 999 })
  expect(config.walReplayBatch).toBe(200)
})

test("enabled=false 通过 env 字符串解析", () => {
  process.env["OPENCODE_DIFF_DETAIL_ENABLED"] = "false"
  expect(resolveConfig().enabled).toBe(false)
  process.env["OPENCODE_DIFF_DETAIL_ENABLED"] = "0"
  expect(resolveConfig().enabled).toBe(false)
})
