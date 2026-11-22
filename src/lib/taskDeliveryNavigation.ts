import { useUIStore } from '@/stores/useUIStore'

export type TaskDeliveryTarget = { taskId: string; sessionId: string }
const panelListeners = new Set<(target: TaskDeliveryTarget) => void>()
const changesListeners = new Set<(target: TaskDeliveryTarget) => void>()
let panelTarget: TaskDeliveryTarget | undefined
let changesTarget: TaskDeliveryTarget | undefined

export function getTaskPanelTarget() {
  return panelTarget
}
export function getTaskChangesTarget() {
  return changesTarget
}

export function subscribeTaskPanel(listener: (target: TaskDeliveryTarget) => void) {
  panelListeners.add(listener)
  return () => {
    panelListeners.delete(listener)
  }
}

export function subscribeTaskChanges(listener: (target: TaskDeliveryTarget) => void) {
  changesListeners.add(listener)
  return () => {
    changesListeners.delete(listener)
  }
}

export function requestTaskPanel(taskId: string, sessionId: string) {
  if (!taskId || !sessionId) return
  panelTarget = { taskId, sessionId }
  useUIStore.getState().setActiveRightTab('tasks')
  for (const listener of panelListeners) listener(panelTarget)
}

export function requestTaskChanges(taskId: string, sessionId: string) {
  if (!taskId || !sessionId) return
  changesTarget = { taskId, sessionId }
  useUIStore.getState().setActiveRightTab('diff')
  for (const listener of changesListeners) listener(changesTarget)
}

export function clearTaskChangesTarget() {
  changesTarget = undefined
}

const conversationListeners = new Set<(target: TaskDeliveryTarget) => void>()
let conversationTarget: TaskDeliveryTarget | undefined
export function getTaskConversationTarget() {
  const target = conversationTarget
  conversationTarget = undefined
  return target
}
export function subscribeTaskConversation(listener: (target: TaskDeliveryTarget) => void) {
  conversationListeners.add(listener)
  return () => {
    conversationListeners.delete(listener)
  }
}
export function requestTaskConversation(taskId: string, sessionId: string) {
  if (!taskId || !sessionId) return
  const target = { taskId, sessionId }
  if (!conversationListeners.size) conversationTarget = target
  for (const listener of conversationListeners) listener(target)
}
