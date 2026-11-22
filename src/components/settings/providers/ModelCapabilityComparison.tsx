import { isNonChatModel } from '@/lib/providerModelMetadata'
import { probeConflict, probeLabel } from '@/lib/providerProbeApi'
import { STATUS_CLASS } from '@/lib/statusLanguage'
import { cn } from '@/lib/utils'
import {
  capabilityText,
  DETAILS_DIMS,
  manualCapability,
  modelKindLabel,
  probeDiagnostic,
  SUMMARY_DIMS,
  type CapabilityRowData,
} from './modelCapabilityDisplay'

import { ModelContextBudget } from './ModelContextBudget'

const OTHER_PROBE_DIMS = ['connection', 'usage', 'listed'] as const

export function CapabilityComparison({
  row,
  showProbe,
}: {
  row: CapabilityRowData
  showProbe: boolean
}) {
  const { info, metadata, probe, stale, staleProbe } = row
  const official = info?.officialReference
  const kindLabel = modelKindLabel(metadata?.kind)
  const nonChat = isNonChatModel(metadata)
  const hasResult = SUMMARY_DIMS.some(
    ({ dim }) => dim !== 'context_window' && typeof probe?.results[dim] === 'boolean',
  )
  const status = probe
    ? hasResult
      ? '已有结果'
      : '未确认'
    : nonChat
      ? '不适用（聊天能力探测）'
      : stale
        ? '结果已过期，请重测'
        : '未确认（尚未实测）'
  const diagnostic = probeDiagnostic(probe)

  return (
    <>
      {official ? (
        <div className="model-capability-break text-fg-secondary">
          <p>
            <a href={official.docsUrl} target="_blank" rel="noreferrer" className="underline">
              OpenAI 官方参考
            </a>
            {' · 中转站上限未验证'}
          </p>
          <p>
            上下文 {capabilityText(official.context_window)} · 最大输入{' '}
            {capabilityText(official.max_input)} · 最大输出 {capabilityText(official.max_output)}{' '}
            tokens
            {' · 图片输入：'}
            {capabilityText(official.vision)}
          </p>
          <p>能力随 API 端点而异，中转站以所配接口的实测为准。</p>
        </div>
      ) : null}
      {kindLabel ? <p className="text-fg-secondary">模型类型：{kindLabel}（服务商声明）</p> : null}
      {showProbe ? (
        <div className="model-capability-break text-fg-secondary">
          <p>
            实测状态 · {status}
            {probe && probe.at > 0 ? ` · ${new Date(probe.at).toLocaleString('zh-CN')}` : ''}
            {!probe && staleProbe && staleProbe.at > 0
              ? ` · 上次实测 ${new Date(staleProbe.at).toLocaleString('zh-CN')}`
              : ''}
          </p>
          {diagnostic ? <p>实测失败原因：{diagnostic}</p> : null}
        </div>
      ) : null}
      <table className="model-capability-comparison w-full table-fixed text-left text-fg-secondary">
        <caption className="sr-only">
          模型能力声明与来源{showProbe ? '、最近实测' : ''}
          {metadata ? '、服务商声明' : ''}
        </caption>
        <thead>
          <tr>
            <th scope="col">能力</th>
            <th scope="col">现有声明</th>
            {showProbe ? <th scope="col">最近实测</th> : null}
            {metadata ? <th scope="col">服务商声明</th> : null}
          </tr>
        </thead>
        <tbody>
          {DETAILS_DIMS.map(({ dim, label }) => {
            const manual = manualCapability(row, dim)
            const declared = manual ?? info?.caps[dim]
            const numeric = dim === 'context_window' || dim === 'max_output'
            const measured = numeric ? undefined : probe?.results[dim]
            const claimed = metadata?.[dim]
            const clear = typeof measured === 'boolean'
            const source = manual === undefined ? info?.source[dim] : 'override'
            const conflict = probeConflict(declared, measured)
            const matchingOverride = clear && source === 'override' && declared === measured
            const note = !numeric && probe?.notes[dim]
            return (
              <tr key={dim}>
                <th scope="row">{label}</th>
                <td>
                  <span>{capabilityText(declared)}</span>
                  {typeof declared === 'number' ? ' tokens' : ''}
                  {source === 'override' ? (
                    <span className="block text-fg-tertiary">手动</span>
                  ) : null}
                  {source === 'preset' ? (
                    <span className="block text-fg-tertiary">内置预设</span>
                  ) : null}
                </td>
                {showProbe ? (
                  <td>
                    {numeric ? '未测试' : capabilityText(measured)}
                    {clear && !matchingOverride ? (
                      <span className="block text-fg-tertiary">实测未采纳</span>
                    ) : null}
                    {conflict ? (
                      <span className={cn('block', STATUS_CLASS.warning.text)}>与声明冲突</span>
                    ) : null}
                    {note ? <span className="block text-fg-tertiary">{note}</span> : null}
                  </td>
                ) : null}
                {metadata ? (
                  <td>
                    {claimed === undefined ? '未声明' : capabilityText(claimed)}
                    {typeof claimed === 'number' ? ' tokens' : ''}
                  </td>
                ) : null}
              </tr>
            )
          })}
        </tbody>
      </table>
      <ModelContextBudget row={row} />
      {info?.presetNote ? (
        <p className="model-capability-break text-fg-secondary">预设依据：{info.presetNote}</p>
      ) : null}
      {showProbe && probe ? (
        <div className="model-capability-break space-y-0.5 text-fg-tertiary">
          {OTHER_PROBE_DIMS.map((dim) => {
            const value = probe.results[dim]
            const note = dim === 'connection' && diagnostic ? undefined : probe.notes[dim]
            if (typeof value !== 'boolean' && !note) return null
            const label = probeLabel(dim)
            const result = value === true ? '已确认' : value === false ? '未检测到' : '未确认'
            return (
              <p key={dim}>
                {label}：{result}
                {note ? ` · ${note}` : ''}
              </p>
            )
          })}
        </div>
      ) : null}
    </>
  )
}
