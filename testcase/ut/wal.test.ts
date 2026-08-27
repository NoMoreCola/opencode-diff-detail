import { test, expect } from "bun:test"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { WalStore, type WalEntry, type WalKind } from "../../src/wal.js"
import { cleanup, makePayload, tinyPayload, tmpWalDir, type LogCall } from "./helpers.js"

const noopLog = () => {}

function makeStore(dir: string, overrides: Partial<{ maxBytes: number; authTtlMs: number; enabled: boolean }> = {}) {
  const logs: LogCall[] = []
  const store = new WalStore(
    { dir, maxBytes: 52_428_800, authTtlMs: 604_800_000, enabled: true, ...overrides },
    (level, message, extra) => logs.push({ level, message, extra }),
  )
  return { store, logs }
}

function readEntries(dir: string): WalEntry[] {
  const file = path.join(dir, "wal.ndjson")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as WalEntry)
}

/** 直接向缓存文件写入指定时间戳的条目（模拟历史遗留数据） */
function seedEntry(dir: string, kind: WalKind, ts: number, index: number): void {
  mkdirSync(dir, { recursive: true })
  const entry: WalEntry = { v: 1, kind, ts, payload: makePayload(index) }
  appendFileSync(path.join(dir, "wal.ndjson"), JSON.stringify(entry) + "\n")
}

const DAY = 86_400_000

test("append 累计待补传计数与字节数", () => {
  const dir = tmpWalDir()
  try {
    const { store } = makeStore(dir)
    expect(store.append("retryable", makePayload(1))).toBe(true)
    expect(store.append("auth", makePayload(2))).toBe(true)
    expect(store.pendingCount).toBe(2)
    expect(store.pendingBytes).toBeGreaterThan(0)
    expect(readEntries(dir).length).toBe(2)
  } finally {
    cleanup(dir)
  }
})

test("单条超过容量上限 1/10 时拒绝写入", () => {
  const dir = tmpWalDir()
  try {
    const { store } = makeStore(dir, { maxBytes: 1_000 })
    const big = { ...makePayload(1), diff_info: "x".repeat(500) }
    expect(store.append("retryable", big)).toBe(false)
    expect(store.pendingCount).toBe(0)
  } finally {
    cleanup(dir)
  }
})

test("容量轮转：最旧数据进备份，计数重置", () => {
  const dir = tmpWalDir()
  try {
    // 每条约 205 字节；maxBytes=4096 时单条上限 409 > 205 可写入，写满约 20 条触发轮转
    const { store } = makeStore(dir, { maxBytes: 4096 })
    for (let i = 0; i < 30; i++) store.append("retryable", tinyPayload(i))
    expect(existsSync(path.join(dir, "wal.ndjson.1"))).toBe(true)
    // 轮转后只保留轮转之后写入的条目
    expect(store.pendingCount).toBeLessThan(30)
    expect(store.pendingCount).toBeGreaterThan(0)
  } finally {
    cleanup(dir)
  }
})

test("replay：全部成功时推进 offset 并清空待补传", async () => {
  const dir = tmpWalDir()
  try {
    const { store } = makeStore(dir)
    for (let i = 0; i < 3; i++) store.append("retryable", makePayload(i))
    const result = await store.replay(20, async () => "ok")
    expect(result).toEqual({ sent: 3, expired: 0, skipped: 0, stopped: false })
    expect(store.pendingCount).toBe(0)
  } finally {
    cleanup(dir)
  }
})

test("replay：发送失败立即中止，offset 停在失败条之前", async () => {
  const dir = tmpWalDir()
  try {
    const { store } = makeStore(dir)
    for (let i = 0; i < 3; i++) store.append("retryable", makePayload(i))
    const seen: string[] = []
    const first = await store.replay(20, async (p) => {
      seen.push(p.file_path)
      return seen.length === 2 ? "fail" : "ok"
    })
    expect(first.stopped).toBe(true)
    expect(first.sent).toBe(1)
    expect(store.pendingCount).toBe(2)
    // 再次补传从失败条继续
    const second = await store.replay(20, async () => "ok")
    expect(second.sent).toBe(2)
    expect(store.pendingCount).toBe(0)
  } finally {
    cleanup(dir)
  }
})

