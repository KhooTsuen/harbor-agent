import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppConfig, ProviderCapabilityMatrix } from '@/types/backend'
import { ModelCapabilityList, type ModelCapabilityListProps } from '../ModelCapabilityList'
import {
  configWithDeclarations,
  declared,
  makeTesting,
  measured,
  provider,
} from './modelCapabilityFixtures'

const state = vi.hoisted(() => ({ config: null as Pick<AppConfig, 'capabilities'> | null }))
vi.mock('@/stores/useConfigStore', () => ({
  useConfigStore: (select: (s: typeof state) => unknown) => select(state),
}))

function useDeclarations(providers?: ProviderCapabilityMatrix['providers']) {
  state.config = configWithDeclarations(providers)
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  state.config = null
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(options: Partial<ModelCapabilityListProps> = {}): void {
  act(() => root.render(<ModelCapabilityList provider={provider} {...options} />))
}

function button(name: string, within: ParentNode = container): HTMLButtonElement {
  const target = [...within.querySelectorAll('button')].find(
    (element) =>
      !element.closest('[hidden]') &&
      (element.getAttribute('aria-label') ?? element.textContent?.trim()) === name,
  )
  if (!target) throw new Error(`找不到按钮：${name}`)
  return target
}

const text = (element: Node = container) => element.textContent?.replace(/\s+/g, ' ').trim() ?? ''
const click = (element: HTMLElement) => act(() => element.click())
const clickAsync = (element: HTMLElement) => act(async () => element.click())
const rowNames = () =>
  [...container.querySelectorAll('li button[aria-expanded]')].map((el) =>
    el.getAttribute('aria-label'),
  )
const detailName = (name: string) => `模型 ${name} 的能力详情`
const openList = () => {
  const summary = container.querySelector<HTMLButtonElement>('button[aria-expanded]')
  if (!summary) throw new Error('找不到能力摘要')
  click(summary)
  return summary
}

function edit(element: HTMLInputElement | HTMLSelectElement, value: string) {
  act(() => {
    if (element instanceof HTMLInputElement) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        element,
        value,
      )
      element.dispatchEvent(new Event('input', { bubbles: true }))
    } else {
      element.value = value
      element.dispatchEvent(new Event('change', { bubbles: true }))
    }
  })
}

function field<T extends HTMLInputElement | HTMLSelectElement>(name: string) {
  const label = [...container.querySelectorAll('label')].find(
    (element) => text(element.firstElementChild ?? element) === name,
  )
  if (!label?.control) throw new Error(`找不到表单字段：${name}`)
  return label.control as T
}

function comparison(label: string): HTMLTableCellElement[] {
  const row = [...container.querySelectorAll<HTMLTableRowElement>('table tbody tr')].find(
    (el) => el.cells[0].textContent === label,
  )
  if (!row) throw new Error(`找不到能力维度：${label}`)
  return [...row.cells].slice(1)
}

