import { useCallback, useEffect, useState } from 'react'
import type { TaskRecord } from '@/types/safety'
import { allAnswers, answersOfVersion } from '@/lib/answers'
import { navigateToFlow } from '@/lib/flowNavigation'
import { useThreadStore } from '@/stores/useThreadStore'
import { useAppStore } from '@/stores/useAppStore'
import { useUIStore } from '@/stores/useUIStore'
import {
  getTaskConversationTarget,
  requestTaskConversation,
  subscribeTaskConversation,
} from '@/lib/taskDeliveryNavigation'

export function useTaskConversationNavigation(consumeRequests = false) {
  const [target, setTarget] = useState(() =>
    consumeRequests ? getTaskConversationTarget() : undefined,
  )
  const activeThreadId = useAppStore((state) => state.activeThreadId)
  const loadingThreadId = useAppStore((state) => state.loadingThreadId)
  const thread = useAppStore((state) => state.threads.find((item) => item.id === target?.sessionId))

  useEffect(() => {
    if (!consumeRequests) return
    return subscribeTaskConversation(setTarget)
  }, [consumeRequests])

  useEffect(() => {
    if (!target) return
    if (!thread) {
      useUIStore.getState().showToast('info', '关联对话暂不可用', '任务记录保留，未找到对应对话。')
      setTarget(undefined)
      return
    }
    if (activeThreadId !== target.sessionId) {
      useAppStore.getState().setActiveThread(target.sessionId)
      return
    }
    if (loadingThreadId === target.sessionId) return
    const frame = window.requestAnimationFrame(() => {
      const app = useAppStore.getState()
      if (app.activeThreadId !== target.sessionId || app.loadingThreadId === target.sessionId)
        return
      const messages = app.threads.find((item) => item.id === target.sessionId)?.messages ?? []
      for (const message of [...messages].reverse()) {
        if (message.role !== 'assistant') continue
        if (message.execTaskId === target.taskId) {
          navigateToFlow(
            message.id,
            message.verdict !== 'chat' && message.status !== 'streaming'
              ? `flow-delivery-${message.id}`
              : undefined,
          )
          setTarget(undefined)
          return
        }
        const index = answersOfVersion(allAnswers(message), message.answersVersion ?? 0).findIndex(
          (answer) => answer.execTaskId === target.taskId,
        )
        if (index >= 0) {
          useThreadStore.getState().activateAnswer(target.sessionId, message.id, index)
          return
        }
      }
      useUIStore
        .getState()
        .showToast('info', '已打开关联对话', '这条任务没有可精确定位的答复绑定记录。')
      setTarget(undefined)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [target, activeThreadId, loadingThreadId, thread])

  return useCallback((task: TaskRecord) => requestTaskConversation(task.id, task.sessionId), [])
}
