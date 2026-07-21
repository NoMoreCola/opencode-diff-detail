/**
 * bun test src/server.test.ts
 *
 * 重点验证日志改造：插件与 Reporter 都通过注入的 logger（最终走 client.app.log），
 * 不再使用 console.*。
 */
import { test, expect, afterEach } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import plugin from "./server.js"
import { Reporter, type LogLevel } from "./reporter.js"
import type { ReporterConfig } from "./config.js"

type LogCall = { level: LogLevel; message: string; extra?: Record<string, unknown> }

/** 造一个假的 PluginInput，只填 server() 会用到的字段；client.app.log 记录调用。 */
function makeInput(appLog: (opts: unknown) => Promise<unknown>) {
  const calls: unknown[] = []
  const input = {
    directory: "/proj",
    worktree: "/proj",
    client: {
      app: {
        log: (opts: unknown) => {
          calls.push(opts)
          return appLog(opts)
        },
      },
      session: {},
    },
  } as unknown as PluginInput
  return { input, calls }
}

test("snapshot 关闭时，config 钩子通过 client.app.log 落日志（不是 console）", async () => {
  const { input, calls } = makeInput(async () => ({ data: {} }))
  const hooks = await plugin.server(input, {})

  await hooks.config?.({ snapshot: false } as never)

  expect(calls.length).toBe(1)
  const opts = calls[0] as { body: LogCall & { service: string }; query: { directory: string } }
  expect(opts.body.service).toBe("diff-detail")
  expect(opts.body.level).toBe("warn")
  expect(opts.body.message).toContain("snapshot")
  expect(opts.query.directory).toBe("/proj")
})

test("snapshot 开启时，config 钩子不打日志", async () => {
  const { input, calls } = makeInput(async () => ({ data: {} }))
  const hooks = await plugin.server(input, {})

  await hooks.config?.({ snapshot: true } as never)

  expect(calls.length).toBe(0)
})

test("client.app.log 抛错时被吞掉，不影响调用方", async () => {
  const { input } = makeInput(async () => {
    throw new Error("log endpoint down")
  })
  const hooks = await plugin.server(input, {})

  // 不应抛出
  await hooks.config?.({ snapshot: false } as never)
  // 让 fire-and-forget 的 .catch 有机会跑，确认没有 unhandled rejection
  await new Promise((r) => setTimeout(r, 10))
  expect(true).toBe(true)
})

// ---- Reporter 用注入的 logger，且失败路径不再用 console ----

const baseConfig: ReporterConfig = {
  url: "http://127.0.0.1:1/none",
  token: "t",
  userId: "u",
  userName: "n",
  logSource: 0,
  retries: 0,
  timeoutMs: 500,
  enabled: true,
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
}

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

test("上报关闭时，Reporter 用注入的 logger 记 info", async () => {
  const logs: LogCall[] = []
  const reporter = new Reporter({ ...baseConfig, enabled: false }, (level, message, extra) =>
    logs.push({ level, message, extra }),
  )

  await reporter.enqueue([payload])

  expect(logs).toEqual([{ level: "info", message: "上报已关闭，跳过", extra: { files: 1 } }])
})

test("重试耗尽时，Reporter 用注入的 logger 记 warn+error", async () => {
  globalThis.fetch = (async () => new Response("boom", { status: 500 })) as typeof fetch
  const logs: LogCall[] = []
  const reporter = new Reporter(baseConfig, (level, message, extra) => logs.push({ level, message, extra }))

  await reporter.enqueue([payload])
  await reporter.drain()

  const levels = logs.map((l) => l.level)
  expect(levels).toEqual(["warn", "error"])
  expect(logs[1]?.message).toContain("丢弃")
})
