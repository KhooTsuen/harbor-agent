interface ModelFailureHint {
  title: string
  next: string
  settings?: string
}

const HINTS = {
  auth: {
    title: '模型服务未通过认证',
    next: '在设置 → 模型中核对当前供应商的 API Key 和访问权限，修正后再试。',
    settings: '检查模型连接',
  },
  cliLogin: {
    title: 'Codex CLI 未登录或登录已失效',
    next: '在终端运行 codex login 后再试。如果设置了 CODEX_HOME，登录时请使用相同的值。',
    settings: '打开模型设置',
  },
  cliUnknown: {
    title: 'Codex CLI 未返回结果',
    next: '在设置 → 模型中检查 Codex CLI 的安装与登录状态；已登录时再检查代理或换一个可用模型。',
    settings: '打开模型设置',
  },
  rateLimit: {
    title: '模型服务请求受限',
    next: '稍等一会再试；如果持续失败，请到供应商后台检查请求限额和剩余额度。',
  },
  model: {
    title: '所选模型不可用或不支持本次请求',
    next: '确认供应商支持所选模型且账户有访问权限，或手动切换到支持本次请求的模型后再试。',
    settings: '打开模型设置',
  },
} satisfies Record<string, ModelFailureHint>

/** 仅生成界面建议；不改观察哨的技术分类，也不参与重试或降级。 */
export function modelFailureHint(message: string, kind?: string): ModelFailureHint | undefined {
  const cliEmpty = /^(?:Error:\s*)?codex 没有返回任何内容/i.test(message)
  const isCli = cliEmpty || /^(?:Error:\s*)?Codex CLI\b/i.test(message)
  const upstream =
    /^(?:Error:\s*)?上游(?:返回 (\d+)|在流里返回错误(?:（code ([\w-]+)）)?)[：:]/i.exec(message)
  if (!kind && !isCli && !upstream) return undefined
  const status = upstream?.[1] ?? upstream?.[2]

  // 空输出模板列出的原因只是猜测；只有 CLI 原始输出或提示能指向具体原因。
  const evidence = cliEmpty ? (message.match(/codex (?:输出|提示)：[\s\S]*/i)?.[0] ?? '') : message

  if (
    isCli &&
    /\b(?:not logged in|not authenticated|no credentials|login required|please (?:log|sign) in|run [`'"]?codex login)\b|(?:尚未|未)登录|登录已失效/i.test(
      evidence,
    )
  ) {
    return HINTS.cliLogin
  }
  if (
    status === '401' ||
    status === '403' ||
    /\b(?:(?:invalid|incorrect|missing)[ _]api[ _]key)\b|(?:API Key|密钥)[^\r\n]{0,12}(?:无效|错误|未配置)/i.test(
      evidence,
    ) ||
    (!cliEmpty && kind === 'auth')
  ) {
    return HINTS.auth
  }
  if (
    /\b(?:model_not_found|invalid_model|unknown model|unsupported model)\b|\bmodel\b[^\r\n]{0,100}(?:not found|unavailable|not available|does not exist|not supported|does not support|do not have access)|模型[^\r\n]{0,20}(?:不存在|不可用)/i.test(
      evidence,
    ) ||
    (!cliEmpty && kind === 'model_unsupported')
  ) {
    return HINTS.model
  }
  if (
    status === '429' ||
    /\b(?:rate[ _-]limit(?:ed|_exceeded)?|too many requests|insufficient_quota)\b/i.test(
      evidence,
    ) ||
    (!cliEmpty && kind === 'rate_limit')
  ) {
    return HINTS.rateLimit
  }
  if (cliEmpty) return HINTS.cliUnknown
  return undefined
}
