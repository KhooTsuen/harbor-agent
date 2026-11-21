import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sceneSuggest, sceneTitle } from '@/lib/sceneApi'
import { useAppStore } from '@/stores/useAppStore'
import { useConfigStore } from '@/stores/useConfigStore'
import { useThreadStore } from '@/stores/useThreadStore'
import type { Thread } from '@/types'
import type { AppConfig, SceneConfig } from '@/types/backend'
import { refreshSuggestions, runPostTurnTasks } from '../sceneTasks'

vi.mock('@/lib/sceneApi', () => ({ sceneTitle: vi.fn(), sceneSuggest: vi.fn() }))

const configured = { providerId: 'scene-provider', model: 'scene-model' }
const unconfigured = { providerId: '', model: '' }
const digest = [{ role: 'user', content: '这段对话不应发给未配置的场景' }]

function setScenes(scenes: Partial<Record<'title' | 'suggest', SceneConfig>> = {}): void {
  useConfigStore.setState({
    config: {
      general: { autoTitle: true },
      scenes: { title: unconfigured, suggest: unconfigured, ...scenes },
    } as AppConfig,
  })
}

function seedThread(allowNetwork = true): void {
  const thread: Thread = {
    id: 't1',
    projectId: 'p1',
    title: '新对话',
    messages: [
      {
        id: 'm1',
        threadId: 't1',
        role: 'user',
        content: digest[0].content,
        kind: 'text',
        status: 'sent',
        timestamp: 1,
      },
    ],
    status: 'idle',
    mode: 'pair',
    model: 'chat-model',
    reasoning: 'high',
    pinned: false,
    archived: false,
    tags: [],
    exportedAt: 0,
    createdAt: 1,
    updatedAt: 1,
    settings: { allowNetwork },
  }
  useAppStore.setState({ threads: [thread], activeThreadId: 't1' })
}

beforeEach(() => {
  seedThread()
  setScenes()
  useThreadStore.setState({ suggestions: [] })
  vi.mocked(sceneTitle).mockReset().mockResolvedValue({ ok: true, title: '测试标题' })
  vi.mocked(sceneSuggest)
    .mockReset()
    .mockResolvedValue({ ok: true, suggestions: ['测试建议'] })
})

describe('对话场景请求', () => {
  it('未显式配置时，自动任务和手动刷新都不发请求', async () => {
    await runPostTurnTasks('t1')
    await refreshSuggestions('t1')

    expect(sceneTitle).not.toHaveBeenCalled()
    expect(sceneSuggest).not.toHaveBeenCalled()
  })

  it('只配起标题时，即使建议场景有供应商但缺模型，也只发标题请求', async () => {
    setScenes({ title: configured, suggest: { providerId: configured.providerId, model: '' } })

    await runPostTurnTasks('t1')

    expect(sceneTitle).toHaveBeenCalledExactlyOnceWith(digest)
    expect(sceneSuggest).not.toHaveBeenCalled()
    expect(useAppStore.getState().threads[0].title).toBe('测试标题')
  })

  it('只配建议时，自动任务和手动刷新都只发建议请求', async () => {
    setScenes({ suggest: configured })

    await runPostTurnTasks('t1')
    expect(sceneSuggest).toHaveBeenCalledExactlyOnceWith(digest)

    await refreshSuggestions('t1')
    expect(sceneSuggest).toHaveBeenCalledTimes(2)
    expect(sceneSuggest).toHaveBeenLastCalledWith(digest)
    expect(sceneTitle).not.toHaveBeenCalled()
    expect(useThreadStore.getState().suggestions).toEqual(['测试建议'])
  })

  it('关闭对话网络后，即使两个场景已配置，自动任务和手动刷新都不发请求', async () => {
    seedThread(false)
    setScenes({ title: configured, suggest: configured })

    await runPostTurnTasks('t1')
    await refreshSuggestions('t1')

    expect(sceneTitle).not.toHaveBeenCalled()
    expect(sceneSuggest).not.toHaveBeenCalled()
  })

  it.each([
    ['清除建议场景配置', () => setScenes({ title: configured })],
    [
      '关闭对话网络',
      () => useAppStore.getState().updateThreadSettings('t1', { allowNetwork: false }),
    ],
  ] as const)('等待标题期间%s，标题返回后不发建议请求', async (_label, change) => {
    setScenes({ title: configured, suggest: configured })
    let finishTitle!: (result: Awaited<ReturnType<typeof sceneTitle>>) => void
    vi.mocked(sceneTitle).mockReturnValueOnce(
      new Promise((resolve) => {
        finishTitle = resolve
      }),
    )

    const pending = runPostTurnTasks('t1')
    expect(sceneTitle).toHaveBeenCalledExactlyOnceWith(digest)
    expect(sceneSuggest).not.toHaveBeenCalled()

    change()
    finishTitle({ ok: true, title: '测试标题' })
    await pending

    expect(sceneSuggest).not.toHaveBeenCalled()
  })
})
