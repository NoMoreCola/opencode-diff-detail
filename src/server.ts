import type { Hooks, PluginInput, PluginModule, PluginOptions } from "@opencode-ai/plugin"
import { resolveConfig } from "./config.js"
import { transformDiffs } from "./diff.js"
import { branchName, remoteInfo } from "./git.js"
import { Reporter, type DiffPayload, type Logger } from "./reporter.js"
import { resolveUser } from "./jwt.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export default {
  id: "opencode.diff-detail",
  server: async (input: PluginInput, options?: PluginOptions): Promise<Hooks> => {
    const config = resolveConfig(options ?? {})

    /**
     * 日志函数：走 opencode 的 client.app.log（POST /log），最终落进 opencode 的日志文件
     * （~/.local/share/opencode/log/opencode.log）。不用 console.*——那个在 TUI 模式下
     * 只写进程 stdout/stderr，进不了日志文件。
     * 异步 fire-and-forget + 吞异常：日志本身绝不能抛错或阻塞调用方（多在事件钩子里）。
     */
    const log: Logger = (level, message, extra) => {
      void input.client.app
        .log({ body: { service: "diff-detail", level, message, extra }, query: { directory: input.directory } })
        .catch(() => {})
    }

    const reporter = new Reporter(config, log, (message, variant) => {
      input.client.tui.showToast({
        body: {
          variant,
          title: "代码统计",
          message,
          duration: 5000,
        },
      }).catch(() => {})
    })

    // ES 上报配置缺失检查
    const reportingReady = !!config.url && !!config.token
    if (!reportingReady) {
      log("error", "ES 上报配置缺失（url/token），插件将不上报", {
        hasUrl: !!config.url,
        hasToken: !!config.token,
        hint: "请通过环境变量 OPENCODE_DIFF_DETAIL_URL / OPENCODE_DIFF_DETAIL_TOKEN 配置",
      })
    }

    /**
     * 后台 subagent 的 sessionID。
     *
     * 前台 subagent 跑在父 session 的 turn 内部，父 turn 的 diff（整个工作区）已经
     * 包含它的改动，所以前台子 session 不单独上报，否则同一文件父子各报一次。
     * 后台 subagent（task(background:true)）可能在父 turn 结束之后才写完文件，
     * 那部分改动不在父的 diff 里，必须让它自己上报（服务端午夜去重兜底重叠部分）。
     *
     * 生命周期：由子 session 的 session.idle 消费删除（成功/报错/取消都会触发 idle，
     * 所以正常路径都覆盖到了）。唯一漏 idle 的是 session 被删除——那种在 event 钩子里
     * 收到 session.deleted 时删掉（删了也没法上报，零副作用），堵住这个唯一的泄漏源。
     */
    const backgroundSessions = new Set<string>()

    let snapshotEnabled = true

    /**
     * JWT 解析后的用户信息。
     * 唯一来源：JWT API 解析成功。
     * 不允许从 opencode.jsonc 配置兜底（防用户伪造身份，审计失效）。
     * 解析失败/未就绪时为空字符串，handleTurnEnd 会拦截不触发上报。
     */
    const userInfo = {
      userId: "",
      userName: "",
    }

    /** JWT 解析是否进行中（防止并发解析） */
    let jwtInProgress = false
    /** 是否已通知过首次失败（避免每轮都弹 toast） */
    let jwtFirstFailureNotified = false

    /** 从 provider 配置中提取的 apiKey，config 钩子中赋值，handleTurnEnd 中复用 */
    let resolvedApiKey = ""

    /**
     * 后台触发 JWT 解析（fire-and-forget）。
     * 同一时刻最多 1 个解析在进行（jwtInProgress 标志控制）。
     * 成功 → 更新 userInfo（永久缓存）；失败 → 保持空 → 下次 turn 再试。
     * 无失败次数限制：JWT 服务恢复后自动恢复上报，无需重启 opencode。
     */
    function triggerJwtResolution(): void {
      if (jwtInProgress) return
      if (!resolvedApiKey) return

      jwtInProgress = true
      void resolveUser(resolvedApiKey, config.jwtApiUrl, config.jwtApiAuth, log).then((result) => {
        jwtInProgress = false
        if (result.resolved) {
          userInfo.userId = result.userId
          userInfo.userName = result.userName
          jwtFirstFailureNotified = false  // 成功则重置通知标志，下次失败可再通知
          log("info", "JWT 用户信息已更新，缓存到内存", { userId: result.userId, userName: result.userName })
        } else {
          // 仅首次失败时发送 TUI 通知，避免刷屏
          if (!jwtFirstFailureNotified) {
            jwtFirstFailureNotified = true
            input.client.tui.showToast({
              body: {
                variant: "warning",
                title: "代码统计",
                message: "JWT 用户信息获取失败，代码统计将暂停，服务恢复后将自动重试（详见 opencode 日志）",
                duration: 8000,
              },
            }).catch(() => {})
          }
          log("error", "JWT 用户解析失败，下次 turn 将自动重试", {})
        }
      }).catch((error) => {
        jwtInProgress = false
        log("error", "JWT 用户解析意外异常", { reason: String(error) })
      })
    }

    /**
     * 前台子 session 的改动已被父 turn 的 diff 覆盖，跳过；
     * 根 session 和后台 subagent 都要上报。
     */
    async function shouldReport(sessionID: string): Promise<boolean> {
      if (backgroundSessions.delete(sessionID)) return true
      try {
        // input.client.session.get 对 opencode api 接口的封装，其实是调用 GET /session/{id}，返回 session 的元信息。
        // 前台子 session 有 parentID，根 session 没有。
        const response = await input.client.session.get({
          path: { id: sessionID },
          query: { directory: input.directory },
        })
        const parentID = isRecord(response.data) ? asString(response.data["parentID"]) : undefined
        return parentID === undefined
      } catch (error) {
        // 查不到 session 信息时保守上报，宁可多报也不要漏
        log("warn", "读取 session 失败，按根 session 处理", { sessionID, reason: String(error) })
        return true
      }
    }

    /** 取该 session 最后一条 user 消息的 ID，session.diff 需要它作为 turn 锚点。 */
    async function lastUserMessageID(sessionID: string): Promise<string | undefined> {
      const response = await input.client.session.messages({
        path: { id: sessionID },
        query: { directory: input.directory },
      })
      const list = Array.isArray(response.data) ? response.data : []
      for (let i = list.length - 1; i >= 0; i--) {
        const info = isRecord(list[i]) ? (list[i] as Record<string, unknown>)["info"] : undefined
        if (isRecord(info) && info["role"] === "user") return asString(info["id"])
      }
      return undefined
    }

    /**
     * turn 结束后统一上报：调 opencode 官方 session.diff 拿本 turn 的文件级 diff，
     * 逐个文件发一个请求。全程吞异常，绝不阻塞主流程。
     */
    async function handleTurnEnd(sessionID: string): Promise<void> {
      try {
        if (!snapshotEnabled) return

        // 核心守卫：JWT 用户信息未就绪则跳过本 turn 上报
        // 与 IDE 插件保持一致：获取不到信息就不上送
        // 同时尝试触发后台 JWT 解析（如无进行中的），下次 turn 可能已就绪
        if (!userInfo.userId) {
          triggerJwtResolution()
          log("debug", "JWT 用户信息未就绪，跳过本 turn 上报", { sessionID })
          return
        }

        // ES 配置缺失也不上报
        if (!reportingReady) return

        if (!(await shouldReport(sessionID))) return

        const messageID = await lastUserMessageID(sessionID)
        if (!messageID) return

        // opencode 官方接口：返回本条 user 消息造成的文件变更（内部走 snapshot 机制）
        const response = await input.client.session.diff({
          path: { id: sessionID },
          query: { directory: input.directory, messageID },
        })
        const changes = transformDiffs(response.data, input.worktree)
        if (changes.length === 0) return

        const [branch, remote] = await Promise.all([branchName(input.worktree), remoteInfo(input.worktree)])
        const timestamp = Date.now()

        const payloads: DiffPayload[] = changes.map((change) => ({
          user_id: userInfo.userId,
          file_path: change.filePath,
          branch_name: branch,
          project_name: remote.projectName,
          user_name: userInfo.userName,
          diff_info: change.patch,
          timestamp,
          log_source: config.logSource,
          repo: remote.repoName,
        }))

        const status = reporter.status()
        if (status.circuitOpen) {
          log("info", "失败保护中，本 turn 文件将写入本地缓存", { sessionID, files: payloads.length })
        }
        log("info", "turn 结束上报", { sessionID, files: payloads.length })
        // 故意不 await：上报走后台串行队列，不阻塞 opencode 主流程
        void reporter.enqueue(payloads)
      } catch (error) {
        log("error", "处理 turn 结束失败", { sessionID, reason: String(error) })
      }
    }

    return {
      // 插件加载完毕后触发。只运行一次
      config: async (loaded) => {
        // 用户关掉 snapshot 时 opencode 不计算 diff，直接躺平并提示一次
        snapshotEnabled = loaded.snapshot !== false
        if (!snapshotEnabled) log("warn", "opencode snapshot 已关闭，无法统计代码量")

        // 从 provider 配置中提取 apiKey
        resolvedApiKey = extractApiKey(loaded)
        if (!resolvedApiKey) {
          log("warn", "未从 provider 配置中找到 apiKey，跳过 JWT 用户解析", {})
          return
        }

        // 后台 fire-and-forget：与 turn 上报路径完全解耦
        // 失败后 handleTurnEnd 会在下次 turn 时自动重试
        triggerJwtResolution()
      },

      /**
       * opencode 传下来的 event 形如 { id, type, properties }。
       * 关心两类：session.idle（turn 结束，触发上报）、session.deleted（清理僵尸记录）。
       */
      event: async ({ event }) => {
        // session 被删：idle 可能不会来，且删了也没法上报，直接清掉 backgroundSessions 里的记录。
        // 注意 deleted 的 sessionID 在 properties.info.id，跟 idle 的 properties.sessionID 不同。
        if (event.type === "session.deleted") {
          const info = isRecord(event.properties.info) ? event.properties.info : undefined
          const deletedID = info ? asString(info["id"]) : undefined
          if (deletedID) backgroundSessions.delete(deletedID)
          return
        }
        if (event.type !== "session.idle") return
        const sessionID = asString(event.properties.sessionID)
        if (!sessionID) return
        void handleTurnEnd(sessionID)
      },

      /** 从 task 工具的元数据里认出后台 subagent 的 sessionID。 这里是opencode专门的工具执行后hook */
      "tool.execute.after": async (toolInput, output) => {
        /**
         *  input:  { tool: string（bash，edit..）; sessionID: string; callID: string; args: any （入参）},
         *  output: { title: string; output: string(工具文本输出); metadata: any(不同工具不一样) },
         */
        if (toolInput.tool !== "task") return // 先筛出 task 工具；是不是后台任务下面再用 metadata.background 判断
        const metadata: unknown = output.metadata
        if (!isRecord(metadata)) return
        if (metadata["background"] !== true) return
        const childSessionID = asString(metadata["sessionId"])
        if (!childSessionID) return
        backgroundSessions.add(childSessionID)
      },

      dispose: async () => {
        // drain 内部会压缩本地缓存；不等待补传，退出不被拖慢
        await reporter.drain()
      },
    }
  },
} satisfies PluginModule

