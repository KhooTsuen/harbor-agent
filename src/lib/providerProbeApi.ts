import type { ModelProbeResult } from '@/types/backend'
import { ModelProbeResultSchema, type ModelProbeMode } from '@/lib/schemas'

/* ══════════════════════════════════════════════════════════════
   能力探测（**实测**）的桥包装

   约定照 `artifactApi.ts`：**失败不抛异常**，一律返回 `{ ok:false, error }` ——
   这是设置页上的一个按钮，抛出去只会变成「整块界面出错」。

   ★ 这里只做两件事：取实测结果、把「声明」与「实测」的**不一致**算出来。
     真正的请求在内核（`electron/core/model-probe.cjs`）—— 它只影响提示、不改请求形状，
     也不替用户下结论（结论摆出来给人看）。
   ══════════════════════════════════════════════════════════════ */

export type ProbeDim = keyof ModelProbeResult['results']

const PROBE_LABELS: Record<ProbeDim, string> = {
  connection: '连接',
  tool_call: '工具调用',
  tool_roundtrip: '工具续轮',
  vision: '图片',
  streaming: '流式',
  usage: '用量回传',
  listed: '在模型清单里',
}

/** 维度的人话 */
export function probeLabel(dim: ProbeDim): string {
  return PROBE_LABELS[dim]
}

/** 实测一个模型。桥不在（老版本内核）也返回一句人话，不抛 */
export async function probeProviderModel(
  providerId: string,
  model: string,
  mode?: ModelProbeMode,
): Promise<ModelProbeResult> {
  const empty = { ok: false, at: Date.now(), providerId, model, mode, results: {}, notes: {} }
  const bridge = window.workbench
  if (!bridge?.probeProvider) return { ...empty, error: '这个版本的内核还没有能力探测' }
  if (mode && !bridge.providerProbeModes) return { ...empty, error: '这个版本的内核还没有专项检测' }

  try {
    const response =
      mode === undefined
        ? await bridge.probeProvider(providerId, model)
        : await bridge.probeProvider(providerId, model, mode)
    const parsed = ModelProbeResultSchema.safeParse(response)
    if (!parsed.success || parsed.data.providerId !== providerId || parsed.data.model !== model) {
      return { ...empty, error: '收到无法识别的检测结果' }
    }
    if (parsed.data.mode !== mode && (parsed.data.ok || parsed.data.mode !== undefined)) {
      return { ...empty, error: '内核没有返回所选类型的检测结果' }
    }
    return parsed.data
  } catch {
    return { ...empty, error: '检测请求中断，请稍后重试' }
  }
}

/** 双方都有明确布尔值时才比较。 */
export function probeConflict(declared: unknown, measured: unknown): boolean {
  return typeof declared === 'boolean' && typeof measured === 'boolean' && declared !== measured
}
