import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@/types'
import type { TaskOutcome } from '@/types/notify'
import { useTaskStore } from '@/stores/useTaskStore'
import { requestTaskChanges, requestTaskPanel } from '@/lib/taskDeliveryNavigation'
import { MessageItem } from '../MessageItem'

vi.mock('@/lib/taskDeliveryNavigation', () => ({
  requestTaskChanges: vi.fn(),
  requestTaskPanel: vi.fn(),
}))
vi.mock('@/lib/fsApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/fsApi')>()),
  fsProbe: vi.fn(async () => ({ ok: true, exists: true, file: true })),
}))

const message: Message = {
  id: 'answer',
  threadId: 'session',
  role: 'assistant',
  kind: 'text',
  status: 'sent',
  timestamp: 1,
  content: '答复正文',
  execId: 'request-id',
  execTaskId: 'task-id',
}
const taskGet = vi.fn()
let container: HTMLDivElement
let root: Root

function record(tests: TaskOutcome['tests'], sessionId = 'session') {
  return {
    ok: true,
    task: { id: 'task-id', sessionId, status: 'completed', changedFiles: [{ path: 'file.md' }] },
    outcome: { taskId: 'task-id', tests, testCommand: 'npm test' },
  }
}

async function render(patch: Partial<Message> = {}) {
  await act(async () => root.render(<MessageItem message={{ ...message, ...patch }} />))
}

const card = () => container.querySelector('#flow-delivery-answer')

beforeEach(() => {
  useTaskStore.setState({ tasks: [] })
  vi.clearAllMocks()
  vi.stubGlobal('workbench', { taskGet })
  container = document.createElement('div')
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

describe('答复交付卡', () => {
  it.each([
    ['passed', '检查通过'],
    ['failed', '检查失败'],
    ['none', '检查未运行'],
    ['unknown', '检查跑过，但读不出结果'],
  ] as const)('独立于任务状态显示检查结果 %s', async (tests, label) => {
    taskGet.mockResolvedValue(record(tests))
    await render()
    expect(card()?.textContent).toContain('任务状态已完成')
    expect(card()?.textContent).toContain(`验证${label}`)
    expect(taskGet).toHaveBeenCalledWith('task-id')
  })

  it('把已有产物放进卡片，并用任务和对话 ID 导航', async () => {
    taskGet.mockResolvedValue(record('failed'))
    await render({
      artifacts: [
        { id: 'file', type: 'document', name: '产物报告', path: 'file.md', createdAt: 1 },
      ],
    })
    expect(card()?.textContent).toContain('产物报告')
    expect(card()?.textContent).toContain('文件可用')
    expect(container.textContent?.match(/产物报告/g)).toHaveLength(1)
    const buttons = [...(card()?.querySelectorAll('button') ?? [])]
    act(() => buttons.find((button) => button.textContent === '查看任务')?.click())
    act(() => buttons.find((button) => button.textContent?.startsWith('查看改动'))?.click())
    expect(requestTaskPanel).toHaveBeenCalledWith('task-id', 'session')
    expect(requestTaskChanges).toHaveBeenCalledWith('task-id', 'session')
  })

  it('纯聊天和没有绑定任务的普通历史答复不生成空卡片', async () => {
    await render({ verdict: 'chat' })
    expect(card()).toBeNull()
    await render({ execTaskId: undefined })
    expect(card()).toBeNull()
    expect(taskGet).not.toHaveBeenCalled()
  })

  it('拒绝使用其他对话的任务记录', async () => {
    taskGet.mockResolvedValue(record('passed', 'other'))
    await render()
    expect(card()?.textContent).toContain('任务记录不可用')
    expect(card()?.textContent).toContain('没有可用的检查记录')
    expect(card()?.textContent).not.toContain('查看改动')
  })
})
