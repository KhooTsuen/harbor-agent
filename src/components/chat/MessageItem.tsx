import { ConversationFlowView } from './message/ConversationFlowView'
import { useEffect, useRef, useState } from 'react'
import type { Message } from '@/types'
import type { ForkPoint } from '@/lib/branchPath'
import { cn } from '@/lib/utils'
import { useConfigStore } from '@/stores/useConfigStore'
import { CodeBlock } from './CodeBlock'
import { DiffViewer } from './DiffViewer'
import { AssistantActions } from './message/AssistantActions'
import { ReplyNotes } from './message/ReplyNotes'
import { AnswerVersions } from './message/AnswerVersions'
import { ClarifyCard } from './ClarifyCard'
import { MessageRounds } from './message/MessageRounds'
import { hasAnything, roundsOf, roundsOfError } from './message/roundsOf'
import { TerminalOutput } from './TerminalOutput'
import { colorOf } from '@/lib/statusLanguage'
import { SystemMessage } from './SystemMessage'
import { UserMessage } from './message/UserMessage'
import { IngestedNote } from './message/IngestedNote'
import { AnswerSurface } from './message/AnswerSurface'
import { MessageDeliverables } from './message/MessageDeliverables'
import { MessageInputReplies } from './message/MessageInputReplies'
import { CollaborationCard } from './message/CollaborationCard'
import { modelFailureHint } from '@/lib/modelFailureHint'
import { useUIStore } from '@/stores/useUIStore'

export interface MessageItemProps {
  message: Message
  /** 是否显示悬停操作条 */
  showActions?: boolean
  /** 这条消息在路径上的分叉点（有分叉才会传）—— 用户消息/回答旁边显示 L 标 */
  fork?: ForkPoint
  /**
   * 它在整个对话里的下标（不是窗口里的下标）。
   * 只用于「切回对话时原来的那条被删了 → 落到同位置的邻居」，见 lib/scrollAnchor。
   */
  index?: number
}

