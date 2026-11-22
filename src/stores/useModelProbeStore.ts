import { create } from 'zustand'
import { listProviderModels } from '@/lib/providerApi'
import { probeProviderModel } from '@/lib/providerProbeApi'
import type { ModelProbeResult, ProviderConfig } from '@/types/backend'
import { isNonChatModel, isLocalModelEndpoint } from '@/lib/providerModelMetadata'
import {
  clearRuntimeSamples,
  loadModelProbeCache,
  probeScopeOf,
  saveModelProbeCache,
  scopeOf,
  type CachedProbes,
  type ProbeCatalog,
  type ProbeEntry,
} from './modelProbeCache'
import { useConfigStore } from './useConfigStore'

export { probeScopeOf } from './modelProbeCache'

const VALID_MS = 24 * 60 * 60 * 1000

export function canProbeProvider(provider: ProviderConfig): boolean {
  return (
    provider.kind !== 'codex-cli' &&
    provider.enabled &&
    (provider.hasKey || isLocalModelEndpoint(provider.baseUrl)) &&
    Boolean(provider.baseUrl.trim())
  )
}

interface ProbeRun {
  scope: string
  total: number
  completed: number
  current?: string
  stopping: boolean
}

interface ProviderProbes extends CachedProbes {
  pulling?: boolean
  run?: ProbeRun
  message?: string
}

const EMPTY: ProviderProbes = { revision: 0, entries: new Map() }

function isFresh(at: number, now: number): boolean {
  return at <= now && now - at < VALID_MS
}

function isCurrent(entry: ProbeEntry, scope: string, now: number): boolean {
  return entry.scope === scope && isFresh(entry.result.at, now)
}

function currentCatalog(catalog: ProbeCatalog | undefined, scope: string, now: number) {
  return catalog?.scope === scope && isFresh(catalog.at, now) ? catalog.models : undefined
}

function isConclusive(result: ModelProbeResult): boolean {
  const { tool_call, vision, streaming } = result.results
  return result.ok && [tool_call, vision, streaming].every((value) => typeof value === 'boolean')
}

export function modelProbeView(provider: ProviderConfig, state = EMPTY, now = Date.now()) {
  const scope = scopeOf(provider, state.revision)
  const probes = new Map<string, ModelProbeResult>()
  const staleProbes = new Map<string, ModelProbeResult>()
  for (const model of provider.models) {
    const entry = state.entries.get(model)
    if (!entry) continue
    if (isCurrent(entry, scope, now)) probes.set(model, entry.result)
    else staleProbes.set(model, entry.result)
  }
  const run = state.run
  const progress = run && { ...run, stopping: run.stopping || run.scope !== scope }
  const metadata = currentCatalog(state.catalog, scope, now)
  return {
    probes,
    stale: new Set(staleProbes.keys()),
    staleProbes: staleProbes as ReadonlyMap<string, ModelProbeResult>,
    progress,
    metadata,
    catalogAt: state.catalog?.at,
    catalogStale: state.catalog !== undefined && metadata === undefined,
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

/** 加载本地证据不发网络请求，运行状态只保留在内存。 */
export const useModelProbeStore = create<ModelProbeState>((set, get) => {
  const of = (id: string) => get().providers.get(id) ?? EMPTY
  const update = (id: string, patch: Partial<ProviderProbes>) => {
    const old = of(id)
    const next = { ...old, ...patch }
    const providers = new Map(get().providers).set(id, next)
    if (
      next.entries !== old.entries ||
      next.catalog !== old.catalog ||
      next.revision !== old.revision
    ) {
      const config = useConfigStore.getState().config
      if (config) saveModelProbeCache(providers, config.providers)
    }
    set({ providers })
  }

  return {
    providers: loadModelProbeCache(),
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
      update(id, {
        catalog: clearRuntimeSamples(initial.catalog),
        pulling: true,
        message: undefined,
      })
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
        update(id, {
          catalog: {
            scope,
            at: Date.now(),
            models: new Map(Object.entries(result.metadata ?? {})),
          },
        })
      } catch {
        return matches(configuredProvider(id))
          ? { ok: false, error: '模型清单拉取失败，请重试' }
          : changed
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
      const now = Date.now()
      const catalog = currentCatalog(initial.catalog, scope, now)
      let skipped = 0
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

function reconcileProviders(
  config: readonly ProviderConfig[],
  oldConfig?: readonly ProviderConfig[],
) {
  const previous = useModelProbeStore.getState().providers
  const providers = new Map(previous)
  let changed = false
  for (const [id, state] of previous) {
    const current = config.find((provider) => provider.id === id)
    const old = oldConfig?.find((provider) => provider.id === id)
    if (!current) {
      // 删除不是修改；同 ID 重新加入时不能继承旧证据。仍在途时先保留锁。
      if (state.run || state.pulling) {
        providers.set(id, {
          ...EMPTY,
          run: state.run,
          pulling: state.pulling,
          revision: state.revision + 1,
        })
      } else providers.delete(id)
      changed = true
      continue
    }
    const scope = scopeOf(current, state.revision)
    const matchesOldRevision = (evidence: ProbeEntry | ProbeCatalog) => {
      // 只处理仍属于当前 revision 的证据，避免每次配置更新反复作废历史记录。
      return evidence.scope !== scope && evidence.scope.endsWith(`,${state.revision}]`)
    }
    if (
      old
        ? probeScopeOf(current) !== probeScopeOf(old)
        : (state.catalog && matchesOldRevision(state.catalog)) ||
          [...state.entries.values()].some(matchesOldRevision)
    ) {
      providers.set(id, { ...state, revision: state.revision + 1, message: undefined })
      changed = true
    }
  }
  if (changed) {
    saveModelProbeCache(providers, config)
    useModelProbeStore.setState({ providers })
  }
}

const initialConfig = useConfigStore.getState().config
if (initialConfig) reconcileProviders(initialConfig.providers)
useConfigStore.subscribe(({ config }, previous) => {
  if (config && config !== previous.config)
    reconcileProviders(config.providers, previous.config?.providers)
})
