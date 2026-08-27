/**
 * 端到端验证：JWT 用户解析 → ES 上报
 *
 * 前置条件：
 *   1. 启动模拟服务：bun src/mock-servers.ts
 *   2. 环境变量已设：
 *      OPENCODE_USER_ID_ENDPOINT=http://127.0.0.1:9080/icbc/jdt/jwt/queryUserByToken *
 * 运行：bun src/verify-jwt.ts
 */
import { resolveConfig } from "./config.js"
import { resolveUser } from "./jwt.js"
import type { Logger } from "./reporter.js"

const logger: Logger = (level, message, extra) => {
  const ts = new Date().toISOString().slice(11, 23)
  console.log(`[${ts}] ${level.toUpperCase()}: ${message}`, extra ? JSON.stringify(extra) : "")
}

let passed = 0
let failed = 0

function assert(condition: boolean, message: string): void {
  if (condition) {
    console.log(`  ✅ ${message}`)
    passed++
  } else {
    console.log(`  ❌ ${message}`)
    failed++
  }
}

async function main(): Promise<void> {
  console.log("=== JWT 用户解析端到端验证 ===\n")

  const config = resolveConfig()

  // --- 场景 1：有效 token → 成功解析 ---
  console.log("场景 1：有效 token → 成功解析")
  const result1 = await resolveUser("sk-test-valid-key", config.jwtApiUrl, config.jwtApiAuth, logger)
  assert(result1.resolved === true, "resolved 应为 true")
  assert(result1.userId === "555123456", `userId 应为 "555123456"，实际: "${result1.userId}"`)
  assert(result1.userName === "张三", `userName 应为 "张三"，实际: "${result1.userName}"`)
  console.log()

  // --- 场景 2：无效 token → 业务错误，立即放弃 ---
  console.log("场景 2：无效 token → 业务错误（code !== 0）")
  const result2 = await resolveUser("sk-invalid-token", config.jwtApiUrl, config.jwtApiAuth, logger)
  assert(result2.resolved === false, "resolved 应为 false")
  assert(result2.userId === "", "userId 应为空串")
  assert(result2.userName === "", "userName 应为空串")
  console.log()

  // --- 场景 3：空 token → 跳过调用 ---
  console.log("场景 3：空 token → 跳过调用")
  const result3 = await resolveUser("", config.jwtApiUrl, config.jwtApiAuth, logger)
  assert(result3.resolved === false, "resolved 应为 false")
  assert(result3.userId === "", "userId 应为空串")
  console.log()

  // --- 场景 4：ES 上报验证（用 mock fetch 模拟）---
  console.log("场景 4：ES 上报验证 — payload 中 user_id/user_name 来自 JWT")
  const esUrl = process.env["OPENCODE_DIFF_DETAIL_URL"] ?? "http://127.0.0.1:9070/test"
  const payload = {
    user_id: result1.userId,
    file_path: "/test/file.ts",
    branch_name: "main",
    project_name: "test-project",
    user_name: result1.userName,
    diff_info: "diff --git a/file.ts b/file.ts\n@@ -1,1 +1,1 @@\n-old\n+new",
    timestamp: Date.now(),
    log_source: 7,
  }

  try {
    const response = await fetch(esUrl, {
      method: "POST",
      headers: { "content-type": "application/json", token: "test-token" },
      body: JSON.stringify(payload),
    })
    assert(response.ok, `ES 上报应返回 200，实际: ${response.status}`)
    const result = await response.json() as { ok: boolean; saved: string }
    assert(result.ok === true, "ES 返回 ok:true")
    console.log(`  📄 落盘文件: ${result.saved}`)
    console.log(`  📊 payload: user_id=${payload.user_id}, user_name=${payload.user_name}, log_source=${payload.log_source}`)
  } catch (error) {
    assert(false, `ES 上报失败: ${String(error)}`)
  }
  console.log()

  // --- 汇总 ---
  console.log("=== 验证结果 ===")
  console.log(`通过: ${passed}, 失败: ${failed}`)
  if (failed > 0) {
    process.exit(1)
  }
}

await main()
