import type {
  AuditConfig,
  ContextConfig,
  FallbackConfig,
  MemoryConfig,
  RouterConfig,
  ShellPolicy,
} from './safety'
import type { SearchConfig } from './models-extra'
import type { McpServerConfig } from './mcp'
/* 单价（A-展示）的类型单独一个文件 —— 那边 300 行打不住；这里转出去，老引用路径不变 */
import type { PricingConfig } from './pricing'
/* 模型能力（**声明，非探测**）：下面两个字段用它；再导出一次，调用方不用改 */
import type { ModelCapabilities, ProviderCapabilityMatrix } from './model-caps'
/* 搜索 / MCP 的类型在 models-extra.ts（这里再导出一次，调用方不用改） */
export type { SearchConfig, ConversationSearchHit } from './models-extra'
/* MCP 类型搬去了 ./mcp，这里再导出一次，调用方不用改 */
export type { McpPreset, McpServerConfig, McpServerStatus } from './mcp'
export type {
  CapabilityDim,
  ModelCapabilities,
  ModelCapabilityInfo,
  ProviderCapabilityMatrix,
} from './model-caps'

import type { SceneMap } from './scenes'
/* ChatEvent 那两样（DiffFile / UsageBucket）跟着它搬去了 ./chat-events */

export * from './scenes'
/* ══════════════════════════════════════════════════════════════
   数据模型

   配置、会话、事件、统计、备份……所有跨进程传的形状都在这里。
   拆出这个文件是为了让 backend.ts 只管「桥上有哪些方法」。
   ══════════════════════════════════════════════════════════════ */

export type {
  UsageBucket,
  StatsSummary,
  BalanceInfo,
  BalanceResult,
  LimitsGateState,
  BackupInfo,
  SkillInfo,
  SessionSummary,
  StoredMessage,
  SessionDetail,
  FsNode,
  FsTreeResult,
  FsReadResult,
  ShellData,
  ShellRunResult,
} from './models-extra'

export interface ProviderConfig {
  id: string
  name: string
  baseUrl: string
  /** 从主进程读回来时是掩码 '••••••••'；它只在写的时候有意义 */
  apiKey: string
  chatPath: string
  models: string[]
  enabled: boolean
  hasKey: boolean
  /** 密钥在凭证库里的引用名 */
  credentialRef?: string
  /** 直接 merge 进请求体的字段（优先级最高）—— 给中转站留的兜底，省得等我们改代码 */
  extraBody?: Record<string, unknown>
  /** 明确不要发的字段名（比如某些站点不认 temperature） */
  omitParams?: string[]
  /** 是否要上游在流式响应里回 usage（不认 stream_options 的站点要关掉） */
  streamUsage?: boolean
  /** DeepSeek strict 模式（Beta）：给每个 function 加 strict:true；仅 /beta 端点有效 */
  strictTools?: boolean
  /** 用户手填的能力覆盖，按模型名分组（优先于内置预设）。维度见 @/types/model-caps */
  modelCapabilities?: Record<string, Partial<ModelCapabilities>>
  /** 后端种类（决定「怎么调这个模型」）：`'openai'`（缺省）走 HTTP/SSE（`core/llm.cjs`）；
   * `'codex-cli'` 走本机 Codex CLI 子进程（`core/codex-cli.cjs`，实验性）。
   * ★ 传输方式与**模型能力**是两件事，能力看 `config.capabilities`（按 kind 声明）。 */
  kind?: 'openai' | 'codex-cli'
  /* ── 以下三个字段只对 codex-cli 后端有意义（kind 不是它时留空即可，行为不变）── */
  /** 启动器路径；留空 = 按 PATH 自动找（**不硬编码**任何本机路径） */
  codexPath?: string
  /** 走不走代理。留空 = 不设代理环境变量。chatgpt.com 在某些网络直连不通，而代理常是
   * 用户级环境变量（桌面图标启动的进程不一定继承到，症状是「模型没有输出」）。 */
  proxy?: string
  /** 数据目录（CODEX_HOME）。留空 = 用 CLI 默认（~/.codex）。★ Harbor 只把它当环境变量
   * 传下去：**不建目录、不读、不写、不复制、不删除**（它含登录凭据）；改后要**重新登录**。 */
  codexHome?: string
}

import type { CredentialsStatus } from './backend'

