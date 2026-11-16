/**
 * 真实模型验收的**隔离环境与子进程**（从 `e2e-real-experience.mjs` 拆出，那边贴行数红线）
 *
 * 职责只有两件：**造一个干净的数据根** + **起一个有界的子进程**。
 * 判据在 `tools/real-experience-scenarios.cjs`，编排在主入口。
 *
 * ── 凭证只在进程内 ──────────────────────────────────────────────
 * Key 只经由 `HARBOR_E2E_EPHEMERAL_CREDENTIALS`（JSON，一个 ref）传给子进程，
 * 由 `electron/core/credentials-ephemeral.cjs` 在内存里解析。
 * 本文件**不写任何文件含 Key**、**不把 Key 放进命令行**、**不打印 Key 的任何信息**。
 */
const { spawn } = require('node:child_process')
const { existsSync, mkdirSync, rmSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
/* 清理路径校验要 `relative` / `isAbsolute`（不能用前缀字符串，见 cleanup 注释） */
const nodePath = require('node:path')

const ROOT = resolve(__dirname, '..')
/** 每个场景独占目录的父路径 —— 必须在 paths.cjs 的白名单里，否则内核会抛错 */
const RUNS = resolve(ROOT, 'data', 'harbor-test', 'runs')
/** 隔离配置里用的凭证 ref（只这一次运行有效，不落盘） */
const REF = 'provider:e2e-ephemeral'

/** 一趟运行的全部参数（全部来自环境变量，主入口已校验） */
function settingsOf(env) {
  return {
    key: String(env.key ?? ''),
    baseUrl: String(env.baseUrl ?? '').trim(),
    model: String(env.model ?? '').trim(),
    provider: String(env.provider ?? '').trim(),
    timeoutMs: Number(env.timeoutMs ?? 240000),
  }
}

/** 一个场景独占的临时数据根（时间 + PID + 随机值：并发跑也不会互相覆盖） */
function makeRunDir(scenario) {
  mkdirSync(RUNS, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const rand = Math.random().toString(36).slice(2, 8)
  const dir = join(RUNS, `real-exp-${stamp}-${process.pid}-${rand}-${scenario}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 铺**最小**测试数据：只写 config.json。
 * ★ 绝不写 credentials.json —— Key 走进程内通道，磁盘上一个字节都没有。
 *
 * ★ 关掉两个**写入前置闸**（`assistant.planFirst` / `assistant.clarifyFirst`）：
 *   与 `tools.permission: 'full'` 完全同一个理由 —— 验收验的是**经验闭环**，
 *   不是「计划门禁拦没拦住」。实测（C2）：A 链写过一次文件后，B 链的
 *   `write_file` 被「先给计划再动手」拦下，工具返回 ok=true 但正文是「拦下了」、
 *   文件根本没写 —— 于是 B 没有修复动作，最危险的归因路径压根走不到。
 *   门禁本身由自检 `190` 单独覆盖，不靠这里验。
 */
function seedConfig(dataDir, cfg) {
  const config = {
    version: 1,
    theme: 'default',
    providers: [{ name: cfg.provider, baseUrl: cfg.baseUrl, credentialRef: REF, enabled: true, models: [cfg.model] }],
    assistant: { model: cfg.model, planFirst: false, clarifyFirst: false },
    security: { network: { mode: 'allow' } },
    tools: { permission: 'full' },
  }
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
  return { credentialRef: REF }
}

/** 子进程只继承运行所需的最小环境变量（白名单，不带任何凭证） */
function childEnv(dataDir, cfg) {
  const white = ['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'NUMBER_OF_PROCESSORS']
  const env = {}
  for (const k of white) if (process.env[k]) env[k] = process.env[k]
  env.HARBOR_UNIT_TEST = '1'
  env.HARBOR_UNIT_TEST_DATA_DIR = dataDir
  /* ★ 凭证单独一条通道：只含这一个 ref，只活在这个子进程内存里 */
  env.HARBOR_E2E_EPHEMERAL_CREDENTIALS = JSON.stringify({ [REF]: cfg.key })
  return env
}

/**
 * 跑一个场景的子进程，收它 stdout 最后一行 JSON。
 *
 * ★ 超时 / 启动失败 / 异常退出**一律回 `blocked`**（第三阶段补正）：
 *   旧版只 `kill()` 然后靠 `result=null` 让上层猜，BLOCKED 被当成普通失败，
 *   顶层还可能退 0。现在每个失败路径都写明原因。
 */
function runBootstrap(dataDir, payload, cfg) {
  return new Promise((done) => {
    let settled = false
    const finish = (one) => {
      if (settled) return
      settled = true
      done(one)
    }
    const child = spawn(process.execPath, [resolve(ROOT, 'tools', 'real-experience-bootstrap.cjs'), JSON.stringify(payload)], {
      cwd: ROOT,
      env: childEnv(dataDir, cfg),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    /* ★ `spawn` 自己的失败必须接住，否则会变成未捕获异常 */
    child.on('error', (error) => {
      finish({ code: -1, result: null, stderr: `子进程启动失败：${error instanceof Error ? error.message : error}` })
    })
    let out = ''
    let err = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }, cfg.timeoutMs)
    child.stdout.on('data', (b) => {
      out += String(b)
    })
    child.stderr.on('data', (b) => {
      err += String(b)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) {
        finish({ code, result: null, stderr: `超时（${cfg.timeoutMs}ms）后被杀，无结果` })
        return
      }
      const line = out
        .split(/\r?\n/)
        .reverse()
        .find((one) => one.trim().startsWith('{'))
      let parsed = null
      try {
        parsed = line ? JSON.parse(line) : null
      } catch {
        parsed = null
      }
      /* stderr 只留首行：里面可能带路径，但绝不该带凭证（子进程已脱敏） */
      finish({ code, result: parsed, stderr: String(err).split(/\r?\n/)[0] ?? '' })
    })
  })
}

/**
 * 清掉本轮**自己创建**的目录。
 *
 * ★ 只删 `created` 里那些（都是本轮 `makeRunDir` 返回的、位于
 *   `data/harbor-test/runs/real-exp-*` 下的路径）—— 不碰仓库、不碰用户数据。
 * ★ 删不干净时**如实报路径**，不静默。
 *
 * @returns {string[]} 残留路径（空数组 = 清干净了）
 */
function cleanup(created) {
  const leftover = []
  const root = nodePath.resolve(RUNS)
  for (const dir of Array.isArray(created) ? created : []) {
    const target = nodePath.resolve(String(dir ?? ''))
    /* ★ 用**相对路径**判断，不用 startsWith：`runs-evil\x` 那种前缀绕不过去 */
    const rel = nodePath.relative(root, target)
    const inside = rel !== '' && !rel.startsWith('..') && !nodePath.isAbsolute(rel)
    if (!inside) {
      leftover.push(`${target}（不在隔离根内，跳过）`)
      continue
    }
    try {
      rmSync(target, { recursive: true, force: true })
      if (existsSync(target)) leftover.push(target)
    } catch (error) {
      leftover.push(`${target}（${error instanceof Error ? error.message : error}）`)
    }
  }
  return leftover
}

module.exports = { ROOT, RUNS, REF, settingsOf, makeRunDir, seedConfig, runBootstrap, cleanup }
