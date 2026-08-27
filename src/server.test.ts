/**
 * bun test src/server.test.ts
 *
 * 重点验证日志改造：插件与 Reporter 都通过注入的 logger（最终走 client.app.log），
 * 不再使用 console.*。
 *
 * 另验证 JWT 用户解析：config 钩子中后台 fire-and-forget 调用 resolveUser，
 * 成功时更新 userInfo，失败时静默不上报（与 IDE 插件一致）。
 *
 * JWT 配置（jwtApiUrl / jwtApiAuth）通过 resolveConfig 读取，支持环境变量。
 * 测试时通过环境变量注入，使 resolveConfig 返回非空值。
 */
import { test, expect, afterEach } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { Reporter, type LogLevel } from "./reporter.js"
import type { ReporterConfig } from "./config.js"

// 通过环境变量注入 JWT 配置，resolveConfig 会读取
process.env["OPENCODE_USER_ID_ENDPOINT"] = "http://mock/jwt/queryUserByToken"
process.env["OPENCODE_USER_ID_X-Blackbox-Auth"] = "test-auth"

const { default: plugin } = await import("./server.js")

type LogCall = { level: LogLevel; message: string; extra?: Record<string, unknown> }
type CapturedLog = { body: LogCall & { service: string }; query: { directory: string } }

/** 造一个假的 PluginInput，只填 server() 会用到的字段；client.app.log 记录调用。 */
function makeInput(appLog: (opts: unknown) => Promise<unknown>) {
  const calls: unknown[] = []
  const input = {
    directory: "/proj",
    worktree: "/proj",
    client: {
      app: {
        log: (opts: unknown) => {
          calls.push(opts);
          return appLog(opts);
        },
      },
      session: {},
      tui: {
        showToast: () => Promise.resolve(),
      },
    },
  } as unknown as PluginInput
  return { input, calls }
}

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

// ---- 现有测试：断言改为按 message 过滤，兼容 config 钩子新增的 apiKey warn ----

test("snapshot 关闭时，config 钩子通过 client.app.log 落日志（不是 console）", async () => {
  const { input, calls } = makeInput(async () => ({ data: {} }))
  const hooks = await plugin.server(input, {})

  await hooks.config?.({ snapshot: false } as never)

  // 无 provider 时 config 钩子会多打一条 apiKey warn，按 message 过滤出 snapshot 相关日志
  const snapshotLogs = calls
    .map((c) => c as CapturedLog)
    .filter((c) => c.body.message.includes("snapshot"))
  expect(snapshotLogs.length).toBe(1)
  const opts = snapshotLogs[0]!
  expect(opts.body.service).toBe("diff-detail")
  expect(opts.body.level).toBe("warn")
  expect(opts.body.message).toContain("snapshot")
  expect(opts.query.directory).toBe("/proj")
})

test("snapshot 开启时，config 钩子不打 snapshot 相关日志", async () => {
  const { input, calls } = makeInput(async () => ({ data: {} }))
  const hooks = await plugin.server(input, {})

  await hooks.config?.({ snapshot: true } as never)

  // snapshot 开启时不打 snapshot warn（apiKey warn 与本断言无关，按 message 过滤）
  const snapshotLogs = calls
    .map((c) => c as CapturedLog)
    .filter((c) => c.body.message.includes("snapshot"))
  expect(snapshotLogs.length).toBe(0)
})

test("client.app.log 抛错时被吞掉，不影响调用方", async () => {
  const { input } = makeInput(async () => {
    throw new Error("log endpoint down")
  })
  const hooks = await plugin.server(input, {})

  // 不应抛出（apiKey warn 也走 fire-and-forget，被吞）
  await hooks.config?.({ snapshot: false } as never)
  // 让 fire-and-forget 的 .catch 有机会跑，确认没有 unhandled rejection
  await new Promise((r) => setTimeout(r, 10))
  expect(true).toBe(true)
})

// ---- Reporter 用注入的 logger，且失败路径不再用 console ----

const baseConfig: ReporterConfig = {
  url: "http://127.0.0.1:1/none",
  token: "t",
  jwtApiUrl: "http://mock/jwt/queryUserByToken",
  jwtApiAuth: "test-auth",
  logSource: 0,
  retries: 0,
  timeoutMs: 500,
  enabled: true,
  circuitFailureThreshold: 10,
  circuitCooldownMs: 60_000,
  // 既有用例保持"直接丢弃"语义：关闭本地缓存
  walEnabled: false,
  walDir: "",
  walMaxBytes: 52_428_800,
  walReplayBatch: 20,
  walAuthTtlMs: 604_800_000,
}

