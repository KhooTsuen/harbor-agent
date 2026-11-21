import type { AgentPhase, Message, Project, Thread, ThreadMode, ThreadStatus } from '@/types'
import type { StoredMessage } from '@/types/backend'

/* ══════════════════════════════════════════════════════════════
   useAppStore 的状态与动作签名

   抽出来有两个好处：
     · useAppStore.ts 保持在 300 行以内（规范要求）
     · 磁盘层的辅助函数可以引用同一个接口，不用把 store 整个拖进来
   ══════════════════════════════════════════════════════════════ */

export interface AppState {
  projects: Project[]
  threads: Thread[]
  activeProjectId: string
  activeThreadId: string

  /* 项目 */
  createProject: (name: string, path: string) => string
  deleteProject: (id: string) => void
  renameProject: (id: string, name: string) => void
  updateProjectMeta: (
    id: string,
    patch: { description?: string; icon?: string; color?: string },
  ) => void
  togglePinProject: (id: string) => void
  toggleArchiveProject: (id: string) => void

  /* 线程 */
  /**
   * 新建对话。
   * @param projectId 放进哪个文件夹；不传 = 用当前选中的；传 '' = 明确建「单独对话」
   * @param workdir   直接指定工作目录（用于挂到一个**还没出现在侧栏里**的新目录）
   */
  createThread: (projectId?: string, workdir?: string) => string
  /** 把某条对话挂到另一个目录（'' = 摘掉文件夹，变成单独对话） */
  setThreadWorkdir: (threadId: string, workdir: string) => Promise<void>
  /**
   * 删掉一个「对话文件夹」= 里面的对话（含已归档）+ 文件夹本身。
   * 磁盘上的目录一个字节都不动。返回删掉的对话条数。
   */
  deleteFolder: (projectId: string) => Promise<number>
  replaceThreadId: (pendingId: string, realId: string) => void
  /** 删对话（连同它的任务历史）。返回清掉的任务条数 */
  deleteThread: (id: string) => Promise<number>
  renameThread: (id: string, title: string) => void
  /** 系统自动起的标题（保持 titleAuto = true，允许之后被更好的覆盖） */
  autoTitle: (id: string, title: string) => void
  setActiveThread: (id: string) => void
  setActiveProject: (id: string) => void
  togglePinThread: (id: string) => void
  toggleArchiveThread: (id: string) => void
  addThreadTag: (id: string, tag: string) => void
  removeThreadTag: (id: string, tag: string) => void
  markThreadExported: (id: string) => void

  /* 线程属性 */
  setThreadStatus: (id: string, status: ThreadStatus) => void
  /* AG-001：阶段由主进程状态机推过来，前端只负责记下 */
  setThreadPhase: (id: string, phase: AgentPhase) => void
  setThreadMode: (id: string, mode: ThreadMode) => void
  setThreadModel: (id: string, model: string, modelProviderId?: string) => void
  setThreadReasoning: (id: string, reasoning: Thread['reasoning']) => void
  /** 多模型协作的 A/B 选择（null/undefined = 切回单模型） */
  setThreadCollab: (id: string, collab: Thread['collab'] | null) => void
  branchThread: (threadId: string, messageId?: string) => string
  editUserMessage: (threadId: string, messageId: string, content: string) => void
  updateThreadSettings: (threadId: string, patch: NonNullable<Thread['settings']>) => void
  updateConversationState: (
    threadId: string,
    patch: Partial<NonNullable<Thread['conversationState']>>,
  ) => void

  /* 消息 */
  addMessage: (threadId: string, message: Message) => void
  updateMessage: (threadId: string, messageId: string, patch: Partial<Message>) => void
  removeMessage: (threadId: string, messageId: string) => void
  /** 把这条**之后**的消息都删掉（不含这条）—— 「编辑并重新回答」先丢掉对不上的旧回答 */
  removeMessagesAfter: (threadId: string, messageId: string) => void
  clearMessages: (threadId: string) => void

  /** 导入：合并线程与项目，磁盘模式下会写进 sessions/ */
  applyImport: (incoming: {
    threads: Thread[]
    projects: Project[]
  }) => Promise<{ threads: number; projects: number }>

  /* 维护 */
  resetAll: () => void

  /* 真实工作目录（Electron 下由主进程提供，浏览器里是空串） */
  workdir: string
  setWorkdir: (dir: string) => void

  /**
   * 正在从磁盘读某个会话的消息（= openFromDisk 的 await 期间）。
   * 界面据此判断「空数组」到底是「刚建的空对话」还是「正在读」——
   * 后者不能去渲染开屏（开屏要跑一串 IPC 扫描，几十毫秒后又整个丢掉）。
   */
  loadingThreadId: string | null

  /* ── 磁盘模式（Electron）─────────────────────────────────
   * 浏览器里这些全是空操作，数据和以前一样走内存 + localStorage。
   */
  /** 从 data/sessions/*.jsonl 读会话列表 */
  loadFromDisk: () => Promise<void>
  /** 读某个会话的完整消息（侧栏点开时调） */
  openFromDisk: (id: string) => Promise<void>
  /**
   * 把某条会话的消息读进内存，但**不切换**当前打开的那条（Phase 3c）。
   *
   * 为什么需要它：侧边栏可以「独立看一条会话」（用户 2026-10-16 拍板），
   * 发消息时渲染层要往**那条**跑一轮 —— 而 `sendMessage` 组 history 读的是
   * 内存里的 `messages`。会话没读过 = 空数组 = 上下文全丢（模型只看到刚那句）。
   * 所以发之前先把消息装进来。
   *
   * 与 `openFromDisk` 的差别只有两点：**不** `set({ activeThreadId })`、
   * **不**挂 `loadingThreadId`（界面没在看它，挂上反而让当前那条变骨架屏）。
   * 覆盖守卫与它一致（读盘期间没人动过 messages 才允许覆盖）。
   */
  hydrateThread: (id: string) => Promise<void>
  /** 把一条消息写进 jsonl */
  persistMessage: (id: string, message: StoredMessage) => void
  /** 同步标题到 jsonl 的 meta 行 */
  persistMeta: (
    id: string,
    patch: {
      title?: string
      mode?: string
      model?: string
      threadSettings?: Record<string, unknown>
    },
  ) => void
}

/** 改完线程顺手更新 updatedAt —— 列表按它排序，不更新会一直沉在下面 */
export function touch(thread: Thread): Thread {
  return { ...thread, updatedAt: Date.now() }
}
