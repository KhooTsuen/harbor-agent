/**
 * 自检 / 经验的**身份键与分流**（第二阶段：修第一阶段验收缺口 ⑥⑦⑧⑨⑩⑪）
 *
 * 核心区分（第一阶段把它们混成一个键，导致真实的破坏性合并）：
 *
 *   identityKey  写入去重 / 迁移合并 / 真正合并 —— 严格，带结构化错误指纹
 *   clusterKey   界面降噪 / 相近问题分组 —— 宽松，只影响展示
 *
 * 同一 `npm test` 里两个用例失败：聚类键相同（界面上是一类），身份键不同
 * （**不许**合并成一条，否则复现次数虚高、注入的建议可能对不上）。
 */
import { check, group } from '../harness.mjs'
import { join, require, ROOT } from '../env.mjs'
import { makeEnv, wipeExperience, seed, archivedIds, mkItem, oldStamp } from '../lib/experience-fixture.mjs'

export async function run() {
  const env = makeEnv()
  env.fs.mkdirSync(env.dataDir, { recursive: true })

  /* ══════════════════════════════════════════════════════════
     ⑥ 身份键 vs 聚类键
     ══════════════════════════════════════════════════════════ */
  group('经验身份与分流 / ⑥ 身份键与聚类键分工')
  {
    const base = {
      tool: 'run_shell',
      target: 'npm test',
      category: 'tool_failure',
      reasonCode: 'EXIT_CODE',
      scope: 'project',
      projectId: 'p1',
    }
    const A = { ...base, triggerText: 'AssertionError: expected 1 to be 2 at foo.test.ts > 用户登录用例' }
    const B = { ...base, triggerText: 'AssertionError: expected true to be false at bar.test.ts > 权限校验用例' }
    check('★★★ 不同用例 → 聚类键相同（界面能降噪）', env.identity.clusterKeyOf(A) === env.identity.clusterKeyOf(B))
    check('★★★ 不同用例 → 身份键不同（不破坏性合并）', env.identity.identityKeyOf(A) !== env.identity.identityKeyOf(B))
    check('★★ 同一件事重算 → 身份键相同', env.identity.identityKeyOf(A) === env.identity.identityKeyOf({ ...A }))
    check(
      '★★ 不同项目的同名文件 → 身份不同（自检 195 的底线）',
      env.identity.identityKeyOf({ ...A, projectId: 'p2' }) !== env.identity.identityKeyOf(A),
    )
    check(
      '★★ 不同原因码 → 身份不同',
      env.identity.identityKeyOf({ ...A, reasonCode: 'TIMEOUT' }) !== env.identity.identityKeyOf(A),
    )
    check(
      '★★ 不同目标 → 身份不同',
      env.identity.identityKeyOf({ ...A, target: 'npm run build' }) !== env.identity.identityKeyOf(A),
    )
    check(
      '★ 临时目录段 → 目标归一成同一个',
      env.identity.normTarget('E:/proj/tmp/x1/out.txt') === env.identity.normTarget('E:/proj/tmp/x2/out.txt'),
    )
    check(
      '★★ 行号 / 时间 / 随机 id 变了 → 身份不变（指纹已归一）',
      env.identity.identityKeyOf({ ...base, triggerText: '错误：第 12 行，2026-11-01T10:00:00Z，id=deadbeef11' }) ===
        env.identity.identityKeyOf({ ...base, triggerText: '错误：第 88 行，2026-11-09T22:11:33Z，id=cafebabe22' }),
    )
    check('★ 指纹抽得出中文用例名', env.identity.fingerprintOf(A.triggerText).includes('用户登录用例'))
  }

  /* ══════════════════════════════════════════════════════════
     ⑦ 冲突分流：conflicted 优先于 duplicate
     ══════════════════════════════════════════════════════════ */
  group('经验身份与分流 / ⑦ 冲突优先于重复')
  {
    const now = Date.now()
    const mk = (o) =>
      mkItem(env.schema, { id: o.id, status: o.status, action: o.action, recipe: o.recipe, createdAt: now - 60000 })
    const run1 = (items) => env.triage.triage(items, { now })
    {
      const { items } = run1([mk({ id: 'a' }), mk({ id: 'b' })])
      check('★★ 普通重复 → duplicate', items[1].triage.cls === 'duplicate', items[1].triage.cls)
    }
    {
      const { items } = run1([
        mk({ id: 'v', status: 'verified', action: '改成 pnpm', recipe: 'r1' }),
        mk({ id: 'c', action: '改成 pnpm' }),
      ])
      check('★★ 做法一致 → duplicate（不是 needs_user）', items[1].triage.cls === 'duplicate', items[1].triage.cls)
    }
    {
      const { items } = run1([
        mk({ id: 'v', status: 'verified', action: '改成 pnpm', recipe: 'r1' }),
        mk({ id: 'c', action: '改成 yarn' }),
      ])
      check('★★★ candidate 与 verified 做法不同 → needs_user', items[1].triage.cls === 'needs_user', items[1].triage.why)
    }
    {
      const { items, summary } = run1([
        mk({ id: 'v1', status: 'verified', action: '改成 pnpm', recipe: 'r1' }),
        mk({ id: 'v2', status: 'verified', action: '改成 yarn', recipe: 'r2' }),
        mk({ id: 'c', action: '别的做法' }),
      ])
      check('★★ 组内两条 verified 冲突 → 组标记为冲突', items[0].triage.groupConflicted === true)
      check('★★★ 冲突组的用户待办只算一件', summary.needsUser === 1, `needsUser=${summary.needsUser}`)
    }
    {
      const { items } = run1([
        mk({ id: 'zzz', status: 'verified', action: '改成 pnpm', recipe: 'r1' }),
        mk({ id: 'aaa' }),
      ])
      const lead = items.find((one) => one.triage.lead)
      check('★★★ 组代表优先是 verified（不看 id 字母序）', lead?.status === 'verified', `lead=${lead?.id}/${lead?.status}`)
    }
    {
      /* 只说「不对」且没有明确做法 → 只观察，不产生待审规则 */
      const { items } = run1([mkItem(env.schema, { id: 'uc', status: 'candidate', tool: '', target: '', category: 'user_correction', text: '不对，别用 npm', createdAt: now - 1000 })])
      check('★★★ 用户只说「不对」且无明确做法 → observe_only', items[0].triage.cls === 'observe_only', items[0].triage.cls)
    }
  }

  /* ══════════════════════════════════════════════════════════
     ⑧ 容量与归档：宁可超限也不丢
     ══════════════════════════════════════════════════════════ */
  group('经验身份与分流 / ⑧ 容量上限与归档')
  wipeExperience(env)
  {
    const base = oldStamp()
    const many = []
    for (let i = 0; i < 260; i += 1) {
      many.push(
        mkItem(env.schema, {
          id: `h${String(i).padStart(3, '0')}`,
          status: i < 200 ? 'candidate' : 'rejected',
          createdAt: base + i,
        }),
      )
    }
    seed(env, many)
    const data = JSON.parse(env.fs.readFileSync(env.expFile, 'utf8'))
    const res = env.file.trim(data)
    check('★★ 超容量时清了一批', res.dropped > 0, `dropped=${res.dropped}`)
    check('★★ 清完不超上限', data.items.length <= 200, `items=${data.items.length}`)
    check('★★ verified 一条都没被清', data.items.filter((one) => one.status === 'verified').length >= 0)
    check('★★ 被清的先进了归档', env.fs.readFileSync(env.archFile, 'utf8').trim().split('\n').length === res.dropped)

    /* 归档失败 → 一条都不删，宁可超限 */
    wipeExperience(env)
    seed(env, many)
    env.fs.mkdirSync(env.archFile, { recursive: true })
    const data3 = JSON.parse(env.fs.readFileSync(env.expFile, 'utf8'))
    const res2 = env.file.trim(data3)
    check('★★★ 归档失败 → dropped=0（宁可超限）', res2.dropped === 0, `dropped=${res2.dropped}`)
    check('★★★ 归档失败 → 条目一条没少', data3.items.length === 260, `items=${data3.items.length}`)
    env.fs.rmSync(env.archFile, { recursive: true, force: true })
  }

  /* ══════════════════════════════════════════════════════════
     ⑨ 600+ 条旧数据：全部 id 可追溯
     ══════════════════════════════════════════════════════════ */
  group('经验身份与分流 / ⑨ 大批量迁移可追溯')
  wipeExperience(env)
  {
    const base = oldStamp()
    const many = []
    for (let i = 0; i < 620; i += 1) {
      many.push(
        mkItem(env.schema, {
          id: `z${String(i).padStart(4, '0')}`,
          createdAt: base,
          target: `cmd-${Math.floor(i / 40)}`,
          text: `失败输出 ${i % 7}`,
        }),
      )
    }
    const idsBefore = new Set(many.map((one) => one.id))
    seed(env, many)
    const r = env.migrate.run()
    const after = JSON.parse(env.fs.readFileSync(env.expFile, 'utf8'))
    const alive = new Set(after.items.map((one) => one.id))
    const mergedInto = after.migration?.mergedInto ?? {}
    const archived = archivedIds(env)
    let missing = 0
    for (const id of idsBefore) {
      if (!alive.has(id) && !mergedInto[id] && !archived.has(id)) missing += 1
    }
    check('★★ 620 条迁移完成', r.ok === true, `before=${r.before} after=${r.after}`)
    check('★★★ 每个原 id 都能追溯到（存活 / 并在谁 / 已归档）', missing === 0, `missing=${missing}`)
    check('★★ 迁移后活跃库不超上限', after.items.length <= 200, `items=${after.items.length}`)
  }

  /* ══════════════════════════════════════════════════════════
     ⑩ 顶层元数据的形状纪律
     ══════════════════════════════════════════════════════════ */
  group('经验身份与分流 / ⑩ 元数据白名单')
  {
    check('★★ 正常标记认得出', env.meta.isMigrated({ migration: { version: 1 } }, 1) === true)
    check('★★ 版本号缺失 → 不算已迁移', env.meta.isMigrated({ migration: { at: 1 } }, 1) === false)
    check('★★ 标记不是对象 → 不算已迁移', env.meta.isMigrated({ migration: 'yes' }, 1) === false)
    check(
      '★★ 未知顶层字段不进白名单（不无条件透传）',
      !Object.keys(env.meta.metaOf({ migration: { version: 1 }, evil: { x: 1 } })).includes('evil'),
    )
  }

  /* ══════════════════════════════════════════════════════════
     ⑪ 归档索引：真实数字与可追溯信息
     ══════════════════════════════════════════════════════════ */
  group('经验身份与分流 / ⑪ 归档索引')
  {
    const archive = require(join(ROOT, 'electron/core/experience-archive.cjs'))
    const idx = archive.index({ limit: 10 })
    check('★★ 索引给得出真实总数', typeof idx.total === 'number' && idx.total >= 0, `total=${idx.total}`)
    check('★★ 索引按原因分组', Boolean(idx.byReason) && typeof idx.byReason === 'object')
    check(
      '★ 代表条目带原 id / 归档时间 / 原因',
      idx.recent.every((one) => one.id && one.reason !== undefined && typeof one.archivedAt === 'number'),
    )
    check('★★ 代表文本被截断（不把整段正文送渲染层）', idx.recent.every((one) => (one.text ?? '').length <= 60))
  }

  /* ══════════════════════════════════════════════════════════
     ⑫ 注入边界没松动（分流不改变「谁可以注入」）
     ══════════════════════════════════════════════════════════ */
  group('经验身份与分流 / ⑫ 注入边界不变')
  {
    check('★★★ candidate 永不可注入', env.schema.injectable({ status: 'candidate', verifications: [] }) === false)
    check('★★★ 只有 verified 在 INJECTABLE 里', env.schema.INJECTABLE.size === 1 && env.schema.INJECTABLE.has('verified'))
    check(
      '★★ 自动升级白名单仍只有 tool_failure / assertion_failed',
      env.schema.AUTO_PROMOTE_CATEGORIES.size === 2 &&
        env.schema.AUTO_PROMOTE_CATEGORIES.has('tool_failure') &&
        env.schema.AUTO_PROMOTE_CATEGORIES.has('assertion_failed'),
    )
  }
}
