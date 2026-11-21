import { bridge } from './bridge'

type BranchPoint = {
  role: 'user' | 'assistant'
  version: number
} & ({ key: string } | { ts: number; content: string })

type BranchResult =
  { ok: true; id: string; title: string; createdAt: number } | { ok: false; error: string }

export type BranchSession = (id: string, point: BranchPoint) => Promise<BranchResult>

export const branchSession: BranchSession = async (id, point) => {
  const fallback = { ok: false, error: '无法保存分支，原会话未修改' } as const
  try {
    return (await bridge?.branchSession?.(id, point)) ?? fallback
  } catch {
    return fallback
  }
}
