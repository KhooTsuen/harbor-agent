import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { submitCurrentDraft } from '@/components/chat/composer/useComposerState'
import { useAttachmentActivity } from '@/stores/attachmentActivity'
import { useAppStore } from '@/stores/useAppStore'
import { useThreadStore } from '@/stores/useThreadStore'
import { useUIStore } from '@/stores/useUIStore'
import { CommandPalette } from '../CommandPalette'
import { RightPanelHost } from '../RightPanelHost'

vi.mock('../RightPanel', () => ({ RightPanel: () => <div data-probe="panel" /> }))

it('发送入口保留正在读附件的草稿，完成后才发送', () => {
  const initial = useThreadStore.getState()
  const activity = useAttachmentActivity.getState()
  const sendMessage = vi.fn()
  useThreadStore.setState({ input: 'fixture', sendMessage })
  const token = activity.begin(useAppStore.getState().activeThreadId)
  try {
    submitCurrentDraft()
    expect(sendMessage).not.toHaveBeenCalled()
    activity.end(token)
    submitCurrentDraft()
    expect(sendMessage).toHaveBeenCalledTimes(1)
  } finally {
    useAttachmentActivity.setState(activity)
    useThreadStore.setState(initial)
  }
})

it('命令面板打开后焦点仍在搜索框', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const initial = useUIStore.getState().commandPaletteOpen
  try {
    await act(async () => {
      useUIStore.getState().setCommandPaletteOpen(true)
      root.render(<CommandPalette />)
    })
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    expect(document.activeElement).toBe(container.querySelector('[aria-label="命令面板输入"]'))
  } finally {
    act(() => root.unmount())
    useUIStore.getState().setCommandPaletteOpen(initial)
    container.remove()
  }
})

it('窄窗右栏不占正文宽度，折叠不会卸载内容', () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const previous = window.innerWidth
  const props = { min: 320, max: 1200, width: 360, onResize: vi.fn(), onToggle: vi.fn() }
  try {
    window.innerWidth = 960
    act(() => root.render(<RightPanelHost visible {...props} />))
    const child = container.querySelector('[data-probe="panel"]')
    expect(child).not.toBeNull()
    expect(child?.closest('.absolute')).not.toBeNull()
    expect(container.querySelector('[role="separator"]')).toBeNull()
    act(() => root.render(<RightPanelHost visible={false} {...props} />))
    expect(container.querySelector('[data-probe="panel"]')).toBe(child)
    expect(child?.closest('.hidden')).not.toBeNull()
  } finally {
    window.innerWidth = previous
    act(() => root.unmount())
    container.remove()
  }
})
