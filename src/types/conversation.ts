import type {
  Artifact,
  Citation,
  CodeBlock,
  DiffFile,
  MessageKind,
  MessageRole,
  MessageStatus,
  AgentPhase,
  ReasoningLevel,
  TerminalLine,
  ThreadMode,
  ThreadStatus,
} from './index'
import type { StoredMessage } from './models-extra'
import type { MessageUsage } from './usage'
import type { ExecVerdict } from './verdict'
import type { StoredClarify } from './clarify'

/* ══════════════════════════════════════════════════════════════
   对话相关的类型：消息 / 线程级设置 / 可恢复状态 / 线程

   从 index.ts 拆出来的 —— 那边加完 Citation、Artifact、ThreadSettings、
   ConversationState 之后过了 300 行。
   ══════════════════════════════════════════════════════════════ */

/**
 * 内核这一轮**实际组装完**的模型输入（`assemble.estimates`，经 `turn_start` 上来）。
 *
 * 与 `contextUsage.breakdownOf` 的区别：那个算「压缩点之后全部消息展开」的**理论量**，
 * 这个是过了 `context-builder` 字符额度裁剪的**实际量**。超预算时差距很大
 * （实测 `sess_mw2ab` 理论 912%、实际 30%），只显示理论量会让用户以为爆了。
 *
 * ⚠️ 字段名与 `context-builder.cjs` 的 `estimates` 逐字一致；全是**估算**（chars/3）。
 */
export interface ContextInputEstimate {
  chars: number
  tokens: number
  systemChars: number
  conversationChars: number
  conversationBudget: number
  selectedMessages: number
  droppedMessages: number
}

