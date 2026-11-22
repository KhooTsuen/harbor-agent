import type {
  ModelCapabilities,
  ModelCapabilityInfo,
  ModelProbeResult,
  ProviderConfig,
  ProviderModelMetadata,
} from '@/types/backend'

export const SUMMARY_DIMS = [
  { dim: 'tool_call', label: '工具' },
  { dim: 'vision', label: '读图' },
  { dim: 'streaming', label: '流式' },
  { dim: 'context_window', label: '上下文' },
] as const

export const DETAILS_DIMS = [...SUMMARY_DIMS, { dim: 'max_output', label: '输出上限' }] as const
const numberFormat = new Intl.NumberFormat('zh-CN')

export interface CapabilityRowData {
  model: string
  info?: ModelCapabilityInfo
  probe?: ModelProbeResult
  staleProbe?: ModelProbeResult
  metadata?: ProviderModelMetadata
  overrides?: Partial<ModelCapabilities>
  stale: boolean
  providerKind?: ProviderConfig['kind']
  chatPath?: string
}

const KIND_LABELS: Record<NonNullable<ProviderModelMetadata['kind']>, string> = {
  chat: '聊天',
  embedding: '向量嵌入',
  rerank: '重排序',
  image_generation: '图像生成',
  audio: '音频',
  other: '其他',
}

export function modelKindLabel(kind: ProviderModelMetadata['kind']): string | undefined {
  return kind && KIND_LABELS[kind]
}

type SummaryDim = (typeof SUMMARY_DIMS)[number]['dim']
type DisplayDim = (typeof DETAILS_DIMS)[number]['dim']

export function manualCapability({ info, overrides }: CapabilityRowData, dim: DisplayDim) {
  return (
    overrides?.[dim] ??
    (info?.source[dim] === 'override' ? (info.caps[dim] ?? undefined) : undefined)
  )
}

export function summaryCapability(
  row: CapabilityRowData,
  dim: SummaryDim,
): { value?: boolean | number | null; source?: string } {
  const manual = manualCapability(row, dim)
  if (manual !== undefined) return { value: manual, source: '手动' }
  const measured = dim === 'context_window' ? undefined : row.probe?.results[dim]
  if (typeof measured === 'boolean') return { value: measured, source: '实测·未采纳' }
  const claimed = row.metadata?.[dim]
  if (claimed !== undefined) return { value: claimed, source: '服务商声明' }
  const official =
    dim === 'context_window' ? row.info?.officialReference?.context_window : undefined
  if (official !== undefined) return { value: official, source: '官方参考' }
  return {
    value: row.info?.caps[dim],
    source: row.info?.source[dim] === 'preset' ? '内置预设' : undefined,
  }
}

export function capabilityText(value: boolean | number | null | undefined): string {
  if (value === true) return '支持'
  if (value === false) return '不支持'
  if (typeof value === 'number') return numberFormat.format(value)
  return '未确认'
}

export function probeDiagnostic(probe: ModelProbeResult | undefined): string | undefined {
  return probe?.error || (probe && !probe.ok ? probe.notes.connection : undefined)
}
