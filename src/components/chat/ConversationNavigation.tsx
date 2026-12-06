import type { Message } from '@/types'
import { bodyTextOf } from '@/lib/bodyText'
import { navigateToFlow } from '@/lib/flowNavigation'
import { findConversationCard, useConversationCard } from './useConversationCard'
import '@/styles/conversation-navigation.css'

interface Props {
  messages: readonly Message[]
  conversationId: string
  free: boolean
  hasNewContent: boolean
  canReturn: boolean
  returnToReading: () => void
  rememberReading: () => void
  enterFollow: () => void
}

export function ConversationNavigation({
  messages,
  conversationId,
  free,
  hasNewContent,
  canReturn,
  returnToReading,
  rememberReading,
  enterFollow,
}: Props) {
  const card = useConversationCard(conversationId)
  const answer = [...messages].reverse().find((message) => message.role === 'assistant')
  const final = answer === messages.at(-1) && answer?.status === 'sent' && bodyTextOf(answer)
  const focusCard = () => {
    const targetCard = findConversationCard(conversationId)
    if (!targetCard) return
    rememberReading()
    targetCard.scrollIntoView({ block: 'nearest', behavior: 'auto' })
    const focus =
      targetCard.querySelector<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
      ) ?? targetCard
    focus.focus({ preventScroll: true })
  }
  if (!canReturn && !free) return null
  return (
    <nav className="flow-navigation" aria-label="对话阅读位置">
      {canReturn ? (
        <button type="button" onClick={returnToReading}>
          ↩ 返回阅读位置
        </button>
      ) : null}
      {free && card ? (
        <button type="button" className="flow-navigation-new" onClick={focusCard}>
          {card.dataset.flowCardKind === 'permission' ? '去确认' : '去答复'}
        </button>
      ) : null}
      {free ? (
        <>
          {final && answer ? (
            <button
              type="button"
              onClick={() => navigateToFlow(answer.id, `flow-answer-${answer.id}`)}
            >
              查看最终答复
            </button>
          ) : null}
          <button type="button" className="flow-navigation-new" onClick={enterFollow}>
            {hasNewContent ? '↓ 有新内容 · 回到底部' : '↓ 回到底部'}
          </button>
        </>
      ) : null}
    </nav>
  )
}
