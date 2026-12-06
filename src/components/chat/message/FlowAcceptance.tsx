import type { Message } from '@/types'
import { FlowDisclosure } from './FlowDisclosure'
import { navigateToFlow } from '@/lib/flowNavigation'
import { toolLabel } from '@/lib/agentActivity'
import { MessageSources } from './MessageDeliverables'
import { MessageInputReplies } from './MessageInputReplies'

const labels = {
  done: '执行核对 · 通过',
  partial: '执行核对 · 部分完成',
  failed: '执行核对 · 未通过',
} as const

export function FlowAcceptance({
  message,
  streaming,
  active,
  motion,
}: {
  message: Message
  streaming: boolean
  motion: boolean
  active: boolean
}) {
  const verdict = message.verdict
  const checking = streaming && message.phase === 'verifying'
  const label = checking
    ? '正在核对'
    : verdict === 'done' || verdict === 'partial' || verdict === 'failed'
      ? labels[verdict]
      : null
  const runs = message.flow ? (message.toolRuns ?? []) : []
  if (
    streaming
      ? !checking
      : !label && !runs.length && !message.citations?.length && !message.inputReplies?.length
  )
    return null
  return (
    <section className="flow-acceptance" data-flow-acceptance="true" aria-label="过程与证据">
      <FlowDisclosure
        label={
          <span role={checking ? 'status' : undefined}>{checking ? label : '过程与证据'}</span>
        }
        live={checking && active}
        memoryKey={`${message.threadId}:${message.diskKey ?? message.id}:${message.execId ?? 'answer'}:acceptance`}
      >
        {label ? <p className="flow-evidence-note">{label}。工具记录不等同于测试结果。</p> : null}
        {runs.length ? (
          <ul className="flow-evidence-list">
            {runs.map((run) => (
              <li
                key={run.id}
                data-evidence-state={run.pending ? 'unknown' : run.ok ? 'success' : 'failed'}
              >
                <button
                  type="button"
                  className="flow-evidence-link"
                  onClick={() => {
                    const node = message.flow?.nodes.find(
                      (item) => item.kind === 'tool' && item.toolId === run.id,
                    )
                    if (node) navigateToFlow(message.id, `flow-node-${message.id}-${node.id}`)
                  }}
                >
                  {toolLabel(run.name)}
                </button>
                <span
                  key={run.pending ? 'pending' : String(run.ok)}
                  className={motion ? 'flow-state-arrival' : undefined}
                >
                  {run.pending ? '结果未确认' : run.ok ? '执行成功' : '执行失败'}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {!streaming ? (
          <>
            <MessageSources message={message} />
            <MessageInputReplies message={message} />
          </>
        ) : null}
      </FlowDisclosure>
    </section>
  )
}
