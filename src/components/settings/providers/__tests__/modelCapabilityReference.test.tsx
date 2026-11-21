import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { ModelCapabilityInfo } from '@/types/backend'
import { ModelCapabilityRow, type CapabilityRowData } from '../ModelCapabilityRow'
import { declared, measured } from './modelCapabilityFixtures'

const model = 'gpt-6.2-sol'
const officialReference: NonNullable<ModelCapabilityInfo['officialReference']> = {
  context_window: 1_050_000,
  max_input: 922_000,
  max_output: 128_000,
  vision: true,
  docsUrl: `https://developers.openai.com/api/docs/models/${model}.md`,
}

function inspect(
  row: Omit<CapabilityRowData, 'model' | 'stale'>,
  check: (el: HTMLElement) => void,
) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    act(() =>
      root.render(
        <ModelCapabilityRow
          row={{ model, stale: false, ...row }}
          test={{ running: false, disabled: false, costId: 'cost', retry: vi.fn() }}
          save={vi.fn()}
          saving={false}
        />,
      ),
    )
    check(container)
  } finally {
    act(() => root.unmount())
    container.remove()
  }
}

function openDetails(container: HTMLElement) {
  const button = container.querySelector<HTMLButtonElement>('button[aria-expanded]')
  if (!button) throw new Error('找不到模型详情按钮')
  act(() => button.click())
}

function cells(container: HTMLElement, label: string) {
  const row = [...container.querySelectorAll('tbody tr')].find(
    (el) => el.querySelector('th')?.textContent === label,
  )
  return [...(row?.querySelectorAll('td') ?? [])].map((el) => el.textContent)
}

describe('设置页的模型官方参考', () => {
  it('主列优先显示手动值，详情保留官方参考、预设来源和实测', () => {
    const info = {
      ...declared(
        { context_window: 8000, max_output: 512, vision: false },
        {
          context_window: 'override',
          max_output: 'preset',
          vision: 'override',
        },
      ),
      officialReference,
    }
    inspect({ info, probe: measured(model, { vision: true, streaming: true }) }, (container) => {
      const summary = container.querySelector('.model-capability-row')
      expect(summary?.textContent).toContain('上下文8,000手动')
      expect(summary?.textContent).toContain('读图不支持手动')
      expect(summary?.textContent).toContain('流式支持实测·未采纳')
      expect(summary?.textContent).toContain('工具未确认')
      openDetails(container)
      expect(container.querySelector('a')?.getAttribute('href')).toBe(officialReference.docsUrl)
      expect(container.textContent).toContain('中转站上限未验证')
      expect(container.textContent).toContain('能力随 API 端点而异，中转站以所配接口的实测为准。')
      expect(container.textContent).toContain(
        '最大输入 922,000 · 最大输出 128,000 tokens · 图片输入：支持',
      )
      expect(cells(container, '上下文')).toEqual(['8,000 tokens手动', '未测试'])
      expect(cells(container, '输出上限')).toEqual(['512 tokens内置预设', '未测试'])
      expect(cells(container, '读图')).toEqual(['不支持手动', '支持实测未采纳与声明冲突'])
    })
  })

  it('按手动、实测、服务商声明、预设及官方参考的顺序呈现，并保留详情来源', () => {
    const info = {
      ...declared(
        { tool_call: true, vision: false, streaming: true, context_window: 8000 },
        { tool_call: 'preset', vision: 'preset', streaming: 'preset', context_window: 'preset' },
      ),
      officialReference,
    }
    inspect(
      {
        info,
        overrides: { tool_call: false },
        probe: measured(model, { tool_call: true, vision: true }),
        metadata: {
          tool_call: true,
          vision: false,
          streaming: false,
          context_window: 32_000,
          max_output: 2048,
        },
      },
      (container) => {
        const summary = container.querySelector('.model-capability-row')?.textContent
        expect(summary).toContain('工具不支持手动')
        expect(summary).toContain('读图支持实测·未采纳')
        expect(summary).toContain('流式不支持服务商声明')
        expect(summary).toContain('上下文32,000服务商声明')
        openDetails(container)
        expect(container.querySelector('a')?.getAttribute('href')).toBe(officialReference.docsUrl)
        expect([...container.querySelectorAll('thead th')].map((el) => el.textContent)).toEqual([
          '能力',
          '现有声明',
          '最近实测',
          '服务商声明',
        ])
        expect(cells(container, '工具')).toEqual(['不支持手动', '支持实测未采纳与声明冲突', '支持'])
        expect(cells(container, '流式')).toEqual(['支持内置预设', '未确认', '不支持'])
        expect(cells(container, '上下文')).toEqual([
          '8,000 tokens内置预设',
          '未测试',
          '32,000 tokens',
        ])
        expect(cells(container, '输出上限')).toEqual(['未确认', '未测试', '2,048 tokens'])
      },
    )
  })

  it.each(['error', 'connection', 'dimension'] as const)(
    '用悬停和详情显示未确认原因（%s）',
    (source) => {
      const reason = '触发限流：' + 'x'.repeat(180)
      const probe = measured(
        model,
        {},
        source === 'dimension'
          ? { tool_call: reason }
          : source === 'connection'
            ? { connection: reason }
            : {},
      )
      probe.ok = source === 'dimension'
      if (source === 'error') probe.error = reason
      inspect({ info: { ...declared({}), officialReference }, probe }, (container) => {
        const summary = container.querySelector('.model-capability-row')
        expect(summary?.textContent).toContain('工具未确认')
        expect(summary?.textContent).toContain('上下文1,050,000官方参考')
        expect(summary?.textContent).not.toContain(reason)
        expect(summary?.querySelector('[title]')?.getAttribute('title')).toBe(reason)
        openDetails(container)
        expect(cells(container, '上下文')).toEqual(['未确认', '未测试'])
        expect(cells(container, '读图')).toEqual(['未确认', '未确认'])
        expect(container.querySelector('input[type="checkbox"]')).toBeNull()
        expect(container.textContent).toContain(reason)
      })
    },
  )
})
