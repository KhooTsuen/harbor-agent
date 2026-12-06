import { z } from 'zod'
import { EXEC_VERDICTS } from '@/types/verdict'
import { inputReplySchema } from '@/types/inputReply'
import { collaborationSchema } from '@/types/collaboration'
import { citationSchema, artifactSchema } from './deliverableSchemas'
import { conversationFlowSchema } from './conversationFlow'
import { ProjectWorkflowsSchema } from './projectWorkflows'

/* ══════════════════════════════════════════════════════════════
   外部数据的运行时校验（zod）

   原则：**凡是来自磁盘 / localStorage / 网络的数据，进来先过 schema**。
   类型层面再严格，也挡不住用户手改过 jsonl 或版本升级带来的脏数据。
   ══════════════════════════════════════════════════════════════ */

/** 会话文件里的一行（jsonl 的每一行都是一个事件） */
export const StoredMessageSchema = z.object({
  collaboration: collaborationSchema.optional(),
  inputReplies: z.array(inputReplySchema).optional(),
  citations: z.array(citationSchema).optional(),
  artifacts: z.array(artifactSchema).optional(),
  role: z.enum(['user', 'assistant', 'system', 'tool']),
  content: z.string().default(''),
  ts: z.number().optional(),
  reasoning: z.string().optional(),
  toolCallId: z.string().optional(),
  toolRuns: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        sourcePath: z.string().optional(),
        retryOf: z.string().optional(),
        retryAttempt: z.number().optional(),
        recoveredBy: z.string().optional(),
        pending: z.boolean().optional(),
        /** 参数摘要（展示用）—— 不声明它，重开会话后工具行的「读了哪个文件」就没了 */
        summary: z.string().optional(),
        ok: z.boolean().default(true),
        output: z.string().default(''),
        ms: z.number().optional(),
        /*
         * 失败事实（蓝图阶段 A）。★ **必须在 schema 里声明** —— zod 会把没声明
         * 的字段静静剥掉：不写这一块，落盘的退出码读回来就没了，界面又只能去
         * 正文里找 `[退出码 N]`（2026-10-07 子代理卡片消失就是同一个坑）。
         * 字段名与 `electron/core/tool-failure.cjs` 的 `SHAPE_KEYS` 一致；
         * 老会话记录里没有它 —— 所以整块 `.optional()`。
         */
        error: z
          .object({
            schemaVersion: z.number().default(1),
            reasonCode: z.string(),
            /* ★ `null` 是「没有退出码」，不能 default 成 0 —— 那会把超时说成成功 */
            exitCode: z.number().nullable().default(null),
            systemCode: z.string().nullable().default(null),
            kind: z.string().default('unknown'),
            hint: z.string().default(''),
            category: z.string().default('tool_failure'),
            domain: z.string().default('other'),
            retryable: z.boolean().default(false),
            needsUser: z.boolean().default(false),
          })
          .optional(),
        /*
         * 子代理 v1 的 trace（那次 `spawn_subagent` 调用**内部**干了什么）。
         * ★ 同样必须在 schema 里声明 —— zod 会把没声明的字段**静静剥掉**：
         *   不写这一块，落盘的子代理步骤读回来就没了，界面整张卡片消失
         *   （2026-10-07 真机复现：流式时卡片在、切走再切回就没了）。
         */
        subagent: z
          .object({
            taskId: z.string().default(''),
            goal: z.string().default(''),
            status: z.enum(['running', 'completed', 'failed']).default('running'),
            turns: z.number().optional(),
            steps: z
              .array(
                z.object({
                  id: z.string(),
                  at: z.number().default(0),
                  tool: z.string(),
                  args: z.record(z.string(), z.unknown()).default({}),
                  ok: z.boolean().default(true),
                  ms: z.number().optional(),
                  phase: z.enum(['started', 'completed', 'failed']).default('completed'),
                }),
              )
              .default([]),
          })
          .optional(),
      }),
    )
    .optional(),
  /*
   * 时间线（思考 → 工具 → 正文 的真实顺序）。
   * ★ 必须在 schema 里声明：zod 的 object **默认会剥掉没声明的字段** ——
   *   不写这一块，落盘的时间线读回来就没了（界面静默塔回三段堆叠）。
   */
  flow: conversationFlowSchema.optional(),
  rounds: z
    .array(
      z.object({
        reasoning: z.string().default(''),
        content: z.string().default(''),
        tools: z.array(z.number()).default([]),
      }),
    )
    .optional(),
  aborted: z.boolean().optional(),
  interrupted: z.boolean().optional(),
  truncated: z.enum(['length', 'stream_cut', '']).optional(),
  durationMs: z.number().optional(),
  regeneratedFrom: z.string().optional(),
  verdict: z.enum(EXEC_VERDICTS).optional(),
  execId: z.string().optional(),
  execTaskId: z.string().optional(),
  versions: z.array(z.string()).optional(),
  versionIndex: z.number().optional(),
  answersKey: z.string().optional(),
  answersVersion: z.number().optional(),
  parentKey: z.string().optional(),
  parentVersion: z.number().optional(),
  answerIndex: z.number().optional(),
  answerIndexByVersion: z.record(z.string(), z.number()).optional(),
  answerRecords: z.array(z.unknown()).optional(),
  /*
   * 开工前澄清的结果（AG-053 批③）。
   * ★ 必须在 schema 里声明：zod 的 object **默认会剥掉没声明的字段** ——
   *   不写这一块，落盘的澄清结果读回来就没了（界面看不到「当时选了什么」）。
   */
  clarify: z
    .object({
      questions: z.array(
        z.object({
          question: z.string(),
          options: z
            .array(z.object({ label: z.string(), effect: z.string().default('') }))
            .default([]),
          allowFreeform: z.boolean().default(true),
          defaultValue: z.string().default(''),
          defaultFrom: z.enum(['model', 'first']).default('first'),
        }),
      ),
      answers: z
        .array(
          z.object({
            question: z.string(),
            choice: z.string().default(''),
            text: z.string().default(''),
          }),
        )
        .default([]),
      skipped: z.boolean().default(false),
      auto: z.enum(['timeout', 'unattended']).optional(),
      /*
       * 两个退出口（批⑤）：「先不做了」「换个说法」。
       * ★ 同样必须在 schema 里声明 —— zod 的 object 会把没声明的字段**静静剥掉**，
       *   那时候卡片上用户点的是哪个动作，重开对话就看不出来了（只读卡会退回到
       *   「（当时跳过了）」那句错话）。
       */
      cancelled: z.boolean().optional(),
      rephrase: z.boolean().optional(),
    })
    .optional(),
  error: z.string().optional(),
})

