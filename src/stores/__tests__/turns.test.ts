import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  listeners: [] as Array<(event: Record<string, unknown>) => void>,
  sent: null as ({ requestId: string; requestTime?: number } & Record<string, unknown>) | null,
  abortCalled: 0,
  control: [] as Array<[string, string]>,
}))

/*
 * 保留 backend 的真实导出（useAppStore 那一串还依赖它们），只覆盖对话这四个。
 * 全部自己写的话会漏 —— 第一次跑就漏了 disk.ts 要用的那些函数。
 */
vi.mock('@/lib/backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/backend')>()
  return {
    ...actual,
    useRealBackend: true,
    subscribeChatEvents: (callback: (event: Record<string, unknown>) => void) => {
      h.listeners.push(callback)
      return () => {
        const index = h.listeners.indexOf(callback)
        if (index >= 0) h.listeners.splice(index, 1)
      }
    },
    sendChat: async (
      payload: { requestId: string; requestTime?: number } & Record<string, unknown>,
    ) => {
      h.sent = payload
      return { ok: true, requestId: payload.requestId }
    },
    abortChat: async (id: string) => {
      h.abortCalled += 1
      h.control.push(['stop', id])
      return true
    },
    pauseChat: async (id: string) => {
      h.control.push(['pause', id])
      return true
    },
    confirmChat: async () => {},
  }
})

import { useAppStore } from '@/stores/useAppStore'
import { runElectronTurn, stopActiveRequest } from '@/stores/thread/turns'
import { controlTaskRun } from '@/stores/thread/turnControl'
import { useThreadStore } from '../useThreadStore'

/** 模拟主进程推一个事件回来 */
function emitFromBackend(event: Record<string, unknown>): void {
  const requestId = h.sent?.requestId ?? ''
  for (const listener of [...h.listeners]) listener({ requestId, ...event })
}

