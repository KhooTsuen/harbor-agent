import { describe, expect, it } from 'vitest'
import { modelFailureHint } from '../modelFailureHint'

describe('modelFailureHint', () => {
  it.each([
    ['model_not_found', '所选模型不可用或不支持本次请求'],
    ['rate_limit_exceeded', '模型服务请求受限'],
  ])('recognizes SSE code %s when the message is generic', (code, title) => {
    expect(modelFailureHint(`上游在流里返回错误（code ${code}）：Request failed`)?.title).toBe(
      title,
    )
  })

  it.each([
    ['上游返回 401：The model does not exist or you do not have access', undefined],
    ['上游在流里返回错误（code 403）：model_not_found', undefined],
    ['上游在流里返回错误（code rate_limit_exceeded）：Invalid API Key', undefined],
    ['上游在流里返回错误（code model_not_found）：Request failed', 'auth'],
  ])('prioritizes authentication for %s', (message, kind) => {
    expect(modelFailureHint(message, kind)?.title).toBe('模型服务未通过认证')
  })

  it.each(['read_file failed: HTTP 404 model_not_found', '上游返回 404：Not Found'])(
    'does not infer a missing model from %s',
    (message) => {
      expect(modelFailureHint(message)).toBeUndefined()
    },
  )
})
