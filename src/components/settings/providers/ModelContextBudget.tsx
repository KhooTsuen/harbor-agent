import { CONTEXT_BASE_TOKENS } from '@/constants'
import { useConfigStore } from '@/stores/useConfigStore'
import { MODEL_WINDOW_SHARE } from '@/stores/thread/compact'
import type { CapabilityRowData } from './modelCapabilityDisplay'

const tokenFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 21 })

/** 与内核 effectiveBaseTokens 对齐；不是 resolveLimit 的压缩提示分母（后者下限 2,000）。 */
function baseBudget(baseTokens: number, fromWindow: number): number {
  if (fromWindow && baseTokens) return Math.min(fromWindow, baseTokens)
  return fromWindow || baseTokens || CONTEXT_BASE_TOKENS
}

export function ModelContextBudget({ row }: { row: CapabilityRowData }) {
  const baseTokens = useConfigStore((s) => s.config?.context?.baseTokens)
  const source = row.info?.source.context_window
  const modelWindow = row.info?.caps.context_window ?? null
  // CLI 矩阵按后端种类生成；内核预算仍按模型名匹配预设。双方只保证手填的窗口一致。
  const hasBudgetInputs = row.info && (row.providerKind !== 'codex-cli' || source === 'override')
  const fromWindow = modelWindow ? Math.floor(modelWindow * MODEL_WINDOW_SHARE) : 0
  const budget =
    baseTokens !== undefined && hasBudgetInputs ? baseBudget(baseTokens, fromWindow) : undefined
  const path = row.chatPath ?? ''
  const ollama =
    row.providerKind !== 'codex-cli' &&
    /^\/(?:[\w.~-]+\/)*api\/chat$/.test(path) &&
    !path.split('/').some((segment) => segment === '.' || segment === '..')
  const budgetSource = fromWindow
    ? source === 'override'
      ? '按手填窗口计算'
      : '按内置预设窗口计算'
    : `${modelWindow ? '窗口的 80% 向下取整为 0' : '窗口未知'}，采用${baseTokens ? '全局上限' : '默认预算'}`

  return (
    <div className="model-capability-break space-y-0.5 text-fg-secondary">
      <p>
        Harbor 基础上下文预算：
        {budget === undefined
          ? '未确认'
          : `${tokenFormat.format(budget)} tokens（${budgetSource}）`}
      </p>
      <p>
        全局上下文配置：
        {baseTokens === undefined
          ? '未读取'
          : baseTokens === 0
            ? '0（跟随模型窗口）'
            : `${tokenFormat.format(baseTokens)} tokens（上限）`}
      </p>
      <p className="text-fg-tertiary">
        已知窗口时取窗口的
        80%（向下取整），且不超过已设置的全局上限；服务商声明和官方参考不参与计算。
      </p>
      {ollama ? <p>Ollama num_ctx：未读取（服务端运行值未确认）</p> : null}
    </div>
  )
}
