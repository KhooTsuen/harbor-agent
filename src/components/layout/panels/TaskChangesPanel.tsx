import { useEffect, useState, type ReactNode } from 'react'
import { DiffViewer } from '@/components/chat/DiffViewer'
import { Button } from '@/components/ui/Button'
import {
  clearTaskChangesTarget,
  getTaskChangesTarget,
  subscribeTaskChanges,
  requestTaskConversation,
  type TaskDeliveryTarget,
} from '@/lib/taskDeliveryNavigation'
import { useTaskConversationNavigation } from '@/components/chat/useTaskConversationNavigation'
import type { ChangeSetDiff } from '@/types/safety-types'

type Result = { target: TaskDeliveryTarget; title?: string; diff?: ChangeSetDiff; error?: string }

export function TaskChangesPanel({ children }: { children: ReactNode }) {
  useTaskConversationNavigation(true)
  const [target, setTarget] = useState(getTaskChangesTarget)
  const [result, setResult] = useState<Result>()
  useEffect(() => subscribeTaskChanges(setTarget), [])
  useEffect(() => {
    if (!target) return
    let active = true
    async function load(selection: TaskDeliveryTarget) {
      try {
        const bridge = window.workbench
        if (!bridge) throw new Error('桌面服务暂不可用')
        const record = (await bridge.taskGet(selection.taskId)).task
        if (record?.id !== selection.taskId || record.sessionId !== selection.sessionId) {
          throw new Error('没有找到该任务的改动集')
        }
        if (!active) return
        const response = await bridge.changesetDiff({
          taskId: selection.taskId,
          sessionId: selection.sessionId,
        })
        const diff = response.diff
        if (
          !response.ok ||
          !diff?.id ||
          diff.taskId !== selection.taskId ||
          diff.sessionId !== selection.sessionId
        ) {
          throw new Error('该任务的改动集暂不可用')
        }
        if (active) setResult({ target: selection, title: record.title, diff })
      } catch (error) {
        if (active)
          setResult({
            target: selection,
            error: error instanceof Error ? error.message : '读取改动失败',
          })
      }
    }
    void load(target)
    return () => {
      active = false
    }
  }, [target])
  if (!target) return children
  const visible = result?.target === target ? result : undefined
  return (
    <section aria-label="任务改动" className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line-subtle px-3 py-2 text-2xs">
        <span className="min-w-0 flex-1 truncate" title={visible?.title}>
          任务改动{visible?.title ? ` · ${visible.title}` : ''}
        </span>
        <Button size="sm" onClick={() => requestTaskConversation(target.taskId, target.sessionId)}>
          回到对应答复
        </Button>
        <Button
          size="sm"
          onClick={() => {
            clearTaskChangesTarget()
            setTarget(undefined)
          }}
        >
          切换到最近改动
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {!visible ? <p role="status">正在读取任务改动…</p> : null}
        {visible?.error ? <p role="status">{visible.error}</p> : null}
        {visible?.diff?.skipped.length ? (
          <p>略过的文件 · {visible.diff.skipped.join('、')}</p>
        ) : null}
        {visible?.diff &&
          (visible.diff.files.length ? (
            <DiffViewer files={visible.diff.files} />
          ) : (
            <p>没有可显示的改动</p>
          ))}
      </div>
    </section>
  )
}
