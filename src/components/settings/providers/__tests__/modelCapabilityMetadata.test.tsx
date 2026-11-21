import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { ProviderModelMetadata } from '@/types/backend'
import { ModelCapabilityList } from '../ModelCapabilityList'
import { makeTesting, provider } from './modelCapabilityFixtures'

vi.mock('@/stores/useConfigStore', () => ({
  useConfigStore: (select: (state: { config: null }) => unknown) => select({ config: null }),
}))

it('排除明确非聊天模型，保留未知别名和批量入口', () => {
  const metadata = new Map<string, ProviderModelMetadata>([
    ['declared', { kind: 'chat', tool_call: false, vision: true }],
    ['measured', { kind: 'embedding' }],
    ['stale-result', { kind: 'other' }],
  ])
  const testing = makeTesting({ metadata })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const click = (name: string) => {
    const button = [...container.querySelectorAll('button')].find(
      (el) => (el.getAttribute('aria-label') ?? el.textContent) === name,
    )
    if (!button) throw new Error(`找不到按钮：${name}`)
    act(() => button.click())
    return button
  }
  try {
    act(() => root.render(<ModelCapabilityList provider={provider} testing={testing} />))
    click('模型能力 · 4 个模型 · 2 个待确认')
    expect(container.textContent).toContain('向量嵌入 · 服务商声明')
    expect(click('重测模型 measured').disabled).toBe(true)
    expect(testing.start).not.toHaveBeenCalled()
    click('模型 measured 的能力详情')
    expect(container.textContent).toContain('模型类型：向量嵌入（服务商声明）')
    expect(container.textContent).toContain('不适用（聊天能力探测）')
    click('待确认')
    expect(
      [...container.querySelectorAll('li button[aria-expanded]')].map((el) =>
        el.getAttribute('aria-label'),
      ),
    ).toEqual(['模型 stale-result 的能力详情', '模型 empty-probe 的能力详情'])
    click('重测模型 stale-result')
    click('重测模型 empty-probe')
    click('一键测试')
    click('重测全部')
    expect(testing.start).toHaveBeenCalledTimes(4)
    expect(testing.start).toHaveBeenNthCalledWith(1, ['stale-result'], 'all')
    expect(testing.start).toHaveBeenNthCalledWith(2, ['empty-probe'], 'all')
    expect(testing.start).toHaveBeenNthCalledWith(3, provider.models, 'pending')
    expect(testing.start).toHaveBeenNthCalledWith(4, provider.models, 'all')
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})
