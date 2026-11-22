import { z } from 'zod'
import { providerModelMetadataSchema } from '@/lib/providerModelMetadata'
import { ModelProbeResultSchema } from '@/lib/schemas'
import type { ModelProbeResult, ProviderConfig, ProviderModelMetadata } from '@/types/backend'

export const MODEL_PROBE_CACHE_KEY = 'harbor-model-probe-cache'
const VERSION = 1
const MAX_PROVIDERS = 24
const MAX_MODELS = 256
const MAX_CHARS = 512 * 1024

export interface ProbeEntry {
  scope: string
  result: ModelProbeResult
}

export interface ProbeCatalog {
  scope: string
  at: number
  models: ReadonlyMap<string, ProviderModelMetadata>
}

/** 新拉取开始时清理运行快照，保留之前取得的服务商声明。 */
export function clearRuntimeSamples(catalog?: ProbeCatalog): ProbeCatalog | undefined {
  if (!catalog || ![...catalog.models.values()].some((item) => item.ollama_runtime_context)) {
    return catalog
  }
  const models = new Map(catalog.models)
  for (const [model, item] of models) {
    if (!item.ollama_runtime_context) continue
    const { ollama_runtime_context: _runtime, ...declared } = item
    if (Object.values(declared).some((value) => value !== undefined)) models.set(model, declared)
    else models.delete(model)
  }
  return { ...catalog, models }
}

export interface CachedProbes {
  revision: number
  entries: ReadonlyMap<string, ProbeEntry>
  catalog?: ProbeCatalog
}

export function probeScopeOf(provider: ProviderConfig): string {
  return JSON.stringify([
    provider.id,
    provider.kind ?? 'openai',
    provider.baseUrl.trim().replace(/\/+$/, ''),
    provider.chatPath || '/chat/completions',
    provider.credentialRef ?? '',
    provider.hasKey,
    provider.enabled,
    provider.streamUsage !== false && !provider.omitParams?.includes('stream_options'),
  ])
}

export function scopeOf(provider: ProviderConfig, revision: number): string {
  return JSON.stringify([probeScopeOf(provider), revision])
}

const key = z.string().min(1).max(512)
const natural = z.number().int().nonnegative()
const scopeSchema = z.tuple([z.string().max(3072), natural])
const configScopeSchema = z.tuple([
  key,
  z.enum(['openai', 'codex-cli']),
  z.string().max(1536),
  z.string().max(512),
  z.string().max(512),
  z.boolean(),
  z.boolean(),
  z.boolean(),
])
const measurement = ModelProbeResultSchema.pick({ ok: true, results: true }).extend({
  at: natural,
})
const entrySchema = z.tuple([key, z.string().max(4096), measurement])
const catalogSchema = z.object({
  scope: z.string().max(4096),
  at: natural,
  models: z.array(z.unknown()).max(MAX_MODELS),
})
// 运行值只属于本次内存快照，读写缓存都剥离。
const cachedModelMetadata = providerModelMetadataSchema.omit({ ollama_runtime_context: true })
const catalogModel = z.tuple([key, cachedModelMetadata])
const providerSchema = z.object({
  id: key,
  revision: natural,
  entries: z.array(z.unknown()).max(MAX_MODELS),
  catalog: z.unknown().optional(),
})
const cacheSchema = z.object({
  version: z.literal(VERSION),
  providers: z.array(z.unknown()).max(MAX_PROVIDERS),
})

