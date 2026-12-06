import { useEffect, useState } from 'react'

/** 以当前已显示的卡片为准，收据、隐藏槽位和其他对话均不提供动作。 */
export function findConversationCard(conversationId: string): HTMLElement | null {
  return (
    [...document.querySelectorAll<HTMLElement>('[data-flow-user-input="true"]')].find(
      (card) =>
        card.dataset.flowThreadId === conversationId &&
        card.dataset.visibleCard === 'true' &&
        !card.closest('[hidden], [aria-hidden="true"]'),
    ) ?? null
  )
}

export function useConversationCard(conversationId: string) {
  const [card, setCard] = useState<HTMLElement | null>(null)
  useEffect(() => {
    const update = () => setCard(findConversationCard(conversationId))
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'hidden',
        'aria-hidden',
        'data-flow-user-input',
        'data-visible-card',
        'data-flow-thread-id',
      ],
    })
    return () => observer.disconnect()
  }, [conversationId])
  return card?.dataset.flowThreadId === conversationId ? card : null
}
