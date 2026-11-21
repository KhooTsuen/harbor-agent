import { useState } from 'react'
import { Button } from '@/components/ui/Button'
import { Field, Select } from '@/components/ui/Field'
import { STATUS_CLASS } from '@/lib/statusLanguage'
import type { ModelCapabilities, ModelProbeResult } from '@/types/backend'

export type SaveCapabilities = (patch: Partial<ModelCapabilities>) => Promise<boolean>

const BOOLEAN_FIELDS = [
  { key: 'tool_call', label: '工具调用' },
  { key: 'vision', label: '读图' },
  { key: 'streaming', label: '流式' },
] as const
const NUMERIC_FIELDS = [
  { key: 'context_window', label: '上下文容量' },
  { key: 'max_output', label: '输出上限' },
] as const
const CHOICES = [
  { value: '', label: '默认' },
  { value: 'true', label: '支持' },
  { value: 'false', label: '不支持' },
] as const

type BooleanField = (typeof BOOLEAN_FIELDS)[number]['key']
type NumericField = (typeof NUMERIC_FIELDS)[number]['key']
type Draft = Partial<Record<BooleanField | NumericField, string>>

function parseTokens(raw: string): number | null | undefined {
  const text = raw.trim()
  if (text.length === 0) return null
  const value = Number(text)
  return /^\d+$/.test(text) && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export function ModelCapabilityEditor({
  probe,
  overrides,
  busy,
  testing,
  save,
}: {
  probe?: ModelProbeResult
  overrides?: Partial<ModelCapabilities>
  busy: boolean
  testing: boolean
  save: SaveCapabilities
}) {
  const [draft, setDraft] = useState<Draft>({})
  const [selection, setSelection] = useState<{ probe: ModelProbeResult; dims: Set<BooleanField> }>()
  const selected = selection && selection.probe === probe ? selection.dims : undefined
  const patch: Partial<ModelCapabilities> = {}
  const invalid: NumericField[] = []
  for (const { key } of BOOLEAN_FIELDS) {
    const raw = draft[key]
    if (raw === undefined) continue
    const value = raw === '' ? null : raw === 'true'
    if (value !== (overrides?.[key] ?? null)) patch[key] = value
  }
  for (const { key } of NUMERIC_FIELDS) {
    const raw = draft[key]
    if (raw === undefined) continue
    const value = parseTokens(raw)
    if (value === undefined) invalid.push(key)
    else if (value !== (overrides?.[key] ?? null)) patch[key] = value
  }
  const overrideKeys = Object.keys(overrides ?? {}) as (keyof ModelCapabilities)[]
  const hasDraft = Object.keys(draft).length > 0
  const hasChanges = Object.keys(patch).length > 0
  const hasChoices = BOOLEAN_FIELDS.some(({ key }) => typeof probe?.results[key] === 'boolean')

  function edit(key: keyof Draft, value: string): void {
    setDraft((prev) => ({ ...prev, [key]: value }))
  }

  async function saveDraft(): Promise<void> {
    if (invalid.length === 0 && hasChanges && (await save(patch))) setDraft({})
  }

  async function restore(): Promise<void> {
    const reset: Partial<ModelCapabilities> = {}
    for (const key of overrideKeys) reset[key] = null
    if (overrideKeys.length > 0 && !(await save(reset))) return
    setDraft({})
    setSelection(undefined)
  }

  function toggle(key: BooleanField): void {
    if (!probe) return
    const dims = new Set(selected)
    if (!dims.delete(key)) dims.add(key)
    setSelection({ probe, dims })
  }

  async function adopt(): Promise<void> {
    if (!probe || !selected || testing) return
    const adopted: Partial<ModelCapabilities> = {}
    for (const key of selected) {
      const value = probe.results[key]
      if (typeof value === 'boolean') adopted[key] = value
    }
    if (Object.keys(adopted).length === 0 || !(await save(adopted))) return
    setSelection(undefined)
    setDraft((prev) => {
      const remaining = { ...prev }
      for (const key of selected) delete remaining[key]
      return remaining
    })
  }

  return (
    <fieldset
      disabled={busy}
      className="min-w-0 space-y-2 rounded border border-line-hairline px-2 pb-2"
    >
      <legend className="px-1 font-medium text-fg-primary">能力覆盖</legend>
      <div className="model-capability-editor">
        {BOOLEAN_FIELDS.map(({ key, label }) => (
          <label key={key} className="block min-w-0 space-y-1">
            <span className="block text-fg-secondary">{label}</span>
            <Select
              value={draft[key] ?? String(overrides?.[key] ?? '')}
              options={CHOICES}
              onChange={(value) => edit(key, value)}
              className="min-w-0 text-2xs"
            />
          </label>
        ))}
        {NUMERIC_FIELDS.map(({ key, label }) => (
          <label key={key} className="block min-w-0 space-y-1">
            <span className="block text-fg-secondary">{label}（tokens）</span>
            <Field
              inputMode="numeric"
              value={draft[key] ?? String(overrides?.[key] ?? '')}
              onChange={(value) => edit(key, value)}
              placeholder="留空用默认"
              aria-invalid={invalid.includes(key) || undefined}
            />
          </label>
        ))}
      </div>
      {invalid.length > 0 ? (
        <p role="alert" className={STATUS_CLASS.failed.text}>
          {NUMERIC_FIELDS.filter(({ key }) => invalid.includes(key))
            .map(({ label }) => label)
            .join('、')}
          请输入正整数或留空。
        </p>
      ) : null}
      <div className="flex flex-wrap gap-1.5">
        <Button
          size="sm"
          variant="secondary"
          onClick={() => void saveDraft()}
          disabled={!hasChanges || invalid.length > 0}
        >
          保存覆盖
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void restore()}
          disabled={overrideKeys.length === 0 && !hasDraft}
        >
          恢复默认
        </Button>
      </div>
      {probe && hasChoices ? (
        <fieldset
          disabled={testing}
          className="min-w-0 space-y-1.5 border-t border-line-hairline pt-1.5"
        >
          <legend className="pr-1 font-medium text-fg-primary">选择实测结果</legend>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-fg-secondary">
            {BOOLEAN_FIELDS.map(({ key, label }) => {
              const value = probe.results[key]
              if (typeof value !== 'boolean') return null
              return (
                <label key={key} className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={selected?.has(key) ?? false}
                    onChange={() => toggle(key)}
                  />
                  {label}：{value ? '支持' : '不支持'}
                </label>
              )
            })}
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={!selected?.size}
            onClick={() => void adopt()}
          >
            采纳所选结果
          </Button>
        </fieldset>
      ) : null}
      {busy ? (
        <p role="status" className="text-fg-secondary">
          正在保存…
        </p>
      ) : null}
    </fieldset>
  )
}
