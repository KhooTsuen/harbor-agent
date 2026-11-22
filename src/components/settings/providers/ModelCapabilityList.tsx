import { useId, useRef, useState } from 'react'
import { probeProviderModel } from '@/lib/providerProbeApi'
import type { ModelProbeMode } from '@/lib/schemas'
import { probeScopeOf } from '@/stores/modelProbeCache'
import { ChevronDown, ChevronRight, FlaskConical, Search } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Field } from '@/components/ui/Field'
import { isNonChatModel } from '@/lib/providerModelMetadata'
import { useConfigStore } from '@/stores/useConfigStore'
import type {
  ModelCapabilities,
  ModelProbeResult,
  ProviderConfig,
  ProviderModelMetadata,
} from '@/types/backend'
import { CapabilitySaveFeedback, ModelCapabilityRow } from './ModelCapabilityRow'
import { SUMMARY_DIMS, summaryCapability, type CapabilityRowData } from './modelCapabilityDisplay'
import './ModelCapabilityList.css'

export interface ModelCapabilityTesting {
  probes: ReadonlyMap<string, ModelProbeResult>
  stale: ReadonlySet<string>
  staleProbes?: ReadonlyMap<string, ModelProbeResult>
  metadata?: ReadonlyMap<string, ProviderModelMetadata>
  catalogAt?: number
  catalogStale?: boolean
  progress?: { total: number; completed: number; current?: string; stopping: boolean }
  message?: string
  canTest: boolean
  start: (models: readonly string[], mode?: 'pending' | 'all') => void
  stop: () => void
}

export interface ModelCapabilityListProps {
  provider: ProviderConfig
  testing?: ModelCapabilityTesting
  save?: (model: string, patch: Partial<ModelCapabilities>) => Promise<boolean>
}

const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'pending', label: '待确认' },
] as const

function isPending(row: CapabilityRowData): boolean {
  return (
    !isNonChatModel(row.metadata) &&
    (['tool_call', 'vision'] as const).some(
      (dim) => typeof summaryCapability(row, dim).value !== 'boolean',
    )
  )
}

