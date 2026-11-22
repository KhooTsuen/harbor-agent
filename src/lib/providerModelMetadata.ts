import { z } from 'zod'

const kinds = ['chat', 'embedding', 'rerank', 'image_generation', 'audio', 'other'] as const
const tokenLimit = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER)
  .optional()
  .catch(undefined)
export const providerModelMetadataSchema = z.object({
  kind: z.enum(kinds).optional().catch(undefined),
  tool_call: z.boolean().optional().catch(undefined),
  vision: z.boolean().optional().catch(undefined),
  streaming: z.boolean().optional().catch(undefined),
  context_window: tokenLimit,
  max_output: tokenLimit,
  ollama_runtime_context: z
    .object({
      context_length: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      sampled_at: z.number().int().positive().max(8_640_000_000_000_000),
    })
    .optional()
    .catch(undefined),
})

export type ProviderModelMetadata = z.infer<typeof providerModelMetadataSchema>
export interface ProviderModelListResult {
  ok: boolean
  models?: string[]
  metadata?: Record<string, ProviderModelMetadata>
  error?: string
}

export function isNonChatModel(metadata?: ProviderModelMetadata): boolean {
  const kind = metadata?.kind
  return kind !== undefined && kind !== 'chat' && kind !== 'other'
}

/** 与主进程严格匹配原始回环主机，不接受数字别名和 URL 用户信息。 */
export function isLocalModelEndpoint(baseUrl: string): boolean {
  try {
    new URL(baseUrl)
    const authority = /^https?:\/\/([^/?#\\]*)/i.exec(baseUrl.trim())?.[1] ?? ''
    return /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority)
  } catch {
    return false
  }
}

export function isLocalOllama(provider: { baseUrl: string; chatPath?: string }): boolean {
  const path = provider.chatPath ?? ''
  return (
    /^\/(?:[\w.~-]+\/)*api\/chat$/.test(path) &&
    !path.split('/').some((part) => part === '.' || part === '..') &&
    /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/[^\\?#]*)?$/i.test(
      provider.baseUrl.trim(),
    ) &&
    isLocalModelEndpoint(provider.baseUrl)
  )
}

/** 仅信任本次清单中的键，单项坏数据不影响拉取模型。 */
export function parseProviderModelList(raw: unknown): ProviderModelListResult {
  const response = z
    .object({
      ok: z.boolean(),
      models: z.array(z.string()).optional(),
      metadata: z.unknown().optional(),
      error: z.string().optional(),
    })
    .safeParse(raw)
  if (!response.success) return { ok: false, error: '没有收到有效的模型清单' }
  const { ok, models, metadata, error } = response.data
  const entries: Array<[string, ProviderModelMetadata]> = []
  if (ok && metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    for (const model of models ?? []) {
      if (!Object.hasOwn(metadata, model)) continue
      const parsed = providerModelMetadataSchema.safeParse(Reflect.get(metadata, model))
      if (parsed.success && Object.values(parsed.data).some((value) => value !== undefined)) {
        entries.push([model, parsed.data])
      }
    }
  }
  return {
    ok,
    models,
    error,
    ...(entries.length > 0 ? { metadata: Object.fromEntries(entries) } : {}),
  }
}
