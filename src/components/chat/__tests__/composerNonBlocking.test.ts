import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { useAppStore } from '@/stores/useAppStore'
import { useThreadStore } from '@/stores/useThreadStore'
import { submitCurrentDraft } from '../composer/useComposerState'

/* ══════════════════════════════════════════════════════════════
   AG-024：发送不阻塞输入 —— 接线守卫

   文档三条要求：
     ① Composer 保持可用
     ② 用户可以准备下一条消息
     ③ Agent 不得锁死输入框

   现状已经满足：textarea 没有 disabled/readOnly；sendMessage 只挡
   「当前对话自己在跑」，不拦别的对话。

   这个文件防的是**回归** —— 「顺手给 textarea 加 disabled」或者「把
   sendMessage 改成全局拦截」都是看着像「修 bug」的改动，但会把 AG-024
   整个推翻。用断言把这两件事钉死。
   ══════════════════════════════════════════════════════════════ */

const ROOT = join(__dirname, '..', '..', '..', '..')
/* 状态与逻辑拆去了 composer/useComposerState.ts（Composer.tsx 贴到红线的拆分），两份拼起来扫：
   textarea 在 Composer.tsx，canSend / sending 那些在 hook 里 */
const composer =
  readFileSync(join(ROOT, 'src/components/chat/Composer.tsx'), 'utf8') +
  readFileSync(join(ROOT, 'src/components/chat/composer/useComposerState.ts'), 'utf8')
const store = readFileSync(join(ROOT, 'src/stores/useThreadStore.ts'), 'utf8')

/** 从 <textarea 到 /> 的那一段 */
function textareaBlock(src: string): string {
  const start = src.indexOf('<textarea')
  if (start === -1) return ''
  const end = src.indexOf('/>', start)
  return src.slice(start, end)
}

describe('AG-024/025 接线守卫', () => {
  it('★ textarea 永不锁定（没有 disabled / readOnly）', () => {
    const block = textareaBlock(composer)
    expect(block).not.toContain('disabled')
    expect(block).not.toContain('readOnly')
    expect(block).not.toContain('readonly')
  })

  it('★ busy 判断按「对话」来，不是全局拦截', () => {
    /* 关键：拦的是当前对话在 sendingThreads 里，不是全局 sendingThreads.length */
    expect(store).toContain('get().sendingThreads.includes(threadId)')
    expect(store).not.toContain('if (get().sendingThreads.length > 0) return')
  })

  it('★ AG-025：当前对话在跑时，消息**入队**而不是丢弃', () => {
    expect(store).toContain(
      'enqueueMessage(threadId, { text: raw, images: [...images], files: [...files] })',
    )
    /* 而且要给回执（AG-032 把措辞与文档对齐成「已加入队列」）*/
    expect(store).toContain('已加入队列')
  })

  it('★ 发送按钮不再拿 sending 卡住（跑着时是「排队」），textarea 永不锁定', () => {
    /* 2026-10-03：长度也不再参与 —— 以前贴满上限会让发送键变灰、用户对着满格的
       框发不出去，得上网自己删到少一个字符（真机探针逮到）。上限由输入框与
       store 卡住，能写出来就能发。 */
    const initial = useThreadStore.getState()
    const id = useAppStore.getState().activeThreadId
    useThreadStore.setState({ input: '任务运行期间发送', sendingThreads: [id], queuedMessages: {} })
    try {
      submitCurrentDraft()
      expect(useThreadStore.getState().queuedMessages[id]).toEqual([
        { text: '任务运行期间发送', images: [], files: [] },
      ])
      expect(composer).toMatch(/<SendControls[\s\S]*?canSend=\{canSend\}[\s\S]*?onSend=\{submit\}/)
      expect(textareaBlock(composer)).not.toMatch(/\b(?:disabled|readOnly|readonly)\b/)
    } finally {
      useThreadStore.setState(initial)
    }
  })
})