export function ModelCapabilityList({ provider, testing, save }: ModelCapabilityListProps) {
  const declarations = useConfigStore((s) => s.config?.capabilities?.providers?.[provider.id])
  const bodyId = useId()
  const costId = useId()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['key']>('all')
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ model: string; ok: boolean }>()
  const overrides = testing ? provider.modelCapabilities : undefined
  const models = [...new Set(provider.models)]
  const rows = models.map((model): CapabilityRowData => ({
    model,
    info: declarations && Object.hasOwn(declarations, model) ? declarations[model] : undefined,
    probe: testing?.probes.get(model),
    staleProbe: testing?.staleProbes?.get(model),
    metadata: testing?.metadata?.get(model),
    overrides: overrides && Object.hasOwn(overrides, model) ? overrides[model] : undefined,
    stale: testing?.stale.has(model) ?? false,
    providerKind: provider.kind,
    chatPath: provider.chatPath,
  }))
  const pending = rows.filter(isPending).length
  const keyword = query.trim().toLowerCase()
  const visible = rows.filter(
    (row) => row.model.toLowerCase().includes(keyword) && (filter === 'all' || isPending(row)),
  )
  const progress = testing?.progress
  const deepRunning = useRef(false)
  const [deepBusy, setDeepBusy] = useState(false)
  const scope = probeScopeOf(provider)
  const canStart = testing?.canTest === true && !progress && !deepBusy && models.length > 0
  async function runDeep(model: string, mode: ModelProbeMode) {
    if (!canStart || deepRunning.current) return
    deepRunning.current = true
    setDeepBusy(true)
    try {
      const result = await probeProviderModel(provider.id, model, mode)
      const current = useConfigStore
        .getState()
        .config?.providers.find((item) => item.id === provider.id)
      return current && probeScopeOf(current) === scope && current.models.includes(model)
        ? result
        : undefined
    } finally {
      deepRunning.current = false
      setDeepBusy(false)
    }
  }
  const showFeedbackInRow = open && visible.some(({ model }) => model === feedback?.model)

  async function saveModel(model: string, patch: Partial<ModelCapabilities>): Promise<boolean> {
    if (!save) return false
    setSaving(true)
    setFeedback(undefined)
    try {
      const ok = await save(model, patch)
      setFeedback({ model, ok })
      return ok
    } catch {
      setFeedback({ model, ok: false })
      return false
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="model-capability-list mt-2 min-w-0 border-t border-line-hairline pt-2">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 items-center gap-1.5 rounded-sm text-left text-2xs text-fg-secondary hover:text-fg-primary"
        >
          {open ? (
            <ChevronDown size={12} aria-hidden="true" className="shrink-0" />
          ) : (
            <ChevronRight size={12} aria-hidden="true" className="shrink-0" />
          )}
          <span className="model-capability-summary">
            <span className="font-medium text-fg-primary">模型能力</span> · {models.length} 个模型 ·{' '}
            {pending} 个待确认
          </span>
        </button>
        {testing ? (
          <Button
            size="sm"
            className="shrink-0"
            aria-describedby={costId}
            disabled={!canStart}
            icon={<FlaskConical size={12} aria-hidden="true" />}
            onClick={() => testing.start(models, 'pending')}
          >
            一键测试
          </Button>
        ) : null}
      </div>

      {testing ? (
        <p id={costId} className="mt-1 text-2xs text-fg-secondary">
          实测会向服务商发送请求，可能计费。批量测试会跳过明确的非聊天模型，一键测试也会跳过已有完整实测结论的模型。
        </p>
      ) : null}
      {testing && progress ? (
        <div className="mt-1.5 flex items-center gap-2">
          <p
            role="status"
            className="model-capability-break min-w-0 flex-1 text-2xs text-fg-secondary"
          >
            {progress.stopping ? '停止中' : '实测中'} · 已完成 {progress.completed}/{progress.total}
            {progress.current ? ` · 当前 ${progress.current}` : ''}
            {progress.stopping ? ' · 正在等待当前模型请求结束' : ''}
          </p>
          <Button
            size="sm"
            className="shrink-0"
            onClick={testing.stop}
            disabled={progress.stopping}
          >
            停止
          </Button>
        </div>
      ) : null}
      {testing?.message ? (
        <p role="status" className="model-capability-break mt-1 text-2xs text-fg-secondary">
          {testing.message}
        </p>
      ) : null}
      {feedback && !showFeedbackInRow ? <CapabilitySaveFeedback {...feedback} /> : null}

      <div id={bodyId} hidden={!open}>
        {open ? (
          <div className="mt-2 space-y-2">
            {testing?.catalogAt ? (
              <p className="text-2xs text-fg-secondary">
                服务商清单 · {new Date(testing.catalogAt).toLocaleString('zh-CN')}
                {testing.catalogStale ? ' · 已过期' : ''}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5">
              <Field
                type="search"
                aria-label="搜索模型名"
                placeholder="搜索模型名"
                value={query}
                onChange={setQuery}
                className="min-w-0 flex-1 basis-36"
                leading={<Search size={13} aria-hidden="true" />}
                spellCheck={false}
              />
              <div role="group" aria-label="能力筛选" className="flex gap-0.5 whitespace-nowrap">
                {FILTERS.map(({ key, label }) => (
                  <Button
                    key={key}
                    size="sm"
                    variant={filter === key ? 'secondary' : 'ghost'}
                    aria-pressed={filter === key}
                    onClick={() => setFilter(key)}
                  >
                    {label}
                  </Button>
                ))}
              </div>
              {testing ? (
                <Button
                  size="sm"
                  className="whitespace-nowrap"
                  disabled={!canStart}
                  aria-describedby={costId}
                  onClick={() => testing.start(models, 'all')}
                >
                  重测全部
                </Button>
              ) : null}
            </div>

            {visible.length > 0 ? (
              <div className="overflow-hidden rounded border border-line-hairline">
                <div
                  className="model-capability-head bg-bg-subtle text-2xs text-fg-secondary"
                  aria-hidden="true"
                >
                  <span>模型</span>
                  <div className="model-capability-cells">
                    {SUMMARY_DIMS.map(({ dim, label }) => (
                      <span key={dim}>{label}</span>
                    ))}
                  </div>
                  <span>{testing ? '操作' : ''}</span>
                </div>
                <ul aria-label="模型能力列表" className="divide-y divide-line-hairline">
                  {visible.map((row) => (
                    <ModelCapabilityRow
                      key={row.model}
                      row={row}
                      test={
                        testing
                          ? {
                              running: progress?.current === row.model,
                              disabled: !canStart,
                              costId,
                              retry: () => testing.start([row.model], 'all'),
                              deep: window.workbench?.providerProbeModes
                                ? (mode) => runDeep(row.model, mode)
                                : undefined,
                              scope,
                            }
                          : undefined
                      }
                      save={testing && save ? (patch) => saveModel(row.model, patch) : undefined}
                      saving={saving}
                      feedback={feedback?.model === row.model ? feedback.ok : undefined}
                    />
                  ))}
                </ul>
              </div>
            ) : (
              <p className="rounded border border-line-hairline px-2 py-2 text-2xs text-fg-secondary">
                {models.length === 0 ? '暂无模型' : keyword ? '没有匹配的模型' : '没有待确认的模型'}
              </p>
            )}
          </div>
        ) : null}
      </div>
    </div>
  )
}
