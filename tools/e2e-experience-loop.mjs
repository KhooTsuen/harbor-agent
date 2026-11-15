/*
 * 真机端到端：**经验修复闭环在真实执行里成立吗**。为什么必须真机：`193`/`195`/`196` 在纯
 * Node 里直接调内核函数，只能证明「判据写得对」，证明不了「真跑一遍工具调用时链还在」
 * （2026-11-02 出过接线断了、自检全绿的事故）。链路全真，只有模型是假的：
 * 真 Electron（源码树）→ 真界面 → CDP 发消息 → 真 chat → 真 loop.cjs → 真 tool-runner
 * → 真 read_file/write_file → 真 experience-loop → 真 data/experiences.json。
 *
 * 剧本（假上游按轮次交替发调用，见 tools/fake-upstream-experience.mjs）：
 *   ① read_file 失败（文件被删）→ 落 candidate，且提示里没有它
 *   ② write_file 建同一文件（repair）→ read_file 成功（verifier）→ 计 1 次验证
 *   ③ 同一请求最多计一次（防刷闸）→ 仍停在 candidate
 *   ④ 再删文件 → 再失败 → 验证次数不涨（失败不是验证）
 *
 * 判据读的是**磁盘上的 experiences.json** 与**真实 DOM**，不是自己拼的对象。
 *   node tools/e2e-experience-loop.mjs
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { connect, sleep, findPageTarget, evaluate } from './shot/cdp.mjs'
import { NEW_CHAT, SEND } from './shot/ui-selectors.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const BIN = resolve(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
const ISO = resolve(ROOT, 'data', 'unit-test-data')
const CONF = resolve(ISO, 'config.json')
const CRED = resolve(ISO, 'credentials.json')
const EXP = resolve(ISO, 'experiences.json')
const WORK = resolve(ISO, 'workspace')
const FLAG = resolve(WORK, 'harbor-e2e-flag.txt')
const PORT = 9383
const FAKE_PORT = 9983
const SHOT = resolve(ROOT, 'shots', 'electron', 'experience-loop.png')

const results = []
const rec = (name, pass, detail) => {
  results.push({ name, pass })
  console.log(`  ${pass ? '✓' : '✗'} ${name} —— ${detail}`)
}

mkdirSync(ISO, { recursive: true })
mkdirSync(WORK, { recursive: true })
const confBackup = existsSync(CONF) ? readFileSync(CONF, 'utf8') : null
const credBackup = existsSync(CRED) ? readFileSync(CRED, 'utf8') : null
const cfg = JSON.parse(readFileSync(resolve(ROOT, 'data', 'config.json'), 'utf8'))
cfg.providers[0].baseUrl = `http://127.0.0.1:${FAKE_PORT}/v1-experience`
/*
 * 会话里可能记着别的模型名（`deepseek-flash` 之类，来自上一次真机验收的 UI 状态）。
 * 它不在供应商的模型列表里时，渲染层会**直接拒发**（「所选模型没有可用连接」），
 * 于是脚本点发送什么也没发生 —— 这不是本次要验的东西，所以把候选模型都挂上。
 */
cfg.providers[0].models = [...new Set([...(cfg.providers[0].models ?? []), 'deepseek-chat', 'deepseek-flash'])]
cfg.security = { ...(cfg.security ?? {}), network: { ...(cfg.security?.network ?? {}), mode: 'allow' } }
/* 权限 full：这条 e2e 验的是经验闭环，不是「确认卡拦没拦住」——
   ask 档会让 run_shell 先弹卡，脚本没点它 → 命令根本没跑（2026-11-02 踩过） */
cfg.tools = { ...(cfg.tools ?? {}), permission: 'full' }
writeFileSync(CONF, JSON.stringify(cfg, null, 2))
writeFileSync(
  CRED,
  JSON.stringify(
    {
      version: 1,
      backend: 'plain',
      entries: { [cfg.providers[0].credentialRef]: { value: 'sk-e2e', updatedAt: Date.now() } },
    },
    null,
    2,
  ),
)

/* 每条验收都从空库、没有标志文件开始 */
rmSync(EXP, { force: true })
rmSync(FLAG, { force: true })

const restoreData = () => {
  try {
    if (confBackup === null) rmSync(CONF, { force: true })
    else writeFileSync(CONF, confBackup)
    if (credBackup === null) rmSync(CRED, { force: true })
    else writeFileSync(CRED, credBackup)
  } catch {
    /* ignore */
  }
}

/** 读盘上的经验库（真文件，不是内存） */
const readExp = () => {
  try {
    const parsed = JSON.parse(readFileSync(EXP, 'utf8'))
    return Array.isArray(parsed.items) ? parsed.items : []
  } catch {
    return []
  }
}
/** 库里「读那个标志文件」的经验（`read_file`，target 是文件路径） */
const shellItem = () => readExp().find((item) => item.tool === 'read_file') ?? null

