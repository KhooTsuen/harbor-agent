import type { ChatEvent, WorkbenchBridge } from '@/types/backend'
import type { TaskEndPayload } from '@/types/notify'
import type { DownloadEvent, DownloadsBridge } from '@/lib/downloadsApi'

/* 订阅类桥接：和 backend.ts 分开，因为那边已经接近 300 行上限。
   这里只放「主进程 → 渲染层的推送事件」订阅。 */

const bridge: WorkbenchBridge | undefined =
  typeof window !== 'undefined' ? window.workbench : undefined

/** 订阅对话流式事件（content / reasoning / tool_calls / done 等） */
export function subscribeChatEvents(callback: (event: ChatEvent) => void): () => void {
  if (!bridge) return () => {}
  return bridge.onEvent(callback)
}

/** 插件热插拔事件（新增/删除插件时） */
export function subscribePluginChanges(
  callback: (change: { added: string[]; removed: string[]; count: number }) => void,
): () => void {
  if (!bridge) return () => {}
  return bridge.onPluginsChanged(callback)
}

/**
 * 生图完成 / 失败。
 *
 * 生图是异步的：工具提交完就返回了（上游要排队几分钟），
 * 真正出图时那一轮对话早就结束了 —— 所以靠主进程推回来。
 */
export function subscribeImageDone(
  callback: (payload: {
    taskId: string
    sessionId?: string
    file?: string
    url?: string
    model?: string
    content?: string
    error?: string
    /** 进度事件会带这个：submitted / processing / done / failed */
    status?: string
    elapsedMs?: number
  }) => void,
): () => void {
  if (!bridge?.onImageDone) return () => {}
  return bridge.onImageDone(callback)
}

/**
 * AG-029：一轮跑完了（主进程推）。
 *
 * 内容由主进程算好 —— 因为「要不要弹系统通知」由它判断（窗口藏到托盘时
 * 渲染层会被节流，判不准）。这里只拿到同一份文案。
 */
export function subscribeTaskEnd(callback: (payload: TaskEndPayload) => void): () => void {
  if (!bridge?.onTaskEnd) return () => {}
  return bridge.onTaskEnd(callback)
}

/**
 * AG-029 / P1-3：用户点了系统通知（主进程已把窗口叫回来）。
 *
 * `kind` 区分几类通知（主进程发的，见 `handlers/notify.cjs`）：
 *   · 空 / 没有 = 任务结束 → 跳到那条任务的结果（默认，老行为不变）
 *   · `confirm` = 「需要你确认」→ 跳回那条对话 + 把卡片亮一下
 *   · `browse` = 「Agent 在动网页」→ 跳回那条对话 + 右栏落到浏览器标签
 *     （收尾第一步：窗口不在前台时，Agent 在读/点/打字原来一点声响都没有）
 */
export function subscribeNotificationClick(
  callback: (payload: { id: string; kind?: string; taskId?: string }) => void,
): () => void {
  if (!bridge?.onNotificationClick) return () => {}
  return bridge.onNotificationClick(callback)
}

/**
 * 下载进度 / 状态跃迁（`downloads:event`，见 `handlers/downloads.cjs`）。
 *
 * 和聊天事件分开：下载是后台跑的，跟当前这条对话没关系，混进 `chat:event`
 * 会让「进度」和「正文」两套形状互相干扰。桥类型从 `downloadsApi` 借
 * （`types/backend.ts` 已超 200 行，不往里塞）。
 */
export function subscribeDownloadsEvent(callback: (payload: DownloadEvent) => void): () => void {
  const downloadBridge =
    typeof window !== 'undefined'
      ? (window.workbench as unknown as DownloadsBridge | undefined)
      : undefined
  if (typeof downloadBridge?.onDownloadsEvent !== 'function') return () => {}
  return downloadBridge.onDownloadsEvent(callback)
}