export interface AppConfig {
  version: number
  collab?: import('./collab').CollabSettings
  /** 只有内存里有：配置文件读不出来时的错误原因 —— 界面据此提示「配置损坏，已重置」 */
  _loadWarning?: string
  general: {
    theme: 'default' | 'chatgpt' | 'spec' | 'light' | 'night' | 'system'
    glassmorphism: boolean
    animations: boolean
    fontScale: number
    sendOnEnter: boolean
    workdir: string
    onboarded: boolean
    onboardingDismissed: boolean
    autoTitle: boolean
    /** 点关闭时藏到托盘（桌面版） */
    minimizeToTray: boolean
    /**
     * 浏览器标签页里外链的放行策略（内核 `navigation-policy.cjs` 在消费）。
     * ⚠️ 2026-09-30 补：内核侧一直有这个字段，**渲染层类型里却漏了** ——
     * 所以「有配置、没界面」里也有它一份。
     */
    browserNavigation: 'ask' | 'allow' | 'block'
  }
  providers: ProviderConfig[]
  /** 各场景用哪个模型（留空则回退到 assistant.model） */
  scenes: SceneMap
  /** 生图相关：保存目录等 */
  image: { dir: string }
  /** 下载：网页里点下载时文件存哪（空 = 当前会话工作目录） */
  downloads: { browserDir: string }
  assistant: {
    name: string
    systemPrompt: string
    model: string
    temperature: number
    topP: number
    /**
     * 单次回复的输出上限。**0 = 不限**（默认）。
     * 不限时按模型自己声明的最大输出发（未知就不带这个参数）——见 `core/llm-body.cjs`。
     */
    maxTokens: number
    historyLimit: number
    responseDepth: 'concise' | 'standard' | 'detailed' | 'deep'
    streamOutput: boolean
    /**
     * 三个 2026-09-30 才真正接上的开关（以前：有配置、没界面、也没行为）。
     * 落点：`planFirst` → 提示词层；`verifyAfterEdit` → 收尾门禁；
     * `streamOutput` → 渲染层（正文是否逐字显示）。
     */
    planFirst: boolean
    verifyAfterEdit: boolean
    /**
     * CE-008 严格模式（默认关）：每步强制验证 —— 有未验证的写操作时
     * 内核按 `task.steps` 的结构化事实硬顶回来（`core/task-strict.cjs`）。
     */
    strictMode: boolean
    /**
     * 开工前要不要先问清楚（AG-053，批④ 接上界面）。
     * ⚠️ 和内核那侧**同名同义**：`core/clarify-config.cjs` 是这四个值的唯一真相源
     * （默认值 + 夹取规则），这里只声明形状。
     */
    clarifyFirst: boolean
    /** 多久没键鼠活动算「人不在」（秒）——离场检测的阈值 */
    clarifyIdleSeconds: number
    /** 离场后等多久自动按默认选项继续（毫秒） */
    clarifyTimeoutMs: number
    /** 同一任务累计离场等待的上限（毫秒），超了本任务不再弹卡 */
    clarifyMaxWaitMs: number
    /**
     * A2：重操作动手前先问规模。
     * ⚠️ 和内核那侧**同名同义**：`core/scale-config.cjs` 是这四个值的唯一真相源；
     *   `scaleFirst: false` **只关规模这一层**，危险度（`risk.cjs`）照旧。
     */
    scaleFirst: boolean
    /** 预估耗时 ≥ 它 → 硬拦（先问规模再说） */
    scaleHardSeconds: number
    /** 预估耗时 ≥ 它 → 记一条 note（不拦） */
    scaleWarnSeconds: number
    /** 能算出文件数时 ≥ 它就硬拦（现在算不出来，界面上故意不暴露） */
    scaleMaxFiles: number
  }
  tools: {
    permission: 'full' | 'ask' | 'readonly'
    shellTimeout: number
    /** 文件访问范围：默认只给工作目录 */
    fileScope: 'workspace' | 'granted' | 'full'
    /** 各风险等级怎么处置 */
    shellPolicy: ShellPolicy
    /** 单次工具输出上限（字节） */
    outputLimit: number
  }
  search: SearchConfig
  mcp: { servers: McpServerConfig[] }
  /** 结构化记忆的写入与检索策略 */
  memory: MemoryConfig
  /** 上下文预算与压缩阈值 */
  context: ContextConfig
  /** 模型路由：不同活派不同模型 */
  router: RouterConfig
  /** 失败重试与降级 */
  fallback: FallbackConfig
  /** 工具调用审计 */
  audit: AuditConfig
  /** 用量闸：按 token 数设日/月上限（0 = 不限）。详见 electron/core/limits.cjs */
  limits: {
    enabled: boolean
    dailyTokens: number
    monthlyTokens: number
    onExceed: 'block' | 'warn'
  }
  /**
   * 单价（A-展示）：**只用于估算花费**，不参与任何拦截（用量闸按 token 数算）。
   * 内置 DeepSeek 官方价，用户可在 config.json 里覆盖；归一化会深合并（省略的键回落默认）。
   * 真相源：`electron/core/pricing-defaults.cjs`（默认值）+ `config-normalize-parts.cjs`（归一化）。
   */
  pricing: PricingConfig
  updatedAt: number
  /** 凭证库状态（主进程附带的，只读） */
  credentials?: CredentialsStatus
  /** 模型能力矩阵（主进程附带的，只读）。是**声明**不是探测，详见 @/types/model-caps */
  capabilities?: ProviderCapabilityMatrix
  brand?: { id: string; name: string; assistant: string; namespace: string; envFlag: string }
}

