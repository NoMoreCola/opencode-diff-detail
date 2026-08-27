import { test, expect, afterEach } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Reporter } from "../../src/reporter.js"
import type { WalEntry } from "../../src/wal.js"
import {
  cleanup,
  makeConfig,
  makePayload,
  mockFetchSeq,
  okResponse,
  statusResponse,
  tmpWalDir,
  type LogCall,
  type Notice,
} from "./helpers.js"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function makeReporter(overrides: Parameters<typeof makeConfig>[0] = {}) {
  const dir = tmpWalDir()
  const logs: LogCall[] = []
  const notices: Notice[] = []
  const reporter = new Reporter(
    makeConfig({ walDir: dir, ...overrides }),
    (level, message, extra) => logs.push({ level, message, extra }),
    (message, variant) => notices.push({ message, variant }),
  )
  return { reporter, dir, logs, notices }
}

function walEntries(dir: string): WalEntry[] {
  const file = path.join(dir, "wal.ndjson")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as WalEntry)
}

test("补强3：4xx（400）不重试，作为毒数据永久丢弃（不进 WAL）", async () => {
  const { reporter, dir } = makeReporter({ retries: 2 })
  const { calls } = mockFetchSeq([statusResponse(400)])

  await reporter.enqueue([makePayload(1)])
  await reporter.drain()

  expect(calls()).toBe(1) // 不重试
  expect(walEntries(dir).length).toBe(0) // 不进缓存
  expect(reporter.status().totalLostFiles).toBe(1) // 计入永久丢失
})

test("补强3：401 认证失败不重试，进 WAL 且 kind=auth", async () => {
  const { reporter, dir } = makeReporter({ retries: 2 })
  const { calls } = mockFetchSeq([statusResponse(401)])

  await reporter.enqueue([makePayload(1)])
  await reporter.drain()

  expect(calls()).toBe(1)
  const entries = walEntries(dir)
  expect(entries.length).toBe(1)
  expect(entries[0]!.kind).toBe("auth")
})

test("补强3：5xx 走重试，fetch 次数 = retries+1，最终进 WAL 且 kind=retryable", async () => {
  const { reporter, dir } = makeReporter({ retries: 2, timeoutMs: 50 })
  const { calls } = mockFetchSeq([statusResponse(500)])

  await reporter.enqueue([makePayload(1)])
  await reporter.drain()

  expect(calls()).toBe(3) // retries(2)+1
  const entries = walEntries(dir)
  expect(entries.length).toBe(1)
  expect(entries[0]!.kind).toBe("retryable")
})

test("补强5：429 不计入失败，等待后重试成功，不触发熔断", async () => {
  const { reporter, dir } = makeReporter({ retries: 0 })
  const { calls } = mockFetchSeq([statusResponse(429, { "retry-after": "0" }), okResponse])

  await reporter.enqueue([makePayload(1)])
  await reporter.drain()

  expect(calls()).toBe(2) // 429 后重试成功
  expect(reporter.status().consecutiveFailures).toBe(0)
  expect(reporter.status().circuitOpen).toBe(false)
  expect(walEntries(dir).length).toBe(0)
})

test("补强5：持续 429 超过等待上限后按失败收尾进 WAL", async () => {
  const { reporter, dir } = makeReporter({ retries: 0 })
  const { calls } = mockFetchSeq([statusResponse(429, { "retry-after": "0" })])

  await reporter.enqueue([makePayload(1)])
  await reporter.drain()

  expect(calls()).toBe(4) // 首次 + MAX_BACKPRESSURE_WAITS(3) 次等待
  expect(walEntries(dir).length).toBe(1)
})

test("补强2/1：达到熔断阈值后，后续文件直接进缓存不再请求", async () => {
  const { reporter, dir, logs } = makeReporter({ retries: 0, circuitFailureThreshold: 2, circuitCooldownMs: 60_000 })
  const { calls } = mockFetchSeq([statusResponse(500)])

  await reporter.enqueue([makePayload(1), makePayload(2), makePayload(3)])
  await reporter.drain()

  expect(reporter.status().circuitOpen).toBe(true)
  expect(calls()).toBe(2) // 前两个走请求触发熔断，第三个被熔断跳过
  expect(walEntries(dir).length).toBe(3) // 三个都进了缓存
  expect(logs.some((l) => l.message.includes("失败保护"))).toBe(true)
})

test("补强1：启动后首次成功触发补传，清空历史缓存", async () => {
  const { reporter, dir } = makeReporter({ retries: 0 })
  // 先制造一条失败记录进缓存
  mockFetchSeq([statusResponse(500)])
  await reporter.enqueue([makePayload(1)])
  await reporter.drain()
  expect(walEntries(dir).length).toBe(1)

  // 服务恢复：新请求成功，触发启动补传，把缓存里那条也发出去
  mockFetchSeq([okResponse])
  await reporter.enqueue([makePayload(2)])
  await reporter.drain()

  expect(walEntries(dir).length).toBe(0) // 缓存已补传清空
  expect(reporter.status().walPendingCount).toBe(0)
})

test("补强1：补传遇到非认证 4xx 毒数据时跳过该条并继续", async () => {
  const { reporter, dir } = makeReporter({ retries: 0 })
  mockFetchSeq([statusResponse(500)])
  await reporter.enqueue([makePayload(1)])
  await reporter.drain()
  expect(walEntries(dir).length).toBe(1)

  // 恢复后补传，但该缓存条目被服务端判为 400（毒数据）→ 跳过丢弃
  mockFetchSeq([okResponse, statusResponse(400)])
  await reporter.enqueue([makePayload(2)])
  await reporter.drain()

  expect(walEntries(dir).length).toBe(0)
  expect(reporter.status().totalLostFiles).toBe(1) // 补传跳过的计入丢失
})

test("补强6：失败通知 variant=error，熔断通知 variant=error，缓存通知 variant=warning", async () => {
  const { reporter, notices } = makeReporter({ retries: 0, circuitFailureThreshold: 1, circuitCooldownMs: 60_000 })
  mockFetchSeq([statusResponse(500)])

  // 同一 turn：第 1 个触发熔断+失败通知，第 2 个被熔断跳过触发缓存通知
  await reporter.enqueue([makePayload(1), makePayload(2)])
  await reporter.drain()

  const variants = notices.map((n) => n.variant)
  expect(variants).toContain("error") // 失败/熔断通知
  expect(variants).toContain("warning") // 熔断期缓存通知
})

test("补强6：恢复并完成补传后发 info 通知", async () => {
  const { reporter, notices } = makeReporter({ retries: 0 })
  mockFetchSeq([statusResponse(500)])
  await reporter.enqueue([makePayload(1)])
  await reporter.drain()

  mockFetchSeq([okResponse])
  await reporter.enqueue([makePayload(2)])
  await reporter.drain()

  expect(notices.some((n) => n.variant === "info" && n.message.includes("恢复"))).toBe(true)
})

test("status() 快照字段完整", () => {
  const { reporter } = makeReporter()
  const status = reporter.status()
  expect(status.circuitOpen).toBe(false)
  expect(status.consecutiveFailures).toBe(0)
  expect(status.pausedUntil).toBe(0)
  expect(status.walAvailable).toBe(true)
  expect(status.walPendingCount).toBe(0)
  expect(status.walPendingBytes).toBe(0)
  expect(status.totalDroppedFiles).toBe(0)
  expect(status.totalLostFiles).toBe(0)
})
