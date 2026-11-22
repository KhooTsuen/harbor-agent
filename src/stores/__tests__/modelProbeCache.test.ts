import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppConfig, ModelProbeResult, ProviderConfig } from '@/types/backend'

const mocks = vi.hoisted(() => ({ list: vi.fn(), probe: vi.fn(), push: vi.fn() }))
vi.mock('@/lib/providerApi', () => ({ listProviderModels: mocks.list }))
vi.mock('@/lib/providerProbeApi', () => ({ probeProviderModel: mocks.probe }))
vi.mock('@/lib/backend', () => ({ isElectron: true, pushConfig: mocks.push }))
vi.mock('@/stores/useAppStore', () => ({}))

import {
  loadModelProbeCache,
  MODEL_PROBE_CACHE_KEY,
  saveModelProbeCache,
  scopeOf,
} from '../modelProbeCache'

const NOW = new Date('2026-01-01T00:00:00Z').getTime()
const DAY = 24 * 60 * 60 * 1000
const original: ProviderConfig = {
  id: 'first',
  name: 'first',
  baseUrl: 'https://example.test/v1',
  apiKey: 'test-raw-key-never-write',
  credentialRef: 'provider:first:initial',
  hasKey: true,
  enabled: true,
  chatPath: '/chat/completions',
  models: ['chat', 'vector'],
}

function measured(id: string, model: string): ModelProbeResult {
  return {
    providerId: id,
    model,
    at: Date.now(),
    ok: true,
    results: { tool_call: true, vision: false, streaming: true },
    notes: { streaming: 'diagnostic-only-secret' },
    error: 'error-only-secret',
  }
}

async function boot(provider = original, configFirst = false) {
  vi.resetModules()
  const { useConfigStore } = await import('../useConfigStore')
  const configure = (providers = [provider]) =>
    useConfigStore.setState({ config: { providers } as AppConfig, loaded: true })
  if (configFirst) configure()
  const { modelProbeView, useModelProbeStore } = await import('../useModelProbeStore')
  if (!configFirst) configure()
  const store = useModelProbeStore.getState
  mocks.push.mockImplementation(async (patch: Partial<AppConfig>) => ({
    ...useConfigStore.getState().config,
    ...patch,
  }))
  const view = (now = Date.now()) => {
    const config = useConfigStore.getState().config!.providers[0]
    return modelProbeView(config, store().providers.get(config.id), now)
  }
  return { configure, store, view }
}

function declareModels() {
  mocks.list.mockResolvedValue({
    ok: true,
    models: ['vector'],
    metadata: { vector: { kind: 'embedding', context_window: 4096 } },
  })
}

beforeEach(() => {
  localStorage.removeItem(MODEL_PROBE_CACHE_KEY)
  vi.resetAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  mocks.probe.mockImplementation(async (id: string, model: string) => measured(id, model))
})

afterEach(() => vi.useRealTimers())

