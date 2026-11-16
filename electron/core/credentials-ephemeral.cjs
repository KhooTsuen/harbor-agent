/**
 * 进程内**临时**凭证 —— 只为「真实模型验收」而生，从不落盘、从不打印
 *
 * ── 为什么需要它 ──────────────────────────────────────────────
 * 真实模型验收要用真 key，但 key 一个字都不许落进文件（JSON / 日志 / 报告 /
 * 快照 / 会话记录全都算）。而 `credentials.cjs` 只从 `<data>/credentials.json`
 * 读，没有第二个入口 —— 于是「凭证只在进程内」在原代码下做不到。
 *
 * 这里加的是**唯一一条**短路，并且**只在设了环境变量时生效**：
 * 没设 → 所有函数返回空 → `credentials.get/has` 的行为与改动前逐字节一致。
 *
 * ── 环境变量契约 ──────────────────────────────────────────────
 *   `HARBOR_E2E_EPHEMERAL_CREDENTIALS`
 *     形状：JSON 对象 `{ "<credentialRef>": "<key>" }`
 *     谁设：验收 runner 在 spawn Electron 子进程时**在内存里**拼出来，走 env 传递。
 *     为什么按 ref 而不是直接一个 key：这样只替换**这一个** ref，
 *       search / mcp 等其他 ref 不受影响，也不会覆盖用户已存的任何东西。
 *
 * ── 三条纪律（改这个文件前先读）────────────────────────────────
 *   ① **不打印**：任何错误信息里都不许出现 key、它的一部分、长度、前后缀。
 *      解析失败时**连原始串都不许带出来** —— 那串本身可能就是 key。
 *   ② **不落盘**：只在内存里解析一次并缓存。本模块不 require fs。
 *   ③ **立刻登记脱敏**：读到的值马上 `redact.remember`，万一别处把它拼进
 *      日志或错误信息，也会被打码（这是最后一道，不是唯一一道）。
 *
 * ⚠️ 不 require electron；不 require credentials.cjs（避免循环依赖）。
 * ⚠️ 打包版里这个环境变量永远不会被设置 —— 生产路径等于不存在。
 */
const redact = require('./redact.cjs')

/** 环境变量名（唯一一处；runner 与自检都从这里取，别在别处写字面量） */
const ENV = 'HARBOR_E2E_EPHEMERAL_CREDENTIALS'

/** 解析缓存：`null` = 还没解析过；`{}` = 解析过但没有（含解析失败） */
let memo = null

/**
 * **生产门禁**（第三阶段补正）—— 三条同时成立才允许启用进程内凭证：
 *
 *   ① `HARBOR_UNIT_TEST === '1'`（不是正式运行）
 *   ② `HARBOR_UNIT_TEST_DATA_DIR` 解析后**落在** `data/harbor-test/runs/` 内
 *      （用 `path.relative` 判，不用前缀 `startsWith` —— `runs-evil` 绕不过去）
 *   ③ 环境变量存在且能解析成 `{ref: 非空字符串}`
 *
 * 任何一条不成立 → `active()` 为 false、`get()` 返空（走原文件逻辑）、
 * `has()` 不认、`set()` 不因测试变量而拒写。正式 Harbor 行为与改动前逐字节一致。
 *
 * ⚠️ 懒 require `paths.cjs`：它不依赖 electron，但这里只在需要时加载，
 *   避免启动阶段多一次模块求值。
 */
function gateOpen() {
  if (process.env.HARBOR_UNIT_TEST !== '1') return false
  const raw = String(process.env.HARBOR_UNIT_TEST_DATA_DIR ?? '')
  if (!raw) return false
  try {
    const path = require('node:path')
    /* 与 `paths.cjs` 同一个口径：允许的根是 `<真实数据根>/harbor-test/runs` */
    const real = path.resolve(require('./paths.cjs').DIRS.data)
    const mine = path.resolve(raw)
    /* `DIRS.data` 此刻**就是** mine（paths 已校验过它在 runs 内），再独立复核路径段 */
    if (mine !== real) return false
    const segs = mine.split(path.sep).filter(Boolean)
    const at = segs.lastIndexOf('runs')
    return at > 0 && String(segs[at - 1]).toLowerCase() === 'harbor-test'
  } catch {
    /* 路径解析失败 → 当成门禁关闭（宁可不给凭证，也不在不可判定的情况下启用） */
    return false
  }
}

/**
 * 解析环境变量（只做一次）。
 *
 * 解析失败按「没设」处理：验收工具自己会报 `REAL_MODEL_NOT_RUN`，
 * 比在这里抛异常更容易定位（而且抛异常时的栈里可能带上原始串）。
 *
 * @returns {Record<string, string>}
 */
function parse() {
  if (memo !== null) return memo
  memo = {}
  /* 门禁不开 → 一条都不认（正式 Harbor 走这条，行为与改动前一致） */
  if (!gateOpen()) return memo
  const raw = process.env[ENV]
  if (!raw) return memo
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    /* ★ 一个字符都不打：原始串可能是 key，长度也不行 */
    return memo
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return memo
  for (const [ref, value] of Object.entries(parsed)) {
    const key = String(ref ?? '').trim()
    const val = typeof value === 'string' ? value : ''
    if (!key || !val) continue
    memo[key] = val
    /* 立刻登记脱敏 —— 后续任何日志里出现它都会被打码 */
    try {
      redact.remember(val, '密钥')
    } catch {
      /* 脱敏表自己挂了不能连累读取：值仍然可用，只是少一道保险 */
    }
  }
  return memo
}

/** 这个 ref 有没有进程内凭证（`credentials.has` 的短路用） */
function has(ref) {
  return Boolean(parse()[String(ref ?? '')])
}

/** 取这个 ref 的进程内凭证（没有就返回空串，让调用方回落到文件） */
function get(ref) {
  return parse()[String(ref ?? '')] ?? ''
}

/**
 * 现在是不是「进程内凭证」模式。
 *
 * 只回布尔 —— **不回 ref 列表、不回数量以外的任何东西**（报告里要说清
 * 「用的是进程内凭证还是文件凭证」，但不能泄露有几个、是哪些）。
 */
function active() {
  return Object.keys(parse()).length > 0
}

/** 门禁状态（自检用：证明「只设变量不开测试模式」不生效） */
function gate() {
  return gateOpen()
}

/** 仅供自检：清掉缓存（生产路径不会调它） */
function resetCache() {
  memo = null
}

module.exports = { ENV, has, get, active, gate, resetCache }
