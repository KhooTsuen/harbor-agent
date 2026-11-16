/**
 * 运行时探针：**不传 `captureEvidence` 时，`loop.run` 的返回值里没有 `evidence` 属性**
 *
 * ── 为什么要单独一个工具 ──────────────────────────────────────
 * `loop-run` 曾经**无条件**返回 `evidence: []` —— 正式 Harbor 的返回值里也带着一个
 * 只给测试用的空数组。光扫源码不够：写法对了，跑起来仍可能多这个键。
 *
 * ── 两段式（同一个文件自调用）────────────────────────────────
 *   父进程：造一个**隔离数据根**（`data/harbor-test/runs` 下，临时凭证门禁才会打开），
 *           起子进程跑 `--child`，最后删掉目录。
 *   子进程：起本地假上游 + 真跑一轮 `loop.run`（不调工具），只回一个 JSON。
 *
 * ★ 不联网（上游是回环假服务）、不读真实凭证、不需要真 Key。
 *
 *   node tools/real-experience-noev-probe.cjs
 *   退出码 0 = 返回值里确实没有 evidence；1 = 有（回归）或没跑起来
 */
const { spawnSync } = require('node:child_process')
const { mkdirSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')

const ROOT = resolve(__dirname, '..')

/* ══════════════════════════════════════════════════════════════
   子进程：真跑一轮，看返回对象的键
   ══════════════════════════════════════════════════════════════ */
async function child() {
  const http = require('node:http')
  const SS = (o) => `data: ${JSON.stringify(o)}\n\n`
  const chunk = (d, f) => SS({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: d, finish_reason: f ?? null }] })

  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write([chunk({ role: 'assistant', content: '好。' }), chunk({}, 'stop'), 'data: [DONE]\n\n'].join(''))
      res.end()
    })
  })
  const port = await new Promise((done) => server.listen(0, '127.0.0.1', () => done(server.address().port)))

  const config = require(join(ROOT, 'electron', 'core', 'config.cjs'))
  const loop = require(join(ROOT, 'electron', 'core', 'loop.cjs'))
  const paths = require(join(ROOT, 'electron', 'core', 'paths.cjs'))
  const workdir = join(paths.DIRS.data, 'workspace')
  mkdirSync(workdir, { recursive: true })

  const cfg = config.get()
  cfg.providers = [{ name: 'Local', baseUrl: `http://127.0.0.1:${port}/v1`, credentialRef: 'provider:local', enabled: true, models: ['m'] }]
  cfg.assistant = { ...(cfg.assistant ?? {}), model: 'm' }

  let result = null
  let error = ''
  try {
    result = await loop.run({
      history: [{ role: 'user', content: '说一句话就好。' }],
      config: cfg,
      workdir,
      mode: 'agent',
      signal: new AbortController().signal,
      emit: () => {},
      confirm: async () => true,
      sessionId: 'noev-probe',
      projectId: 'noev',
      /* ★ 故意不传 captureEvidence —— 这就是被测条件 */
    })
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  }
  await new Promise((done) => server.close(done))

  const has = result !== null && Object.prototype.hasOwnProperty.call(result, 'evidence')
  console.log(JSON.stringify({ ran: result !== null, error, hasEvidence: has, keys: result ? Object.keys(result) : [] }))
  return 0
}

/* ══════════════════════════════════════════════════════════════
   父进程：造隔离目录 → 跑子进程 → 判 → 清理
   ══════════════════════════════════════════════════════════════ */
function parent() {
  const RUNS = join(ROOT, 'data', 'harbor-test', 'runs')
  /* 目录名唯一：时间 + PID + 随机 —— 并发跑不互相覆盖 */
  const dir = join(RUNS, `noev-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true })

  const env = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    USERPROFILE: process.env.USERPROFILE,
    HARBOR_UNIT_TEST: '1',
    HARBOR_UNIT_TEST_DATA_DIR: dir,
    /* 假上游的占位凭证（进程内，不落盘；门禁要求数据根在 runs 下才生效） */
    HARBOR_E2E_EPHEMERAL_CREDENTIALS: JSON.stringify({ 'provider:local': 'local-placeholder' }),
  }

  let stdout = ''
  let stderr = ''
  try {
    const r = spawnSync(process.execPath, [__filename, '--child'], { cwd: ROOT, env, encoding: 'utf8', timeout: 120000 })
    stdout = String(r.stdout ?? '')
    stderr = String(r.stderr ?? '')
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 删不掉也要如实报 */
    }
  }

  const line = stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop()
  if (!line) {
    console.log(`FAIL 子进程没输出 —— ${(stderr || stdout).slice(0, 300)}`)
    return 1
  }
  const out = JSON.parse(line)
  const ok = out.ran === true && out.hasEvidence === false && Array.isArray(out.keys) && out.keys.length > 0
  console.log(`  跑完一轮 = ${out.ran}${out.error ? `（错：${out.error}）` : ''}`)
  console.log(`  有 evidence 属性 = ${out.hasEvidence}（期望 false）`)
  console.log(`  返回字段 = ${JSON.stringify(out.keys)}`)
  console.log(ok ? 'OK 不传门禁时不生成 evidence 字段' : 'FAIL 返回值形状不符（有 evidence 或没跑起来）')
  return ok ? 0 : 1
}

/* 子进程是 async，父进程是同步 —— 用 Promise.resolve 统一吃掉两种返回值 */
Promise.resolve(process.argv.includes('--child') ? child() : parent()).then((code) => process.exit(code))
