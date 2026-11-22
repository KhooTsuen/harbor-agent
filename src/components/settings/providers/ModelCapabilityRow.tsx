import { useId, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { isNonChatModel } from '@/lib/providerModelMetadata'
import { STATUS_CLASS } from '@/lib/statusLanguage'
import { cn } from '@/lib/utils'
import type { ModelProbeMode, ModelProbeResult } from '@/lib/schemas'
import { CapabilityComparison } from './ModelCapabilityComparison'
import { ModelDeepProbe } from './ModelDeepProbe'
import { ModelCapabilityEditor, type SaveCapabilities } from './ModelCapabilityEditor'
import {
  capabilityText,
  modelKindLabel,
  probeDiagnostic,
  SUMMARY_DIMS,
  summaryCapability,
  type CapabilityRowData,
} from './modelCapabilityDisplay'

export type { CapabilityRowData } from './modelCapabilityDisplay'

interface RowTest {
  running: boolean
  disabled: boolean
  costId: string
  retry: () => void
  deep?: (mode: ModelProbeMode) => Promise<ModelProbeResult | undefined>
  scope?: string
}

export function ModelCapabilityRow({
  row,
  test,
  save,
  saving,
  feedback,
}: {
  row: CapabilityRowData
  test?: RowTest
  save?: SaveCapabilities
  saving: boolean
  feedback?: boolean
}) {
  const detailId = useId()
  const [open, setOpen] = useState(false)
  const [visited, setVisited] = useState(false)
  const { model, metadata, overrides, probe, stale } = row
  const kindLabel = modelKindLabel(metadata?.kind)
  const nonChat = isNonChatModel(metadata)
  const diagnostic = probeDiagnostic(probe)

  return (
    <li>
      <div className="model-capability-row text-2xs">
        <button
          type="button"
          aria-label={`模型 ${model} 的能力详情`}
          aria-expanded={open}
          aria-controls={detailId}
          onClick={() => {
            setOpen(!open)
            setVisited(true)
          }}
          className="flex min-w-0 items-center gap-1 rounded-sm text-left hover:text-fg-primary"
        >
          {open ? (
            <ChevronDown size={12} aria-hidden="true" className="shrink-0 text-fg-secondary" />
          ) : (
            <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-fg-secondary" />
          )}
          <span className="model-capability-break min-w-0">
            <span className="font-mono font-medium text-fg-primary">{model}</span>
            {kindLabel ? (
              <span className="block text-fg-secondary">{kindLabel} · 服务商声明</span>
            ) : null}
            {stale && !probe && !nonChat ? (
              <span className="block text-fg-secondary">实测已过期</span>
            ) : null}
          </span>
        </button>
        <div className="model-capability-cells">
          {SUMMARY_DIMS.map(({ dim, label }) => {
            const { value, source } = summaryCapability(row, dim)
            const note =
              (value === null || value === undefined) && dim !== 'context_window'
                ? probe?.notes[dim] || diagnostic
                : undefined
            return (
              <div key={dim} className="min-w-0 text-fg-secondary" title={note}>
                <span className="model-capability-cell-label text-fg-tertiary">{label}</span>
                <span className={cn(value === false && STATUS_CLASS.warning.text)}>
                  {capabilityText(value)}
                </span>
                {source ? <span className="block text-fg-tertiary">{source}</span> : null}
              </div>
            )
          })}
        </div>
        {test ? (
          <Button
            size="sm"
            variant="ghost"
            className="model-capability-action whitespace-nowrap px-1.5 text-2xs"
            aria-label={`重测模型 ${model}`}
            aria-describedby={test.costId}
            disabled={test.disabled || nonChat}
            onClick={test.retry}
          >
            {nonChat ? '不适用' : test.running ? '实测中' : '重测'}
          </Button>
        ) : null}
      </div>

      <div id={detailId} hidden={!open}>
        {visited ? (
          <div className="space-y-2 border-t border-line-hairline bg-bg-subtle/40 px-2 py-2 text-2xs">
            <CapabilityComparison row={row} showProbe={Boolean(test)} />
            {test?.deep && !nonChat ? (
              <ModelDeepProbe
                key={test.scope}
                disabled={test.disabled}
                model={model}
                run={test.deep}
              />
            ) : null}
            {save ? (
              <ModelCapabilityEditor
                probe={probe}
                overrides={overrides}
                busy={saving}
                testing={test?.running ?? false}
                save={save}
              />
            ) : null}
          </div>
        ) : null}
      </div>
      {feedback !== undefined ? (
        <div className="px-2 pb-1.5">
          <CapabilitySaveFeedback ok={feedback} />
        </div>
      ) : null}
    </li>
  )
}

export function CapabilitySaveFeedback({ model, ok }: { model?: string; ok: boolean }) {
  return (
    <p
      role={ok ? 'status' : 'alert'}
      className={cn(
        'model-capability-break mt-1 text-2xs',
        STATUS_CLASS[ok ? 'completed' : 'failed'].text,
      )}
    >
      {ok ? '保存成功' : '保存失败，请重试'}
      {model ? ` · ${model}` : ''}
    </p>
  )
}
