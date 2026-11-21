import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useChatStream } from '../../../../harbor-edge/src/sidepanel/useChatStream'

it('侧栏恢复既有推理，并在它之后追加分片', async () => {
  let listener: ((message: unknown) => void) | undefined
  vi.stubGlobal('chrome', {
    runtime: {
      onMessage: {
        addListener: (callback: (message: unknown) => void) => {
          listener = callback
        },
        removeListener: vi.fn(),
      },
      sendMessage: vi.fn().mockResolvedValue({
        ok: true,
        requestId: 'req',
        seq: 2,
        text: '',
        reasoning: '既有',
        done: false,
      }),
    },
  })
  const container = document.createElement('div')
  const root = createRoot(container)
  function Probe() {
    const { turn } = useChatStream('session')
    return <span>{turn?.reasoning}</span>
  }
  try {
    await act(async () => root.render(<Probe />))
    expect(container.textContent).toBe('既有')
    act(() =>
      listener?.({
        type: 'harbor-push',
        push: {
          kind: 'chat:event',
          payload: {
            sessionId: 'session',
            requestId: 'req',
            seq: 3,
            type: 'reasoning',
            text: '新增',
          },
        },
      }),
    )
    expect(container.textContent).toBe('既有新增')
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