const upstream = spawn(process.execPath, [resolve(ROOT, 'tools', 'fake-upstream.mjs')], {
  cwd: ROOT,
  env: {
    ...process.env,
    FAKE_PORT: String(FAKE_PORT),
    FAKE_EXPERIENCE_ROUNDS: '40',
    FAKE_EXPERIENCE_PACE_MS: '1200',
    /* 绝对路径：`run_shell` 会在**会话的工作目录**里跑（实测会继承上一次的目录），
       相对路径会被解析到那边去 → 命令永远找不到标志文件、永远失败（2026-11-02 真机逮到） */
    FAKE_EXPERIENCE_FLAG: FLAG,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
upstream.stdout.on('data', (b) => process.stdout.write(`  [上游] ${b}`))
upstream.stderr.on('data', (b) => process.stderr.write(`  [上游err] ${b}`))

const app = spawn(BIN, ['.', `--remote-debugging-port=${PORT}`], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, HARBOR_UNIT_TEST: '1' },
})
const killApp = () => spawn('taskkill', ['/pid', String(app.pid), '/T', '/F'], { stdio: 'ignore' })

const fillExpr = (text) =>
  `(function(){const ta=document.querySelector('textarea');if(!ta)return 0;const s=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ta),'value').set;s.call(ta, ${JSON.stringify(text)});ta.dispatchEvent(new Event('input',{bubbles:true}));return ta.value.length})()`
const READ_RUNS = `(function(){const rows=[...document.querySelectorAll('[data-run-status]')];return rows.map(r=>({status:r.getAttribute('data-run-status'),text:(r.textContent||'').trim().slice(0,160)}))})()`
const READ_BODY = `(function(){const m=document.querySelector('main')||document.body;return (m.textContent||'').replace(/\\s+/g,' ').slice(-4000)})()`

/** 等某个条件成立（每 700ms 轮询），返回是否等到了 */
async function waitFor(label, fn, ms = 90000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await sleep(700)
  }
  console.log(`  （等超时：${label}）`)
  return null
}

