import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { useUIStore } from '@/stores/useUIStore'
import { button, setupTaskRow, task } from './taskRowFixture'

vi.mock('@/lib/safetyApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/safetyApi')>()
  return {
    ...actual,
    taskDiagnose: async (id: string) => {
      h.calls.push(id)
      return {
        title: '重构执行引擎',
        status: 'failed',
        conclusion: h.replies[0] ?? '上一轮出错了：供应商 401',
        text: '任务：重构执行引擎',
      }
    },
  }
})

/* AG-035：「诊断」是**按需**拉的一份报告 —— 这里用假的桥替身，别的测试不受影响 */
const h = vi.hoisted(() => ({ calls: [] as string[], replies: [] as string[] }))

describe('任务行 / 卡住步骤与诊断', () => {
  const { draw } = setupTaskRow()

  it('在卡住步骤旁显示预算、台账重试和恢复操作，将旧错误单列为历史', () => {
    const resume = vi.fn()
    const el = draw(
      task({
        pauseReason: 'budget',
        budgetHit: { reason: 'maxSteps', label: '轮数上限', used: 50, limit: 50 },
        retries: 2,
        resumeCount: 1,
        errors: [{ at: 1001, message: '旧错误' }],
      }),
      { resume },
    )
    act(() => el.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())
    const section = el.querySelector<HTMLElement>('section[aria-label="卡住步骤"]')!
    expect(section.textContent).toContain('下一步：修改')
    expect(section.textContent).toContain('停下原因：已达到轮数上限（50 / 50）')
    expect(section.textContent).toContain('自动重试 2 次 · 手动恢复 1 次')
    expect(section.textContent).not.toContain('旧错误')
    expect(el.querySelector('details')?.textContent).toContain('历史错误（最近 1 条）')
    expect(button(section, '停止')).toBeTruthy()
    act(() => button(section, '继续')?.click())
    expect(resume).toHaveBeenCalledOnce()
    act(() => button(section, '调整预算')?.click())
    expect(section.querySelector('input[aria-label="轮数"]')).not.toBeNull()
  })

  it('等待确认不借用旧暂停原因；脱敏诊断包打开现有数据设置', () => {
    const { settingsOpen, settingsTab } = useUIStore.getState()
    try {
      const el = draw(task({ status: 'waiting_user', pauseReason: 'loop', retries: 0 }))
      act(() => el.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())
      const section = el.querySelector<HTMLElement>('section[aria-label="卡住步骤"]')!
      expect(section.textContent).toContain('等待你的回复或确认')
      expect(section.textContent).toContain('自动重试 0 次')
      expect(section.textContent).not.toContain('重复执行')
      expect(button(section, '定位到对话')).toBeTruthy()
      act(() => button(section, '脱敏诊断包')?.click())
      expect(useUIStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'data' })
    } finally {
      useUIStore.setState({ settingsOpen, settingsTab })
    }
  })

  it('失败状态不提供继续', () => {
    const el = draw(task({ status: 'failed' }))
    expect(button(el, '继续')).toBeUndefined()
  })

  it('★ 诊断是按需拉的 —— 不点就不请求（AG-030：不默认刷屏）', () => {
    h.calls = []
    const el = draw(task({ status: 'failed' }))
    act(() => el.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())
    expect(h.calls.length).toBe(0)
    expect(el.textContent).not.toContain('上一轮出错了')
  })

  it('★ 点「诊断」→ 拉报告、显示结论与全文；再点收起', async () => {
    h.calls = []
    h.replies = ['上一轮出错了：供应商 401']
    const el = draw(task({ status: 'failed' }))
    act(() => el.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())

    await act(async () => {
      button(el, '诊断')?.click()
    })
    expect(h.calls).toEqual(['task-1'])
    expect(el.textContent).toContain('上一轮出错了：供应商 401')
    expect(el.textContent).toContain('任务：重构执行引擎')
    /* 报告里那行元信息（模型/授权/检查点）也在 */
    expect(el.textContent).toContain('模型')

    await act(async () => {
      button(el, '收起诊断')?.click()
    })
    expect(el.textContent).not.toContain('上一轮出错了')
    /* 收起来之后不重新请求 —— 报告还在手上 */
    expect(h.calls.length).toBe(1)
  })
})
