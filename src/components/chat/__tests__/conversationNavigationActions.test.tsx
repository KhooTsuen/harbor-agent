import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ConversationNavigation } from '../ConversationNavigation'

it('只提供当前可见卡片动作，待答复时仍保留回底并记住阅读位置', async () => {
  const host = document.createElement('div')
  const slot = document.createElement('div')
  slot.dataset.flowUserInput = 'true'
  slot.dataset.visibleCard = 'true'
  slot.dataset.flowThreadId = 's1'
  slot.dataset.flowCardKind = 'permission'
  slot.innerHTML = '<button>允许</button>'
  slot.scrollIntoView = vi.fn()
  document.body.append(host, slot)
  const root = createRoot(host)
  const rememberReading = vi.fn()
  const enterFollow = vi.fn()
  try {
    await act(async () =>
      root.render(
        <ConversationNavigation
          messages={[]}
          conversationId="s1"
          free
          hasNewContent={false}
          canReturn={false}
          returnToReading={() => {}}
          rememberReading={rememberReading}
          enterFollow={enterFollow}
        />,
      ),
    )
    const buttons = () => [...host.querySelectorAll('button')]
    expect(buttons().map((item) => item.textContent)).toEqual(['去确认', '↓ 回到底部'])
    act(() => buttons()[0].click())
    expect(rememberReading).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(slot.firstChild)
    act(() => buttons()[1].click())
    expect(enterFollow).toHaveBeenCalledOnce()
    await act(async () => {
      slot.hidden = true
    })
    expect(host.textContent).not.toContain('去确认')
    expect(host.textContent).toContain('回到底部')
  } finally {
    act(() => root.unmount())
    host.remove()
    slot.remove()
  }
})
