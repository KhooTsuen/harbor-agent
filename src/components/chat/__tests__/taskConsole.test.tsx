import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskRecord } from '@/types/safety'

/* ══════════════════════════════════════════════════════════════
   AG-042：控制台（真渲染）

   文档要一屏：任务 / 状态 / 当前步骤 / 运行时间 / Tool Calls / Retry / 权限 / 模型 / Token，
   [Pause] [Stop] [查看计划] [查看 Tool] [查看 Diff] [调整权限]。

   内核那一半（数字要真的记进台账）在 `scripts/selftest/groups/43-console.mjs`；
   这里只管**界面真的给得出来**，以及两条容易做错的：
     · 默认折叠（AG-030：没人看的时候别占地方）
     · 已经跑完的任务不给「暂停 / 停止」（没得停）
   ══════════════════════════════════════════════════════════════ */

vi.mock('@/lib/backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/backend')>()
  return {
    ...actual,
    useRealBackend: false,
    pauseChat: async () => {},
    abortChat: async () => {},
  }
})

vi.mock('@/lib/safetyApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/safetyApi')>()
  return {
    ...actual,
    taskUpdate: async () => undefined,
    taskDiagnose: async () => ({ title: '', status: '', conclusion: '', text: '' }),
  }
})

import { TaskRow } from '../TaskRow'
import { useUIStore } from '@/stores/useUIStore'

let container: HTMLDivElement
let root: Root

function task(patch: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-1',
    title: '跑一个长活',
    goal: '跑一个长活',
    status: 'paused',
    mode: 'pair',
    sessionId: 's1',
    projectId: '',
    workdir: 'E:/demo',
    plan: [],
    steps: [],
    checkpoints: [],
    changedFiles: [],
    commands: [],
    changeSetId: '',
    errors: [],
    result: '',
    pausedAt: Date.now(),
    resumeCount: 0,
    createdAt: 1000,
    updatedAt: 4000,
    finishedAt: 0,
    ...patch,
  }
}

function draw(record: TaskRecord): void {
  function Harness() {
    const [open, setOpen] = useState(false)
    return (
      <TaskRow
        task={record}
        phases={[]}
        now={9000}
        open={open}
        onSelect={() => setOpen(!open)}
        busy={false}
        onOpen={() => {}}
        onResume={() => {}}
        onGiveUp={() => {}}
        onDelete={() => {}}
      />
    )
  }
  act(() => root.render(<Harness />))
}

const byText = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)

