/**
 * 自检 / 经验迁移的**数据安全**（第二阶段：修第一阶段验收缺口 ①②③④⑤）
 *
 * 每条都能重现旧行为，不是「再验一遍能跑」：
 *
 *   ① `load()` 把顶层 `migration` 读丢 → 「迁移→新增候选→重启」后永久重迁
 *   ② `archive()` 内部吞异常返回空串 → 「删了没留档」
 *   ③ 「归档写了、标记没留住」再重跑 → 重复追加同一批
 *   ④ 合并时 `reproductions` 减掉各自首次 → 复现次数偏小；history 被错误按 opportunityId 去重
 *   ⑤ 做法互斥的 verified 被静默合并 → 两套做法混成一条
 *
 * 全部走**生产入口**（`experience-store` / `experience-migrate` / `experience-store-file`）；
 * `fresh()` 清 require 缓存来模拟「进程重启」。
 *
 * 夹具与重启辅助在 `experience-fixture.mjs`（234 组也用它 —— 一份就够）。
 */
import { check, group } from '../harness.mjs'
import { makeEnv, wipeExperience, seed, archivedIds, mkItem, oldStamp } from '../lib/experience-fixture.mjs'

export async function run() {
  let env = makeEnv()
  env.fs.mkdirSync(env.dataDir, { recursive: true })

  /* ══════════════════════════════════════════════════════════
     ① 迁移标记必须活过「正常写入 + 重启」
     ══════════════════════════════════════════════════════════ */
  group('经验迁移修复 / ① 迁移标记持久化')
  wipeExperience(env)
  {
    const base = oldStamp()
    const items = []
    for (let i = 0; i < 6; i += 1) items.push(mkItem(env.schema, { id: `a${i}`, createdAt: base, repro: 2 }))
    items.push(mkItem(env.schema, { id: 'v1', status: 'verified', action: '改成 pnpm', recipe: 'r1' }))
    seed(env, items)

    const r1 = env.migrate.run()
    check('★★ 第一次迁移成功（有归并有归档）', r1.ok && r1.merged > 0, `merged=${r1.merged} archived=${r1.archived}`)
    const after1 = JSON.parse(env.fs.readFileSync(env.expFile, 'utf8'))
    check('★★ 迁移标记已写入文件头', Boolean(after1.migration && after1.migration.version >= 1))

    /* ★ 关键：正常写入走 load → 回写，旧实现正是在这里把标记读丢 */
    const added = env.store.addCandidate({
      feature: env.schema.featureOf({
        tool: 'read_file',
        category: 'tool_failure',
        failure: { reasonCode: 'FILE_NOT_FOUND' },
        text: '文件不存在：x.txt',
        args: { path: 'x.txt' },
      }),
      scope: 'project',
      projectId: 'p1',
    })
    check('★ 正常新增一条候选成功', added.ok === true)
    const afterWrite = JSON.parse(env.fs.readFileSync(env.expFile, 'utf8'))
    check('★★★ 写入之后迁移标记仍在（旧实现会丢）', Boolean(afterWrite.migration))

    const backups1 = env.fs.readdirSync(env.dataDir).filter((n) => n.startsWith('experiences.json.bak-')).length
    const lines1 = archivedIds(env).size

    env = makeEnv() /* 模拟进程重启 */
    const r2 = env.migrate.run()
    check('★★★ 重启后迁移仍 skipped', r2.ok === true && r2.skipped === true)
    check('★★ 重启后没有再次归并', r2.merged === 0, `merged=${r2.merged}`)
    check('★★ 重启后没有再次归档', r2.archived === 0, `archived=${r2.archived}`)
    const backups2 = env.fs.readdirSync(env.dataDir).filter((n) => n.startsWith('experiences.json.bak-')).length
    check('★ 备份数量没有增加', backups2 === backups1, `${backups1} → ${backups2}`)
    check('★ 归档条数没有增加', archivedIds(env).size === lines1, `${lines1} → ${archivedIds(env).size}`)
  }

  /* ══════════════════════════════════════════════════════════
     ② 归档失败必须阻止移除（原文件一个字节都不变）
     ══════════════════════════════════════════════════════════ */
  group('经验迁移修复 / ② 归档失败不删数据')
  wipeExperience(env)
  {
    const base = oldStamp()
    const items = []
    for (let i = 0; i < 4; i += 1) {
      items.push(mkItem(env.schema, { id: `b${i}`, createdAt: base, target: `cmd-${i}`, text: `失败 ${i}` }))
    }
    seed(env, items)
    const before = env.fs.readFileSync(env.expFile)
    /* 注入失败：把归档路径先占成一个目录 → appendFileSync 必然 EISDIR */
    env.fs.mkdirSync(env.archFile, { recursive: true })
    const r = env.migrate.run()
    check('★★★ 归档失败 → 明确返回 ok:false', r.ok === false, r.error ?? '')
    check('★★★ 原文件字节完全一致', Buffer.compare(before, env.fs.readFileSync(env.expFile)) === 0)
    const still = JSON.parse(env.fs.readFileSync(env.expFile, 'utf8'))
    check('★★★ 活跃条目一条没被移除', still.items.length === 4, `items=${still.items.length}`)
    check('★★★ 迁移标记没有被写入', !still.migration)

    env.fs.rmSync(env.archFile, { recursive: true, force: true })
    env = makeEnv()
    const retry = env.migrate.run()
    check('★★ 失败后可以安全重试', retry.ok === true && retry.archived > 0, `archived=${retry.archived}`)
  }

  /* ══════════════════════════════════════════════════════════
     ③ 半完成：「归档成功、落盘标记丢失」→ 重试不重复追加
     ══════════════════════════════════════════════════════════ */
  group('经验迁移修复 / ③ 同批重试不重复归档')
  wipeExperience(env)
  {
    const base = oldStamp()
    const items = []
    for (let i = 0; i < 3; i += 1) {
      items.push(mkItem(env.schema, { id: `c${i}`, createdAt: base, target: `cmd-${i}`, text: `失败 ${i}` }))
    }
    seed(env, items)
    const r1 = env.migrate.run()
    check('★★ 第一次迁移把 3 条写进归档', r1.ok === true && r1.archived === 3, `archived=${r1.archived}`)
    const lines1 = env.fs.readFileSync(env.archFile, 'utf8').trim().split('\n').length
    /* 模拟「归档写了、标记没留住」 */
    const data = JSON.parse(env.fs.readFileSync(env.expFile, 'utf8'))
    delete data.migration
    env.fs.writeFileSync(env.expFile, JSON.stringify(data))
    env = makeEnv()
    const r2 = env.migrate.run()
    const lines2 = env.fs.readFileSync(env.archFile, 'utf8').trim().split('\n').length
    check('★★★ 重试没有重复追加同一批', lines2 === lines1, `${lines1} → ${lines2}`)
    check('★★ 重试认出这批已归档（archived=0）', r2.ok === true && r2.archived === 0, `archived=${r2.archived}`)
  }

  /* ══════════════════════════════════════════════════════════
     ④ 合并语义：复现次数求和、history 按自身形状去重
     ══════════════════════════════════════════════════════════ */
  group('经验迁移修复 / ④ 合并语义')
  wipeExperience(env)
  {
    /* 用**近期**时间：合并后要留在活跃库才读得到 reproductions */
    const recent = Date.now() - 60 * 1000
    seed(env, [
      mkItem(env.schema, { id: 'd1', createdAt: recent, repro: 3 }),
      mkItem(env.schema, {
        id: 'd2',
        createdAt: recent + 1,
        repro: 5,
        /* ★ 两条**内容不同**的 history：合并后必须都在（旧代码按 opportunityId@at
           去重，history 没有那个字段 → 两条被当成同一件事吞掉一条） */
        history: [{ at: 2, from: 'candidate', to: 'suspended', why: '出现反例' }],
      }),
    ])
    const r = env.migrate.run()
    const after = JSON.parse(env.fs.readFileSync(env.expFile, 'utf8'))
    const lead = after.items[0]
    check('★★ 两条同身份合并成一条', after.items.length === 1 && r.merged === 1, `after=${after.items.length}`)
    check('★★★ 复现次数 = 3+5 = 8（不减各自首次）', lead && lead.reproductions === 8, `reproductions=${lead && lead.reproductions}`)
    check(
      '★★ history 按「时刻+从哪到哪+为什么」判重（它没有 opportunityId）',
      (lead?.history?.length ?? 0) >= 2,
      `n=${lead?.history?.length}`,
    )
  }

  /* ══════════════════════════════════════════════════════════
     ⑤ 做法冲突不得静默合并
     ══════════════════════════════════════════════════════════ */
  group('经验迁移修复 / ⑤ 做法冲突不合并')
  wipeExperience(env)
  {
    const base = oldStamp()
    seed(env, [
      mkItem(env.schema, { id: 'f1', status: 'verified', action: '改成 pnpm', recipe: 'r1', createdAt: base }),
      mkItem(env.schema, { id: 'f2', status: 'verified', action: '改成 yarn', recipe: 'r2', createdAt: base }),
    ])
    env.migrate.run()
    const after = JSON.parse(env.fs.readFileSync(env.expFile, 'utf8'))
    check('★★★ 两条做法互斥的 verified 都还在', after.items.length === 2, `after=${after.items.length}`)
    check(
      '★★ 冲突判据是「做法不一样」',
      env.identity.conflictOf({ recommendedAction: 'a' }, { recommendedAction: 'b' }).length > 0,
    )
    check('★ 做法相同时不算冲突', env.identity.conflictOf({ recommendedAction: 'a' }, { recommendedAction: 'a' }) === '')
    check(
      '★★ candidate 与 verified 做法冲突时，候选不被吞进 verified',
      (() => {
        wipeExperience(env)
        seed(env, [
          mkItem(env.schema, { id: 'k1', status: 'verified', action: '改成 pnpm', recipe: 'r1', createdAt: Date.now() - 1000 }),
          mkItem(env.schema, { id: 'k2', action: '改成 yarn', createdAt: Date.now() - 900 }),
        ])
        const r = env.migrate.run()
        const one = JSON.parse(env.fs.readFileSync(env.expFile, 'utf8'))
        void r
        return one.items.length === 2
      })(),
    )
  }
}