describe('服务商卡片的模型能力', () => {
  it('默认折叠。一键测试、重测全部和单模型重测使用约定的模型集合', () => {
    const testing = makeTesting()
    render({ testing })
    const summary = button('模型能力 · 4 个模型 · 4 个待确认')
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(rowNames()).toEqual([])
    expect(testing.start).not.toHaveBeenCalled()
    const quick = button('一键测试')
    expect(
      document.getElementById(quick.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toContain('可能计费')
    click(quick)
    expect(testing.start).toHaveBeenNthCalledWith(1, provider.models, 'pending')
    click(summary)
    expect(summary.getAttribute('aria-expanded')).toBe('true')
    expect(
      [...container.querySelectorAll('.model-capability-head .model-capability-cells span')].map(
        text,
      ),
    ).toEqual(['工具', '读图', '流式', '上下文'])
    click(button('重测全部'))
    click(button('重测模型 measured'))
    expect(testing.start).toHaveBeenNthCalledWith(2, provider.models, 'all')
    expect(testing.start).toHaveBeenNthCalledWith(3, ['measured'], 'all')
  })

  it('组合名称搜索和待确认筛选，仅考虑工具、读图声明及有效实测', () => {
    useDeclarations({ [provider.id]: { declared: declared({ tool_call: true, vision: false }) } })
    const testing = makeTesting({
      probes: new Map([
        ['measured', measured('measured', { tool_call: false, vision: true })],
        ['empty-probe', measured('empty-probe', { tool_call: null, vision: null })],
      ]),
      stale: new Set(['stale-result']),
    })
    render({ testing })
    click(button('模型能力 · 4 个模型 · 2 个待确认'))
    expect(text()).toContain('实测·未采纳')
    expect(text()).toContain('实测已过期')
    click(button('待确认'))
    expect(button('待确认').getAttribute('aria-pressed')).toBe('true')
    expect(rowNames()).toEqual(['stale-result', 'empty-probe'].map(detailName))
    const search = container.querySelector<HTMLInputElement>('input[aria-label="搜索模型名"]')
    if (!search) throw new Error('找不到搜索框')
    edit(search, ' EMPTY ')
    expect(rowNames()).toEqual([detailName('empty-probe')])
    edit(search, 'DECL')
    expect(text()).toContain('没有匹配的模型')
    click(button('全部'))
    expect(rowNames()).toEqual([detailName('declared')])
  })

  it('显示进度，停止后等待当前请求收尾，并保留队列消息', () => {
    const testing = makeTesting({
      progress: { completed: 1, total: 4, current: 'measured', stopping: false },
    })
    render({ testing })
    expect(button('一键测试').disabled).toBe(true)
    expect(text()).toContain('实测中 · 已完成 1/4 · 当前 measured')
    click(button('停止'))
    expect(testing.stop).toHaveBeenCalledOnce()
    render({
      testing: {
        ...testing,
        progress: { completed: 1, total: 4, current: 'measured', stopping: true },
      },
    })
    expect(button('停止').disabled).toBe(true)
    expect(text()).toContain('停止中 · 已完成 1/4 · 当前 measured · 正在等待当前模型请求结束')
    render({ testing: { ...testing, progress: undefined, message: '已停止 · 已完成 2/4' } })
    expect(text()).toContain('已停止 · 已完成 2/4')
    expect(button('一键测试').disabled).toBe(false)
  })

  it('CLI 只显示当前供应商声明，旧矩阵的同名记录不得填补缺失行', () => {
    const cli = { ...provider, kind: 'codex-cli' as const, models: ['declared'] }
    useDeclarations({ other: { declared: declared({ tool_call: true, vision: true }) } })
    const save = vi.fn().mockResolvedValue(true)
    render({ provider: cli, save })
    click(button('模型能力 · 1 个模型 · 1 个待确认'))
    click(button(detailName('declared')))
    expect(comparison('工具').map(text)).toEqual(['未确认'])
    useDeclarations({
      [provider.id]: { declared: declared({ tool_call: false }, { tool_call: 'preset' }) },
    })
    render({ provider: cli, save })
    expect(text()).toContain('不支持')
    expect(text()).toContain('内置预设')
    expect(text()).not.toMatch(/一键测试|重测|最近实测|能力覆盖/)
    expect(save).not.toHaveBeenCalled()
  })

  it('并排显示声明与实测及来源，只采纳确认且勾选的维度', async () => {
    useDeclarations({
      [provider.id]: {
        declared: declared(
          { tool_call: false, vision: true, streaming: false },
          { tool_call: 'override', vision: 'preset', streaming: 'preset' },
        ),
      },
    })
    const save = vi.fn().mockResolvedValue(true)
    const result = measured(
      'declared',
      { tool_call: true, vision: null, streaming: true },
      { vision: '限流或空结果' },
    )
    render({ testing: makeTesting({ probes: new Map([['declared', result]]) }), save })
    openList()
    click(button(detailName('declared')))
    expect(comparison('工具').map(text)).toEqual(['不支持手动', '支持实测未采纳与声明冲突'])
    expect(comparison('读图').map(text)).toEqual(['支持内置预设', '未确认限流或空结果'])
    expect(comparison('流式').map(text)).toEqual(['不支持内置预设', '支持实测未采纳与声明冲突'])
    const choices = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    expect(choices.map((choice) => text(choice.parentElement ?? choice))).toEqual([
      '工具调用：支持',
      '流式：支持',
    ])
    expect(button('采纳所选结果').disabled).toBe(true)
    click(choices[0])
    expect(save).not.toHaveBeenCalled()
    await clickAsync(button('采纳所选结果'))
    expect(save).toHaveBeenCalledExactlyOnceWith('declared', { tool_call: true })
    expect(text()).toContain('保存成功')
  })

  it('作用域过期后清除可采纳的旧结果，重新实测前无可采纳项', () => {
    const save = vi.fn().mockResolvedValue(true)
    const testing = makeTesting({
      probes: new Map([['declared', measured('declared', { tool_call: true })]]),
    })
    render({ testing, save })
    openList()
    click(button(detailName('declared')))
    const choice = container.querySelector<HTMLInputElement>('input[type="checkbox"]')
    if (!choice) throw new Error('找不到可采纳项')
    click(choice)
    render({
      testing: {
        ...testing,
        probes: new Map(),
        stale: new Set(['declared']),
        staleProbes: testing.probes,
        catalogAt: Date.now() - 86_400_000,
        catalogStale: true,
      },
      save,
    })
    expect(container.querySelector('input[type="checkbox"]')).toBeNull()
    expect(text()).toContain('结果已过期，请重测')
    expect(text()).toContain('上次实测')
    expect(text()).toMatch(/服务商清单.*已过期/)
    expect(save).not.toHaveBeenCalled()
  })

  it('只显式保存有变动的字段，校验正整数，恢复时清除全部已有维度并反馈失败', async () => {
    const configured = {
      ...provider,
      models: ['declared'],
      modelCapabilities: { declared: { tool_call: false, context_window: 8000, search: true } },
    }
    const save = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('disk'))
    render({ provider: configured, testing: makeTesting(), save })
    openList()
    click(button(detailName('declared')))
    const tools = field<HTMLSelectElement>('工具调用')
    const context = field<HTMLInputElement>('上下文容量（tokens）')
    expect(tools.value).toBe('false')
    expect(context.value).toBe('8000')
    edit(tools, '')
    edit(context, '1.5')
    expect(button('保存覆盖').disabled).toBe(true)
    expect(context.getAttribute('aria-invalid')).toBe('true')
    edit(context, '')
    edit(field<HTMLInputElement>('输出上限（tokens）'), '512')
    expect(save).not.toHaveBeenCalled()
    await clickAsync(button('保存覆盖'))
    expect(save).toHaveBeenNthCalledWith(1, 'declared', {
      tool_call: null,
      context_window: null,
      max_output: 512,
    })
    expect(text()).toContain('保存成功')
    await clickAsync(button('恢复默认'))
    expect(save).toHaveBeenNthCalledWith(2, 'declared', {
      tool_call: null,
      context_window: null,
      search: null,
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('保存失败')
    await clickAsync(button('恢复默认'))
    expect(save).toHaveBeenCalledTimes(3)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('保存失败')
  })
})
