import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  appendMessage: vi.fn(),
  updateSessionMeta: vi.fn(),
}))

vi.mock('@/lib/bridge', () => ({ bridge: h, isElectron: true, useRealBackend: true }))

import { useAppStore } from '@/stores/useAppStore'
import { useUIStore } from '@/stores/useUIStore'

const id = 'sess_fixture'

beforeEach(() => {
  h.appendMessage.mockReset().mockResolvedValue({ ok: true })
  h.updateSessionMeta.mockReset().mockResolvedValue(null)
  useAppStore.getState().resetAll()
  const [thread] = useAppStore.getState().threads
  if (!thread) throw new Error('Missing fixture thread')
  useAppStore.setState({ threads: [{ ...thread, id, settings: {} }], activeThreadId: id })
  useUIStore.setState({ toasts: [] })
})

describe('会话持久化', () => {
  it('将第二次切换与已有选项一起写盘', () => {
    const { updateThreadSettings } = useAppStore.getState()
    updateThreadSettings(id, { allowWrite: false })
    updateThreadSettings(id, { useMemory: false })
    expect(h.updateSessionMeta.mock.calls).toEqual([
      [id, { threadSettings: { allowWrite: false } }],
      [id, { threadSettings: { allowWrite: false, useMemory: false } }],
    ])
  })

  it.each(['rejected', 'false'])('普通消息写盘失败会有提示：%s', async (failure) => {
    if (failure === 'rejected') h.appendMessage.mockRejectedValueOnce(new Error('ENOSPC'))
    else h.appendMessage.mockResolvedValueOnce({ ok: false })
    useAppStore.getState().persistMessage(id, { role: 'user', content: 'fixture' })
    await vi.waitFor(() => {
      expect(useUIStore.getState().toasts).toEqual([
        expect.objectContaining({ title: '消息未保存' }),
      ])
    })
  })

  it('仅流式快照失败不弹窗', async () => {
    h.appendMessage.mockResolvedValueOnce({ ok: false })
    useAppStore
      .getState()
      .persistMessage(id, { role: 'assistant', content: 'fixture', partial: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(h.appendMessage).toHaveBeenCalledOnce()
    expect(useUIStore.getState().toasts).toEqual([])
  })
})
