/* window.workbench 的声明。Electron 下有真实文件/终端/模型，浏览器预览下只有 UI。 所有 IPC 都返回 { ok, ... }，失败不扔异常 —— 跨进程扔了也拿不到栈。 */

import type {
  AppConfig,
  BackupInfo,
  ChatEvent,
  ChatSendPayload,
  McpServerStatus,
  McpPreset,
  SearchConfig,
  SelfTestReport,
  SessionDetail,
  SessionSummary,
  ConversationSearchHit,
  SceneStatus,
  StoredMessage,
  SkillInfo,
  StatsSummary,
  BalanceResult,
} from './models'
import type { CodexMcpSettings, CodexMcpState } from './codexMcp'
import type { ProjectTestsSettings, ProjectTestsState } from './projectTests'
import type { CollabState, CollabRunResult, CollabSettings } from './collab'
import type { UsageQueryEnvelope, UsageQueryOptions } from './usage-query'

import type { MemoryStats, SafetyBridge } from './safety'
import type { ImageDonePayload } from './image'
import type { ErrorsBridge } from './errors'
import type { ExperienceBridge } from './experience'
import type { NotifyBridge } from './notify'
import type { WorkspaceBridge } from './workspace'
import type { BrowserBridge } from './browser'
import type { ExtBridge } from './ext'
import type { IoBridge } from './backend-io'
import type { ModelProbeMode, ModelProbeResult } from '@/lib/schemas'
import type { ProviderModelListResult } from '@/lib/providerModelMetadata'
export type { ProviderModelMetadata } from '@/lib/providerModelMetadata'
export * from './models'
export type { ModelProbeResult } from '@/lib/schemas'
/* 浏览器工具的桥在 browser.ts，这里转出去：老引用路径还是 '@/types/backend' */
export * from './browser'
export * from './ext'
/* SafetyBridge 已带上 ProfileBridge，这里不重复列；ErrorsBridge = 右栏「错误」标签 */

export interface ProviderConnectionResult {
  ok: boolean
  model?: string
  error?: string
  /** Codex CLI 的本机安装/登录检查；不等于实际模型请求或工具授权。 */
  installation?: 'available' | 'missing' | 'unknown'
  login?: 'signed-in' | 'signed-out' | 'unknown'
}