/** 主进程 cfg 里有的字段，映射到界面设置里对应的键 */
export type ConfigBackedSettings = Pick<
  AppConfig['general'],
  'theme' | 'glassmorphism' | 'animations' | 'fontScale' | 'sendOnEnter'
>

/** 路径审计：数据目录是否都在 C 盘之外（自检用）。别和「工具调用审计」混了 */
export interface PathAuditEntry {
  label: string
  dir: string
  ok: boolean
}

export interface SelfTestReport {
  ok: boolean
  version: string
  electron: string
  node: string
  dataDir: string
  workdir: string
  audits: PathAuditEntry[]
  config: AppConfig
}

/*
 * ChatEvent 搬去了 `./chat-events`（这个文件 315 行贴了上限，而那一整块
 * 本来就是「一次对话推给界面的所有事件」，是个完整的东西）。
 * 保留这行转发，是因为调用方全写 `@/types/models` —— 别去改它们。
 */
export type { ChatEvent } from './chat-events'

/** 发出去的消息：带图时 content 是数组（多模态），否则是字符串 */
export interface ChatSendPayload {
  requestId: string
  /** AG-003：用户按下发送的时刻（渲染层带过来，主进程据此算 TTFT 等） */
  requestTime?: number
  mode?: string
  model?: string
  modelProviderId?: string
  /** 这条会话自己的工作目录（不传就用全局默认） */
  workdir?: string
  /** 会话 id：审计、路径授权、任务台账都靠它串起来 */
  sessionId?: string
  /** AG-011：接着哪条暂停的任务做 —— 主进程会**复用那条任务**，不新建 */
  resumeTaskId?: string
  /** 这一轮是**怎么起来的**（只进日志）：用户发送 / 点继续 / 编辑后重答 / 重新生成 / 重试 / 补一版回答 */
  reason?: string
  /** 'edge-sidepanel'：这条消息来自浏览器侧边栏（不是主窗口手打） */
  origin?: 'edge-sidepanel'
  /** 「重新生成」的关联：被重新生成的那条回答的磁盘 key。主进程据此把新任务挂上 `regeneratedFrom`、给旧改动事务盖「被替代」标记。 */
  regenerateOf?: string
  regenerateIsLast?: boolean
  projectId?: string
  temporary?: boolean
  collab?: {
    planner?: { kind: string; model?: string; providerId?: string }
    executor?: { kind: string; model?: string; providerId?: string }
  }
  threadSettings?: {
    responseDepth?: 'concise' | 'standard' | 'detailed' | 'deep'
    allowNetwork?: boolean
    allowTools?: boolean
    allowWrite?: boolean
    useMemory?: boolean
    reasoning?: 'low' | 'high' | 'max'
  }
  messages: Array<{
    role: string
    content: string | Array<Record<string, unknown>>
    tool_calls?: unknown[]
  }>
}
export type {
  RiskLevel,
  PolicyAction,
  ShellPolicy,
  MemoryConfig,
  ContextConfig,
  RouterConfig,
  FallbackConfig,
  AuditConfig,
} from './safety'
