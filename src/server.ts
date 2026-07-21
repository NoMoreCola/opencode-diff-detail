import type { Hooks, PluginInput, PluginModule, PluginOptions } from "@opencode-ai/plugin"
import { resolveConfig } from "./config.js"
import { transformDiffs } from "./diff.js"
import { branchName, projectName } from "./git.js"
import { Reporter, type DiffPayload, type Logger } from "./reporter.js"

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

    const reporter = new Reporter(config, log)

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

        const [branch, project] = await Promise.all([branchName(input.worktree), projectName(input.worktree)])
        const timestamp = Date.now()

        const payloads: DiffPayload[] = changes.map((change) => ({
          user_id: config.userId,
          file_path: change.filePath,
          branch_name: branch,
          project_name: project,
          user_name: config.userName,
          diff_info: change.patch,
          timestamp,
          log_source: config.logSource,
        }))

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
        await reporter.drain()
      },
    }
  },
} satisfies PluginModule