export interface Message {
  collaboration?: import('./collaboration').CollaborationRecord
  inputReplies?: import('./inputReply').StoredInputReply[]
  id: string
  /**
   * 这条消息在**磁盘上的 key**（重读时内核给的原样 id）。
   *
   * ★ 内存里的 `id` 每次打开会话都会被重新生成（`storedToUi` 里是 `uid('msg')`）；
   *   写版本记录时必须写回磁盘 key，不然同一个提问会以新 key 再写一条 ——
   *   重读后显示成两个提问副本、回答也对不上（真机验证逮到的）。
   *   本轮新发的消息还没上过盘，没有这个字段，用 `id` 兑底。
   */
  diskKey?: string
  threadId: string
  role: MessageRole
  content: string
  /**
   * 这条不是用户手打的（目前只有 `'extension'`：浏览器扩展读到的网页 / 操作回执）。
   * 界面据此画成一行折叠卡而不是用户气泡 —— 见 `chat/message/IngestedNote.tsx`。
   */
  source?: string
  kind: MessageKind
  status: MessageStatus
  timestamp: number
  codeBlocks?: CodeBlock[]
  diffs?: DiffFile[]
  terminalLines?: TerminalLine[]
  /** 这一轮 Agent 的细分阶段 */
  phase?: AgentPhase
  /** 模型的思考过程（真实后端模式下有值） */
  reasoning?: string
  /**
   * 这条压缩点覆盖到第几条**可用消息**（与内核 `compacts[].upTo` 同一口径）。
   *
   * 为什么带在消息上：上下文用量必须从压缩点**之后**算起（内核
   * `session-read.cjs` 的 `toApiMessages` 就是这么切的）—— 否则压过一次之后
   * 用量还按全部消息算，就永远超过自动线，于是**每一轮都再压一次**（真机反馈 12b）。
   * 重开会话时由 `stores/app/disk.ts` 从会话文件的 `compacts[].upTo` 还原。
   */
  compactUpTo?: number
  /** 这条回复花了多少 token（服务端返回的；`known:false` = 这次没上报，不是 0） */
  usage?: MessageUsage
  /** 生成的图片（data URL 或 http URL），显示在消息里 */
  images?: string[]
  /**
   * 这一轮**实际组装完**的模型输入（P1-B，2026-11-07）。
   *
   * 与 `usage` 不同：`usage` 是供应商返回的**计费** token，这个是内核按字符换算的
   * **估算**（含展开的工具记录）。界面用它显示「理论量 vs 本轮实际裁到多少」——
   * 只显示理论量会让用户以为爆了，实际上内核早裁好了（实测 912% vs 30%）。
   *
   * ⚠️ 不落盘（只在内存里活一轮）：它是「这一轮发生了什么」的快照，重开会话时
   * 重新组装就是了。所以「存了但读回时没带」那类漏字段事故在这里不适用。
   */
  contextInput?: ContextInputEstimate
  /** 这一轮跑过的工具（真实后端模式下有值） */
  toolRuns?: ToolRunRecord[]
  /**
   * 一轮一轮的**时间线**（可选，只有新的记录才有）。
   *
   * 为什么要有：内核每一轮会产出「思考 → 工具 → 正文」，而上面那三个字段
   * 是**拼在一起**的（全部思考一个串、全部工具一个数组、正文一个串）——
   * 界面只能堆成三段（一大块思考 → 一列工具 → 一小段正文），
   * 看不出真实发生的先后。2026-09-30 真机确认：一轮里思考累积到 8.5 万字符，
   * 工具 39 次，而界面把它们分成了三堆。
   *
   * 没这个字段（老记录）→ 渲染层退回三段式，行为不变。
   */
  rounds?: MessageRound[]
  /**
   * 这条回复没写完（上次运行被打断，文件里只留下流式过程中的快照）。
   * 由读会话那一侧标上，界面据此说一句 —— 不说的话用户会以为模型只写了这么多。
   */
  interrupted?: boolean
  /**
   * 这条回复**没写完**，而且是上游明确说的（2026-11-08）。
   *
   * 与 `interrupted` 不是一回事，别合并：
   *   · `interrupted` = 磁盘上只留了流式快照（上次运行崩了/被强杀）—— **事后推断**的
   *   · `truncated`   = 模型自己报了 `length`，或流没给 finish_reason 就断了 —— **上游说的**
   *
   * 取值：`'length'`（撞输出上限）/ `'stream_cut'`（断流）。空/无 = 完整。
   * 续写救回来了就不写这个字段。
   */
  truncated?: 'length' | 'stream_cut' | ''
  /** 验收结论（与正文两件事；口径见 `types/verdict.ts`）。老记录没有 → 不显示 */
  verdict?: ExecVerdict
  /** 这次执行的身份（= 发送时的 requestId）。**必须跟着读回**，否则界面仍分不出是哪一次跑的 */
  execId?: string
  /** 这次执行归属的任务（继续原任务时的原 taskId）。没有就是没绑定，不猜 */
  execTaskId?: string
  /** 轨迹格式：`'ordered-v1'` = rounds 是执行时攒的（可直接回放）；没有 = 老记录 */
  flow?: import('../lib/conversationFlow').ConversationFlow
  trace?: 'ordered-v1'
  /**
   * 这一轮实际花了多少毫秒（2026-10-21）。
   *
   * 计时口径（用户拍板「明确计时起止点」）：起点 = `timestamp`（按下发送那一刻）；
   * 终点 = 收到 `done` / `aborted` / `error` 并收尾那一刻；中间**不扣除**等待授权 /
   * 澄清的时长（那是用户真实等待的时间）。暂停也照实算到收尾、不跨重启续算 ——
   * 重启后这一轮没有终点，落盘时不写，界面显示「查看过程」不显示秒数。
   *
   * ★ 未知就是未知：老记录没有这个字段 → **只显示「N 步」不显示秒数**，绝不拿
   *   token 数、工具耗时之和反推一个秒数冒充（那样偏小且会被当真）。
   */
  durationMs?: number
  /** 可追溯的搜索/文件来源 */
  citations?: Citation[]
  /**
   * 这一轮开工前问过什么（AG-053 批③）。
   * 只读卡渲染靠它；老记录没这个字段 → 什么都不显示（照旧）。
   */
  clarify?: StoredClarify
  /** 从回答中分离出的成果 */
  artifacts?: Artifact[]
  /** 出错时的原因，用于「重试」 */
  errorText?: string
  /** 用户是否手动改过这条消息 */
  edited?: boolean
  /**
   * 这条用户消息改过几版（都是**同一条消息**的不同版本，不是多条消息）。
   *
   * 为什么要有：以前编辑一次就多出一条一模一样的提问，会话里看着像发了两遍。
   * 现在是 `‹ 2 / 2 ›` 切换；切到哪一版就按那一版重新回答
   * （否则回答还是按旧版本写的，就是答非所问）。
   */
  versions?: string[]
  /** 当前显示的是第几版（0 开始） */
  versionIndex?: number
  /** 这条回答答的是哪条提问（提问消息 id）；老记录可能没有（读侧会补上来） */
  answersKey?: string
  /** 答的是第几版提问 */
  answersVersion?: number
  /**
   * 同一次提问的**全部**回答（含其它版本、含重新生成过的）。
   *
   * 读会话时由内核按 (answersKey, answersVersion) 分组塞进来；本轮刚生成的回答
   * 由 turns 那边把「被它取代的那条」也带进来（不然要等重开会话才切得回去）。
   * 界面上是回答下面的 ‹ n / N ›：切换**不重跑**，直接换一条。
   */
  answerRecords?: StoredMessage[]
  /** 当前显示的是该版本回答里的第几条（0 开始） */
  answerIndex?: number
  /**
   * 用户消息上：每个提问版本分别选了第几条回答（`{"0": 1}`）。
   *
   * 切回答不重跑，但选择要落盘 —— 不然重开会话又跳回最新那条。
   * 界面上切的时候由 messageVersions.ts 写回提问记录。
   */
  answerIndexByVersion?: Record<string, number>
  /** 是否为「重新生成」产物 */
  regenerated?: boolean
  /**
   * 这条回答是从哪条重新生成来的（被替代那条回答的**磁盘 key**）。
   *
   * ★ 重新生成不新增提问：新回答与旧的是**同一次提问的两个回答**（界面用 ‹ n / N › 切，
   *   数据落在 answerRecords / answersVersion）。这个字段只记「重来的源头」——
   *   任务台账对账、界面「对比两次生成」都靠它找到旧的那条。
   */
  regeneratedFrom?: string
  /** 父消息 id（重新生成时指向原消息） */
  parentId?: string
}

