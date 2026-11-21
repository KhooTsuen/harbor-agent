import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppConfig, ModelProbeResult, ProviderConfig } from '@/types/backend'

const mocks = vi.hoisted(() => ({ list: vi.fn(), probe: vi.fn(), push: vi.fn() }))
vi.mock('@/lib/providerApi', () => ({ listProviderModels: mocks.list }))
vi.mock('@/lib/providerProbeApi', () => ({ probeProviderModel: mocks.probe }))
vi.mock('@/lib/backend', () => ({ isElectron: true, pushConfig: mocks.push }))
vi.mock('@/stores/useAppStore', () => ({}))

import { patchModelCapabilities } from '@/lib/modelCapabilityOverrides'
import { useConfigStore } from '@/stores/useConfigStore'
import { configuredProvider, modelProbeView, useModelProbeStore } from '@/stores/useModelProbeStore'

function provider(id: string, models = ['shared', 'other']): ProviderConfig {
  return {
    id,
    name: id,
    baseUrl: `https://${id}.example.test/v1`,
    apiKey: '••••••••',
    hasKey: true,
    credentialRef: id,
    enabled: true,
    chatPath: '/chat/completions',
    models,
  }
}

function measured(id: string, model: string, vision: boolean | null = true): ModelProbeResult {
  return {
    ok: true,
    providerId: id,
    model,
    at: Date.now(),
    results: { tool_call: true, vision, streaming: true },
    notes: {},
  }
}

