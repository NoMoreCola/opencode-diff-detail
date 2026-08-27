/**
 * 模拟 JWT API + ES 上报接收端，用于端到端验证。
 *
 * 用法：
 *   bun src/mock-servers.ts
 *
 * 环境变量：
 *   PORT=9080               # JWT API 模拟服务端口
 *   ES_PORT=9070            # ES 上报接收端端口
 *   OUT_DIR=./received      # ES 上报落盘目录
 *
 * 验证步骤：
 *   1. 启动本脚本
 *   2. 设置环境变量指向模拟服务：
 *      export OPENCODE_USER_ID_ENDPOINT=http://127.0.0.1:9080/icbc/jdt/jwt/queryUserByToken
 *      export OPENCODE_DIFF_DETAIL_URL=http://127.0.0.1:9070/test
 *   3. 运行验证脚本：bun src/verify-jwt.ts
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"

// ===== JWT API 模拟服务 =====

const JWT_PORT = Number(process.env["PORT"] ?? 9080)

/** 模拟的 token → 用户信息映射 */
const TOKEN_DB: Record<string, { ssicNo: string; fullName: string }> = {
  "sk-test-valid-key": { ssicNo: "555123456", fullName: "张三" },
  "sk-test-another": { ssicNo: "777987654", fullName: "李四" },
}

function handleJwtApi(request: IncomingMessage, response: ServerResponse): void {
  if (request.method !== "POST") {
    response.writeHead(405, { "content-type": "application/json" })
    response.end(JSON.stringify({ code: -1, msg: "Method Not Allowed", result: null }))
    return
  }

  const chunks: Buffer[] = []
  request.on("data", (chunk: Buffer) => chunks.push(chunk))
  request.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8")
    let parsed: { token?: string }
    try {
      parsed = JSON.parse(body)
    } catch {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ code: -1, msg: "Invalid JSON", result: null }))
      return
    }

    const token = parsed.token
    if (!token) {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ code: 400, msg: "token 参数缺失", result: null }))
      return
    }

    const user = TOKEN_DB[token]
    if (!user) {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ code: 500, msg: "令牌不存在或已过期", result: null }))
      return
    }

    console.log(`[JWT API] 查询成功: token=${token.slice(0, 10)}... → ssicNo=${user.ssicNo}, fullName=${user.fullName}`)
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({
      code: 0,
      msg: "ok",
      result: {
        ssicNo: user.ssicNo,
        fullName: user.fullName,
        adminDepName: "杭州技术部",
        adminGroupName: "杭州",
      },
    }))
  })
}

const jwtServer = createServer(handleJwtApi)
jwtServer.listen(JWT_PORT, "127.0.0.1", () => {
  console.log(`[JWT API] 模拟服务已启动: http://127.0.0.1:${JWT_PORT}`)
  console.log(`[JWT API] 可用 token:`)
  for (const [token, user] of Object.entries(TOKEN_DB)) {
    console.log(`  ${token} → ssicNo=${user.ssicNo}, fullName=${user.fullName}`)
  }
})

// ===== ES 上报接收端（复用 test-server.ts 逻辑）=====

const ES_PORT = Number(process.env["ES_PORT"] ?? 9070)
const OUT_DIR = path.resolve(process.env["OUT_DIR"] ?? "received")
let sequence = 0

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    request.on("error", reject)
  })
}

function safeName(filePath: unknown): string {
  if (typeof filePath !== "string") return "unknown"
  return path.basename(filePath).replace(/[^\w.-]/g, "_")
}

async function handleEs(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readBody(request)
  sequence++
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")

  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    parsed = undefined
  }

  const payload = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {}
  const name = `${stamp}-${String(sequence).padStart(4, "0")}-${safeName(payload["file_path"])}.json`
  const target = path.join(OUT_DIR, name)

  await writeFile(target, parsed === undefined ? body : JSON.stringify(parsed, null, 2), "utf8")

  const userId = payload["user_id"]
  const userName = payload["user_name"]
  const diffInfo = payload["diff_info"]
  const diffLines = typeof diffInfo === "string" ? diffInfo.split("\n").length : 0
  console.log(
    [
      `[ES] #${sequence}`,
      `user_id=${String(userId ?? "-")}`,
      `user_name=${String(userName ?? "-")}`,
      `file=${String(payload["file_path"] ?? "-")}`,
      `diff=${diffLines}行`,
      `-> ${target}`,
    ].join(" "),
  )

  response.writeHead(200, { "content-type": "application/json" })
  response.end(JSON.stringify({ ok: true, saved: name }))
}

const esServer = createServer((request, response) => {
  handleEs(request, response).catch((error: unknown) => {
    console.error("[ES] 处理请求失败:", error)
    response.writeHead(500, { "content-type": "application/json" })
    response.end(JSON.stringify({ ok: false }))
  })
})

await mkdir(OUT_DIR, { recursive: true })
esServer.listen(ES_PORT, "127.0.0.1", () => {
  console.log(`[ES] 上报接收端已启动: http://127.0.0.1:${ES_PORT}  落盘目录: ${OUT_DIR}`)
})

console.log("\n--- 验证步骤 ---")
console.log("在另一个终端运行：")
console.log(`  export OPENCODE_USER_ID_ENDPOINT=http://127.0.0.1:${JWT_PORT}/icbc/jdt/jwt/queryUserByToken`)
console.log(`  export OPENCODE_DIFF_DETAIL_URL=http://127.0.0.1:${ES_PORT}/test`)
console.log("  bun src/verify-jwt.ts\n")
