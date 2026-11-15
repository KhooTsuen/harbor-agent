/**
 * 自检 / 经验分流与候选归并（第一阶段：人工待办降噪）
 *
 * ── 这一组钉什么 ───────────────────────────────────────────────
 *
 * 用户看到的问题是「设置页说 643 条经验在等你处理」，而其中绝大多数
 * 既不需要他决定、也不是新的问题。这一组钉四件事：
 *
 *   ① **同一根因只算一条活**：行号 / 时间 / 临时路径 / 随机 ID 变化不产生新待办
 *   ② **不同项目、不同原因码、不同目标不许误合并**（不能为了降噪把真问题合掉）
 *   ③ **超窗的候选退出活跃待办**（stale），但没有验证证据的观察仍可追溯
 *   ④ **角标口径是 needs_user，不是 candidate 总数**
 *
 * 外加两条安全边界（不能因为降噪而松动）：
 *   ⑤ candidate 永不注入；⑥ 高风险 / 用户纠正不会因为「有验证器」就自动升级
 *
 * 全部纯函数、不依赖真实数据（夹具走生产入口 `featureOf` / `groupKeyOf`）。
 */
import { check, group } from '../harness.mjs'
import { ROOT, join, require } from '../env.mjs'

export async function run() {
  const triage = require(join(ROOT, 'electron/core/experience-triage.cjs'))
  const schema = require(join(ROOT, 'electron/core/experience-schema.cjs'))
  const write = require(join(ROOT, 'electron/core/experience-store-write.cjs'))

  const now = Date.UTC(2026, 10, 15, 4, 0, 0)
  const HOUR = 3600 * 1000
  const mk = (over) => ({
    id: `exp_${Math.random().toString(36).slice(2, 8)}`,
    status: 'candidate',
    scope: 'project',
    projectId: 'p1',
    sessionId: '',
    tool: 'run_shell',
    category: 'tool_failure',
    reasonCode: 'EXIT_CODE',
    target: 'npm test',
    triggerText: '退出码非 0',
    reproductions: 1,
    verifications: [],
    contradictions: [],
    history: [],
    createdAt: now - HOUR,
    updatedAt: now - HOUR,
    ...over,
  })

  /* ══════════════════════════════════════════════════════════
     ① 同一根因：文本差异不产生新待办
     ══════════════════════════════════════════════════════════ */
  group('经验分流 / ① 同一根因只算一条活')

  const a = mk({ triggerText: '错误：退出码 1，第 12 行' })
  const b = mk({ triggerText: '错误：退出码 1，第 87 行' })
  check('★★★ 只差行号 → 同一个组键', triage.groupKeyOf(a) === triage.groupKeyOf(b), triage.groupKeyOf(a))

  const t1 = triage.triage([a, b], { now })
  const lead = t1.items.find((x) => x.triage.lead)
  const dup = t1.items.find((x) => !x.triage.lead)
  check('★★★ 两条里只有一条是「代表」（另一条是 duplicate）', Boolean(lead) && dup?.triage.cls === 'duplicate', JSON.stringify([lead?.triage?.cls, dup?.triage?.cls]))
  check('★ 组大小如实报 2', lead?.triage.groupSize === 2, String(lead?.triage.groupSize))

  const tmpA = mk({ target: 'E:/proj/tmp/run1/out.txt' })
  const tmpB = mk({ target: 'E:/proj/tmp/run2/out.txt' })
  check('★★ 只差临时目录 → 同一个组键（不然每次执行都是一条待办）', triage.groupKeyOf(tmpA) === triage.groupKeyOf(tmpB), triage.normTarget(tmpA.target))

  /* ══════════════════════════════════════════════════════════
     ② 不许误合并
     ══════════════════════════════════════════════════════════ */
  group('经验分流 / ② 不该合并的绝不合并')

  const fileA = mk({ projectId: 'p1', tool: 'read_file', reasonCode: 'FILE_NOT_FOUND', target: 'a/x.txt' })
  const fileB = mk({ projectId: 'p2', tool: 'read_file', reasonCode: 'FILE_NOT_FOUND', target: 'b/x.txt' })
  check('★★★ 不同项目的同名文件 → 不同组（自检 195 的既有底线）', triage.groupKeyOf(fileA) !== triage.groupKeyOf(fileB))
  check('★★★ 同项目不同文件 → 不同组', triage.groupKeyOf(fileA) !== triage.groupKeyOf(mk({ projectId: 'p1', tool: 'read_file', reasonCode: 'FILE_NOT_FOUND', target: 'a/y.txt' })))
  check('★★ 不同原因码 → 不同组（EXIT_CODE 与 TIMEOUT 不是一件事）', triage.groupKeyOf(mk({ reasonCode: 'EXIT_CODE' })) !== triage.groupKeyOf(mk({ reasonCode: 'TIMEOUT' })))
  check('★★ 不同目标（不同命令）→ 不同组', triage.groupKeyOf(mk({ target: 'npm test' })) !== triage.groupKeyOf(mk({ target: 'npm run build' })))
  check('★★ global 与 project 作用域 → 不同组', triage.groupKeyOf(mk({ scope: 'global', projectId: '' })) !== triage.groupKeyOf(mk({ scope: 'project' })))

  /* 特征不足时必须退回吃文本：user_correction 没有工具、目标也可能相同 */
  const ucA = mk({ tool: '', category: 'user_correction', reasonCode: '', target: '', triggerText: '别用 npm，用 pnpm' })
  const ucB = mk({ tool: '', category: 'user_correction', reasonCode: '', target: '', triggerText: '改之前先问我' })
  check('★★★ 无工具无目标的两条不同纠正 → 不同组（不能把两件事说成一件）', triage.groupKeyOf(ucA) !== triage.groupKeyOf(ucB), triage.groupKeyOf(ucA))
  check('★ 同一条纠正重复出现 → 同组', triage.groupKeyOf(ucA) === triage.groupKeyOf({ ...ucA, id: 'other' }))

  /* ══════════════════════════════════════════════════════════
     ③ 超窗 → stale，退出活跃待办
     ══════════════════════════════════════════════════════════ */
  group('经验分流 / ③ 过期候选退出待办')

  const old = mk({ createdAt: now - 100 * HOUR, updatedAt: now - 100 * HOUR })
  check('★★★ 超 48 小时 → stale', triage.triage([old], { now }).items[0].triage.cls === 'stale', triage.triage([old], { now }).items[0].triage.why)
  check('★★ 窗内的同一形状 → 不是 stale', triage.triage([mk({ createdAt: now - HOUR })], { now }).items[0].triage.cls !== 'stale')
  /*
   * 已验证的条目不受窗口影响（它已经有结论了）。
   * ★ 带上当前验证器版本：真实库里新验证的经验都有这两个字段，
   *   摘要口径「已验证并生效」只算**真能注入**的（见 schema.injectable）。
   */
  const vOld = mk({ status: 'verified', validatorId: 'tool_outcome', validatorVersion: 2, createdAt: now - 999 * HOUR })
  check('★★ verified 不参与分流（不因超窗被标 stale）', triage.triage([vOld], { now }).items[0].triage.cls === '')

  /* ══════════════════════════════════════════════════════════
     ④ 角标口径
     ══════════════════════════════════════════════════════════ */
  group('经验分流 / ④ 角标 = needs_user，不是候选总数')

  const many = [
    mk({ id: 'c1' }),
    mk({ id: 'c2' }),
    mk({ id: 'c3' }),
    vOld,
  ]
  const sum = triage.summaryOf(triage.triage(many, { now }).items)
  check('★★★ needsUser 不是候选条数', sum.needsUser !== 3, `needsUser=${sum.needsUser} 候选=3`)
  check('★★ 同一根因只算一次（c1/c2/c3 是一组）', sum.needsUser <= 1, String(sum.needsUser))
  check('★ verified 单独计数', sum.verified === 1, String(sum.verified))
  check(
    '★ 空库返回全 0（不是 null）',
    JSON.stringify(triage.summaryOf([])) ===
      JSON.stringify({
        observing: 0,
        autoVerifying: 0,
        verified: 0,
        reverify: 0,
        archived: 0,
        needsUser: 0,
        needsUserItems: 0,
        total: 0,
      }),
  )

  /* ══════════════════════════════════════════════════════════
     ⑤ 用户纠正 / 高风险：不会被自动验证吞掉
     ══════════════════════════════════════════════════════════ */
  group('经验分流 / ⑤ 涉及用户决定的不会被自动升级')

  const corr = mk({ tool: 'run_shell', category: 'user_correction', reasonCode: 'EXIT_CODE' })
  check('★★★ 用户纠正有验证器也**不进** auto_verify', triage.triage([corr], { now }).items[0].triage.cls !== 'auto_verify', triage.triage([corr], { now }).items[0].triage.cls)
  const perm = mk({ category: 'permission' })
  check('★★ 权限类不进 auto_verify', triage.triage([perm], { now }).items[0].triage.cls !== 'auto_verify')
  const highRisk = mk({ risk: 'high' })
  check('★★ 标了 high risk 的不进 auto_verify', triage.triage([highRisk], { now }).items[0].triage.cls !== 'auto_verify')

  /* 用户只说「不对」→ 没有做法 → 不打扰用户 */
  const noAction = mk({ tool: '', category: 'user_correction', reasonCode: '', target: '', triggerText: '不对', recommendedAction: '' })
  check('★★★ 只说「不对」且没有明确做法 → observe_only（不产生待审规则）', triage.triage([noAction], { now }).items[0].triage.cls === 'observe_only', triage.triage([noAction], { now }).items[0].triage.cls)

  /* 有人给做法之后才该问用户 */
  const withAction = { ...noAction, recommendedAction: '改用 pnpm' }
  check('★★ 有建议做法之后才进 needs_user', triage.triage([withAction], { now }).items[0].triage.cls === 'needs_user', triage.triage([withAction], { now }).items[0].triage.cls)

  /* ══════════════════════════════════════════════════════════
     ⑥ 写入键与视图键一致（硬约束 9）
     ══════════════════════════════════════════════════════════ */
  group('经验分流 / ⑥ 写入去重键 = 视图归并键')

  const feature = schema.featureOf({
    tool: 'run_shell',
    args: { command: 'npm test' },
    text: '错误：退出码 1，第 12 行',
    category: 'tool_failure',
    failure: { reasonCode: 'EXIT_CODE', category: 'tool_failure' },
  })
  const writeKey = write.candidateKey(feature, { scope: 'project', projectId: 'p1' })
  const viewKey = triage.groupKeyOf({
    scope: 'project',
    projectId: 'p1',
    tool: feature.tool,
    category: feature.category,
    reasonCode: feature.reasonCode,
    target: feature.target,
    triggerText: feature.text,
  })
  check('★★★ 同一件事在写入与视图两侧算出同一个键', writeKey === viewKey, `${writeKey} vs ${viewKey}`)

  const f2 = schema.featureOf({
    tool: 'run_shell',
    args: { command: 'npm test' },
    text: '错误：退出码 1，第 999 行',
    category: 'tool_failure',
    failure: { reasonCode: 'EXIT_CODE', category: 'tool_failure' },
  })
  check('★★★ 同根因不同行号 → 写入键相同（这才叫复现 +1）', write.candidateKey(f2, { scope: 'project', projectId: 'p1' }) === writeKey)

  /* ══════════════════════════════════════════════════════════
     ⑦ 安全边界没被降噪松动
     ══════════════════════════════════════════════════════════ */
  group('经验分流 / ⑦ 注入边界不变')

  check('★★★ candidate 永不可注入（分流不改这个结论）', !schema.injectable(mk({ status: 'candidate' })))
  check('★★★ 只有 verified 在 INJECTABLE 里', schema.INJECTABLE.size === 1 && schema.INJECTABLE.has('verified'))
  check('★★ 自动升级类别白名单仍只有 tool_failure / assertion_failed', schema.AUTO_PROMOTE_CATEGORIES.size === 2)
}