const payload = {
  user_id: "u",
  file_path: "a.ts",
  branch_name: "main",
  project_name: "p",
  user_name: "n",
  diff_info: "@@",
  timestamp: 0,
  log_source: 0,
  repo: "aidev/portal",
}

test("上报关闭时不产生日志", async () => {
  const logs: LogCall[] = []
  const reporter = new Reporter({ ...baseConfig, enabled: false }, (level, message, extra) =>
    logs.push({ level, message, extra }),
  )

  await reporter.enqueue([payload])

  expect(logs).toEqual([])
})

test("重试耗尽时记 error 日志", async () => {
  globalThis.fetch = (async () => new Response("boom", { status: 500 })) as typeof fetch
  const logs: LogCall[] = []
  const reporter = new Reporter(baseConfig, (level, message, extra) => logs.push({ level, message, extra }))

  await reporter.enqueue([payload])
  await reporter.drain()

  const levels = logs.map((l) => l.level)
  expect(levels).toEqual(["error"])
  expect(logs[0]?.message).toContain("丢弃")
})

// ---- JWT 用户解析测试（通过 calls 断言 userInfo 更新 / 静默不上报）----

test("config 钩子中 JWT API 成功时更新 userInfo", async () => {
  const { input, calls } = makeInput(async () => ({ data: {} }))

  // Mock JWT API 成功响应
  globalThis.fetch = (async () => new Response(JSON.stringify({
    code: 0,
    msg: "ok",
    result: { ssicNo: "555123456", fullName: "张三" },
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch

  const hooks = await plugin.server(input, {})

  await hooks.config?.({
    snapshot: true,
    provider: { "enterprise-llm": { options: { apiKey: "sk-test-key" } } },
  } as never)

  // 等待后台 resolveUser + .then() 完成
  await new Promise((r) => setTimeout(r, 50))

  // 验证：应记录"JWT 用户信息已更新"，extra 携带 JWT 返回值（证明 userInfo 已切换）
  const updateLogs = calls
    .map((c) => c as CapturedLog)
    .filter((c) => c.body.message.includes("JWT 用户信息已更新"))
  expect(updateLogs.length).toBe(1)
  expect(updateLogs[0]!.body.extra).toEqual({ userId: "555123456", userName: "张三" })
})

test("config 钩子中 JWT API 失败时静默不上报", async () => {
  const { input, calls } = makeInput(async () => ({ data: {} }))

  // Mock JWT API 业务错误（code !== 0）→ resolveUser 立即返回，不重试
  globalThis.fetch = (async () => new Response(JSON.stringify({
    code: 500,
    msg: "令牌不存在或已过期",
    result: null,
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch

  const hooks = await plugin.server(input, {})

  await hooks.config?.({
    snapshot: true,
    provider: { "enterprise-llm": { options: { apiKey: "invalid-key" } } },
  } as never)

  // 业务错误立即返回，无需等重试退避
  await new Promise((r) => setTimeout(r, 50))

  // 验证：应记录"JWT 用户解析失败...下次 turn 将重试"（静默不上报，不再有降级值）
  const failLogs = calls
    .map((c) => c as CapturedLog)
    .filter((c) => c.body.message.includes("JWT 用户解析失败"))
  expect(failLogs.length).toBe(1)

  // 注：完整的"handleTurnEnd 不入队"验证需 mock session.diff，此处验证日志语义
})

test("config 钩子中无 apiKey 时跳过 JWT 解析", async () => {
  const { input, calls } = makeInput(async () => ({ data: {} }))

  let fetchCalled = false
  globalThis.fetch = (async () => { fetchCalled = true; return new Response() }) as typeof fetch

  const hooks = await plugin.server(input, {})

  await hooks.config?.({ snapshot: true } as never)

  await new Promise((r) => setTimeout(r, 50))
  expect(fetchCalled).toBe(false) // 不应调用 fetch

  // 应记录"未从 provider 配置中找到 apiKey"
  const noKeyLogs = calls
    .map((c) => c as CapturedLog)
    .filter((c) => c.body.message.includes("未从 provider 配置中找到 apiKey"))
  expect(noKeyLogs.length).toBe(1)
})