describe('runElectronTurn', () => {
  beforeEach(() => {
    useAppStore.getState().resetAll()
    h.listeners = []
    h.sent = null
    h.abortCalled = 0
    h.control = []
    useThreadStore.setState({ sendingThreads: [], queuedMessages: {} })
  })

  it('sendChat 返回后不能立刻收尾，要等 done', async () => {
    const threadId = useAppStore.getState().activeThreadId
    /*
     * zustand 的 set 既能收对象也能收函数（turns.ts 用的是函数形式）。
     * 所以这里维护一份假 state 并求值，否则收尾那条记录会漏掉。
     */
    const setCalls: Array<{ sendingThreads?: string[] }> = []
    let fakeState = { sendingThreads: [] as string[] }
    const collect = (partial: unknown): void => {
      const next =
        typeof partial === 'function'
          ? (partial as (s: typeof fakeState) => { sendingThreads?: string[] })(fakeState)
          : (partial as { sendingThreads?: string[] })
      fakeState = { ...fakeState, ...next }
      setCalls.push(next)
    }

    const pending = runElectronTurn(threadId, 'hi', collect)
    await pending

    /* 关键断言：sendChat 已经返回了，但界面仍应是「发送中」 */
    expect(h.sent).not.toBeNull()
    expect(setCalls.at(-1)?.sendingThreads).toContain(threadId)
    const answer = useAppStore
      .getState()
      .threads.find((t) => t.id === threadId)
      ?.messages.at(-1)
    expect(answer?.execId).toBe(h.sent?.requestId)
    expect(answer?.execId).toMatch(/^req_/)

    emitFromBackend({ type: 'done', content: '好的' })
    await pending

    expect(setCalls.at(-1)?.sendingThreads).toEqual([])
    expect(useAppStore.getState().threads.find((t) => t.id === threadId)?.status).toBe('success')
  })

  it('收到 content 事件后消息内容逐步长出来', async () => {
    const threadId = useAppStore.getState().activeThreadId
    const pending = runElectronTurn(threadId, 'hi', () => {})
    await pending

    emitFromBackend({ type: 'content', text: '你' })
    emitFromBackend({ type: 'content', text: '好' })

    const streaming = useAppStore
      .getState()
      .threads.find((t) => t.id === threadId)
      ?.messages.find((m) => m.status === 'streaming')
    expect(streaming?.content).toBe('你好')

    emitFromBackend({ type: 'done', content: '你好' })
    await pending
  })

  /*
   * ★ 2026-09-28 用户报的 bug：新建对话里选了 gpt，实际还是跑全局的 deepseek-flash。
   * 原因链有三处断点，这是**第一处**：选择器只把模型写进 thread.model，
   * 发送时却根本没带上它 —— 后面两处（内核读不读、按模型挑供应商）在
   * 内核自检 87-model-choice 里锁。这里锁住「渲染层真的发了」这一环，
   * 否则链子头一断，后面怎么修都白搭。
   */
  it('★ 会话自己选的模型要跟着请求发给内核', async () => {
    const threadId = useAppStore.getState().activeThreadId
    useAppStore.getState().setThreadModel(threadId, 'gpt-5.6-sol', 'fixture-provider')

    const pending = runElectronTurn(threadId, 'hi', () => {})
    await pending

    expect(h.sent?.model).toBe('gpt-5.6-sol')
    expect(h.sent?.modelProviderId).toBe('fixture-provider')

    emitFromBackend({ type: 'done', content: '好' })
    await pending
  })

  it('没选模型时不带这个字段（内核照旧用全局默认）', async () => {
    const threadId = useAppStore.getState().activeThreadId
    /* resetAll 给的那条线程自带默认模型 —— 这里要的正是「一条都没选」的状态 */
    useAppStore.getState().setThreadModel(threadId, '')
    const pending = runElectronTurn(threadId, 'hi', () => {})
    await pending

    /* 带空串会把内核里的模型名弄脏，所以这里是「整个字段都不出现」 */
    expect(h.sent).not.toBeNull()
    expect('model' in (h.sent ?? {})).toBe(false)

    emitFromBackend({ type: 'done', content: '好' })
    await pending
  })

  it('主进程推 failed → 前端记下 phase（不再自己猜 status）', async () => {
    const threadId = useAppStore.getState().activeThreadId
    /*
     * zustand 的 set 既能收对象也能收函数（turns.ts 用的是函数形式）。
     * 所以这里维护一份假 state 并求值，否则收尾那条记录会漏掉。
     */
    const setCalls: Array<{ sendingThreads?: string[] }> = []
    let fakeState = { sendingThreads: [] as string[] }
    const collect = (partial: unknown): void => {
      const next =
        typeof partial === 'function'
          ? (partial as (s: typeof fakeState) => { sendingThreads?: string[] })(fakeState)
          : (partial as { sendingThreads?: string[] })
      fakeState = { ...fakeState, ...next }
      setCalls.push(next)
    }

    const pending = runElectronTurn(threadId, 'hi', collect)
    await pending

    emitFromBackend({ type: 'error', message: 'API Key 无效' })
    await pending

    expect(setCalls.at(-1)?.sendingThreads).toEqual([])
  })

  it('★ AG-001：phase 只由主进程的事件驱动', async () => {
    const threadId = useAppStore.getState().activeThreadId
    const pending = runElectronTurn(threadId, 'hi', () => {})
    await pending

    /* 主进程状态机推什么，前端就记什么 —— 渲染层不自己推断 */
    emitFromBackend({ type: 'phase', phase: 'executing' })
    await Promise.resolve()
    expect(useAppStore.getState().threads.find((t) => t.id === threadId)?.phase).toBe('executing')

    emitFromBackend({ type: 'phase', phase: 'failed' })
    await pending
    expect(useAppStore.getState().threads.find((t) => t.id === threadId)?.phase).toBe('failed')
  })

  it('收到 aborted 事件后正常收尾（不卡在发送中）', async () => {
    const threadId = useAppStore.getState().activeThreadId
    const pending = runElectronTurn(threadId, 'hi', () => {})
    await pending

    emitFromBackend({ type: 'aborted' })
    await pending

    expect(useThreadStore.getState().sendingThreads).not.toContain(threadId)
  })

  it('★ AG-003：按下发送那一瞬就置上 sendingThreads（不等 IPC 回来）', async () => {
    const threadId = useAppStore.getState().activeThreadId
    h.sent = null
    /* 传真的 set（生产里 useThreadStore 传的就是它）—— 空函数不会更新 store，断言就没意义了 */
    void runElectronTurn(threadId, 'hi', useThreadStore.setState)

    /*
     * 这条断言的是**顺序**，不是时序。
     *
     * `runElectronTurn` 是 async，但从函数头到 `sendingThreads` 那一行之间
     * **一个 await 都没有**（已用测试钉住），所以它同步跑完这一段才让出执行权。
     * 也就是说：在 `void runElectronTurn(...)` 的下一行检查，就等于
     * 「主进程收到 IPC 之前」—— 那一刻 sendingThreads 必须已经置上了。
     *
     * 没有它，用户按完发送到收到第一个 `agent.started` 之间会面对一个
     * 毫无反应的界面。为什么不在真机上测：React 18 批处理状态更新，
     * 点完按钮那一刻 DOM 本来就没变，靠 DOM 时序区分不了「本地生效」和
     * 「主进程已回」。
     */
    expect(useThreadStore.getState().sendingThreads).toContain(threadId)

    await vi.waitFor(() => expect(h.sent).not.toBeNull())
    const sent = h.sent as { requestTime?: number } | null
    expect(sent?.requestTime).toBeGreaterThan(0)
  })

  it('done 之后订阅要取消掉，不留监听', async () => {
    const threadId = useAppStore.getState().activeThreadId
    const pending = runElectronTurn(threadId, 'hi', () => {})
    await pending

    expect(h.listeners.length).toBe(1)
    emitFromBackend({ type: 'done', content: 'ok' })
    await pending

    expect(h.listeners.length).toBe(0)
  })

  it.each(['paused', 'exhausted'])('%s 时保留队列，不自动发送', async (flag) => {
    const id = useAppStore.getState().activeThreadId
    await runElectronTurn(id, 'hi', useThreadStore.setState)
    useThreadStore.getState().enqueueMessage(id, { text: '下一条', images: [], files: [] })
    emitFromBackend({ type: 'done', [flag]: true })
    await Promise.resolve()
    expect(useThreadStore.getState().queuedMessages[id]).toHaveLength(1)
  })

  it('停止准备中的请求，不调用发送或后台取消', async () => {
    const id = useAppStore.getState().activeThreadId
    const pending = runElectronTurn(id, 'hi', useThreadStore.setState)
    expect(await stopActiveRequest(id)).toBe(true)
    await pending
    expect([h.sent, h.abortCalled, useThreadStore.getState().sendingThreads]).toEqual([null, 0, []])
  })

  it('任务控制只对所属任务使用后台请求 ID', async () => {
    const id = useAppStore.getState().activeThreadId
    await runElectronTurn(id, 'hi', useThreadStore.setState)
    emitFromBackend({ type: 'task', taskId: 'current' })
    controlTaskRun({ id: 'old', sessionId: id }, 'stop')
    controlTaskRun({ id: 'current', sessionId: id }, 'pause')
    controlTaskRun({ id: 'current', sessionId: id }, 'stop')
    expect(h.control).toEqual([
      ['pause', h.sent?.requestId],
      ['stop', h.sent?.requestId],
    ])
    emitFromBackend({ type: 'aborted' })
  })

  it('★ 重新生成：payload 要带 regenerateOf / regenerateIsLast（主进程挂台账、标旧事务用）', async () => {
    const threadId = useAppStore.getState().activeThreadId
    const pending = runElectronTurn(threadId, 'hi', () => {}, '', {
      reason: '重新生成',
      regeneratedFrom: 'dk-old',
      regenerateIsLast: true,
    })
    await vi.waitFor(() => expect(h.sent).not.toBeNull())
    expect(h.sent?.regenerateOf).toBe('dk-old')
    expect(h.sent?.regenerateIsLast).toBe(true)
    expect(h.sent?.reason).toBe('重新生成')
    emitFromBackend({ type: 'done', content: 'ok' })
    await pending
  })
})
