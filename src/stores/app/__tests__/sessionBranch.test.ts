import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ branchSession: vi.fn(), loadSession: vi.fn() }))
vi.mock('@/lib/bridge', () => ({ bridge: h, isElectron: true, useRealBackend: true }))

import type { Message, Thread } from '@/types'
import { useAppStore } from '@/stores/useAppStore'
import { useUIStore } from '@/stores/useUIStore'

const sourceId = 'sess_source'
const nextId = 'sess_branch'
const message: Message = {
  id: 'msg_ui',
  diskKey: 'q1',
  role: 'user',
  content: 'fixture',
  threadId: sourceId,
  kind: 'text',
  status: 'sent',
  timestamp: 1,
}
const source: Thread = {
  id: sourceId,
  projectId: '',
  title: 'Source',
  messages: [message],
  status: 'idle',
  mode: 'pair',
  model: '',
  reasoning: 'high',
  pinned: false,
  archived: false,
  tags: [],
  exportedAt: 0,
  createdAt: 1,
  updatedAt: 1,
}

describe('桌面会话分支', () => {
  beforeEach(() => {
    h.branchSession.mockReset()
    h.loadSession.mockReset()
    useAppStore.setState({ threads: [source], activeThreadId: sourceId })
    useUIStore.setState({ toasts: [] })
  })

  it('在确认写盘及读回后才切换到新会话', async () => {
    let finish = () => {}
    h.branchSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ok: true, id: nextId, title: '分支', createdAt: 2 })
        }),
    )
    h.loadSession.mockResolvedValue({ messages: [{ role: 'user', key: 'q1', content: 'fixture' }] })
    const { branchThread } = useAppStore.getState()
    branchThread(sourceId, message.id)
    branchThread(sourceId, message.id)
    expect(h.branchSession).toHaveBeenCalledExactlyOnceWith(sourceId, {
      role: 'user',
      key: 'q1',
      version: 0,
    })
    expect(useAppStore.getState().threads).toEqual([source])
    finish()
    await vi.waitFor(() => expect(useAppStore.getState().activeThreadId).toBe(nextId))
    expect(h.loadSession).toHaveBeenCalledWith(nextId)
    expect(useAppStore.getState().threads[0]?.messages[0]).toMatchObject({
      threadId: nextId,
      diskKey: 'q1',
    })
    expect(useUIStore.getState().toasts.at(-1)?.title).toBe('已创建分支')
  })

  it('写盘失败不切换会话也不显示成功', async () => {
    h.branchSession.mockResolvedValue({ ok: false, error: '无法保存分支' })
    useAppStore.getState().branchThread(sourceId, message.id)
    await vi.waitFor(() => expect(useUIStore.getState().toasts.at(-1)?.title).toBe('未创建分支'))
    expect(useAppStore.getState().threads).toEqual([source])
    expect(useAppStore.getState().activeThreadId).toBe(sourceId)
    expect(h.loadSession).not.toHaveBeenCalled()
  })
})
