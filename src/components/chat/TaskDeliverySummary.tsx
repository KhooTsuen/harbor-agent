import { useEffect, useMemo, useState } from 'react'
import type { Message } from '@/types'
import type { TaskRecord } from '@/types/safety'
import { showsVerdict, VERDICT_TEXT } from '@/types/verdict'
import { bodyTextOf } from '@/lib/bodyText'
import { useRealBackend } from '@/lib/backend'
import { requestTaskChanges } from '@/lib/taskDeliveryNavigation'
import { useAppStore } from '@/stores/useAppStore'
import { fetchMessagesFromDisk, storedToUi } from '@/stores/app/disk'
import { Button } from '@/components/ui/Button'

function repliesFor(messages: Message[], task: TaskRecord): Message[] {
  const replies: Message[] = []
  for (const message of messages) {
    if (message.role !== 'assistant' || message.threadId !== task.sessionId) continue
    for (const answer of message.answerRecords ?? []) {
      if (answer.role === 'assistant' && answer.execTaskId === task.id) {
        replies.push(storedToUi(answer, task.sessionId))
      }
    }
    if (message.execTaskId === task.id) replies.push(message)
  }
  return replies.sort((a, b) => b.timestamp - a.timestamp)
}

function useTaskReplies(task: TaskRecord) {
  const messages = useAppStore(
    (state) => state.threads.find((item) => item.id === task.sessionId)?.messages,
  )
  const replies = useMemo(() => repliesFor(messages ?? [], task), [messages, task])
  const [stored, setStored] = useState<{ sessionId: string; messages: Message[] } | null>(null)
  const needsRead = Boolean(useRealBackend && task.sessionId && !messages?.length)

  useEffect(() => {
    if (!needsRead) return
    let current = true
    // 任务可以跨对话查看，只读磁盘，不激活会话。
    void fetchMessagesFromDisk(task.sessionId).then((messages) => {
      if (current) setStored({ sessionId: task.sessionId, messages: messages ?? [] })
    })
    return () => {
      current = false
    }
  }, [needsRead, task.sessionId])

  const loading = needsRead && stored?.sessionId !== task.sessionId
  return {
    replies:
      needsRead && stored?.sessionId === task.sessionId
        ? repliesFor(stored.messages, task)
        : replies,
    loading,
  }
}

export function TaskDeliverySummary({ task }: { task: TaskRecord }) {
  const { replies, loading } = useTaskReplies(task)
  const settled = replies.find(
    (reply) =>
      reply.status === 'sent' && !reply.interrupted && !reply.truncated && bodyTextOf(reply).trim(),
  )
  const answer = settled ? bodyTextOf(settled).trim() : ''
  const verdict = replies.find((reply) => showsVerdict(reply.verdict))?.verdict
  const artifacts = new Map<string, NonNullable<Message['artifacts']>[number]>()
  for (const reply of replies) {
    for (const artifact of reply.artifacts ?? []) {
      if (!artifacts.has(artifact.id)) artifacts.set(artifact.id, artifact)
    }
  }
  const commands = task.commands ?? []
  const latest = commands.at(-1)
  const summary = answer || task.result?.trim()
  const files = task.changedFiles.length

  return (
    <div className="mb-2 space-y-2 text-2xs">
      <section aria-label="成果">
        <h4 className="font-medium text-fg-primary">成果</h4>
        {summary ? (
          <p className="mt-0.5 line-clamp-4 whitespace-pre-wrap break-words text-fg-secondary">
            {summary}
          </p>
        ) : null}
        {artifacts.size > 0 ? (
          <ul className="mt-0.5 space-y-0.5 text-fg-secondary">
            {[...artifacts.values()].map((artifact) => (
              <li key={artifact.id} className="break-words" title={artifact.path}>
                {artifact.name}
              </li>
            ))}
          </ul>
        ) : !summary ? (
          <p className="text-fg-tertiary">{loading ? '正在读取关联答复…' : '暂无成果记录'}</p>
        ) : null}
      </section>
      <section aria-label="改动" className="flex flex-wrap items-center justify-between gap-1">
        <div>
          <h4 className="font-medium text-fg-primary">改动</h4>
          <p className="text-fg-tertiary">
            {files > 0 ? `${files} 个文件有改动记录` : '暂无文件改动记录'}
          </p>
        </div>
        {task.sessionId && (files > 0 || task.changeSetId) ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => requestTaskChanges(task.id, task.sessionId)}
          >
            查看改动
          </Button>
        ) : null}
      </section>
      <section aria-label="验证">
        <h4 className="font-medium text-fg-primary">验证</h4>
        {verdict ? <p className="text-fg-secondary">{VERDICT_TEXT[verdict]}</p> : null}
        {latest ? (
          <p className="break-words text-fg-secondary">
            最近一次命令
            {latest.exitOk === true ? '成功' : latest.exitOk === false ? '失败' : '结果未知'} ·{' '}
            <code>{latest.command}</code>
          </p>
        ) : !verdict ? (
          <p className="text-fg-tertiary">暂无验证记录</p>
        ) : null}
      </section>
    </div>
  )
}
