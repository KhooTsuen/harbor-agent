/**
 * 经验自检的**共用夹具与重启辅助**（232 / 233 两组共用，避免各写一份）
 *
 * `makeEnv()` = 清掉 experience-* 的 require 缓存再重新 require —— 这就是
 * 「进程重启」在纯 Node 里的等价做法：模块内的缓存、元数据读取、迁移标记
 * 全部从头来。真实缺陷（`load()` 读丢 `migration`）正是只有在这种视角下才现形。
 *
 * 隔离：自检进程已把 `DIRS.data` 指到 `data/selftest-data`（见 paths.cjs），
 * 这里不另造数据根 —— 造第二个真相源必然漂。
 */
import { join, require, ROOT } from '../env.mjs'

/** 超窗（超过 48 小时验证窗口）的创建时刻 */
export function oldStamp() {
  return Date.now() - 72 * 3600 * 1000
}

/** 模拟进程重启：丢掉 experience-* 模块缓存后重新 require */
export function makeEnv() {
  const path = require('node:path')
  const fs = require('node:fs')
  const sep = path.sep
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${sep}electron${sep}core${sep}experience-`)) delete require.cache[key]
  }
  const dataDir = require(join(ROOT, 'electron/core/paths.cjs')).DIRS.data
  return {
    fs,
    path,
    dataDir,
    expFile: path.join(dataDir, 'experiences.json'),
    archFile: path.join(dataDir, 'experiences-archive.jsonl'),
    store: require(join(ROOT, 'electron/core/experience-store.cjs')),
    migrate: require(join(ROOT, 'electron/core/experience-migrate.cjs')),
    schema: require(join(ROOT, 'electron/core/experience-schema.cjs')),
    file: require(join(ROOT, 'electron/core/experience-store-file.cjs')),
    meta: require(join(ROOT, 'electron/core/experience-meta.cjs')),
    identity: require(join(ROOT, 'electron/core/experience-identity.cjs')),
    triage: require(join(ROOT, 'electron/core/experience-triage.cjs')),
  }
}

/** 清数据目录里与经验有关的文件（含备份 / 归档 / 目录注入残留） */
export function wipeExperience(env) {
  if (!env.fs.existsSync(env.dataDir)) return
  for (const one of env.fs.readdirSync(env.dataDir, { withFileTypes: true })) {
    if (!one.name.startsWith('experiences')) continue
    env.fs.rmSync(env.path.join(env.dataDir, one.name), { recursive: true, force: true })
  }
}

/** 造一条旧数据条目（夹具允许简写，但身份字段照生产形状） */
export function mkItem(schema, o) {
  const at = o.createdAt ?? Date.now() - 1000
  return {
    id: o.id,
    key: `k-${o.id}`,
    scope: 'project',
    projectId: o.projectId ?? 'p1',
    sessionId: '',
    status: o.status ?? 'candidate',
    tool: o.tool ?? 'run_shell',
    domain: 'shell',
    category: o.category ?? 'tool_failure',
    reasonCode: o.reasonCode ?? 'EXIT_CODE',
    target: o.target ?? 'npm test',
    triggerText: o.text ?? '退出码 1',
    tokens: [],
    causeHypothesis: '',
    causeSource: '',
    recommendedAction: o.action ?? '',
    recipe: { key: o.recipe ?? '', evidence: '', adoptedAt: 0 },
    risk: 'low',
    validatorId: 'tool_outcome',
    validatorVersion: 1,
    reproductions: o.repro ?? 1,
    verifications: o.verifications ?? [],
    contradictions: o.contradictions ?? [],
    injectedCount: 0,
    lastInjectedAt: 0,
    createdAt: at,
    updatedAt: at,
    lastSeenAt: at,
    history: o.history ?? [{ at: 1, from: '', to: 'candidate', why: '观察到失败' }],
  }
}

/** 把条目写进隔离库文件 */
export function seed(env, items) {
  env.fs.mkdirSync(env.dataDir, { recursive: true })
  env.fs.writeFileSync(env.expFile, JSON.stringify({ version: 1, items }, null, 2))
}

/** 归档文件里的条目 id 集合（坏行跳过） */
export function archivedIds(env) {
  const ids = new Set()
  if (!env.fs.existsSync(env.archFile)) return ids
  if (!env.fs.statSync(env.archFile).isFile()) return ids
  for (const line of env.fs.readFileSync(env.archFile, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row?.item?.id) ids.add(row.item.id)
    } catch {
      /* 坏行跳过 */
    }
  }
  return ids
}