function holdResult() {
  let resolve!: (value: ModelProbeResult) => void
  const promise = new Promise<ModelProbeResult>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function getProvider(id: string) {
  const result = configuredProvider(id)
  if (!result) throw new Error(`缺少测试服务商 ${id}`)
  return result
}

const start = (id: string, models = ['shared', 'other'], mode?: 'all' | 'pending') =>
  useModelProbeStore.getState().start(id, models, mode)
const view = (id: string, now = Date.now()) =>
  modelProbeView(getProvider(id), useModelProbeStore.getState().providers.get(id), now)

beforeEach(() => {
  vi.resetAllMocks()
  useModelProbeStore.setState({ providers: new Map() })
  useConfigStore.setState({
    config: { providers: [provider('first'), provider('second')] } as AppConfig,
  })
  mocks.probe.mockImplementation(async (id: string, model: string) => measured(id, model))
  mocks.push.mockImplementation(async (patch: Partial<AppConfig>) => ({
    ...useConfigStore.getState().config,
    ...patch,
  }))
})

describe('模型能力检测队列', () => {
  it('允许无密钥本机模型，保留声明并只跳过明确非聊天模型', async () => {
    await useConfigStore.getState().updateProvider('first', {
      baseUrl: 'http://127.0.0.1:11434/v1',
      hasKey: false,
      apiKey: '',
    })
    mocks.list.mockResolvedValue({
      ok: true,
      models: ['tiny-custom', 'arbitrary-vector', 'unclassified'],
      metadata: {
        'tiny-custom': { context_window: 4096, vision: false },
        'arbitrary-vector': { kind: 'embedding' },
        unclassified: { kind: 'other' },
      },
    })
    await expect(useModelProbeStore.getState().pull('first')).resolves.toEqual({
      ok: true,
      count: 3,
    })
    await vi.waitFor(() => expect(view('first').progress).toBeUndefined())
    expect(mocks.probe.mock.calls).toEqual([
      ['first', 'tiny-custom'],
      ['first', 'unclassified'],
    ])
    expect(view('first').metadata?.get('tiny-custom')).toEqual({
      context_window: 4096,
      vision: false,
    })
    expect(view('second').metadata).toBeUndefined()
    expect(getProvider('first').modelCapabilities).toBeUndefined()
    await useConfigStore.getState().updateProvider('first', { baseUrl: 'http://localhost:1234/v1' })
    expect(view('first').metadata).toBeUndefined()
  })

  it('拉取后先保存模型列表，只测本次拉回且没有完整结果的模型', async () => {
    mocks.list.mockResolvedValue({ ok: true, models: ['shared', 'new-model'] })
    mocks.probe.mockImplementation(async (id: string, model: string) => {
      expect(getProvider(id).models).toContain(model)
      return measured(id, model)
    })
    const queue = useModelProbeStore.getState()
    await expect(queue.pull('first')).resolves.toEqual({ ok: true, count: 2 })
    await vi.waitFor(() => expect(view('first').progress).toBeUndefined())
    expect(getProvider('first').models).toEqual(['shared', 'other', 'new-model'])
    expect(mocks.probe.mock.calls).toEqual([
      ['first', 'shared'],
      ['first', 'new-model'],
    ])
    await queue.pull('first')
    expect(mocks.probe).toHaveBeenCalledTimes(2)
  })

  it('停止保留当前模型的结果并跳过余下任务，重复启动或拉取不会发额外请求', async () => {
    const held = holdResult()
    mocks.probe.mockReturnValueOnce(held.promise)
    const running = start('first', ['shared', 'other', 'shared'])
    await start('first', ['other'], 'all')
    await expect(useModelProbeStore.getState().pull('first')).resolves.toMatchObject({ ok: false })
    useModelProbeStore.getState().stop('first')
    expect(view('first').progress).toMatchObject({ stopping: true, completed: 0, total: 2 })
    held.resolve(measured('first', 'shared'))
    await running
    expect(view('first').message).toContain('已检测 1 / 2')
    expect(view('first').probes.get('shared')?.results.vision).toBe(true)
    expect(mocks.probe.mock.calls).toEqual([['first', 'shared']])
    expect(mocks.list).not.toHaveBeenCalled()
  })

  it('分开保存两家同名模型结果，部分未确认可重试，重测只作用于指定模型', async () => {
    mocks.probe.mockResolvedValueOnce(measured('first', 'shared', null))
    await start('first', ['shared'])
    mocks.probe.mockResolvedValueOnce(measured('second', 'shared', false))
    await start('second', ['shared'])
    expect(view('first').probes.get('shared')?.results.vision).toBeNull()
    expect(view('second').probes.get('shared')?.results.vision).toBe(false)
    await start('first', ['shared'])
    await start('second', ['shared'])
    await start('second', ['shared'], 'all')
    expect(mocks.probe.mock.calls).toEqual([
      ['first', 'shared'],
      ['second', 'shared'],
      ['first', 'shared'],
      ['second', 'shared'],
    ])
  })

  it('接口切换时作废旧证据，停止旧队列并丢掉迟到结果', async () => {
    await start('first', ['shared'])
    const held = holdResult()
    mocks.probe.mockReturnValueOnce(held.promise)
    const running = start('first', ['other', 'shared'], 'all')
    await useConfigStore
      .getState()
      .updateProvider('first', { baseUrl: 'https://changed.example.test/v1' })
    expect(view('first').stale.has('shared')).toBe(true)
    expect(view('first').probes.size).toBe(0)
    expect(view('first').progress?.stopping).toBe(true)
    held.resolve(measured('first', 'other'))
    await running
    expect(view('first').probes.size).toBe(0)
    expect(mocks.probe).toHaveBeenCalledTimes(2)
    await start('first', ['shared'])
    expect(view('first', Date.now() + 25 * 60 * 60 * 1000).stale.has('shared')).toBe(true)
  })

  it('清单保存失败时不启动任何模型请求', async () => {
    mocks.list.mockResolvedValue({ ok: true, models: ['new-model'] })
    mocks.push.mockResolvedValue(null)
    await expect(useModelProbeStore.getState().pull('first')).resolves.toMatchObject({ ok: false })
    expect(mocks.probe).not.toHaveBeenCalled()
    expect(getProvider('first').models).not.toContain('new-model')
  })

  it('保存只合并所选模型的指定维度，并发变更和恢复默认都不串服务商', async () => {
    const { updateProvider } = useConfigStore.getState()
    const save = (id: string, model: string, patch: Parameters<typeof patchModelCapabilities>[2]) =>
      updateProvider(id, (current) => patchModelCapabilities(current, model, patch))
    await Promise.all([
      save('first', 'shared', { context_window: 128_000 }),
      save('first', 'shared', { vision: true }),
      save('first', 'other', { tool_call: false }),
      save('second', 'shared', { vision: false }),
    ])
    expect(getProvider('first').modelCapabilities).toEqual({
      shared: { context_window: 128_000, vision: true },
      other: { tool_call: false },
    })
    await save('first', 'shared', { context_window: null, vision: null })
    expect(getProvider('first').modelCapabilities).toEqual({ other: { tool_call: false } })
    expect(getProvider('second').modelCapabilities).toEqual({ shared: { vision: false } })
    await expect(save('first', 'removed', { vision: true })).resolves.toBe(false)
  })
})
