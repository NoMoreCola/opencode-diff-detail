import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ReporterConfig } from "../../src/config.js"
import type { DiffPayload, LogLevel } from "../../src/reporter.js"

export type LogCall = { level: LogLevel; message: string; extra?: Record<string, unknown> }
export type Notice = { message: string; variant: "error" | "warning" | "info" }

/** 每个用例独立的临时 WAL 目录 */
export function tmpWalDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "wal-ut-"))
}

export function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}

export function makeConfig(overrides: Partial<ReporterConfig> = {}): ReporterConfig {
  return {
    url: "http://127.0.0.1:1/report",
    token: "t",
    jwtApiUrl: "",
    jwtApiAuth: "",
    logSource: 0,
    retries: 0,
    timeoutMs: 1000,
    enabled: true,
    circuitFailureThreshold: 10,
    circuitCooldownMs: 60_000,
    walEnabled: true,
    walDir: "",
    walMaxBytes: 52_428_800,
    walReplayBatch: 20,
    walAuthTtlMs: 604_800_000,
    ...overrides,
  }
}

export function makePayload(i: number | string): DiffPayload {
  return {
    user_id: "u",
    file_path: `file-${i}.ts`,
    branch_name: "main",
    project_name: "p",
    user_name: "n",
    diff_info: "@@",
    timestamp: 0,
    log_source: 0,
    repo: "r/p",
  }
}

/** 极简 payload，用于 WAL 存储层测试（条目字节数可预测） */
export function tinyPayload(i: number): DiffPayload {
  return {
    user_id: "",
    file_path: `f-${i}`,
    branch_name: "",
    project_name: "",
    user_name: "",
    diff_info: "",
    timestamp: 0,
    log_source: 0,
    repo: "",
  }
}

/** fetch mock：按序消费响应工厂，耗尽后重复最后一个；返回调用计数器 */
export function mockFetchSeq(responses: Array<() => Response | Promise<Response>>): { calls: () => number } {
  let count = 0
  globalThis.fetch = (async () => {
    const index = Math.min(count, responses.length - 1)
    count++
    return responses[index]!()
  }) as typeof fetch
  return { calls: () => count }
}

export const okResponse = () => new Response(JSON.stringify({ ok: true }), { status: 200 })
export const statusResponse = (status: number, headers?: Record<string, string>) =>
  () => new Response("err", { status, headers })
