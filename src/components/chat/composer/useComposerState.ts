import { useState } from 'react'
import { MAX_INPUT_LENGTH } from '@/constants'
import { useAppStore } from '@/stores/useAppStore'
import { useThreadStore } from '@/stores/useThreadStore'
import { useSettingsStore } from '@/stores/useSettingsStore'
import { useConfigStore } from '@/stores/useConfigStore'
import { useCompletions } from './useCompletions'
import { useComposerAttachments } from '@/hooks/useComposerAttachments'
import { useAgentActive } from '@/hooks/useAgentActive'
import {
  attachmentFailureFor,
  pendingReadsFor,
  useAttachmentActivity,
} from '@/stores/attachmentActivity'
import { connectionIssue } from './connectionIssue'
import { sendBlockOf } from './sendBlock'
import { usableFiles } from '@/stores/thread/attachments'
import { isElectron } from '@/lib/backend'

export function submitCurrentDraft(): void {
  const app = useAppStore.getState()
  const draft = useThreadStore.getState()
  const config = useConfigStore.getState().config
  const thread = app.threads.find((item) => item.id === app.activeThreadId)
  const blocked = sendBlockOf({
    pendingReads: pendingReadsFor(useAttachmentActivity.getState().reads, app.activeThreadId),
    hasContent: Boolean(
      draft.input.trim() || draft.inputImages.length || usableFiles(draft.inputFiles).length,
    ),
    attachmentFailure: null,
    providerReason: isElectron
      ? connectionIssue(
          config,
          thread?.model || config?.assistant.model || '',
          thread?.collab ?? null,
          thread?.modelProviderId,
        )
      : null,
  })
  if (!blocked) draft.sendMessage()
}

/* ══════════════════════════════════════════════════════════════
   Composer 的状态与逻辑（从 Composer.tsx 拆出来的）

   原来这一大段和 JSX 挤在同一个组件里，文件贴到 300 行红线。
   抽成 hook 的**理由**：这一段的产物是「一堆值和几个动作」，
   和它画成什么样没关系 —— 放在一起时，改一处 UI 要在一堆订阅里翻找。
   JSX 那边只做一次 useComposerState() 解构。
   ══════════════════════════════════════════════════════════════ */

