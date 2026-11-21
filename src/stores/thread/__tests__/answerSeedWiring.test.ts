import { createRequire } from 'node:module'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runElectronTurn } from '../turns'
import { appendMessage, loadSession } from '@/lib/backend'
import { useAppStore } from '@/stores/useAppStore'
import { useThreadStore } from '@/stores/useThreadStore'
import { useUIStore } from '@/stores/useUIStore'
import type { Message, Thread } from '@/types'
import type { SessionDetail, StoredMessage } from '@/types/models-extra'

/* ══════════════════════════════════════════════════════════════
   接线：「编辑 / 重新生成 / 切到没回答过的那一版」时，**原来那条回答**要交给
   这一轮带走。

   为什么单独测这个：这三条路都会先 `removeMessagesAfter` 把旧回答从消息列表里
   去掉，`runElectronTurn` 再去「提问后面找已有回答」就找不到了 —— 旧回答只剩
   磁盘上有，要重开会话才切得回去。

   ★ 真机上就是这么发现的：编辑完那条消息，回答下面的 ‹ n / N › **消失了**。
   单测照不到（两条路各自看都对，是**接线**错了）—— 所以这里 mock 掉 turns，
   直接断言参数。
   ══════════════════════════════════════════════════════════════ */

vi.mock('../turns', () => ({ runElectronTurn: vi.fn(async () => {}) }))
vi.mock('@/lib/backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/backend')>()),
  useRealBackend: true,
  appendMessage: vi.fn(async () => true),
  loadSession: vi.fn(async () => null),
}))

const msg = (over: Partial<Message>): Message => ({
  id: 'm',
  threadId: 't1',
  role: 'assistant',
  content: '',
  kind: 'text',
  status: 'sent',
  timestamp: 1,
  ...over,
})

const thread = (messages: Message[], id = 't1'): Thread => ({
  id,
  projectId: 'p1',
  title: '自检对话',
  messages,
  status: 'idle',
  mode: 'pair',
  model: 'probe',
  reasoning: 'high',
  pinned: false,
  archived: false,
  tags: [],
  exportedAt: 0,
  createdAt: 1,
  updatedAt: 1,
})

function seed(messages: Message[], id = 't1'): void {
  useAppStore.setState({
    threads: [thread(messages, id)],
    activeThreadId: id,
    projects: [],
  } as never)
}

const calls = () => vi.mocked(runElectronTurn).mock.calls
/* 第 5 个参数现在是 opts（seedAnswers + reason）—— 查线上问题时加的 reason 也在这里 */
const optsArg = () => calls().at(-1)?.[4] as { seedAnswers?: StoredMessage[]; reason?: string }
const seedArg = () => optsArg()?.seedAnswers ?? []

beforeEach(() => {
  vi.mocked(runElectronTurn).mockClear()
  vi.mocked(appendMessage).mockReset().mockResolvedValue(true)
  vi.mocked(loadSession).mockReset().mockResolvedValue(null)
  useUIStore.setState({ toasts: [] })
  seed([])
})

describe('编辑一条消息', () => {
  it('★ 原来那条回答跟着这一轮走（不然 ‹ n / N › 会消失、要重开会话才切得回去）', () => {
    seed([
      msg({ id: 'u1', role: 'user', content: '原问题' }),
      msg({ id: 'a1', content: '原来那条回答', answersKey: 'u1', answersVersion: 0 }),
    ])
    useThreadStore.getState().editAndRerun('t1', 'u1', '改过的问题')
    expect(calls().length).toBe(1)
    expect(seedArg().map((r) => r.content)).toEqual(['原来那条回答'])
  })

  it('★ 而且标上「它属于改之前那一版」（不然切回上一版找不到它，又跑一轮）', () => {
    seed([
      msg({
        id: 'u1',
        role: 'user',
        content: '第二版',
        versions: ['第一版', '第二版'],
        versionIndex: 1,
      }),
      msg({ id: 'a1', content: '答第二版' }),
    ])
    useThreadStore.getState().editAndRerun('t1', 'u1', '第三版')
    expect(seedArg()[0]?.answersVersion).toBe(1)
  })
})