import type { MessageRound, ToolRunRecord } from './rounds'
export type { MessageRound, ToolRunRecord, SubagentStep, SubagentTrace } from './rounds'
/* 失败事实（蓝图阶段 A）：形状镜像 `electron/core/tool-failure.cjs` */
export type { ToolFailure, FailureReason } from './rounds'

export interface ThreadSettings {
  responseDepth?: 'concise' | 'standard' | 'detailed' | 'deep'
  allowNetwork?: boolean
  allowTools?: boolean
  allowWrite?: boolean
  useMemory?: boolean
  /** 思考强度（DeepSeek reasoning_effort）：low / high / max */
  reasoning?: ReasoningLevel
  /**
   * 本次会话指定的技能（技能 id，空 = 没指定）。
   *
   * ★ 钉住之后会多两件事：① 技能正文会进系统提示；
   *   ② 它的 `network` 声明**变成强制**（内核发起网络动作前会比对）。
   *   `file` / `shell` 两档仍然只是声明。见 `electron/core/skill-pin.cjs`。
   */
  pinnedSkill?: string
  /**
   * 这条对话自己的温度（②-2）。空 = 用全局的 `assistant.temperature`。
   *
   * ★ 只覆盖**温度**，不覆盖轮数 / 工具次数 / 输出上限：那些不在对话级，
   *   而且内核**不再按任务类型预填**（以前 `budgetFor` 会给每个任务塞 60/120，
   *   2026-09-29 下线；现在任务预算默认全不限，只在任务卡片上由用户自己填）。
   *   0 是合法温度，别用 `||` 兜底（会把 0 换掉）。
   */
  temperature?: number
}

export interface ConversationState {
  topic: string
  goal: string
  currentFocus: string
  entities: string[]
  decisions: string[]
  constraints: string[]
  openQuestions: string[]
  nextStep: string
  lastUpdated: string
  version: number
}

export interface Thread {
  /** 对话工作目录；空值使用默认目录。 */
  workdir?: string
  /**
   * 标题是不是系统自动起的。
   * true 时允许模型生成的标题把它换掉；用户手动改过就是 false，不再动。
   */
  titleAuto?: boolean
  id: string
  projectId: string
  title: string
  messages: Message[]
  status: ThreadStatus
  /**
   * AG-001：Agent 生命周期阶段。**由主进程的状态机驱动**（收到 phase 事件才变），
   * 渲染层不自己推断。status 是旧的简化状态，只剩预览模式（mockTurn）在用。
   */
  phase?: AgentPhase
  /* AG-005：走过的相位（相邻去重，事件驱动）—— 进度时间线的「阶段行」靠它 */
  phaseHistory?: AgentPhase[]
  mode: ThreadMode
  model: string
  modelProviderId?: string
  reasoning: ReasoningLevel
  /** 可选的 A/B 后端选择；旧对话缺省为单模型。 */
  collab?: {
    planner?: { kind: 'codex-cli' | 'openai'; model?: string; providerId?: string }
    executor?: { kind: 'codex-cli' | 'openai'; model?: string; providerId?: string }
  }
  /** 是否固定到侧栏顶部 */
  pinned: boolean
  /** 归档后从侧栏默认视图隐藏，可在「已归档」里找回 */
  archived: boolean
  /** 标签，如 bug / feature / refactor */
  tags: string[]
  /** 上次导出 Markdown 的时间戳（0 = 没导出过） */
  exportedAt: number
  createdAt: number
  updatedAt: number
  /** 独立于消息的长期对话状态 */
  conversationState?: ConversationState
  /** 临时对话：不写长期记忆 */
  temporary?: boolean
  settings?: ThreadSettings
}