function safeEndpoint(base: string, path: string): boolean {
  try {
    return (
      /^https?:\/\/[^/?#\\]+/i.test(base) &&
      !/[?#\\\s]/.test(base) &&
      !/[?#\\\s]/.test(path) &&
      !/^\/{2}|^[a-z][a-z\d+.-]*:/i.test(path) &&
      !/^https?:\/\/[^/]*@/i.test(base) &&
      !new URL(base).username &&
      !new URL(base).password
    )
  } catch {
    return false
  }
}

function allowedScope(scope: string, id: string, maxRevision: number): boolean {
  try {
    const parsed = scopeSchema.parse(JSON.parse(scope))
    const config = configScopeSchema.parse(JSON.parse(parsed[0]))
    return (
      config[0] === id &&
      parsed[1] <= maxRevision &&
      (!config[5] || Boolean(config[4])) &&
      safeEndpoint(config[2], config[3])
    )
  } catch {
    return false
  }
}

export function loadModelProbeCache(): Map<string, CachedProbes> {
  const providers = new Map<string, CachedProbes>()
  try {
    const raw = localStorage.getItem(MODEL_PROBE_CACHE_KEY)
    if (!raw || raw.length > MAX_CHARS) return providers
    const envelope = cacheSchema.parse(JSON.parse(raw))
    for (const row of envelope.providers) {
      const parsed = providerSchema.safeParse(row)
      if (!parsed.success) continue
      const { id, revision } = parsed.data
      const entries = new Map<string, ProbeEntry>()
      for (const item of parsed.data.entries) {
        const entry = entrySchema.safeParse(item)
        if (!entry.success) continue
        const [model, scope, result] = entry.data
        if (allowedScope(scope, id, revision)) {
          entries.set(model, { scope, result: { ...result, model, providerId: id, notes: {} } })
        }
      }
      const catalog = catalogSchema.safeParse(parsed.data.catalog)
      const state: CachedProbes = { revision, entries }
      if (catalog.success && allowedScope(catalog.data.scope, id, revision)) {
        const models = new Map<string, ProviderModelMetadata>()
        for (const item of catalog.data.models) {
          const model = catalogModel.safeParse(item)
          if (model.success) models.set(...model.data)
        }
        state.catalog = { scope: catalog.data.scope, at: catalog.data.at, models }
      }
      if (state.catalog || entries.size) providers.set(id, state)
    }
  } catch {
    // 禁用 localStorage、未知版本或损坏缓存都不影响正常检测。
  }
  return providers
}

export function saveModelProbeCache(
  cache: ReadonlyMap<string, CachedProbes>,
  configured: readonly ProviderConfig[],
): void {
  try {
    const providers = [...cache].flatMap(([id, state]) => {
      const provider = configured.find((item) => item.id === id)
      if (
        !provider ||
        !key.safeParse(id).success ||
        !allowedScope(scopeOf(provider, state.revision), id, state.revision)
      )
        return []
      const { revision } = state
      const checked = new Map<string, boolean>()
      const safeScope = (scope: string) => {
        const valid = checked.get(scope) ?? allowedScope(scope, id, revision)
        checked.set(scope, valid)
        return valid
      }
      const entries = [...state.entries]
        .filter(([model, { scope }]) => key.safeParse(model).success && safeScope(scope))
        .sort((a, b) => b[1].result.at - a[1].result.at)
        .slice(0, MAX_MODELS)
        .flatMap(([model, { scope, result }]) => {
          // 不落盘任意诊断文案或原样写整个 result；只保留结构化能力和时间。
          const parsed = measurement.safeParse(result)
          return parsed.success ? [[model, scope, parsed.data] as const] : []
        })
      const current = state.catalog
      const catalog =
        current && safeScope(current.scope) && natural.safeParse(current.at).success
          ? {
              scope: current.scope,
              at: current.at,
              models: [...current.models]
                .filter(([model]) => key.safeParse(model).success)
                .slice(0, MAX_MODELS)
                .flatMap((item) => {
                  const parsed = catalogModel.safeParse(item)
                  return parsed.success ? [parsed.data] : []
                }),
            }
          : undefined
      return entries.length || catalog ? [{ id, revision, entries, catalog }] : []
    })
    providers.sort(
      (a, b) =>
        Math.max(b.entries[0]?.[2].at ?? 0, b.catalog?.at ?? 0) -
        Math.max(a.entries[0]?.[2].at ?? 0, a.catalog?.at ?? 0),
    )
    // 从最新的服务商开始，超出总容量的记录留在本次会话内存中。
    const rows: string[] = []
    let length = 40
    for (const row of providers.slice(0, MAX_PROVIDERS)) {
      const json = JSON.stringify(row)
      if (length + json.length + 1 > MAX_CHARS) continue
      rows.push(json)
      length += json.length + 1
    }
    localStorage.setItem(
      MODEL_PROBE_CACHE_KEY,
      `{"version":${VERSION},"providers":[${rows.join(',')}]}`,
    )
  } catch {
    // 写入失败时尽量清除旧快照，避免丢失失效记录后再把旧证据恢复成有效。
    try {
      localStorage.removeItem(MODEL_PROBE_CACHE_KEY)
    } catch {
      // localStorage 不可用时，本次会话仍正常运行。
    }
  }
}
