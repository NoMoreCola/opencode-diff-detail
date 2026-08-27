import type { Logger } from "./reporter.js"

/** 单次请求超时，毫秒 */
const REQUEST_TIMEOUT_MS = 5000
/** 重试间隔，毫秒。共 3 次重试。 */
const RETRY_DELAYS = [500, 1000, 2000]

export interface UserResolveResult {
  userId: string
  userName: string
  /** 是否从 JWT API 成功解析 */
  resolved: boolean
}

interface JwtResponse {
  code: number
  msg: string
  result: {
    ssicNo: string
    fullName: string
  } | null
}

/**
 * 调用 JWT API 解析用户信息。
 *
 * 成功返回 { userId, userName, resolved: true }。
 * 所有重试失败后返回 { userId: "", userName: "", resolved: false }。
 *
 * 重试策略：仅对网络错误、超时、5xx 重试；4xx 和业务错误（code !== 0）立即放弃。
 *
 * 不变量：绝不向外抛异常。
 */
export async function resolveUser(
  apiKey: string,
  jwtApiUrl: string,
  jwtApiAuth: string,
  log: Logger,
): Promise<UserResolveResult> {
  const failed: UserResolveResult = { userId: "", userName: "", resolved: false }

  if (!apiKey) {
    log("warn", "apiKey 为空，跳过 /jwt/queryUserByToken 调用")
    return failed
  }

  // 敏感配置缺失时跳过，不打网络请求
  if (!jwtApiUrl || !jwtApiAuth) {
    log("error", "/jwt/queryUserByToken 接口地址或鉴权值未配置，跳过用户解析", {
      hasUrl: !!jwtApiUrl,
      hasAuth: !!jwtApiAuth,
    })
    return failed
  }

  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

    try {
      const response = await fetch(jwtApiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Blackbox-Auth": jwtApiAuth,
        },
        body: JSON.stringify({ token: apiKey }),
        signal: controller.signal,
      })

      if (!response.ok) {
        if (response.status >= 400 && response.status < 500) {
          // 4xx 客户端错误（如 401 token 无效、400 请求格式错误），不可重试
          return failed
        }
        // 5xx 服务端错误，可重试
        throw new Error(`HTTP ${response.status}`)
      }

      const data: JwtResponse = await response.json()

      if (data.code !== 0 || !data.result) {
        // 业务错误（如"令牌不存在或已过期"），不可重试
        log("error", "/jwt/queryUserByToken 返回业务错误，不可重试", { code: data.code, msg: data.msg })
        return failed
      }

      const ssicNo = data.result.ssicNo
      const fullName = data.result.fullName
      if (typeof ssicNo !== "string" || ssicNo.length === 0 ||
          typeof fullName !== "string" || fullName.length === 0) {
        return failed
      }

      log("info", "/jwt/queryUserByToken 解析用户成功", {
        userId: ssicNo,
        userName: fullName,
      })

      return {
        userId: ssicNo,
        userName: fullName,
        resolved: true,
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        return failed
      }

      const isTimeout = error instanceof Error && error.name === "AbortError"
      const reason = isTimeout ? `超时 ${REQUEST_TIMEOUT_MS}ms` : (error instanceof Error ? error.message : String(error))

      if (attempt < RETRY_DELAYS.length) {
        const delay = RETRY_DELAYS[attempt]
        await new Promise((resolve) => setTimeout(resolve, delay))
      } else {
        log("error", "/jwt/queryUserByToken 调用最终失败，将静默不上报", { reason })
        return failed
      }
    } finally {
      clearTimeout(timer)
    }
  }

  return failed
}
