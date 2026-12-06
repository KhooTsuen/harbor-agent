import { z } from 'zod'
import contract from '../../electron/core/project-workflows.json'

export const WORKFLOW_RUN_REASON = contract.runReason
export const WORKFLOW_REVIEW_REASON = contract.reviewReason
export const WORKFLOW_LIMITS = contract.limits
export const WorkflowTemplateSchema = z.object({
  name: z.string().trim().min(1).max(WORKFLOW_LIMITS.name),
  instructions: z.string().trim().min(1).max(WORKFLOW_LIMITS.instructions),
  verification: z.string().trim().max(WORKFLOW_LIMITS.verification),
  delivery: z.string().trim().min(1).max(WORKFLOW_LIMITS.delivery),
})
const template = WorkflowTemplateSchema

export const ProjectWorkflowsSchema = z.object({
  review: template.optional().catch(undefined),
  verify: template.optional().catch(undefined),
  organize: template.optional().catch(undefined),
})

export type ProjectWorkflows = z.infer<typeof ProjectWorkflowsSchema>
export type WorkflowKind = keyof ProjectWorkflows
export type WorkflowTemplate = z.infer<typeof template>

export const DEFAULT_WORKFLOWS: Record<WorkflowKind, WorkflowTemplate> = {
  review: {
    name: '只读评审',
    instructions: '检查相关文件，按影响列出发现，给出文件位置、证据和改进建议。',
    verification: '',
    delivery: 'Markdown 评审报告，按严重程度排列，并注明未验证事项。',
  },
  verify: {
    name: '修改后验证',
    instructions: '在当前权限允许时完成指定修改，并用项目现有方法验证改动。',
    verification: '',
    delivery: 'Markdown 摘要，包含改动、实际验证命令与结果、未验证事项。',
  },
  organize: {
    name: '资料整理与交付',
    instructions: '梳理指定资料，标明来源、不确定项和缺失信息，按指定格式整理交付。',
    verification: '',
    delivery: 'Markdown 文档，包含整理结果、来源与待确认项。',
  },
}

export const WORKFLOW_KINDS = Object.keys(DEFAULT_WORKFLOWS) as WorkflowKind[]

export function workflowPrompt(kind: WorkflowKind, item: WorkflowTemplate, goal: string): string {
  const verification =
    kind === 'review'
      ? '使用现有只读工具核对证据。'
      : item.verification || '未指定。请先识别项目现有验证方式，并如实报告实际结果。'
  return [
    `${contract.goalPrefix}${goal.trim()}${contract.templatePrefix}${item.name}`,
    `步骤：${item.instructions}`,
    `验证方式：${verification}`,
    `交付格式：${item.delivery}`,
  ].join('\n\n')
}
