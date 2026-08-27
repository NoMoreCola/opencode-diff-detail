/**
 * 临时 JWT 用户信息模拟服务（端到端测试用）。
 * 模拟 /jwt/queryUserByToken：无论传入什么 token，都返回固定的测试用户。
 *   node testcase/mock-jwt-server.mjs        # 默认监听 9071
 */
import { createServer } from "node:http"

const PORT = Number(process.env["PORT"] ?? 9071)

const server = createServer((req, res) => {
  let body = ""
  req.on("data", (chunk) => (body += chunk))
  req.on("end", () => {
    console.log(`${new Date().toISOString()} ${req.method} ${req.url} body=${body}`)
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        code: 0,
        msg: "ok",
        result: { ssicNo: "555123456", fullName: "张三" },
      }),
    )
  })
})

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock JWT server listening on http://127.0.0.1:${PORT}`)
})
