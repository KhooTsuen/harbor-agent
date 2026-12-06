import type { Message } from '@/types'
import { navigateToFlow } from '@/lib/flowNavigation'
import { purposeOf } from '@/lib/conversationFlow'
import '@/styles/conversation-navigation.css'

/** 进程中断回到保存位置，上游截断则提示继续生成。 */
export function ReplyNotes({ message }: { message: Message }) {
  if (message.interrupted) {
    const lastStep = [...(message.flow?.nodes ?? [])]
      .reverse()
      .find((node) => node.kind !== 'speech' || purposeOf(node) === 'chatter')
    const target = lastStep ? `flow-node-${message.id}-${lastStep.id}` : undefined
    return (
      <aside className="flow-recovery-marker mt-2" id={`flow-recovery-${message.id}`}>
        <span>这条回复没写完。可以在右侧「任务」里接着做。</span>
        {lastStep ? (
          <button type="button" onClick={() => navigateToFlow(message.id, target)}>
            定位保存位置
          </button>
        ) : null}
      </aside>
    )
  }
  if (!message.truncated) return null
  return (
    <aside className="flow-recovery-marker mt-2">
      {message.truncated === 'length'
        ? '回复已达到模型的输出上限。可以发送「接着写」。'
        : '回复在传输中断开。可以发送「接着写」。'}
    </aside>
  )
}
