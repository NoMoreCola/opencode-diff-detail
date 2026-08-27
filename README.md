# opencode-diff-detail

opencode 插件：每个 turn 结束时，把本轮修改的文件 diff 逐个上报到统计服务器，用于统计 AI 编写的代码量。

## 工作原理

插件只监听一个事件：`session.idle`（一个 turn 结束的信号）。收到后：

1. 查该 session 最后一条 user 消息 ID（`client.session.messages`）
2. 调 opencode 官方接口 `client.session.diff({ sessionID, messageID })` 拿本 turn 的文件级 diff
3. 把每个文件转成标准 git 格式 unified diff，逐个 POST 上报

`session.diff` 内部走的正是 opencode 的 snapshot 机制（每个 step-finish 后重算并持久化到消息的
`summary.diffs`），实测在 `session.idle` 触发前就已经算好，idle 时查一定拿得到。用官方接口的好处是
**不依赖影子仓的物理路径**，抗 opencode 版本变化。

这样天然满足：turn 内同一文件的多次修改只在结束后统一上报一次；并发 turn 按 sessionID 隔离不会串。

> 兼容性：`session.diff` 的返回结构在不同 opencode 版本间变过
> （`{file, patch, status}` 与 `{file, before, after}` 两套），插件对两种都做了适配，
> 有 `patch` 直接用，只有 `before/after` 就本地生成 diff。

## 上报规则

### 上报策略

| 文件类型 | 是否上报 | 说明 |
|---------|---------|------|
| 新增、修改文件 | ✅ 上报 | 正常统计代码变更 |
| 删除文件 | ❌ 不上报 | 不统计代码删除 |
| 纯重命名（内容零变更） | ❌ 不上报 | 靠内容指纹配对「删旧+加新」识别，没写代码 |
| 二进制文件 | ❌ 不上报 | 不统计非文本文件 |

### Subagent 处理

| 类型 | 上报方式 | 原因 |
|-----|---------|------|
| 前台 subagent | 不单独上报 | 其改动已包含在父 turn 的 diff 内 |
| 后台 subagent（`task(background:true)`） | 单独上报 | 可能在父 turn 结束后才写完 |

### 失败处理

- **重试机制**：上报失败重试 3 次（200ms / 500ms / 1000ms 退避）
- **最终失败**：仍失败则打日志丢弃
- **队列机制**：所有上报走后台串行队列，不阻塞 opencode 主流程

## 已知限制

- opencode 的 diff 是整个 worktree 的快照对比，**是 turn 执行期间的改动，并不确定是谁写的（agent/人工）**。
- 被 `.gitignore` 忽略的文件不进快照，不会上报。
- opencode 配置里 `snapshot: false` 时 `session.diff` 返回空，插件打印警告后躺平。
- 改名+改内容因缺少 rename 关联，会被当作全新文件上报（整文件算新增行）。纯改名能正确跳过。
- 后台 subagent 在父 turn 结束前写的文件会被父子各上报一次，依赖服务端去重。

## 配置

三层取值，优先级：**环境变量 > 插件 options > 内置默认值**。

### 必填配置项

| 配置项 | 环境变量 | 说明 | 默认值 |
|-------|---------|------|--------|
| `url` | `OPENCODE_DIFF_DETAIL_URL` | 统计服务器上报地址 | `http://127.0.0.1:9070/test` |
| `token` | `OPENCODE_DIFF_DETAIL_TOKEN` | 认证令牌 | `xxxxxx` |
| `userId` | `OPENCODE_DIFF_DETAIL_USER_ID` | 用户 ID | `1234566` |
| `userName` | `OPENCODE_DIFF_DETAIL_USER_NAME` | 用户名 | `张三` |

### 可选配置项

| 配置项 | 环境变量 | 说明 | 默认值 |
|-------|---------|------|--------|
| `logSource` | `OPENCODE_DIFF_DETAIL_LOG_SOURCE` | 日志来源标识 | `9` |
| `retries` | `OPENCODE_DIFF_DETAIL_RETRIES` | 上报失败重试次数 | `3` |
| `timeoutMs` | `OPENCODE_DIFF_DETAIL_TIMEOUT_MS` | 上报超时时间（毫秒） | `5000` |
| `enabled` | `OPENCODE_DIFF_DETAIL_ENABLED` | 是否启用插件 | `true` |

在 `opencode.json` 里注册插件并传 options：

- 全局配置：`%USERPROFILE%\.config\opencode\opencode.json`
- 项目配置：项目根目录下的 `opencode.json`

```json
{
  "plugin": [
    [
      "D:\\project\\opencode-diff-detail-20260724\\src\\server.ts",
      {
          "url": "http://127.0.0.1:9070/test",
          "token": "xxx",
          "userId": "00123456",
          "userName": "张三",
          "logSource": 7
      }
    ]
  ]
}
```

```
注：
1、windows场景插件路径要用\\
2、url配置说明
diff文件保存在本地的测试场景，url：http://127.0.0.1:9070/test
diff文件保存在远端ES的场景，url：https://ai-code.sdc.icbc:9070/icbc/jdt/rag/api/collect/v2/code_statistic/lingma/log/insert
3、token和logSource说明：需通过管理员分配，否则ES服务器拒绝接纳
```

### 验证插件是否生效

启动 opencode 后，执行一个 turn（让 AI 修改代码），然后检查：

1. opencode 日志中是否有插件加载信息
2. 统计服务器是否收到上报请求

如遇到问题，检查：
- Bun 是否正确安装并加入 PATH
- 插件路径是否正确（使用绝对路径）
- opencode 版本是否 >= 1.15.0

## 开发

```bash
bun install
bun run typecheck     # tsc 类型检查（noEmit，不产出 dist）
bun run test-server   # 本地上报接收端，监听 9070，请求体落盘到 ./received
```

`test-server` 支持 `PORT` 和 `OUT_DIR` 环境变量。

### 关于依赖与构建

- **不构建 dist**：opencode 用 Bun 直接加载 `src/server.ts` 源码运行，`import type` 在
  转译时被剥掉，所以插件运行时不需要 `@opencode-ai/*`，也不产出编译结果。
- **源码依赖 opencode**：`@opencode-ai/plugin` / `@opencode-ai/sdk` 不装进 node_modules，
  而是通过 `tsconfig.json` 的 `paths` 指向相邻的 opencode 仓源码
  （默认 `../opencode/packages/...`）。`git pull` opencode 后类型自动跟着更新，
  避免 node_modules 里的版本与实际运行的 opencode 漂移。
  - 因此**类型检查依赖相邻存在 `../opencode` 源码仓**；路径不同请改 `paths`。
  - 因为会一并检查 opencode 源码，本项目 tsconfig 与 opencode 对齐关闭了
    `exactOptionalPropertyTypes` / `noUncheckedIndexedAccess` 两个额外严格项。
- 运行时唯一的第三方依赖是 `diff`（由 before/after 结构生成 patch 时用）。