export interface WorkbenchBridge
  extends
    SafetyBridge,
    NotifyBridge,
    WorkspaceBridge,
    ErrorsBridge,
    ExperienceBridge,
    BrowserBridge,
    ExtBridge,
    IoBridge {
  selfTest: () => Promise<SelfTestReport>
  portableUpdateStatus?: () => Promise<import('./portableUpdate').PortableUpdateStatus>
  quitApp: () => Promise<void>
  showWindow: () => Promise<{ ok: boolean }>
  setTitleBar: (colors: { color: string; symbolColor: string }) => Promise<{ ok: boolean }>
  getConfig: () => Promise<AppConfig>
  patchConfig: (partial: Record<string, unknown>) => Promise<{ ok: boolean; config: AppConfig }>
  resetConfig: () => Promise<{ ok: boolean; config: AppConfig }>
  pingProvider: (providerId?: string) => Promise<ProviderConnectionResult>
  getSpecialModelOperations?: (
    providerId: string,
  ) => Promise<import('./specialModel').SpecialModelOperation[]>
  runSpecialModel?: (
    payload: import('./specialModel').SpecialModelRequest,
  ) => Promise<import('./specialModel').SpecialModelResult>
  listModels: (providerId?: string) => Promise<ProviderModelListResult>
  /*
   * 账户余额（DeepSeek 专有）。**只由用户点击触发** —— 主进程不缓存、不轮询。
   * 余额一律是**字符串**（官方 schema 如此），界面自己格式化，别在这里转数字。
   */
  providerBalance: (providerId?: string) => Promise<BalanceResult>
  /* 能力探测：**实测**一个模型会什么（只回实测；声明在 config.capabilities，界面两边并排看） */
  providerProbeModes?: true
  probeProvider?: (
    providerId: string,
    model: string,
    mode?: ModelProbeMode,
  ) => Promise<ModelProbeResult>
  getWorkdir: () => Promise<string>
  pickWorkdir: () => Promise<{ ok: boolean; workdir?: string; canceled?: boolean }>
  chooseFolder: () => Promise<{ ok: boolean; dir?: string; canceled?: boolean }>
  sendChat: (
    payload: ChatSendPayload,
  ) => Promise<{ ok: boolean; requestId?: string; error?: string }>
  abortChat: (requestId: string) => Promise<{ ok: boolean; error?: string }>
  /* AG-011：暂停 —— 做完当前这步再停，和 abort（立刻断）不是一回事 */
  pauseChat: (requestId: string) => Promise<{ ok: boolean; error?: string }>
  confirmChat: (
    confirmId: string,
    approved: boolean,
    answer?: string,
  ) => Promise<{ ok: boolean; error?: string }>
  compactChat: (payload: {
    model?: string
    modelProviderId?: string
    messages: Array<{ role: string; content: string }>
  }) => Promise<{ ok: boolean; summary?: string; error?: string }>

  listSessions: () => Promise<SessionSummary[]>
  searchSessions: (query: string, limit?: number) => Promise<ConversationSearchHit[]>
  listWorkdirs: () => Promise<Array<{ workdir: string; count: number; lastUsedAt: number }>>
  createSession: (options?: {
    title?: string
    mode?: string
    model?: string
    modelProviderId?: string
    /** 这条会话的工作目录；'' = 明确不属于任何文件夹（单独对话） */
    workdir?: string
    reasoning?: string
    threadSettings?: Record<string, unknown>
    collab?: import('./conversation').Thread['collab']
  }) => Promise<{ id: string; title: string; mode: string; model: string; createdAt: number }>
  loadSession: (id: string) => Promise<SessionDetail | null>
  branchSession?: import('../lib/sessionBranchApi').BranchSession
  appendMessage: (id: string, message: StoredMessage) => Promise<{ ok: boolean }>
  updateSessionMeta: (
    id: string,
    patch: {
      title?: string
      mode?: string
      model?: string
      modelProviderId?: string
      workdir?: string
      reasoning?: string
      threadSettings?: Record<string, unknown>
      collab?: import('./conversation').Thread['collab'] | null
    },
  ) => Promise<{ id: string; title: string } | null>
  removeSession: (id: string) => Promise<{ ok: boolean }>
  removeAllSessions: () => Promise<{ ok: boolean; count: number }>
  sessionToApiMessages: (
    id: string,
    limit?: number,
  ) => Promise<Array<{ role: string; content: string }>>

  importSessions: (list: unknown[]) => Promise<unknown[]>
  appendCompact: (
    id: string,
    summary: string,
    upTo: number,
  ) => Promise<{ ok: boolean; error?: string }>

  listSkills: () => Promise<SkillInfo[]>
  createSkill: (
    name: string,
    description: string,
  ) => Promise<{ ok: boolean; id?: string; path?: string; error?: string }>
  removeSkill: (id: string) => Promise<{ ok: boolean; error?: string }>
  openSkillsDir: () => Promise<{ ok: boolean; dir: string }>

  getMemory: () => Promise<{ text: string; stats: MemoryStats; path: string }>
  setMemory: (text: string) => Promise<{ ok: boolean; stats?: MemoryStats; error?: string }>
  clearMemory: () => Promise<{ ok: boolean; stats: MemoryStats }>

  searchProviders: () => Promise<Array<{ id: string; label: string; needKey: boolean }>>
  testSearch: (override?: Partial<SearchConfig>) => Promise<{
    ok: boolean
    count?: number
    sample?: string
    error?: string
  }>

  statsSummary: () => Promise<StatsSummary>
  statsReset: () => Promise<{ ok: boolean; summary: StatsSummary }>
  /**
   * 真实用量账本查询（新口径）。与 `statsSummary` 的区别：带 `known`/`unknown`/
   * `fieldUnavailable`，所以「没上报」不会被当成 0；`cost` 没真实金额时是 `null`。
   * 异步 + 内核侧增量读盘（见 `core/usage-ledger.cjs`），大账本不阻塞主进程。
   *
   * ★ 返回的是**信封**（`{ ok, result }`），不是裸结果 —— 见 `UsageQueryEnvelope`。
   */
  usageQuery: (options?: UsageQueryOptions) => Promise<UsageQueryEnvelope>

  backupList: () => Promise<BackupInfo[]>
  backupCreate: () => Promise<{ ok: boolean; name?: string; error?: string; items?: string[] }>
  backupRestore: (name: string) => Promise<{
    ok: boolean
    restored?: string[]
    skipped?: string[]
    rolledBack?: string[]
    rolledBackAll?: boolean
    safetyBackup?: string
    needsRestart?: boolean
    error?: string
  }>
  backupRemove: (name: string) => Promise<{ ok: boolean; error?: string }>
  backupOpen: () => Promise<{ ok: boolean; path?: string; error?: string }>

  mcpStatus: () => Promise<McpServerStatus[]>
  mcpPresets: () => Promise<McpPreset[]>
  mcpRestart: () => Promise<{ ok: boolean; servers: McpServerStatus[] }>
  /* Codex MCP 桥的设置与**真实生效状态**（主进程算的，不是前端猜的） */
  codexMcpStatus: () => Promise<{ ok: boolean; state: CodexMcpState }>
  codexMcpSet: (partial: Partial<CodexMcpSettings>) => Promise<{
    ok: boolean
    error?: string
    state: CodexMcpState
  }>
  /* 项目自定义测试：设置 + 每条的真实校验结果（项目根由主进程校验） */
  projectTestsStatus: () => Promise<{ ok: boolean; state: ProjectTestsState }>
  projectTestsSet: (partial: Partial<ProjectTestsSettings>) => Promise<{
    ok: boolean
    error?: string
    state: ProjectTestsState
  }>
  /* 双模型默认关闭，两个角色由当前对话明确选择。 */
  collabStatus: () => Promise<{ ok: boolean; state: CollabState }>
  collabSet: (
    partial: Partial<CollabSettings>,
  ) => Promise<{ ok: boolean; error?: string; state: CollabState }>
  collabRun: (payload: {
    goal: string
    projectRoot: string
    planner: NonNullable<import('./conversation').Thread['collab']>['planner']
    executor: NonNullable<import('./conversation').Thread['collab']>['executor']
  }) => Promise<{
    ok: boolean
    error?: string
    result?: CollabRunResult
    state: CollabState
  }>
  collabStop: () => Promise<{ ok: boolean; error?: string }>

  diagnosticsCopy: () => Promise<{
    ok: boolean
    chars?: number
    errorCount?: number
    logLines?: number
    error?: string
  }>
  diagnosticsSave: () => Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }>
  diagnosticsOpenDir: () => Promise<{ ok: boolean }>

  sceneSnapshot: () => Promise<{
    scenes: SceneStatus[]
    providers: Array<{
      providerId: string
      providerName: string
      enabled: boolean
      models: string[]
    }>
  }>
  sceneTitle: (messages: Array<{ role: string; content: string }>) => Promise<{
    ok: boolean
    title?: string
    error?: string
  }>
  sceneOptimize: (text: string) => Promise<{ ok: boolean; text?: string; error?: string }>
  sceneTranslate: (text: string) => Promise<{
    ok: boolean
    text?: string
    target?: string
    error?: string
  }>
  sceneSuggest: (messages: Array<{ role: string; content: string }>) => Promise<{
    ok: boolean
    suggestions?: string[]
    error?: string
  }>
  sceneOcr: (imageDataUrl: string) => Promise<{ ok: boolean; text?: string; error?: string }>
  sceneImage: (
    prompt: string,
    size?: string,
  ) => Promise<{ ok: boolean; image?: string; model?: string; error?: string }>

  onEvent: (callback: (event: ChatEvent) => void) => () => void

  onPluginsChanged: (
    callback: (change: { added: string[]; removed: string[]; count: number }) => void,
  ) => () => void

  /** 生图完成 / 失败（异步任务，可能几分钟后才回来） */
  onImageDone: (callback: (payload: ImageDonePayload) => void) => () => void

  isElectron: true
}

declare global {
  interface Window {
    workbench?: WorkbenchBridge
  }
}
/* 安全 / 可靠相关（审计、授权、任务、改动事务、凭证、记忆）*/
export * from './safety'
