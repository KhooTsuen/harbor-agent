import { createRequire } from 'node:module'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { ModelCapabilityInfo, ProviderCapabilityMatrix, ProviderConfig } from '@/types/backend'
import { parseProviderModelList } from '@/lib/providerModelMetadata'
import { ModelContextBudget } from '../ModelContextBudget'
import type { CapabilityRowData } from '../modelCapabilityDisplay'

const state = vi.hoisted(() => ({ config: null as { context: { baseTokens: number } } | null }))
vi.mock('@/stores/useConfigStore', () => ({
  useConfigStore: (select: (store: typeof state) => unknown) => select(state),
}))

const require_ = createRequire(import.meta.url)
const { effectiveBaseTokens } = require_('../../../../../electron/core/context-window.cjs') as {
  effectiveBaseTokens: (input: {
    config: NonNullable<typeof state.config>
    provider: Partial<ProviderConfig>
    model: string
  }) => number
}
const { forProviders } = require_('../../../../../electron/core/provider-capabilities.cjs') as {
  forProviders: (providers: Partial<ProviderConfig>[]) => ProviderCapabilityMatrix
}

function renderBudget(row: CapabilityRowData) {
  const element = document.createElement('div')
  element.innerHTML = renderToStaticMarkup(<ModelContextBudget row={row} />)
  return element.textContent
}

function matrixRow(model: string, overrides: Partial<ProviderConfig> = {}) {
  const provider = { id: 'test', models: [model], ...overrides }
  const info: ModelCapabilityInfo = forProviders([provider]).providers![provider.id]![model]!
  return { provider, row: { model, info, stale: false, providerKind: provider.kind } }
}

it.each([
  ['gpt-4o', 0, undefined, '102,400', '按内置预设窗口计算'],
  ['gpt-4o', 32_000, undefined, '32,000', '按内置预设窗口计算'],
  ['gpt-4o', 200_000, 32_001, '25,600', '按手填窗口计算'],
  ['gpt-4o', 0, 1_000, '800', '按手填窗口计算'],
  ['gpt-4o', 100, undefined, '100', '按内置预设窗口计算'],
  ['gpt-4o', 100.125_25, undefined, '100.12525', '按内置预设窗口计算'],
  ['gpt-4o', 0, 1, '16,384', '窗口的 80% 向下取整为 0，采用默认预算'],
  ['gpt-6.2-sol', 0, undefined, '16,384', '窗口未知，采用默认预算'],
  ['gpt-6.2-sol', 32_000, undefined, '32,000', '窗口未知，采用全局上限'],
] as const)('和实际内核预算一致：%s / %i / %s', (model, baseTokens, manual, expected, source) => {
  const { provider, row } = matrixRow(model, {
    modelCapabilities: manual === undefined ? undefined : { [model]: { context_window: manual } },
  })
  state.config = { context: { baseTokens } }
  const actual = effectiveBaseTokens({ config: state.config, provider, model })
  const numberFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 21 })
  expect(numberFormat.format(actual)).toBe(expected)
  const text = renderBudget({ ...row, metadata: { context_window: 999_999 } })
  expect(text).toContain(`Harbor 基础上下文预算：${expected} tokens（${source}）`)
  expect(text).toContain(
    baseTokens === 0
      ? '全局上下文配置：0（跟随模型窗口）'
      : `全局上下文配置：${numberFormat.format(baseTokens)} tokens（上限）`,
  )
  expect(text).not.toContain('999,999')
  expect(text).not.toContain('1,050,000')
})

it('Ollama 模型声明窗口不会填充未知的运行值', () => {
  state.config = { context: { baseTokens: 0 } }
  const { row } = matrixRow('qwen3')
  const data = { ...row, metadata: { context_window: 131_072 } }
  const text = renderBudget({ ...data, chatPath: '/gateway/ollama/api/chat' })
  expect(text).toContain('Harbor 基础上下文预算：16,384 tokens')
  expect(text).toContain('Ollama 运行上下文：未知（未取得已加载模型的运行快照）')
  expect(text).not.toContain('131,072')
  expect(renderBudget({ ...data, chatPath: '/v1/chat/completions' })).not.toContain('Ollama')
  expect(renderBudget({ ...data, chatPath: '/../api/chat' })).not.toContain('Ollama')
})

it('独立渲染清单返回的运行值与采样时间，预算不受影响', () => {
  state.config = { context: { baseTokens: 0 } }
  const { row } = matrixRow('qwen3')
  const sampledAt = new Date('2026-01-01T08:30:00Z')
  const runtime = { context_length: 4096, sampled_at: sampledAt.getTime() }
  const list = (sample: unknown) =>
    parseProviderModelList({
      ok: true,
      models: [row.model],
      metadata: { [row.model]: { context_window: 131_072, ollama_runtime_context: sample } },
    })
  const metadata = list(runtime).metadata?.[row.model]
  expect(metadata).toEqual({ context_window: 131_072, ollama_runtime_context: runtime })
  const text = renderBudget({ ...row, metadata, chatPath: '/api/chat' })
  expect(text).toContain('Harbor 基础上下文预算：16,384 tokens')
  expect(text).toContain('Ollama 运行上下文：4,096 tokens（采样于')
  expect(text).toContain(sampledAt.toLocaleString('zh-CN'))
  expect(text).toContain('非实时')
  for (const sample of [
    { context_length: '4096', sampled_at: runtime.sampled_at },
    { context_length: 4096 },
    { context_length: 4096, sampled_at: Number.MAX_SAFE_INTEGER },
  ]) {
    expect(list(sample).metadata?.[row.model]?.ollama_runtime_context).toBeUndefined()
  }
})

it('没有读取全局配置时不把未知冒充默认值', () => {
  state.config = null
  const { row } = matrixRow('gpt-4o')
  expect(renderBudget(row)).toContain('Harbor 基础上下文预算：未确认')
  expect(renderBudget(row)).toContain('全局上下文配置：未读取')
})

it('CLI 矩阵隐藏按模型名命中的预设，无法确认内核窗口时不显示猜测值', () => {
  state.config = { context: { baseTokens: 0 } }
  const { provider, row } = matrixRow('gpt-4o', { kind: 'codex-cli' })
  expect(row.info.caps.context_window).toBeNull()
  expect(effectiveBaseTokens({ config: state.config, provider, model: row.model })).toBe(102_400)
  expect(renderBudget(row)).toContain('Harbor 基础上下文预算：未确认')
  const manual = matrixRow(row.model, {
    kind: 'codex-cli',
    modelCapabilities: { [row.model]: { context_window: 32_000 } },
  })
  expect(renderBudget(manual.row)).toContain(
    'Harbor 基础上下文预算：25,600 tokens（按手填窗口计算）',
  )
})
