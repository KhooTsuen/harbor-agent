import { create } from 'zustand'
import { listProviderModels } from '@/lib/providerApi'
import { probeProviderModel } from '@/lib/providerProbeApi'
import type { ModelProbeResult, ProviderConfig, ProviderModelMetadata } from '@/types/backend'
import { isNonChatModel, isLocalModelEndpoint } from '@/lib/providerModelMetadata'
import { useConfigStore } from './useConfigStore'

const VALID_MS = 24 * 60 * 60 * 1000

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

export function canProbeProvider(provider: ProviderConfig): boolean {
  return (
    provider.kind !== 'codex-cli' &&
    provider.enabled &&
    (provider.hasKey || isLocalModelEndpoint(provider.baseUrl)) &&
    Boolean(provider.baseUrl.trim())
  )
}

interface ProbeEntry {
  scope: string
  result: ModelProbeResult
}

interface ProbeRun {
  scope: string
  total: number
  completed: number
  current?: string
  stopping: boolean
}

interface ProviderProbes {
  revision: number
  entries: ReadonlyMap<string, ProbeEntry>
  catalog?: { scope: string; models: ReadonlyMap<string, ProviderModelMetadata> }
  pulling?: boolean
  run?: ProbeRun
  message?: string
}

const EMPTY: ProviderProbes = { revision: 0, entries: new Map() }

function scopeOf(provider: ProviderConfig, revision: number): string {
  return JSON.stringify([probeScopeOf(provider), revision])
}

function isCurrent(entry: ProbeEntry, scope: string, now: number): boolean {
  return entry.scope === scope && now - entry.result.at < VALID_MS
}

function isConclusive(result: ModelProbeResult): boolean {
  const { tool_call, vision, streaming } = result.results
  return result.ok && [tool_call, vision, streaming].every((value) => typeof value === 'boolean')
}

export function modelProbeView(provider: ProviderConfig, state = EMPTY, now = Date.now()) {
  const scope = scopeOf(provider, state.revision)
  const probes = new Map<string, ModelProbeResult>()
  const stale = new Set<string>()
  for (const model of provider.models) {
    const entry = state.entries.get(model)
    if (!entry) continue
    if (isCurrent(entry, scope, now)) probes.set(model, entry.result)
    else stale.add(model)
  }
  const run = state.run
  const progress = run && { ...run, stopping: run.stopping || run.scope !== scope }
  const metadata = state.catalog?.scope === scope ? state.catalog.models : undefined
  return {
    probes,
    stale,
    progress,
    metadata,
    message: state.message,
    pulling: state.pulling === true,
  }
}

export function configuredProvider(providerId: string): ProviderConfig | undefined {
  return useConfigStore.getState().config?.providers.find((provider) => provider.id === providerId)
}

type PullResult = { ok: true; count: number } | { ok: false; error: string }

interface ModelProbeState {
  providers: ReadonlyMap<string, ProviderProbes>
  pull: (providerId: string) => Promise<PullResult>
  start: (providerId: string, models: readonly string[], mode?: 'pending' | 'all') => Promise<void>
  stop: (providerId: string) => void
  invalidate: (providerId: string) => void
}