describe('模型实测与声明的本地缓存', () => {
  it('重启时不发请求，只恢复声明和结构化测量，不恢复运行状态或诊断文案', async () => {
    const first = await boot()
    declareModels()
    await first.store().pull(original.id)
    await first.store().start(original.id, ['chat'])
    expect(first.view().message).toBeDefined()
    const raw = localStorage.getItem(MODEL_PROBE_CACHE_KEY)!
    expect(raw).not.toMatch(
      /message|pulling|"run"|raw-key|diagnostic-only-secret|error-only-secret/,
    )
    expect(Object.keys(JSON.parse(raw).providers[0]).sort()).toEqual([
      'catalog',
      'entries',
      'id',
      'revision',
    ])

    mocks.list.mockClear()
    mocks.probe.mockClear()
    const restarted = await boot(original, true)
    expect(restarted.view()).toMatchObject({ catalogAt: NOW, catalogStale: false, pulling: false })
    expect(restarted.view().progress).toBeUndefined()
    expect(restarted.view().message).toBeUndefined()
    expect(restarted.view().metadata?.get('vector')?.kind).toBe('embedding')
    expect(restarted.view().probes.get('chat')).toMatchObject({
      at: NOW,
      notes: {},
      results: { vision: false },
    })
    expect(mocks.list).not.toHaveBeenCalled()
    expect(mocks.probe).not.toHaveBeenCalled()
    await restarted.store().start(original.id, ['chat', 'vector'])
    expect(mocks.probe).not.toHaveBeenCalled()
  })

  it('失败保留旧声明；满 24 小时后只保留声明和实测的时间，队列均可重测', async () => {
    const first = await boot()
    declareModels()
    await first.store().pull(original.id)
    await first.store().start(original.id, ['chat'])
    vi.setSystemTime(NOW + DAY - 1)
    mocks.list.mockRejectedValueOnce(new Error('网络异常'))
    await expect(first.store().pull(original.id)).resolves.toMatchObject({ ok: false })
    expect(first.view().metadata?.get('vector')?.kind).toBe('embedding')
    vi.setSystemTime(NOW + DAY)
    const restarted = await boot()
    expect(restarted.view()).toMatchObject({
      catalogAt: NOW,
      catalogStale: true,
      metadata: undefined,
    })
    expect(restarted.view().probes.size).toBe(0)
    expect(restarted.view().staleProbes.get('chat')?.at).toBe(NOW)
    mocks.probe.mockClear()
    await restarted.store().start(original.id, ['vector', 'chat'])
    expect(mocks.probe.mock.calls).toEqual([
      [original.id, 'vector'],
      [original.id, 'chat'],
    ])
  })

  it('Ollama 运行快照只留在本次内存，重拉失败也不恢复旧值', async () => {
    const provider = { ...original, chatPath: '/api/chat' }
    const first = await boot(provider)
    const sample = { context_length: 1024, sampled_at: NOW }
    mocks.list.mockResolvedValueOnce({
      ok: true,
      models: ['vector'],
      metadata: {
        vector: { kind: 'embedding', context_window: 4096, ollama_runtime_context: sample },
      },
    })
    await first.store().pull(provider.id)
    expect(first.view().metadata?.get('vector')?.ollama_runtime_context).toEqual(sample)
    const disk = localStorage.getItem(MODEL_PROBE_CACHE_KEY)!
    expect(disk).not.toMatch(/ollama_runtime_context|sampled_at/)
    expect(mocks.probe).not.toHaveBeenCalled()

    mocks.list.mockRejectedValueOnce(new Error('网络异常'))
    const pending = first.store().pull(provider.id)
    expect(first.view().metadata?.get('vector')).toEqual({
      kind: 'embedding',
      context_window: 4096,
    })
    await expect(pending).resolves.toMatchObject({ ok: false })
    expect(first.view().metadata?.get('vector')?.ollama_runtime_context).toBeUndefined()

    const envelope = JSON.parse(disk)
    envelope.providers[0].catalog.models[0][1].ollama_runtime_context = sample
    localStorage.setItem(MODEL_PROBE_CACHE_KEY, JSON.stringify(envelope))
    expect((await boot(provider)).view().metadata?.get('vector')).toEqual({
      kind: 'embedding',
      context_window: 4096,
    })
  })

  it.each([false, true])(
    '配置不匹配持久失效（重启后才检测到：%s），换回原配置也不会复活',
    async (duringRestart) => {
      const first = await boot()
      declareModels()
      await first.store().pull(original.id)
      await first.store().start(original.id, ['chat'])
      const changed = { ...original, credentialRef: 'provider:first:rotated' }
      const next = duringRestart ? await boot(changed) : first
      if (!duringRestart) next.configure([changed])
      expect(next.view().catalogStale).toBe(true)
      expect(next.view().staleProbes.get('chat')?.at).toBe(NOW)
      const reverted = await boot()
      expect(reverted.view().probes.size).toBe(0)
      expect(reverted.view().metadata).toBeUndefined()
      expect(reverted.view().staleProbes.get('chat')?.at).toBe(NOW)
      mocks.probe.mockClear()
      await reverted.store().start(original.id, ['chat', 'vector'])
      expect(mocks.probe.mock.calls).toEqual([
        [original.id, 'chat'],
        [original.id, 'vector'],
      ])
    },
  )

  it('删除后同 ID 重建也不继承旧证据（当前会话和重启）', async () => {
    const first = await boot()
    await first.store().start(original.id, ['chat'])
    let finish!: (value: ModelProbeResult) => void
    mocks.probe.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const running = first.store().start(original.id, ['vector', 'chat'], 'all')
    first.configure([])
    first.configure()
    expect(first.view().staleProbes.size).toBe(0)
    expect(first.view().progress?.stopping).toBe(true)
    finish(measured(original.id, 'vector'))
    await running
    expect(first.view().probes.size).toBe(0)
    expect((await boot()).view().probes.size).toBe(0)
  })

  it.each([
    { baseUrl: 'https://username:password@example.test/v1' },
    { baseUrl: 'https://example.test/v1?secret' },
    { baseUrl: 'https://example.test/v1#secret' },
    { chatPath: '/chat/completions?secret' },
    { chatPath: '/chat/completions#secret' },
  ])('隐私端点只在内存中保留证据：%j', async (patch) => {
    const first = await boot({ ...original, ...patch })
    declareModels()
    await first.store().pull(original.id)
    await first.store().start(original.id, ['chat'])
    expect(first.view().probes.has('chat')).toBe(true)
    expect(first.view().metadata?.has('vector')).toBe(true)
    expect(loadModelProbeCache().size).toBe(0)
    expect(localStorage.getItem(MODEL_PROBE_CACHE_KEY)).not.toMatch(/secret|password|username/)
  })

  it('切换成隐私端点会清掉对应的既有磁盘记录，重启后不会恢复它', async () => {
    const first = await boot()
    await first.store().start(original.id, ['chat'])
    expect(loadModelProbeCache().size).toBe(1)
    first.configure([{ ...original, baseUrl: `${original.baseUrl}?secret` }])
    expect(first.view().staleProbes.has('chat')).toBe(true)
    expect(loadModelProbeCache().size).toBe(0)
    expect((await boot()).view().probes.size).toBe(0)
  })

  it('失效时存储写入失败，丢弃旧快照而不是留给下次重启复活', async () => {
    const first = await boot()
    await first.store().start(original.id, ['chat'])
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('测试容量限制', 'QuotaExceededError')
    })
    first.configure([{ ...original, enabled: false }])
    expect(first.view().staleProbes.has('chat')).toBe(true)
    expect(write).toHaveBeenCalled()
    write.mockRestore()
    expect((await boot()).view().probes.size).toBe(0)
  })

  it('拒绝旧版本和坏数据，而单条损坏不影响其他记录', async () => {
    const first = await boot()
    await first.store().start(original.id, ['chat'])
    const raw = JSON.parse(localStorage.getItem(MODEL_PROBE_CACHE_KEY)!)
    localStorage.setItem(MODEL_PROBE_CACHE_KEY, JSON.stringify({ ...raw, version: 0 }))
    expect(loadModelProbeCache().size).toBe(0)
    localStorage.setItem(MODEL_PROBE_CACHE_KEY, '{bad json')
    expect(loadModelProbeCache().size).toBe(0)
    raw.providers.push({ id: 'wrong', revision: -1, entries: [] })
    raw.providers[0].entries.push([
      'vector',
      raw.providers[0].entries[0][1],
      { ok: 'yes', at: NOW },
    ])
    localStorage.setItem(MODEL_PROBE_CACHE_KEY, JSON.stringify(raw))
    const restored = loadModelProbeCache()
    expect([...restored.keys()]).toEqual([original.id])
    expect([...restored.get(original.id)!.entries.keys()]).toEqual(['chat'])
  })

  it('限制服务商与模型容量，优先恢复较新的实测', () => {
    const providers = Array.from({ length: 25 }, (_, n) => ({ ...original, id: `p${n}` }))
    const cache = new Map(
      providers.map((provider, n) => {
        const scope = scopeOf(provider, 0)
        const models = n === 24 ? Array.from({ length: 260 }, (_, m) => `m${m}`) : ['m0']
        const entries = new Map(
          models.map((model, m) => [
            model,
            { scope, result: { ...measured(provider.id, model), at: NOW + 1000 * n + m } },
          ]),
        )
        return [provider.id, { entries, revision: 0 }] as const
      }),
    )
    saveModelProbeCache(cache, providers)
    const restored = loadModelProbeCache()
    expect([...restored.keys()]).toEqual(Array.from({ length: 24 }, (_, i) => `p${24 - i}`))
    const latest = [...(restored.get('p24')?.entries.keys() ?? [])]
    expect(latest).toEqual(Array.from({ length: 256 }, (_, index) => `m${259 - index}`))
  })
})
