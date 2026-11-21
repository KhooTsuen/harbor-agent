import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const { useAppStore } = await import('../../useAppStore')
const { attachmentNotice, handleAttachmentEvent } = await import('../attachmentEvents')
const ROOT = join(__dirname, '..', '..', '..', '..')
const require_ = createRequire(import.meta.url)

describe('长消息不自动落盘', () => {
  it('发送入口不再写入项目附件，模型输入按预算裁剪而原消息保留', () => {
    const chat = readFileSync(join(ROOT, 'electron/handlers/chat.cjs'), 'utf8')
    expect(chat).not.toContain('long-paste.cjs')
    expect(chat).not.toContain("type: 'attachment'")
    const { assemble } = require_(join(ROOT, 'electron/core/context-builder.cjs')) as {
      assemble: (input: { messages: { role: string; content: string }[]; maxTokens: number }) => {
        messages: { content: string }[]
      }
    }
    const message = { role: 'user', content: '用户原始消息。'.repeat(9500) }
    const original = message.content
    const result = assemble({ messages: [message], maxTokens: 2000 })
    expect(result.messages[0].content).toContain('上下文已按预算裁剪')
    expect(result.messages[0].content.length).toBeLessThan(original.length)
    expect(message.content).toBe(original)
  })
})

describe('长消息落文件 / 界面提示', () => {
  it('文案把三件事说全：总长、文件在哪、模型收到的是什么', () => {
    const text = attachmentNotice({
      path: 'E:\\proj\\.harbor\\attachments\\a.txt',
      chars: 20000,
      kept: 4000,
    })
    expect(text).toContain('20000')
    expect(text).toContain('a.txt')
    expect(text).toContain('4000')
    expect(text).toContain('完整原文')
  })

  it('同一份文件只提示一次（幂等）', () => {
    /* 假 store：addMessage 要**真的把消息加进线程**（幂等判据就是靠线程里有没有这一行） */
    const thread = { id: 't1', messages: [] as { role: string; content: string }[] }
    const addMessage = vi.fn((_id: string, m: { role: string; content: string }) => {
      thread.messages.push(m)
    })
    const persistMessage = vi.fn()
    useAppStore.setState({
      threads: [thread as never],
      addMessage: addMessage as never,
      persistMessage: persistMessage as never,
    })

    const event = { type: 'attachment', path: 'p.txt', chars: 9000, kept: 4000 }
    handleAttachmentEvent('t1', event)
    handleAttachmentEvent('t1', event)
    expect(addMessage).toHaveBeenCalledTimes(1)
    expect(persistMessage).toHaveBeenCalledTimes(1)
    expect(thread.messages[0].role).toBe('system')
    expect(persistMessage.mock.calls[0][1]).toMatchObject({ role: 'system' })
  })

  it('没有路径 / 找不到会话时安静地什么都不做', () => {
    const addMessage = vi.fn()
    useAppStore.setState({ threads: [], addMessage: addMessage as never })
    expect(() => handleAttachmentEvent('nope', { type: 'attachment' })).not.toThrow()
    expect(() => handleAttachmentEvent('', { type: 'attachment', path: 'p' })).not.toThrow()
    expect(() => handleAttachmentEvent('t1', { type: 'attachment' })).not.toThrow()
    expect(addMessage).not.toHaveBeenCalled()
  })
})