/** 助手那条的操作条在 `message/AssistantActions`（复制 / 重新生成 / 赞戴 / 翻译）；用户这条是编辑 / 分支 */
export function MessageItem({ message, showActions = true, fork, index }: MessageItemProps) {
  /* 扩展读到的网页 / 操作回执不是用户说的话 */
  const isUser = message.role === 'user' && message.source !== 'extension'
  const isSystem = message.role === 'system'
  const isStreaming = message.status === 'streaming'
  const isError = message.status === 'error'
  const errorText = message.errorText ?? message.content
  const modelIssue = isError ? modelFailureHint(errorText) : undefined
  const openSettings = useUIStore((s) => s.openSettings)

  /*
   * 时间线：思考 → 工具 → 正文 → 思考 → …（顺序就是发生顺序）。
   * 新记录直接用自己的 `rounds`；老记录（那个字段是后加的，磁盘上一条都没有）
   * 合成一轮 —— 两代消息排出来一个样，不会一条新一条老。见 roundsOf.ts。
   *
   * ★ 出错那条走 `roundsOfError`：它的 content 和 errorText 是同一句话，
   *   直接排会在红底下面再说一遍（那个函数里写了为什么）。
   */
  const rounds = isError ? roundsOfError(message) : roundsOf(message)

  /*
   * `assistant.streamOutput`（设置 → 助手里的「流式输出」）：关掉时**正文不逐字蹦**，
   * 等这条写完了再整段显示 —— 过程和工具照旧实时出现。
   * 没拿到配置（浏览器预览）时按默认「开」处理。
   */
  const streamOutput = useConfigStore((s) => s.config?.assistant.streamOutput !== false)

  if (isSystem) {
    return <SystemMessage message={message} />
  }

  return (
    <article
      /* AG-038：给基准测试一个能数的锚点（「渲染出来几条」比「节点总数」更直观） */
      data-message-id={message.id}
      /* 切回对话时锚点那条若被删了，按这个下标就近降级（见 lib/scrollAnchor） */
      data-message-index={index}
      className={cn('group flex w-full flex-col', isUser ? 'items-end' : 'items-start')}
    >
      {isUser ? (
        <UserMessage message={message} fork={fork} />
      ) : message.source === 'extension' ? (
        <IngestedNote content={message.content} timestamp={message.timestamp} />
      ) : (
        <div className="flex w-full flex-col">
          {isError ? (
            <div
              className="flex flex-col items-start gap-1 rounded border px-3 py-2 text-xs leading-relaxed"
              style={{ borderColor: 'rgb(229 83 75 / 0.4)', background: 'rgb(229 83 75 / 0.08)' }}
              role="alert"
            >
              {modelIssue ? (
                <p className="font-medium" style={{ color: colorOf('failed') }}>
                  {modelIssue.title}
                </p>
              ) : null}
              {modelIssue ? <p className="text-fg-secondary">建议：{modelIssue.next}</p> : null}
              <p
                className="[overflow-wrap:anywhere]"
                style={{ color: modelIssue ? undefined : colorOf('failed') }}
              >
                {errorText}
              </p>
              {modelIssue?.settings ? (
                <button type="button" className="underline" onClick={() => openSettings('models')}>
                  {modelIssue.settings}
                </button>
              ) : null}
            </div>
          ) : null}

          {/*
            ★ 第二步（2026-10-04）：出错时**也**把时间线排出来。

            以前这里是 `isError ? 错误块 : 时间线` —— 一出错整条时间线就被吞了：
            那一轮「问过的澄清卡」「调过的工具」「改过的文件」全部看不见，
            用户只能看到一句报错，以为白干了（这是小尾巴 #7 的另一半）。
            报错本身当然要留：红底块样式一个字没改，下面接着排发生过的东西。
          */}
          <AnswerSurface message={message}>
            {/*
                AG-053 批③：这一轮开工前问过什么（只读卡）。
                放最上面 —— 它发生在那轮所有动作**之前**，顺序上就该在最前。
                老记录没这个字段 → 什么都不渲染，和以前一字不差。

                ★ 2026-10-03：**等这一轮写完再显示**（`!isStreaming`）。
                  它记在「这一轮的助手消息」上，而回话是**流式中途**落的 ——
                  以前它立刻出现在正文最上面：用户刚把卡答掉，原地又冒出一张
                  长得挺像的卡，读起来就是「答完卡还在」。
                  （真机复现过：交互卡确实收了、工具那行也不再显示「正在询问」，
                    但只读卡立刻出现；主进程日志 `回话 … ok=true`。）
                  它在语义上本来就是「回看时看这儿」，留到轮末不损失任何东西。
              */}
            <MessageInputReplies message={message} />
            <CollaborationCard message={message} />
            {message.clarify && !isStreaming && !message.inputReplies?.length ? (
              <ClarifyCard
                readOnly
                questions={message.clarify.questions}
                /*
                 * ★ 整个对象递过去，**不要逐字段拼**（批⑤ 踩到的）：
                 *   原来是 `{answers, skipped}` 两行白名单 —— 批⑤ 给
                 *   `StoredClarify` 加了 `cancelled` / `rephrase`，两行都没跟，
                 *   类型也**不会报错**（它们是可选的），于是一个点了「先不做了」
                 *   的卡片在回看时显示成「（当时跳过了）」：用户被安上一句他没做过的事。
                 *   递整个对象之后，以后再加字段也不会再漏。
                 *   （`StoredClarify` 比 `ClarifyReply` 多的字段都是可选的，
                 *     多的那个 `questions` 不是对象字面量，不受多余属性检查管。）
                 */
                answered={message.clarify}
                auto={message.clarify.auto}
              />
            ) : null}
            {message.flow ||
            (isStreaming && !hasAnything(rounds) && !message.content && !message.reasoning) ? (
              <ConversationFlowView
                message={message}
                streaming={isStreaming}
                streamOutput={streamOutput}
              />
            ) : rounds.length > 0 && hasAnything(rounds) ? (
              <MessageRounds
                rounds={rounds}
                toolRuns={message.toolRuns ?? []}
                streaming={isStreaming}
                hideStreamingContent={!streamOutput}
                /* 有澄清卡 → 不跨轮聚合（Phase 3，理由见 groupRounds.ts） */
                clarify={Boolean(message.clarify)}
                /* 折叠区的入口要读 durationMs（用时）/ interrupted / status / phase */
                message={message}
              />
            ) : isStreaming ? (
              /*
                 一轮都还没结束（刚发出、等第一个事件）→ 空时间线也要有入口：
                 入口恒为「实时任务」，展开句才是「正在等待模型回应…」
                 （验收表第一行）。活动行由 MessageRounds 负责 ——
                 时间线本来就归它。
              */
              <MessageRounds
                rounds={rounds}
                toolRuns={message.toolRuns ?? []}
                streaming
                hideStreamingContent={!streamOutput}
                clarify={Boolean(message.clarify)}
                message={message}
              />
            ) : null}

            {/*
                只有流式过程中留下的快照、没写完 —— 说明上次进程被打断了。
                不说的话用户会以为「模型就写了这么多」，而后面其实还有。
              */}
            {/* 「这条没写完」的两种情形（起因不同、处置不同）—— 拆分件见 message/ReplyNotes.tsx */}
            <ReplyNotes interrupted={message.interrupted} truncated={message.truncated} />

            {message.codeBlocks?.map((block) => (
              <CodeBlock key={block.id} block={block} className="mt-3" />
            ))}

            {message.diffs && message.diffs.length > 0 ? (
              <DiffViewer files={message.diffs} className="mt-3" />
            ) : null}

            {message.terminalLines && message.terminalLines.length > 0 ? (
              <TerminalOutput lines={message.terminalLines} className="mt-3" />
            ) : null}

            <MessageDeliverables
              message={message}
              taskId={!isStreaming && message.verdict !== 'chat' ? message.execTaskId : undefined}
            />

            {/*
                这条提问有好几版回答时，回答下面也常显 ‹ n / N ›（切换不重跑）。
                ★ 出错那条不给（保持原样：出错时没有「几版回答」这回事，
                  而操作条上的「复制」在报错文案上只会把错误话复制走）。
              */}
            {!isStreaming && !isError ? <AnswerVersions message={message} fork={fork} /> : null}

            {showActions && !isStreaming && !isError ? (
              <AssistantActions message={message} />
            ) : null}
          </AnswerSurface>
        </div>
      )}
    </article>
  )
}

/* ── 打字机：把文本逐字吐出来（给非流式场景用）───────────── */

export function useTypewriter(text: string, enabled: boolean, charsPerTick = 2): string {
  const [shown, setShown] = useState(enabled ? '' : text)
  const indexRef = useRef(enabled ? 0 : text.length)

  useEffect(() => {
    if (!enabled) {
      setShown(text)
      indexRef.current = text.length
      return
    }
    indexRef.current = 0
    setShown('')
    const timer = window.setInterval(() => {
      indexRef.current = Math.min(indexRef.current + charsPerTick, text.length)
      setShown(text.slice(0, indexRef.current))
      if (indexRef.current >= text.length) window.clearInterval(timer)
    }, 24)
    return () => window.clearInterval(timer)
  }, [text, enabled, charsPerTick])

  return shown
}