/** 能力探测属于服务商与模型的组合。缓存跨设置页面，退出应用后清空。 */
export const useModelProbeStore = create<ModelProbeState>((set, get) => {
  const of = (id: string) => get().providers.get(id) ?? EMPTY
  const update = (id: string, patch: Partial<ProviderProbes>) => {
    set({ providers: new Map(get().providers).set(id, { ...of(id), ...patch }) })
  }

  return {
    providers: new Map(),
    pull: async (id) => {
      const initial = of(id)
      const provider = configuredProvider(id)
      if (!provider || !canProbeProvider(provider)) {
        return { ok: false, error: '请启用服务商并填写接口地址；非本机接口需要 API Key' }
      }
      if (initial.pulling || initial.run) return { ok: false, error: '此服务商正在拉取或检测模型' }

      const scope = scopeOf(provider, initial.revision)
      const matches = (current: ProviderConfig | undefined) =>
        current && scopeOf(current, of(id).revision) === scope
      const changed = { ok: false, error: '服务商设置已变化，请重新拉取' } as const
      let pulled: string[]
      update(id, { pulling: true, message: undefined, catalog: undefined })
      try {
        const result = await listProviderModels(id)
        if (!matches(configuredProvider(id))) return changed
        if (!result.ok || !result.models?.length) {
          return { ok: false, error: result.error ?? '服务商没有返回模型' }
        }
        pulled = result.models
        const saved = await useConfigStore
          .getState()
          .updateProvider(id, (current) =>
            matches(current) ? { models: [...new Set([...current.models, ...pulled])] } : undefined,
          )
        if (!matches(configuredProvider(id))) return changed
        if (!saved) return { ok: false, error: '模型列表未保存，请重试' }
        update(id, { catalog: { scope, models: new Map(Object.entries(result.metadata ?? {})) } })
      } finally {
        update(id, { pulling: false })
      }

      void get().start(id, pulled)
      return { ok: true, count: pulled.length }
    },
    start: async (id, models, mode = 'pending') => {
      const initial = of(id)
      const provider = configuredProvider(id)
      if (initial.pulling || initial.run || !provider || !canProbeProvider(provider)) return
      const scope = scopeOf(provider, initial.revision)
      const available = new Set(provider.models)
      const catalog = initial.catalog?.scope === scope ? initial.catalog.models : undefined
      let skipped = 0
      const now = Date.now()
      const pending = [...new Set(models)].filter((model) => {
        if (!available.has(model)) return false
        if (isNonChatModel(catalog?.get(model))) {
          skipped++
          return false
        }
        if (mode === 'all') return true
        const entry = initial.entries.get(model)
        return !entry || !isCurrent(entry, scope, now) || !isConclusive(entry.result)
      })
      if (!pending.length) {
        update(id, {
          message: skipped
            ? `没有待测的聊天模型，已跳过 ${skipped} 个非聊天模型`
            : '所选模型已有有效检测结果',
        })
        return
      }

      const currentProvider = () => {
        const current = configuredProvider(id)
        return current && scopeOf(current, of(id).revision) === scope ? current : undefined
      }
      const total = pending.length
      let completed = 0
      let uncertain = 0
      update(id, { run: { scope, total, completed, stopping: false }, message: undefined })

      try {
        for (const model of pending) {
          const current = currentProvider()
          if (!current || of(id).run?.stopping) break
          if (!current.models.includes(model)) continue
          update(id, { run: { scope, total, completed, current: model, stopping: false } })
          const result = await probeProviderModel(id, model)
          if (!currentProvider()?.models.includes(model)) continue
          if (!isConclusive(result)) uncertain++
          completed++
          update(id, {
            entries: new Map(of(id).entries).set(model, { scope, result }),
            run: { scope, total, completed, stopping: of(id).run?.stopping ?? false },
          })
        }
      } finally {
        const progress = `已检测 ${completed} / ${total}`
        const detail = uncertain ? `，${uncertain} 个模型有未确认项` : ''
        const message = !currentProvider()
          ? `服务商设置已变化，${progress}`
          : of(id).run?.stopping || completed < total
            ? `检测已停止，${progress}${detail}`
            : `${progress}${detail}`
        update(id, {
          run: undefined,
          message: skipped ? `${message}，跳过 ${skipped} 个非聊天模型` : message,
        })
      }
    },
    stop: (id) => {
      const run = of(id).run
      if (run) update(id, { run: { ...run, stopping: true } })
    },
    invalidate: (id) => {
      const state = of(id)
      update(id, { revision: state.revision + 1, message: undefined })
    },
  }
})

useConfigStore.subscribe(({ config }, previous) => {
  const state = useModelProbeStore.getState()
  for (const old of previous.config?.providers ?? []) {
    if (!state.providers.has(old.id)) continue
    const current = config?.providers.find((provider) => provider.id === old.id)
    if (!current || probeScopeOf(current) !== probeScopeOf(old)) state.invalidate(old.id)
  }
})
