import { useId, useState } from 'react'
import { Button } from '@/components/ui/Button'
import type { ModelProbeMode, ModelProbeResult } from '@/lib/schemas'

const MODES = [
  { key: 'tool_roundtrip', label: '工具续轮' },
  { key: 'context_limit', label: '上下文限额' },
  { key: 'output_limit', label: '输出限额' },
] as const

const UPSTREAM = { context: '上下文总上限', input: '输入上限', output: '输出上限' }

export function ModelDeepProbe({
  disabled,
  model,
  run,
}: {
  disabled: boolean
  model: string
  run: (mode: ModelProbeMode) => Promise<ModelProbeResult | undefined>
}) {
  const costId = useId()
  const [running, setRunning] = useState<ModelProbeMode>()
  const [results, setResults] = useState<Partial<Record<ModelProbeMode, ModelProbeResult>>>({})

  async function start(mode: ModelProbeMode) {
    setRunning(mode)
    try {
      const result = await run(mode)
      if (result) setResults((old) => ({ ...old, [mode]: result }))
    } finally {
      setRunning(undefined)
    }
  }

  return (
    <section className="space-y-1.5 text-fg-secondary" aria-label="专项检测">
      <p id={costId}>
        专项检测会向该服务商发送合成请求，可能按 token 计费。工具续轮最多 2 次请求，限额检测每项最多
        3 次。
      </p>
      <div className="flex flex-wrap gap-1.5">
        {MODES.map(({ key, label }) => (
          <Button
            key={key}
            size="sm"
            variant="secondary"
            disabled={disabled || Boolean(running)}
            aria-label={`检测模型 ${model} 的${label}`}
            aria-describedby={costId}
            onClick={() => void start(key)}
          >
            {running === key ? `${label}检测中…` : `检测${label}`}
          </Button>
        ))}
      </div>
      <div aria-live="polite">
        {MODES.map(({ key, label }) => {
          const result = results[key]
          if (!result) return null
          const { limit } = result
          const note = result.notes[key] ?? result.error
          return (
            <div key={key} className="model-capability-break mt-1">
              <p>
                {label} ·{' '}
                {key === 'tool_roundtrip'
                  ? result.results.tool_roundtrip
                    ? '已通过'
                    : '未确认'
                  : limit?.lowerBound
                    ? `已通过下界 ≥ ${limit.lowerBound.toLocaleString('zh-CN')} ${key === 'context_limit' ? '输入' : '输出'} tokens`
                    : '下界未确认'}
              </p>
              {key !== 'tool_roundtrip' ? (
                <p>
                  {limit?.upstreamMax && limit.upstreamKind
                    ? `上游明示${UPSTREAM[limit.upstreamKind]} ${limit.upstreamMax.toLocaleString('zh-CN')} tokens`
                    : '上游未明示上限'}
                </p>
              ) : null}
              {note ? <p className="text-fg-tertiary">{note}</p> : null}
            </div>
          )
        })}
      </div>
    </section>
  )
}
