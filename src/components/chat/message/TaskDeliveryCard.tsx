import { useEffect, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/Button'
import { colorOf, labelOf, statusOfTask } from '@/lib/statusLanguage'
import { requestTaskChanges, requestTaskPanel } from '@/lib/taskDeliveryNavigation'
import { testLabelOf } from '@/lib/taskSummary'
import { useTaskStore } from '@/stores/useTaskStore'
import type { TaskOutcome } from '@/types/notify'
import type { TaskRecord } from '@/types/task'

type DeliveryRecord = { task: TaskRecord; outcome?: TaskOutcome }

function TaskDeliveryDetails({ taskId, sessionId }: { taskId: string; sessionId: string }) {
  const cached = useTaskStore((s) =>
    s.tasks.find((task) => task.id === taskId && task.sessionId === sessionId),
  )
  const [record, setRecord] = useState<DeliveryRecord | null>()
  useEffect(() => {
    let current = true
    async function load() {
      try {
        const result = await window.workbench?.taskGet?.(taskId)
        const task = result?.task
        if (!current) return
        setRecord(
          result?.ok && task?.id === taskId && task.sessionId === sessionId
            ? { task, outcome: result.outcome?.taskId === taskId ? result.outcome : undefined }
            : null,
        )
      } catch {
        if (current) setRecord(null)
      }
    }
    void load()
    return () => {
      current = false
    }
  }, [taskId, sessionId, cached?.updatedAt, cached?.status])

  const task = cached ?? record?.task
  const status = task ? statusOfTask(task.status) : 'neutral'
  const outcome = record?.outcome
  const files = task?.changedFiles.length ?? 0
  return (
    <>
      <dl className="flex flex-wrap gap-x-5 gap-y-2 text-xs">
        <div>
          <dt className="text-2xs text-fg-tertiary">任务状态</dt>
          <dd style={{ color: colorOf(status) }}>
            {task ? labelOf(status) : record === undefined ? '正在读取…' : '任务记录不可用'}
          </dd>
        </div>
        <div>
          <dt className="text-2xs text-fg-tertiary">验证</dt>
          <dd
            title={outcome?.testCommand || undefined}
            style={{ color: colorOf(outcome?.tests === 'failed' ? 'failed' : 'neutral') }}
          >
            {outcome
              ? testLabelOf(outcome.tests)
              : record === undefined
                ? '正在读取…'
                : '没有可用的检查记录'}
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" onClick={() => requestTaskPanel(taskId, sessionId)}>
          查看任务
        </Button>
        {files > 0 ? (
          <Button size="sm" onClick={() => requestTaskChanges(taskId, sessionId)}>
            查看改动 · {files} 个文件
          </Button>
        ) : null}
      </div>
    </>
  )
}

export function TaskDeliveryCard({
  messageId,
  taskId,
  sessionId,
  children,
}: {
  messageId: string
  taskId?: string
  sessionId: string
  children?: ReactNode
}) {
  return (
    <section
      id={`flow-delivery-${messageId}`}
      aria-label="交付"
      className="mt-3 flex flex-col gap-2 rounded-base border border-line-subtle bg-bg-raised/40 px-3 py-2.5"
    >
      <h3 className="text-xs font-medium text-fg-primary">交付</h3>
      {taskId ? (
        <TaskDeliveryDetails key={`${sessionId}:${taskId}`} taskId={taskId} sessionId={sessionId} />
      ) : null}
      {children}
    </section>
  )
}
