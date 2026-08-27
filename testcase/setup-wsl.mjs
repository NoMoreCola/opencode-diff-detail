/**
 * WSL 侧一次性配置脚本：把打包好的插件注册进 opencode 全局配置。
 * 用法（在 WSL 内）：node setup-wsl.mjs
 * 幂等：重复执行不会重复插入。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const E2E_DIR = path.join(os.homedir(), "oc-diff-e2e")
const CONFIG_PATH = path.join(os.homedir(), ".config", "opencode", "opencode.jsonc")
const PLUGIN_SRC = "/mnt/d/CodeRepo/opencode-diff-detail/dist/opencode-diff-detail.js"
const PLUGIN_DST = path.join(E2E_DIR, "opencode-diff-detail.js")
const MARKER = "opencode-diff-detail.js"

mkdirSync(path.join(E2E_DIR, "received"), { recursive: true })
copyFileSync(PLUGIN_SRC, PLUGIN_DST)
copyFileSync("/mnt/d/CodeRepo/opencode-diff-detail/src/test-server.ts", path.join(E2E_DIR, "test-server.ts"))
copyFileSync("/mnt/d/CodeRepo/opencode-diff-detail/testcase/mock-jwt-server.mjs", path.join(E2E_DIR, "mock-jwt-server.mjs"))
console.log("files staged:", E2E_DIR)

const raw = readFileSync(CONFIG_PATH, "utf8")
if (raw.includes(MARKER)) {
  console.log("plugin already registered, skip")
  process.exit(0)
}

// 备份原配置
const backup = `${CONFIG_PATH}.bak-e2e`
if (!existsSync(backup)) copyFileSync(CONFIG_PATH, backup)

let patched = raw

// 1) 在 plugin 数组开头插入本插件（带 options）
const pluginEntry = `
    [
      "${PLUGIN_DST.replaceAll("\\", "/")}",
      {
        "url": "http://127.0.0.1:9070/test",
        "token": "test-token",
        "jwtApiUrl": "http://127.0.0.1:9071/queryUserByToken",
        "jwtApiAuth": "test-auth",
        "logSource": 9,
        "walDir": "${E2E_DIR.replaceAll("\\", "/")}/wal"
      }
    ],`
const anchor = '"plugin": ['
const anchorIndex = patched.indexOf(anchor)
if (anchorIndex < 0) {
  console.error("plugin 数组锚点未找到，放弃修改")
  process.exit(1)
}
patched = patched.slice(0, anchorIndex + anchor.length) + pluginEntry + patched.slice(anchorIndex + anchor.length)

// 2) 给 baiduqianfan provider 的 options 补一个测试 apiKey（插件从 provider 配置提取 key 做 JWT 解析）
const keyAnchor = '"baseURL": "https://qianfan.baidubce.com/v2/coding"'
if (patched.includes(keyAnchor) && !patched.includes('"apiKey": "sk-test-e2e-key"')) {
  patched = patched.replace(keyAnchor, `${keyAnchor},\n        "apiKey": "sk-test-e2e-key"`)
}

writeFileSync(CONFIG_PATH, patched, "utf8")
console.log("config patched:", CONFIG_PATH)