export function useComposerState() {
  const input = useThreadStore((s) => s.input)
  const setInput = useThreadStore((s) => s.setInput)
  const stopGeneration = useThreadStore((s) => s.stopGeneration)
  const sendImmediately = useThreadStore((s) => s.sendImmediately)
  const pauseGeneration = useThreadStore((s) => s.pauseGeneration)
  const activeThreadId = useAppStore((s) => s.activeThreadId)
  const pendingReads = useAttachmentActivity((s) => pendingReadsFor(s.reads, activeThreadId))
  const attachmentFailure = useAttachmentActivity((s) =>
    attachmentFailureFor(s.failures, activeThreadId),
  )
  /* AG-025：当前对话排队的消息（跑着时用户又发的）。必须在 activeThreadId 之后声明 */
  const queuedList = useThreadStore((s) =>
    activeThreadId ? s.queuedMessages[activeThreadId] : undefined,
  )
  const removeQueuedMessage = useThreadStore((s) => s.removeQueuedMessage)
  const thread = useAppStore((s) => s.threads.find((t) => t.id === s.activeThreadId))

  const sending = useAgentActive(thread?.id)
  const project = useAppStore((s) => s.projects.find((p) => p.id === s.activeProjectId))
  /* 这条对话所属的文件夹（不是「当前选中的」—— 那是两回事） */
  const threadFolder = useAppStore((s) => s.projects.find((p) => p.id === thread?.projectId))
  /* 全局默认工作目录：这条对话没挂文件夹时用它 */
  const configWorkdir = useAppStore((s) => s.workdir)
  /* 底部那行显示什么目录：自己的 → 所属文件夹的 → 默认的 */
  const contextPath =
    thread?.workdir ||
    threadFolder?.path ||
    `${configWorkdir || project?.path || '默认工作目录'}（默认）`
  const setThreadMode = useAppStore((s) => s.setThreadMode)
  const setThreadModel = useAppStore((s) => s.setThreadModel)
  const setThreadReasoning = useAppStore((s) => s.setThreadReasoning)
  const setThreadCollab = useAppStore((s) => s.setThreadCollab)
  const updateThreadSettings = useAppStore((s) => s.updateThreadSettings)

  const sendOnEnter = useSettingsStore((s) => s.settings.sendOnEnter)
  /*
   * 输入框高度：拖动期间只走**本地** state —— 每动一像素就写全局设置的话，
   * 所有订阅 settings 的组件（含消息列表）都得跟着重渲。松手才落设置。
   */
  const savedComposerHeight = useSettingsStore((s) => s.settings.composerHeight)
  const updateSettings = useSettingsStore((s) => s.updateSettings)
  const [draggingHeight, setDraggingHeight] = useState<number | null>(null)
  const composerHeight = draggingHeight ?? savedComposerHeight
  const config = useConfigStore((s) => s.config)
  const configuredModel = config?.assistant.model

  /* 补全（打 / 出命令、打 @ 出文件）—— 逻辑在 composer/useCompletions.ts */
  const completions = useCompletions(input, setInput, project?.path)

  const { attachFromClipboard, pickImage, attachFiles, insertImageMessage } =
    useComposerAttachments()

  /* 当前会话的模式 / 模型 / 推理档位，缺省时回退到全局配置 */
  const mode = thread?.mode ?? 'pair'
  const model = thread?.model || configuredModel || ''
  const reasoning = thread?.reasoning ?? 'high'
  /* 多模型协作：这条对话选没选 A/B（没有 = 单模型） */
  const collab = thread?.collab ?? null
  const providerReason = isElectron
    ? connectionIssue(config, model, collab, thread?.modelProviderId)
    : null

  const trimmed = input.trim()
  const atLimit = input.length >= MAX_INPUT_LENGTH /* 只作提示，不拦发送：见 constants */
  /* 光贴一张图不写字也该能发 —— 截图提问是很常见的用法 */
  const hasImages = useThreadStore((s) => s.inputImages.length > 0)
  const inputFiles = useThreadStore((s) => s.inputFiles)
  /*
   * 「有附件」要按**能进消息的**那几只算（P1 #29）。
   * 读失败的附件不会拼进正文，把它们算成"有内容"会发出一条空壳消息。
   */
  const usableFileCount = usableFiles(inputFiles).length
  const hasFiles = usableFileCount > 0
  /*
   * 「写了东西」和「能发」是两回事：跑着的时候写了东西也发不出去（下面按钮会变成停止）。
   * 拆开是因为要拿 hasContent 给停止按钮做提示 —— AG-009 留下的「用户以为按钮坏了」。
   */
  const hasContent = trimmed.length > 0 || hasImages || hasFiles
  /* AG-025：sending 时也能发 —— 只是排队（拦不拦由 sendMessage 按 sendingThreads 判断） */
  /*
   * 只剩读失败的附件时，失败原因从附件本身取 —— 不能指望 store 里那条
   * `attachmentFailure` 一定在（部分成功时不会写它）。
   */
  const failedFile = inputFiles.find((file) => !file.ok)
  const sendBlock = sendBlockOf({
    pendingReads,
    hasContent,
    attachmentFailure:
      attachmentFailure ?? (failedFile ? (failedFile.error ?? failedFile.name) : null),
    providerReason,
  })
  /* 给按钮的 tooltip 用：发送可用时说「发送」，否则说清楚为什么 */
  const sendUnavailableReason = sendBlock?.text ?? null
  const canSend = sendBlock === null

  /* 补全菜单开不开 / 有哪些候选项，都由 useCompletions 管 */

  const submit = submitCurrentDraft

  return {
    input,
    setInput,
    stopGeneration,
    sendImmediately,
    sendBlock,
    sendUnavailableReason,
    pauseGeneration,
    activeThreadId,
    queuedList,
    removeQueuedMessage,
    thread,
    sending,
    contextPath,
    sendOnEnter,
    composerHeight,
    setDraggingHeight,
    updateSettings,
    completions,
    attachFromClipboard,
    pickImage,
    attachFiles,
    insertImageMessage,
    mode,
    setThreadMode,
    model,
    setThreadModel,
    reasoning,
    setThreadReasoning,
    collab,
    setThreadCollab,
    atLimit,
    hasContent,
    canSend,
    submit,
    updateThreadSettings,
  }
}
