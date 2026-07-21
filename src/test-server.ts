/**
 * 最小上报接收端，只用来本地验证插件。
 *
 *   npm run test-server          # 监听 9070，落盘到 ./received
 *   PORT=9090 OUT_DIR=/tmp/x npm run test-server
 *
 * 每收到一个请求，把请求体原样存成一个 JSON 文件，并在终端打一行摘要。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"

const PORT = Number(process.env["PORT"] ?? 9070)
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

/** 用文件名里的绝对路径会炸，压成安全的短名。 */
function safeName(filePath: unknown): string {
  if (typeof filePath !== "string") return "unknown"
  return path.basename(filePath).replace(/[^\w.-]/g, "_")
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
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

  const diffInfo = payload["diff_info"]
  const diffLines = typeof diffInfo === "string" ? diffInfo.split("\n").length : 0
  console.log(
    [
      `#${sequence}`,
      `token=${request.headers["token"] ?? "-"}`,
      `file=${String(payload["file_path"] ?? "-")}`,
      `branch=${String(payload["branch_name"] ?? "-")}`,
      `project=${String(payload["project_name"] ?? "-")}`,
      `diff=${diffLines}行`,
      `-> ${target}`,
    ].join(" "),
  )

  response.writeHead(200, { "content-type": "application/json" })
  response.end(JSON.stringify({ ok: true, saved: name }))
}

const server = createServer((request, response) => {
  handle(request, response).catch((error: unknown) => {
    console.error("处理请求失败:", error)
    response.writeHead(500, { "content-type": "application/json" })
    response.end(JSON.stringify({ ok: false }))
  })
})

await mkdir(OUT_DIR, { recursive: true })
server.listen(PORT, "127.0.0.1", () => {
  console.log(`上报接收端已启动: http://127.0.0.1:${PORT}  落盘目录: ${OUT_DIR}`)
})
