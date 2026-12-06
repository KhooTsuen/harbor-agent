import { isElectron } from '@/lib/backend'
import { isActivePhase } from '@/lib/agentPhase'
import {
  WORKFLOW_RUN_REASON,
  WORKFLOW_REVIEW_REASON,
  workflowPrompt,
  type WorkflowKind,
  type WorkflowTemplate,
} from '@/lib/projectWorkflows'
import { getActiveThread, useAppStore } from '@/stores/useAppStore'
import { useConfigStore } from '@/stores/useConfigStore'
import { useThreadStore } from '@/stores/useThreadStore'
import { connectionIssue } from './connectionIssue'

export function runProjectWorkflow(input: {
  projectId: string
  threadId: string
  directory: string
  kind: WorkflowKind
  template: WorkflowTemplate
  goal: string
}): string | null {
  const { projectId, threadId, directory, kind, template, goal } = input
  if (!goal.trim() || !directory) return '请填写任务目标并选择项目目录。'
  const app = useAppStore.getState()
  const thread = getActiveThread(app)
  const project = app.projects.find((item) => item.id === projectId)
  if (
    !project ||
    (thread?.id ?? '') !== threadId ||
    (thread?.projectId ?? app.activeProjectId) !== projectId ||
    (thread?.workdir || project.path) !== directory
  )
    return '项目或对话已切换，请重新核对后运行。'

  const store = useThreadStore.getState()
  const readOnly = kind === 'review'
  if (
    !readOnly &&
    thread &&
    (store.sendingThreads.includes(thread.id) || isActivePhase(thread.phase))
  ) {
    return '当前对话正在运行，请等它结束后再运行工作流。'
  }
  const config = useConfigStore.getState().config
  if (isElectron) {
    const issue = connectionIssue(
      config,
      thread?.model || config?.assistant.model || '',
      readOnly ? null : (thread?.collab ?? null),
      thread?.modelProviderId,
    )
    if (issue) return issue
  }

  // 独立对话保留只读设置，继续、重试都不会回到原对话的写入权限。
  let id = thread?.id
  if (readOnly || !thread?.workdir) {
    id = app.createThread(projectId, project.path === directory ? undefined : directory)
    if (thread) {
      app.setThreadModel(id, thread.model, thread.modelProviderId)
      app.setThreadReasoning(id, thread.reasoning)
      if (!readOnly && thread.collab) app.setThreadCollab(id, thread.collab)
    }
    app.setThreadMode(id, readOnly ? 'plan' : (thread?.mode ?? 'pair'))
    app.updateThreadSettings(id, {
      ...thread?.settings,
      ...(readOnly ? { allowWrite: false } : {}),
    })
    if (thread?.temporary) {
      useAppStore.setState((s) => ({
        threads: s.threads.map((item) => (item.id === id ? { ...item, temporary: true } : item)),
      }))
    }
  }
  const target = getActiveThread(useAppStore.getState())
  if (
    !target ||
    target.id !== id ||
    target.projectId !== projectId ||
    target.workdir !== directory ||
    (readOnly && (target.mode !== 'plan' || target.settings?.allowWrite !== false || target.collab))
  ) {
    return '无法按核对的目录和权限发送工作流。'
  }
  store.sendMessage(
    workflowPrompt(kind, template, goal),
    undefined,
    target.id,
    { images: [], files: [] },
    undefined,
    readOnly ? WORKFLOW_REVIEW_REASON : WORKFLOW_RUN_REASON,
  )
  return null
}