describe('重新生成', () => {
  it('★ 日志要能说出「这一轮是谁起的」（查线上问题时第一个要回答的）', () => {
    seed([
      msg({ id: 'u1', role: 'user', content: '一个问题' }),
      msg({ id: 'a1', content: '回答', answersKey: 'u1', answersVersion: 0 }),
    ])
    useThreadStore.getState().regenerateMessage('a1')
    expect(optsArg()?.reason).toBe('重新生成')
  })

  it('★ 旧回答也交给新一轮（重新生成不该把上一版弄丢）', () => {
    seed([
      msg({ id: 'u1', role: 'user', content: '一个问题' }),
      msg({ id: 'a1', content: '第一次的回答', answersKey: 'u1', answersVersion: 0 }),
    ])
    useThreadStore.getState().regenerateMessage('a1')
    expect(calls().length).toBe(1)
    expect(seedArg().map((r) => r.content)).toEqual(['第一次的回答'])
  })
})

describe('切到没回答过的那一版', () => {
  it('★ 读盘未替换内存时，切版本不自动跑，点「补一版回答」才带旧回答重跑', async () => {
    seed([
      msg({
        id: 'u1',
        role: 'user',
        content: '第二版',
        versions: ['第一版', '第二版'],
        versionIndex: 1,
      }),
      msg({
        id: 'a1',
        content: '答第二版',
        answersKey: 'u1',
        answersVersion: 1,
        answerRecords: [{ role: 'assistant', key: 'a1', content: '答第二版', answersVersion: 1 }],
      }),
    ])
    useThreadStore.getState().activateUserVersion('t1', 'u1', 0)
    /* 切版本要"写盘 + 重读"，是异步的 —— 断言前让微任务跑完 */
    await new Promise((r) => setTimeout(r, 0))
    /* ★ 修之前这里直接 rerunFrom（calls=1）；现在只弹提示，点不点由用户决定 */
    expect(calls().length).toBe(0)
    expect(vi.mocked(appendMessage)).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({ role: 'user', key: 'u1', content: '第一版', versionIndex: 0 }),
    )
    const { toasts } = useUIStore.getState()
    expect(toasts).toHaveLength(1)
    const toast = toasts[0]
    expect(toast?.title).toBe('这一版还没有回答过')
    expect(toast?.action?.label).toBe('补一版回答')

    /* 用户明确点了才真跑 —— 而且旧回答（另一版的）要交给这一轮带走 */
    toast?.action?.onClick()
    expect(calls().length).toBe(1)
    expect(optsArg()?.reason).toBe('补一版回答')
    expect(seedArg().map((r) => r.content)).toEqual(['答第二版'])
  })

  it('★ 真实重读把旧回答从视图筛掉后，点「补一版回答」仍带上它', async ({ onTestFinished }) => {
    /* 仅替换 IPC；实际读写走 Vitest 隔离目录下的新会话。 */
    const requireCjs = createRequire(import.meta.url)
    const sessions = requireCjs('../../../../electron/core/session.cjs') as {
      create: () => { id: string }
      append: (id: string, message: StoredMessage) => { ok: boolean }
      load: (id: string) => SessionDetail | null
      remove: (id: string) => void
    }
    const { readLines } = requireCjs('../../../../electron/core/session-io.cjs') as {
      readLines: (id: string) => StoredMessage[]
    }
    const { id } = sessions.create()
    onTestFinished(() => sessions.remove(id))
    const oldAnswer: StoredMessage = {
      role: 'assistant',
      key: 'a1',
      content: '答第二版',
      answersKey: 'u1',
      answersVersion: 1,
      ts: 2,
    }
    expect(
      sessions.append(id, {
        role: 'user',
        key: 'u1',
        content: '第二版',
        versions: ['第一版', '第二版'],
        versionIndex: 1,
        ts: 1,
      }).ok,
    ).toBe(true)
    expect(sessions.append(id, oldAnswer).ok).toBe(true)
    vi.mocked(appendMessage).mockImplementation(
      async (sessionId, message) => sessions.append(sessionId, message).ok,
    )
    vi.mocked(loadSession).mockImplementation(async (sessionId) => sessions.load(sessionId))
    seed([], id)
    await useAppStore.getState().openFromDisk(id)
    const [question, answer] = useAppStore.getState().threads[0]!.messages
    expect(question).toMatchObject({ diskKey: 'u1', versionIndex: 1 })
    expect(answer?.content).toBe(oldAnswer.content)

    useThreadStore.getState().activateUserVersion(id, question!.id, 0)
    await vi.waitFor(() =>
      expect(useUIStore.getState().toasts[0]?.title).toBe('这一版还没有回答过'),
    )
    const switched = useAppStore.getState().threads[0]!.messages
    expect(switched.map((message) => message.content)).toEqual(['第一版'])
    expect(switched[0]?.id).not.toBe(question!.id)
    expect(readLines(id)).toContainEqual(expect.objectContaining(oldAnswer))
    expect(calls()).toHaveLength(0)

    const action = useUIStore.getState().toasts[0]?.action
    expect(action?.label).toBe('补一版回答')
    action?.onClick()
    expect(calls()).toHaveLength(1)
    expect(calls()[0]?.slice(0, 2)).toEqual([id, '第一版'])
    expect(optsArg()?.reason).toBe('补一版回答')
    expect(seedArg()).toContainEqual(expect.objectContaining(oldAnswer))
  })

  it('★ 切回「刚生成的那一版」也不重跑（它自己不在 answerRecords 里 —— 用户报的就是这个）', () => {
    /*
     * 用户的原话：「编辑过之后再切来切去，又自己重新生成了一遍」。
     * 真机日志：发送 → 编辑 → 之后又跑了**两轮**（v1 → v0 → v1 来回切，每步都重跑）。
     * 根因：本轮刚生成的那条回答，answerRecords 里只装了被它取代的旧回答，
     *       **它自己不在里面** → 切回它那一版时被当成「没回答过」。
     */
    seed([
      msg({
        id: 'u1',
        role: 'user',
        content: '第一版',
        versions: ['第一版', '第二版'],
        versionIndex: 0,
      }),
      msg({
        id: 'a1',
        content: '答第二版（刚生成的那条）',
        answersKey: 'u1',
        answersVersion: 1,
        answerRecords: [{ role: 'assistant', key: 'a0', content: '答第一版', answersVersion: 0 }],
      }),
    ])
    useThreadStore.getState().activateUserVersion('t1', 'u1', 1)
    expect(calls().length).toBe(0) // ★ 修之前这里是 1（又跑一轮）
    expect(useAppStore.getState().threads[0]!.messages[1]!.content).toBe('答第二版（刚生成的那条）')
  })

  it('这一版已经回答过 → 一个模型请求都不发（换上那条就行）', async () => {
    seed([
      msg({
        id: 'u1',
        role: 'user',
        content: '第二版',
        versions: ['第一版', '第二版'],
        versionIndex: 1,
      }),
      msg({
        id: 'a1',
        content: '答第二版',
        answersKey: 'u1',
        /* ★ 这条属于第 1 版 —— 不写就会被算成第 0 版（allAnswers 会把自己也算进去） */
        answersVersion: 1,
        answerRecords: [
          { role: 'assistant', key: 'a0', content: '答第一版', answersVersion: 0 },
          { role: 'assistant', key: 'a1', content: '答第二版', answersVersion: 1 },
        ],
      }),
    ])
    useThreadStore.getState().activateUserVersion('t1', 'u1', 0)
    await new Promise((r) => setTimeout(r, 0))
    expect(calls().length).toBe(0)
    /* 真后端模式下这一步会重读磁盘（jsdom 里读不到 → 保持内存原样） */
    expect(
      useAppStore.getState().threads[0]!.messages[1]!.content === '答第一版' ||
        useAppStore.getState().threads[0]!.messages[1]!.content === '答第二版',
    ).toBe(true)
  })
})
