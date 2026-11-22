import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message, Thread } from '@/types'
import type { TaskRecord } from '@/types/safety'
import { getTaskChangesTarget, requestTaskPanel } from '@/lib/taskDeliveryNavigation'
import { useAppStore } from '@/stores/useAppStore'
import { useTaskStore } from '@/stores/useTaskStore'
import { useUIStore } from '@/stores/useUIStore'
import { TaskCenter } from '../TaskCenter'

const mocks = vi.hoisted(() => ({ taskGet: vi.fn(), fetchMessages: vi.fn(), open: vi.fn() }))
vi.mock('./../useTaskConversationNavigation', () => ({
  useTaskConversationNavigation: () => mocks.open,
}))
vi.mock('@/lib/backend', async (original) => ({
  ...(await original<typeof import('@/lib/backend')>()),
  useRealBackend: true,
}))
vi.mock('@/lib/safetyApi', async (original) => ({
  ...(await original<typeof import('@/lib/safetyApi')>()),
  taskGet: mocks.taskGet,
}))
vi.mock('@/stores/app/disk', async (original) => ({
  ...(await original<typeof import('@/stores/app/disk')>()),
  fetchMessagesFromDisk: mocks.fetchMessages,
}))

function task(id: string, sessionId: string, patch: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    sessionId,
    title: `${sessionId}-${id}`,
    goal: '',
    status: 'completed',
    mode: 'agent',
    projectId: '',
    workdir: '',
    plan: [],
    steps: [],
    checkpoints: [],
    changedFiles: [],
    commands: [],
    changeSetId: '',
    errors: [],
    result: '',
    createdAt: 1,
    updatedAt: 2,
    finishedAt: 2,
    ...patch,
  }
}

function reply(sessionId: string, id: string, patch: Partial<Message> = {}): Message {
  return {
    id,
    threadId: sessionId,
    role: 'assistant',
    kind: 'text',
    status: 'sent',
    content: '',
    timestamp: 3,
    ...patch,
  }
}

let container: HTMLDivElement
let root: Root
const title = (text: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="任务：${text}"]`)
const section = (name: string) =>
  container.querySelector<HTMLElement>(`section[aria-label="${name}"]`)

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  mocks.open.mockReset()
  mocks.taskGet.mockReset().mockResolvedValue(null)
  mocks.fetchMessages.mockReset().mockResolvedValue(null)
  useTaskStore.setState({
    loaded: true,
    tasks: [],
    unfinished: [],
    changesets: [],
    refresh: async () => {},
  })
  useAppStore.setState({ threads: [], activeThreadId: 'kept' })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function mount() {
  await act(async () => root.render(<TaskCenter />))
}

describe('右侧任务交付', () => {
  it('挂载时消费待选目标，继续响应新目标，两条同会话任务只展开指定的一条', async () => {
    const first = task('a', 'one')
    const second = task('b', 'one')
    useTaskStore.setState({ tasks: [first, second] })
    requestTaskPanel('a', 'one')
    await mount()
    expect(title('one-a')?.getAttribute('aria-expanded')).toBe('true')
    expect(title('one-b')?.getAttribute('aria-expanded')).toBe('false')
    await act(async () => requestTaskPanel('b', 'one'))
    expect(title('one-a')?.getAttribute('aria-expanded')).toBe('false')
    expect(title('one-b')?.getAttribute('aria-expanded')).toBe('true')
    act(() => title('one-b')?.click())
    expect(title('one-b')?.getAttribute('aria-expanded')).toBe('false')
    await act(async () => requestTaskPanel('b', 'one'))
    expect(title('one-b')?.getAttribute('aria-expanded')).toBe('true')
    expect(mocks.open).not.toHaveBeenCalled()
    const locate = [...(title('one-b')?.parentElement?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === '定位到对话',
    )
    expect(locate).toBeDefined()
    act(() => locate?.click())
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith(second)
    expect(useAppStore.getState().activeThreadId).toBe('kept')
  })

  it('列表范围外直接按任务读取，并拒绝会话不匹配的记录', async () => {
    const outside = task('outside', 'third')
    mocks.taskGet.mockResolvedValue(outside)
    requestTaskPanel(outside.id, outside.sessionId)
    await mount()
    expect(mocks.taskGet).toHaveBeenCalledWith(outside.id)
    expect(section('定位的任务')).toContain(title('third-outside'))
    expect(title('third-outside')?.getAttribute('aria-expanded')).toBe('true')
    await act(async () => requestTaskPanel(outside.id, 'wrong-session'))
    expect(title('third-outside')).toBeNull()
    expect(container.textContent).toContain('找不到这条任务记录')
  })

  it('前置三项交付信息，取绑定任务的历史答复，改动入口传递任务和会话身份', async () => {
    const record = task('old', 'session', {
      result: '台账回退文本',
      changedFiles: [{ path: 'only.ts', at: 1 }],
      commands: [{ at: 1, command: 'npm test', result: 'FAIL', exitOk: false }],
    })
    const current = reply('session', 'same-display-key', {
      content: '另一项任务的结果',
      execTaskId: 'new',
      verdict: 'done',
      answerRecords: [
        {
          role: 'assistant',
          key: 'same-display-key',
          execTaskId: 'old',
          ts: 2,
          content: '匹配的历史结果',
          verdict: 'partial',
          artifacts: [
            { id: 'report', type: 'report', name: '历史报告', createdAt: 1, updatedAt: 2 },
          ],
        },
      ],
    })
    useAppStore.setState({ threads: [{ id: 'session', messages: [current] } as Thread] })
    useTaskStore.setState({ tasks: [record] })
    requestTaskPanel(record.id, record.sessionId)
    await mount()
    expect(section('成果')?.textContent).toContain('匹配的历史结果')
    expect(section('成果')?.textContent).toContain('历史报告')
    expect(container.textContent).not.toContain('另一项任务的结果')
    expect(section('改动')?.textContent).toContain('1 个文件有改动记录')
    expect(section('验证')?.textContent).toContain('部分完成')
    expect(section('验证')?.textContent).toContain('最近一次命令失败 · npm test')
    const sections = [...container.querySelectorAll('section')].map((item) =>
      item.getAttribute('aria-label'),
    )
    expect(sections.slice(-3)).toEqual(['成果', '改动', '验证'])
    act(() => section('改动')?.querySelector('button')?.click())
    expect(getTaskChangesTarget()).toEqual({ taskId: record.id, sessionId: record.sessionId })
    expect(useUIStore.getState().activeRightTab).toBe('diff')
  })

  it('只读加载还未打开的会话成果，保持当前对话', async () => {
    const record = task('disk', 'inactive')
    useTaskStore.setState({ tasks: [record] })
    mocks.fetchMessages.mockResolvedValue([
      reply('inactive', 'disk-answer', { execTaskId: 'disk', content: '磁盘中的关联答复' }),
    ])
    requestTaskPanel(record.id, record.sessionId)
    await mount()
    expect(mocks.fetchMessages).toHaveBeenCalledWith('inactive')
    expect(section('成果')?.textContent).toContain('磁盘中的关联答复')
    expect(useAppStore.getState().activeThreadId).toBe('kept')
  })
})