test("replay：fatal（毒数据）跳过并继续", async () => {
  const dir = tmpWalDir()
  try {
    const { store } = makeStore(dir)
    for (let i = 0; i < 3; i++) store.append("retryable", makePayload(i))
    let call = 0
    const result = await store.replay(20, async () => (++call === 2 ? "fatal" : "ok"))
    expect(result).toEqual({ sent: 2, expired: 0, skipped: 1, stopped: false })
    expect(store.pendingCount).toBe(0)
  } finally {
    cleanup(dir)
  }
})

test("replay：损坏行跳过不中断", async () => {
  const dir = tmpWalDir()
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(path.join(dir, "wal.ndjson"), '{"broken":\n')
    const { store } = makeStore(dir)
    store.append("retryable", makePayload(1))
    const result = await store.replay(20, async () => "ok")
    expect(result.skipped).toBe(1)
    expect(result.sent).toBe(1)
    expect(store.pendingCount).toBe(0)
  } finally {
    cleanup(dir)
  }
})

test("TTL：过期的 auth 条目不发送、计入 expired", async () => {
  const dir = tmpWalDir()
  try {
    seedEntry(dir, "auth", Date.now() - 8 * DAY, 1)
    const { store } = makeStore(dir)
    expect(store.pendingCount).toBe(1)
    let sendCalled = 0
    const result = await store.replay(20, async () => {
      sendCalled++
      return "ok"
    })
    expect(result.expired).toBe(1)
    expect(sendCalled).toBe(0)
    expect(store.pendingCount).toBe(0)
  } finally {
    cleanup(dir)
  }
})

test("TTL：未过期的 auth 条目正常发送", async () => {
  const dir = tmpWalDir()
  try {
    seedEntry(dir, "auth", Date.now(), 1)
    const { store } = makeStore(dir)
    const result = await store.replay(20, async () => "ok")
    expect(result.sent).toBe(1)
    expect(result.expired).toBe(0)
  } finally {
    cleanup(dir)
  }
})

test("TTL：retryable 条目不受 TTL 影响", async () => {
  const dir = tmpWalDir()
  try {
    seedEntry(dir, "retryable", Date.now() - 30 * DAY, 1)
    const { store } = makeStore(dir)
    const result = await store.replay(20, async () => "ok")
    expect(result.sent).toBe(1)
    expect(result.expired).toBe(0)
  } finally {
    cleanup(dir)
  }
})

test("旧格式行（无 v 字段的裸 payload）按 retryable 兼容解析", async () => {
  const dir = tmpWalDir()
  try {
    mkdirSync(dir, { recursive: true })
    const legacy = { ...makePayload(9), user_id: "legacy" }
    appendFileSync(path.join(dir, "wal.ndjson"), JSON.stringify(legacy) + "\n")
    const { store } = makeStore(dir)
    const seen: string[] = []
    const result = await store.replay(20, async (p) => {
      seen.push(p.user_id)
      return "ok"
    })
    expect(result.sent).toBe(1)
    expect(seen).toEqual(["legacy"])
  } finally {
    cleanup(dir)
  }
})

test("compact：丢弃已消费字节，保留未消费条目", async () => {
  const dir = tmpWalDir()
  try {
    const { store } = makeStore(dir)
    for (let i = 0; i < 3; i++) store.append("retryable", makePayload(i))
    let call = 0
    await store.replay(20, async () => (++call === 1 ? "ok" : "fail"))
    store.compact()
    expect(store.pendingCount).toBe(2)
    expect(readEntries(dir).length).toBe(2)
  } finally {
    cleanup(dir)
  }
})

test("目录不可用时降级：append 返回 false 且不抛异常", () => {
  const dir = tmpWalDir()
  try {
    // 把一个已存在的文件当目录用，mkdirSync 必然失败
    const fileAsDir = path.join(dir, "blocker")
    mkdirSync(dir, { recursive: true })
    writeFileSync(fileAsDir, "x")
    const { store, logs } = makeStore(fileAsDir)
    expect(store.isAvailable).toBe(false)
    expect(store.append("retryable", makePayload(1))).toBe(false)
    expect(logs.some((l) => l.level === "warn" && l.message.includes("不可用"))).toBe(true)
  } finally {
    cleanup(dir)
  }
})
