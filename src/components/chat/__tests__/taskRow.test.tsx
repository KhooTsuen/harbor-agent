import { act } from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { button, setupTaskRow, task } from './taskRowFixture'

const SRC = join(__dirname, '..', '..', '..')

describe('AG-028 / 任务行（真渲染）', () => {
  const { draw } = setupTaskRow()

  it('★ 暂停的任务有「继续」，点下去真的回调', () => {
    let resumed = 0
    const el = draw(task({ status: 'paused' }), {
      resume: () => {
        resumed += 1
      },
    })
    const btn = button(el, '继续')
    expect(btn).toBeTruthy()
    act(() => btn?.click())
    expect(resumed).toBe(1)
  })

  it('★ 点「放弃」也真的回调', () => {
    let gave = 0
    const el = draw(task({ status: 'paused' }), {
      giveUp: () => {
        gave += 1
      },
    })
    const btn = button(el, '放弃')
    expect(btn).toBeTruthy()
    act(() => btn?.click())
    expect(gave).toBe(1)
  })

  it('运行中的任务不给「继续」（那会平白再起一轮），但可以放弃', () => {
    const el = draw(task({ status: 'running' }))
    expect(button(el, '继续')).toBeUndefined()
    expect(button(el, '放弃')).toBeTruthy()
  })

  it('已经结束的任务不再给这两个按钮', () => {
    for (const status of ['completed', 'cancelled'] as const) {
      const el = draw(task({ status }))
      expect(button(el, '继续')).toBeUndefined()
      expect(button(el, '放弃')).toBeUndefined()
    }
  })

  it('★ 点任务标题展开详情，单独的「定位到对话」按钮才跳转', () => {
    let opened = 0
    const el = draw(task(), {
      open: () => {
        opened += 1
      },
    })
    const title = el.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')!
    act(() => title.click())
    expect(title.getAttribute('aria-expanded')).toBe('true')
    expect(opened).toBe(0)
    act(() => button(el, '定位到对话')?.click())
    expect(opened).toBe(1)
    act(() => title.click())
    expect(title.getAttribute('aria-expanded')).toBe('false')
  })

  it('★ 收起时先显示状态原因，再显示当前步骤', () => {
    const el = draw(
      task({
        pauseReason: 'budget',
        budgetHit: { reason: 'maxSteps', label: '轮数上限', used: 50, limit: 50 },
      }),
    )
    expect(el.textContent).toContain('已暂停 · 达到轮数上限')
    expect(el.textContent).toContain('下一步：修改')
  })
  it('★ 默认不显示运行细节（AG-030：Tool 数 / 历时 / 更新时间压进详情里）', () => {
    const el = draw(task({ steps: [{ at: 1, tool: 'read_file', ok: true, ms: 5, summary: 'x' }] }))
    expect(el.textContent).not.toContain('Tool')
    expect(el.textContent).not.toContain('历时')
    expect(el.textContent).not.toContain('更新')

    act(() => el.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())
    expect(el.textContent).toContain('1 Tool')
    expect(el.textContent).toContain('历时')
    expect(el.textContent).toContain('更新')
  })

  it('★ 零值不显示（「改了 0 个文件」是噪音）', () => {
    const el = draw(task({ changedFiles: [] }))
    expect(el.textContent).not.toContain('改了')

    const el2 = draw(task({ changedFiles: [{ path: 'a.ts', at: 1 }] }))
    expect(el2.textContent).toContain('改了 1 个文件')
  })

  it('计划与时间线在任务展开后还要分别按需展开', () => {
    /* 当前步骤在收起时本来就显示（那是 AG-028 要求的一行），
       所以用一个只有时间线里才会出现的 Tool 摘要当探针。 */
    const el = draw(
      task({ steps: [{ at: 2, tool: 'read_file', ok: true, ms: 5, summary: '读了配置文件' }] }),
    )
    expect(el.textContent).not.toContain('读了配置文件')
    const detail = el.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')
    expect(detail).toBeTruthy()
    act(() => detail?.click())
    expect(el.textContent).not.toContain('读了配置文件')
    expect(el.textContent).not.toContain('1. 分析')
    act(() => button(el, '计划')?.click())
    expect(el.textContent).toContain('1. 分析')
    expect(el.textContent).not.toContain('读了配置文件')
    act(() => button(el, '时间线')?.click())
    expect(el.textContent).toContain('读了配置文件')
  })

  it('★ 环境变化那句不再说「你离开之后」（2026-10-03 用户被这个词带偏过）', () => {
    /*
     * 用户把它理解成「我离开电脑之后文件被改过」，去查了一圈是不是被人动了。
     * 它其实是**任务级**的检查：任务停下来之后，它改过的文件被谁动过
     * （`core/task-resume.cjs` 的 checkEnvironment）—— 和「用户离开电脑」无关。
     */
    const record = task({ status: 'paused' })
    const el = draw(
      record,
      {},
      {
        ...record,
        envChanged: ['E:/demo/run.js'],
        progress: { done: 1, total: 2, current: 1 },
        canResume: true,
      },
    )
    const detail = el.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')
    act(() => detail?.click())
    const text = el.textContent ?? ''
    expect(text).toContain('这个任务暂停之后 1 个文件被改过（run.js）')
    expect(text).toContain('接着做之前它会先重读')
    expect(text).not.toContain('你离开之后')
  })

  /* Phase 5：任务行要显示**真实执行步数** —— 真渲染才验得了「计划没勾也照样显示」 */
  it('★ 计划一条没勾时，任务行仍显示真实执行步数（不再只卡在 0/N）', () => {
    const el = draw(
      task({
        plan: ['[ ] 一', '[ ] 二', '[ ] 三'],
        steps: [
          { at: 1, tool: 'read_file', ok: true, ms: 5, summary: 'a' },
          { at: 2, tool: 'run_shell', ok: true, ms: 9, summary: 'b' },
          { at: 3, tool: 'edit_file', ok: true, ms: 3, summary: 'c' },
        ],
      }),
    )
    expect(el.textContent).toContain('计划 0/3 步')
    expect(el.textContent).toContain('已执行 3 步')
  })

  it('一步没跑时不显示「已执行 0 步」（别和卡死的 0/M 一样误导）', () => {
    expect(draw(task({ steps: [] })).textContent).not.toContain('已执行')
  })

  it('★ 两种进度的口径挂在 title 上（免得把「计划 0/5」读成「没进展」）', () => {
    const el = draw(task({ steps: [{ at: 1, tool: 'a', ok: true, ms: 1, summary: '' }] }))
    const titles = [...el.querySelectorAll('[title]')].map((n) => n.getAttribute('title') ?? '')
    expect(titles.some((t) => t.includes('内核记录的真实工具调用步数'))).toBe(true)
  })

  it('★ 任务行接了 execProgressLabel（不是只有计划的勾）', () => {
    const src = readFileSync(join(SRC, 'components/chat/TaskRow.tsx'), 'utf8')
    expect(src).toContain('execProgressLabel')
  })
})