let cdp
try {
  await sleep(1500)
  const target = await findPageTarget(PORT, { timeoutMs: 45000 })
  cdp = await connect(target.webSocketDebuggerUrl)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  const ev = (expr, label) => evaluate(cdp, expr, { label })

  const ready = await waitFor('界面就绪', () => ev(`!!document.querySelector('textarea')`, '等输入框'), 30000)
  rec('界面就绪（有输入框）', Boolean(ready), ready ? 'textarea 出现' : '30 秒没等到')
  if (!ready) throw new Error('界面没起来')

  await ev(NEW_CHAT, '新建对话')
  await sleep(1200)
  await ev(fillExpr('帮我确认一下那个标志文件在不在'), '填输入框')
  await sleep(300)
  rec('发送按钮可点', (await ev(SEND, '点发送')) === true, '已点发送')

  /* ── ① 第一次真失败 → candidate，且提示里没有它 ── */
  const born = await waitFor('第一条候选落盘', () => {
    const item = shellItem()
    return item && item.status === 'candidate' ? item : null
  })
  rec(
    '★★ 真失败落成 candidate（磁盘上的 experiences.json 里读出来的）',
    Boolean(born) && born.status === 'candidate',
    born ? `status=${born.status} reasonCode=${born.reasonCode} reproductions=${born.reproductions}` : '没有落盘',
  )
  rec(
    '★ 候选记着目标（文件路径）',
    Boolean(born) && String(born.target ?? '').toLowerCase().includes('harbor-e2e-flag'),
    String(born?.target ?? ''),
  )
  const body1 = await ev(READ_BODY, '读正文')
  rec(
    '★★ 这一轮正文里没有「以前遇到过同类情况」（失败没当场变成规则）',
    typeof body1 === 'string' && !body1.includes('[以前遇到过同类情况]'),
    String(body1 ?? '').slice(-200),
  )
  rec(
    '★ 这一次也一次都没注入过',
    (shellItem()?.injectedCount ?? 0) === 0,
    String(shellItem()?.injectedCount),
  )

  /* ── ② 假上游自己发 write_file 建文件（真修复）→ 再跑同一命令（真验收）──
   * ★ 2026-11-15 剧本重写：旧版用 `writeFileSync` 在**外部**造文件再等「同命令成功」。
   *   判据收紧成「修复与验收是两个不同事件」后那套永远过不了（外部写不是工具动作，
   *   账本里没 repair）—— 那正是「环境自己好了不算修好」的正确表现，改剧本不改判据。
   */
  const adopted = await waitFor('认下修法', () => {
    const item = shellItem()
    return item && Number(item.verifications?.length ?? 0) >= 1 ? item : null
  }, 120000)
  rec(
    '★★ 修复动作（write_file）+ 独立验收（run_shell 退出码 0）后记下一次验证',
    Boolean(adopted),
    adopted ? `verifications=${adopted.verifications.length}` : '没有验证记录',
  )
  rec(
    '★ 验证记的是验证器 id（file_present@…，不是模型自述）',
    (adopted?.verifications ?? []).some((entry) => String(entry.verifier).startsWith('file_present@')),
    JSON.stringify((adopted?.verifications ?? []).map((entry) => entry.verifier)),
  )
  rec(
    '★★★ 存下来的是**修复动作**的配方（write_file），不是验收动作（run_shell）',
    String(shellItem()?.recipe?.key ?? '').startsWith('write_file|'),
    String(shellItem()?.recipe?.key ?? '(空)'),
  )
  rec(
    '★★ repair 与 verifier 是两次不同调用（toolCallId 不同）',
    Boolean(String(shellItem()?.repair?.toolCallId ?? '')) &&
      String(shellItem()?.repair?.toolCallId ?? '') !== String((adopted?.verifications ?? []).at(-1)?.toolCallId ?? ''),
    `repair=${String(shellItem()?.repair?.toolCallId ?? '(空)')} verifier=${String((adopted?.verifications ?? []).at(-1)?.toolCallId ?? '(空)')}`,
  )

  /* ③ 同一请求最多计一次（`turn.counted` 的防刷闸）：本剧本只有一个请求，
   * 所以到不了 verified；「三个独立请求各采用一次 → 升 verified」由 235/239 覆盖。 */
  await sleep(8000)
  const stillOne = shellItem()
  rec(
    '★★★ 同一请求内最多计一次（多轮成功也不刷高）',
    Number(stillOne?.verifications?.length ?? 0) === 1,
    `verifications=${Number(stillOne?.verifications?.length ?? 0)}（status=${String(stillOne?.status)}）`,
  )
  rec(
    '★★ 因此单请求内停在 candidate（升 verified 需要 3 个独立请求）',
    String(stillOne?.status) === 'candidate',
    String(stillOne?.status),
  )

  /* ④ 删掉文件 → 再失败 → **验证次数不涨**。反例链要「注入过 + 采用过 + 已验收 +
   * 同指纹再失败」全中，本剧本走探明路径（adopted=false）所以不判反例；由 239 覆盖。 */
  const beforeFail = Number(shellItem()?.verifications?.length ?? 0)
  rmSync(FLAG, { force: true })
  await sleep(6000)
  const afterFail = shellItem()
  rec(
    '★★ 同一问题再失败 → 验证次数没有增加（失败不能被记成验证）',
    Number(afterFail?.verifications?.length ?? 0) === beforeFail,
    `${beforeFail} → ${Number(afterFail?.verifications?.length ?? 0)}（status=${String(afterFail?.status)})`,
  )
  rec(
    '★ 再失败之后状态没被误升级（仍是 candidate，失败不涨证据）',
    String(afterFail?.status) === 'candidate',
    String(afterFail?.status),
  )
  /* 正文里不该出现「以前遇到过同类情况」——本剧本的输入没命中召回，失败也不该变成规则 */
  const body2 = await ev(READ_BODY, '读正文')
  rec(
    '★ 正文里没有把它当成规则说出来（失败没有变成提示）',
    typeof body2 === 'string' && !body2.includes('[以前遇到过同类情况]'),
    String(body2 ?? '').slice(-160),
  )

  /*
   * 界面上真出现过「失败」的行。
   * ★ 2026-11-15：`[data-run-status]` 的行会被后续轮次顶出视口 / 被折叠，
   *   rows 可能读成空数组（那是探针限制，不是「界面没失败」）。所以先看 DOM 行，
   *   读不到就退回整页文本里找「失败」——两个都不中才算真没失败。
   */
  const rows = await ev(READ_RUNS, '读工具行')
  const bodyText = await ev(READ_BODY, '读整页')
  const sawFail =
    (Array.isArray(rows) && rows.some((r) => r.status === 'failed')) ||
    (typeof bodyText === 'string' && bodyText.includes('失败'))
  rec('★ 界面上真出现过「失败」（不是全绿）', sawFail, JSON.stringify((rows ?? []).map((r) => r.status).slice(0, 8)))

  /* 截图：跳过开机动画（用真实鼠标事件，见 tool-failure-visible 的注释） */
  const bootOn = `(function(){return [...document.querySelectorAll('div')].some(n=>(n.textContent||'').includes('CLICK TO SKIP') && n.clientHeight>0)})()`
  if (await ev(bootOn, '启动层在不在')) {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: 400, y: 300, button: 'left', clickCount: 1 })
    }
    await sleep(1500)
  }
  await sleep(800)
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  mkdirSync(resolve(ROOT, 'shots', 'electron'), { recursive: true })
  writeFileSync(SHOT, Buffer.from(shot.data, 'base64'))
  console.log(`  截图 → ${SHOT}`)
} catch (error) {
  console.error('E2E 失败：', error instanceof Error ? error.message : error)
  rec('E2E 跑通', false, String(error?.message ?? error))
} finally {
  try {
    cdp?.ws.close()
  } catch {
    /* ignore */
  }
  killApp()
  spawn('taskkill', ['/pid', String(upstream.pid), '/T', '/F'], { stdio: 'ignore' })
  rmSync(FLAG, { force: true })
  restoreData()
}

const passed = results.filter((r) => r.pass).length
console.log(`\n${passed === results.length ? '✅ 全过' : '❌ 有失败'}（${passed}/${results.length}）`)
process.exit(passed === results.length ? 0 : 1)