export const SessionMetaSchema = z.object({
  type: z.literal('meta'),
  id: z.string(),
  title: z.string(),
  mode: z.string(),
  model: z.string(),
  modelProviderId: z.string().optional(),
  createdAt: z.number(),
})

/** 供 setter 用的更宽泛的「任意一行」——按 type 区分 */
export const SessionLineSchema = z.discriminatedUnion('type', [
  SessionMetaSchema,
  StoredMessageSchema.extend({ type: z.literal('message') }),
])

/**
 * 项目登记表里的一条（`data/projects.json` 的 items 元素）。
 *
 * 内核那边新建时字段是全的，但**用户可能手动改过这个文件**，所以全部走默认值：
 * 少一个 `pinned` 不该让整个项目列表读不出来（`projects:list` 会因为这个文件
 * 解析失败而返回空 → 侧栏所有项目一起消失）。
 *
 * ⚠️ 这里同时是渲染层 `ProjectRecord` 类型的来源（见 `types/projects.ts`）——
 * 形状只写一份，才不会「校验放过了、类型却是另一套」。
 */
export const ProjectRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().default(''),
  description: z.string().default(''),
  /** 内核叫 root，界面叫 path */
  root: z.string().default(''),
  branch: z.string().default('main'),
  icon: z.string().default(''),
  color: z.string().default(''),
  pinned: z.boolean().default(false),
  archived: z.boolean().default(false),
  /** 跟着工作目录自动登记的 / 用户手建的 —— 界面据此决定空项目要不要显示 */
  auto: z.boolean().default(true),
  createdAt: z.number().default(0),
  updatedAt: z.number().default(0),
  workflows: ProjectWorkflowsSchema.catch({}).default({}),
})

/** zod 推断出来的登记项类型 —— 渲染层的 `ProjectRecord` 就是它（见 `types/projects.ts`） */
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>

/** `projects:list` 的回执（`counts` 等用不上的字段被 zod 丢掉，不影响解析） */
export const ProjectsPayloadSchema = z.object({
  items: z.array(ProjectRecordSchema).default([]),
  activeId: z.string().default(''),
})

/** 配置里的供应商 */
export const ProviderSchema = z.object({
  id: z.string(),
  name: z.string(),
  baseUrl: z.string(),
  apiKey: z.string(),
  chatPath: z.string(),
  models: z.array(z.string()),
  enabled: z.boolean(),
})

export const ModelProbeModeSchema = z.enum(['tool_roundtrip', 'context_limit', 'output_limit'])
export type ModelProbeMode = z.infer<typeof ModelProbeModeSchema>

/** 未确认的能力是 null。缺项也不能解释为不支持。 */
export const ModelProbeResultSchema = z.object({
  ok: z.boolean(),
  at: z.number().nonnegative(),
  providerId: z.string(),
  model: z.string(),
  results: z.partialRecord(
    z.enum(['connection', 'streaming', 'tool_call', 'vision', 'usage', 'listed', 'tool_roundtrip']),
    z.boolean().nullable(),
  ),
  notes: z.record(z.string(), z.string()),
  mode: ModelProbeModeSchema.optional(),
  limit: z
    .object({
      attempted: z.array(z.number().int().positive()).max(3),
      lowerBound: z.number().int().positive().optional(),
      upstreamMax: z.number().int().positive().optional(),
      upstreamKind: z.enum(['context', 'input', 'output']).optional(),
    })
    .optional(),
  error: z.string().optional(),
})

export type ModelProbeResult = z.infer<typeof ModelProbeResultSchema>

/** 把未知数据安全地收窄成某个类型；失败返回 null（调用方决定回退策略） */
export function safeParse<T>(schema: z.ZodType<T>, data: unknown): T | null {
  const result = schema.safeParse(data)
  return result.success ? result.data : null
}