/** 前 n 个字匹配 —— 控制台那个按钮的文字后面还带着汇总（「控制台1 Tool · 8秒」） */
const byPrefix = (prefix: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(prefix))

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  /* 每个用例都从「设置没打开、没指定页签」开始 */
  useUIStore.setState({ settingsOpen: false, settingsTab: null })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('AG-042 / 控制台', () => {
  it('★ 八项状态 + 六个动作都在（默认折叠）', () => {
    draw(
      task({
        status: 'running',
        tokens: 42_000,
        retries: 1,
        model: 'deepseek-flash',
        steps: [{ at: 1, tool: 'read_file', ok: true, ms: 5, summary: 'x' }],
        budgetResolved: {
          maxSteps: 50,
          maxToolCalls: 100,
          maxRuntime: 1800,
          maxRetries: 3,
          maxTokens: 100000,
        },
      }),
    )
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())
    /* 默认折叠：只有一行「控制台」汇总 */
    expect(container.textContent).toContain('控制台')
    expect(container.textContent).not.toContain('Tool Calls')

    act(() => byPrefix('控制台')?.click())
    const text = container.textContent ?? ''
    for (const label of [
      '状态',
      '当前步骤',
      '运行时间',
      'Tool Calls',
      'Retry',
      '权限',
      '模型',
      'Token',
    ]) {
      expect(text, label).toContain(label)
    }
    /* 数字真的显示出来（不是「—」） */
    expect(text).toContain('42K')
    /* 「重试 1 次」—— 分母是单个工具的上限，不写成「1 / 3」（会误导） */
    expect(text).toContain('1 次')
    expect(text).toContain('deepseek-flash')
    /*
     * ★ 当前步骤只用计划里的下一步：计划空着就写「（没有计划）」，
     *   不能退到「最近一步的摘要」（那是 read_file 的文件内容 —— 真机上很难看）
     */
    expect(container.textContent).toContain('（没有计划）')
    /* 六个动作（2026-09-29 起是七个：「调整预算」也常驻，见下面那条用例） */
    for (const label of ['暂停', '停止', '查看 Diff', '查看 Tool', '调整权限', '调整预算']) {
      expect(byText(label), label).toBeTruthy()
    }
  })

  it('★ 「调整预算」在**没撞过预算**的任务上也有（不然就再也填不了上限了）', () => {
    /*
     * 预算默认全不限（2026-09-29）之后，任务行上的「调整预算」只在「已经撞过预算」
     * 时出现 —— 两头一凑就是先有鸡还是先有蛋：不撞就调不了，不调又永远不撞。
     * 所以详情里给一个常驻入口，这条钉住它。
     */
    draw(task({ status: 'completed', pauseReason: '', budgetHit: null }))
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())
    act(() => byPrefix('控制台')?.click())
    act(() => byText('调整预算')?.click())
    /* 展开的是同一个 BudgetEditor：五个字段的 aria-label 都得在 */
    for (const label of ['轮数', '工具调用', '运行时长', '自动重试', '本任务 token']) {
      expect(container.querySelector(`[aria-label="${label}"]`), label).not.toBeNull()
    }
    /* 说明里必须写着「默认全是不限」—— 用户读到的第一句话就该是这个 */
    expect(container.textContent).toContain('默认全是不限')
  })

  it('★ 计划全做完 → 写「计划已做完」，不写「（没有计划）」', () => {
    draw(task({ status: 'completed', plan: ['[x] 第一步', '[x] 第二步'] }))
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())
    act(() => byPrefix('控制台')?.click())
    const text = container.textContent ?? ''
    expect(text).toContain('计划已做完')
    expect(text).not.toContain('（没有计划）')
  })

  it('★「调整权限」要打开设置并落在「权限与安全」那一页', () => {
    /*
     * 真机反馈：这个按钮原来只是 `openSettings()`（落在默认的「通用」页），
     * 用户点了以后找不到权限在哪，体感就是「点不开」。
     */
    draw(task({ status: 'running' }))
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())
    act(() => byPrefix('控制台')?.click())
    act(() => byText('调整权限')?.click())
    const state = useUIStore.getState()
    expect(state.settingsOpen).toBe(true)
    expect(state.settingsTab).toBe('access')
  })

  it('★ 跑完的任务不给「暂停 / 停止」（没得停）', () => {
    draw(task({ status: 'completed' }))
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())
    act(() => byPrefix('控制台')?.click())
    expect(byText('暂停')).toBeUndefined()
    expect(byText('停止')).toBeUndefined()
    /* 只读的那几个照旧有 */
    expect(byText('查看 Diff')).toBeTruthy()
    expect(byText('查看 Tool')).toBeTruthy()
  })

  it('★ 用量分行（AG-044）：总数之外把入 / 出也说出来', () => {
    draw(task({ status: 'running', tokens: 12_300, tokensIn: 8_100, tokensOut: 4_200 }))
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())
    act(() => byPrefix('控制台')?.click())
    expect(container.textContent).toContain('本任务 12.3k token（入 8.1k / 出 4.2k）')
  })

  it('★ 老任务只有总数 → 不编入 / 出（AG-044）', () => {
    /* AG-044 之前建的任务没有 tokensIn/tokensOut —— 只能显示总数 */
    draw(task({ status: 'completed', tokens: 42_000 }))
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label^="任务："]')?.click())
    act(() => byPrefix('控制台')?.click())
    const text = container.textContent ?? ''
    expect(text).toContain('本任务 42.0k token')
    expect(text).not.toContain('（入')
  })
})