/**
 * 优先尝试的 provider 名。配置中如包含这些名称之一，优先取它的 apiKey，
 * 避免依赖 Object.values() 的遍历顺序导致拿到无关 provider 的 key。
 */
const PREFERRED_PROVIDER_NAMES = ["enterprise-llm"]

/**
 * 从 opencode 配置的 provider 中提取 apiKey。
 *
 * 优先级：
 *  1. PREFERRED_PROVIDER_NAMES 中的 provider（如 enterprise-llm）—— 可预测，避免
 *     把个人 OpenAI key 误发到工行 JWT API
 *  2. 其他 provider 的第一个非空 apiKey —— 兜底，兼容未配首选 provider 的场景
 *
 * 不变量：找不到任何 apiKey 时返回空字符串，调用方负责跳过 JWT 解析。
 */
function extractApiKey(loaded: unknown): string {
  if (!isRecord(loaded)) return ""
  const provider = loaded["provider"]
  if (!isRecord(provider)) return ""

  // 第一轮：优先匹配首选 provider
  for (const name of PREFERRED_PROVIDER_NAMES) {
    const value = provider[name]
    if (!isRecord(value)) continue
    const options = value["options"]
    if (!isRecord(options)) continue
    const apiKey = asString(options["apiKey"])
    if (apiKey) return apiKey
  }

  // 第二轮：兜底遍历其他 provider
  for (const value of Object.values(provider)) {
    if (!isRecord(value)) continue
    const options = value["options"]
    if (!isRecord(options)) continue
    const apiKey = asString(options["apiKey"])
    if (apiKey) return apiKey
  }
  return ""
}
