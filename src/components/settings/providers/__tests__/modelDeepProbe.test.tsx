import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppConfig } from '@/types/backend'
import { ModelCapabilityList } from '../ModelCapabilityList'
import { makeTesting, provider } from './modelCapabilityFixtures'

const state = vi.hoisted(() => ({
  config: null as Partial<Pick<AppConfig, 'capabilities' | 'providers'>> | null,
}))
vi.mock('@/stores/useConfigStore', () => ({
  useConfigStore: Object.assign((select: (s: typeof state) => unknown) => select(state), {
    getState: () => state,
  }),
}))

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
  vi.unstubAllGlobals()
})

function render(testing: ReturnType<typeof makeTesting>) {
  act(() => root.render(<ModelCapabilityList provider={provider} testing={testing} />))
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
const detailName = (name: string) => `模型 ${name} 的能力详情`
const openList = () => click(button('模型能力 · 4 个模型 · 4 个待确认'))

describe('模型能力专项检测', () => {
  it('仅在用户点击专项按钮后调用桥，显示费用和两种限额证据', async () => {
    state.config = { providers: [provider] }
    const testing = makeTesting()
    const probeProvider = vi.fn().mockResolvedValue({
      ok: true,
      at: Date.now(),
      providerId: provider.id,
      model: 'measured',
      mode: 'context_limit',
      results: {},
      notes: {},
      limit: {
        attempted: [4096, 16384],
        lowerBound: 3050,
        upstreamMax: 8192,
        upstreamKind: 'context',
      },
    })
    vi.stubGlobal('workbench', { providerProbeModes: true, probeProvider })
    render(testing)
    openList()
    click(button(detailName('measured')))
    expect(probeProvider).not.toHaveBeenCalled()
    const control = button('检测模型 measured 的上下文限额')
    expect(
      document.getElementById(control.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toContain('可能按 token 计费')
    await clickAsync(control)
    expect(probeProvider).toHaveBeenCalledExactlyOnceWith(provider.id, 'measured', 'context_limit')
    expect(testing.start).not.toHaveBeenCalled()
    expect(text()).toContain('已通过下界 ≥ 3,050 输入 tokens')
    expect(text()).toContain('上游明示上下文总上限 8,192 tokens')
  })
})
