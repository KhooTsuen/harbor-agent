/**
 * 自检：公共环境
 *
 * 从 scripts/selftest.mjs 拆出来的（那边 1193 行了）。
 *
 * 这里把「所有测试组都要用的东西」集中一次：被 require 的内核模块、路径、
 * 沙箱目录。各测试组只 import 自己用到的名字。
 *
 * 注意 ROOT 是**项目根**，不是这个文件所在目录 —— 组里要 require 别的模块
 * 时用 `join(ROOT, 'electron/core/xxx.cjs')`。
 */

import { createRequire } from 'node:module'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const paths = require(join(ROOT, 'electron/core/paths.cjs'))
const fullEntry = process.argv[1] && resolve(process.argv[1]) === join(ROOT, 'scripts', 'selftest.mjs')
const dataRoot = join(ROOT, 'data')
const runsRoot = join(dataRoot, 'harbor-test', 'runs')
const explicit = process.env.HARBOR_UNIT_TEST === '1' && process.env.HARBOR_UNIT_TEST_DATA_DIR
const isolated = explicit ? resolve(explicit) : fullEntry ? join(dataRoot, 'selftest-data') : ''
if (!isolated || (explicit && dirname(isolated) !== runsRoot) || paths.DIRS.data !== isolated) {
  throw new Error('拒绝自检：必须从官方入口启动，或显式指定 data/harbor-test/runs 下的独占运行目录。')
}
const realRoot = realpathSync(ROOT)
function plainDir(dir) {
  const canonical = join(realRoot, dir.slice(ROOT.length + 1))
  if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== canonical) {
    throw new Error(`拒绝自检：目录不是隔离根下的普通目录：${dir}`)
  }
}
function ensureParents() {
  for (const dir of explicit ? [dataRoot, dirname(runsRoot), runsRoot] : [dataRoot]) {
    try { mkdirSync(dir) } catch (error) { if (error.code !== 'EEXIST') throw error }
    plainDir(dir)
  }
}
let owned = null
function assertOwned() {
  if (!owned || paths.DIRS.data !== isolated) throw new Error('拒绝自检：未拥有当前隔离目录。')
  plainDir(isolated)
  const current = lstatSync(isolated, { bigint: true })
  if (owned.dev !== current.dev || owned.ino !== current.ino || owned.birthtimeNs !== current.birthtimeNs) {
    throw new Error('拒绝自检：运行目录已被替换。')
  }
}
// 模块加载前检查已存在的目录；拒绝复用旧目录，不调用真实数据位置的解析分支。
for (const dir of explicit ? [dataRoot, dirname(runsRoot), runsRoot] : [dataRoot]) {
  if (existsSync(dir)) plainDir(dir)
}
try {
  lstatSync(isolated)
  throw new Error(`拒绝自检：运行目录已存在：${isolated}`)
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
const configModule = require(join(ROOT, 'electron/core/config.cjs'))
const session = require(join(ROOT, 'electron/core/session.cjs'))
const tools = require(join(ROOT, 'electron/core/tools/index.cjs'))
const skills = require(join(ROOT, 'electron/core/skills.cjs'))
const memory = require(join(ROOT, 'electron/core/memory.cjs'))
const searchCore = require(join(ROOT, 'electron/core/search.cjs'))
const statsCore = require(join(ROOT, 'electron/core/stats.cjs'))
const backupCore = require(join(ROOT, 'electron/core/backup.cjs'))
const fsCore = require('node:fs')
const fsHandler = require(join(ROOT, 'electron/handlers/fs.cjs'))
const llmCore = require(join(ROOT, 'electron/core/llm.cjs'))
const redactCore = require(join(ROOT, 'electron/core/redact.cjs'))
const promptStackCore = require(join(ROOT, 'electron/core/prompt-stack.cjs'))
const machineEnvCore = require(join(ROOT, 'electron/core/machine-env.cjs'))
const mcpHintCore = require(join(ROOT, 'electron/core/mcp-hint.cjs'))
const contextDiagCore = require(join(ROOT, 'electron/core/context-diag.cjs'))
const conversationStateCore = require(join(ROOT, 'electron/core/conversation-state.cjs'))
const contextBuilderCore = require(join(ROOT, 'electron/core/context-builder.cjs'))
const modeRouterCore = require(join(ROOT, 'electron/core/mode-router.cjs'))
const credentialCore = require(join(ROOT, 'electron/core/credentials.cjs'))
const riskCore = require(join(ROOT, 'electron/core/risk.cjs'))
const capabilityCore = require(join(ROOT, 'electron/core/capability.cjs'))
const auditCore = require(join(ROOT, 'electron/core/audit.cjs'))
const taskCore = require(join(ROOT, 'electron/core/task.cjs'))
const changesetCore = require(join(ROOT, 'electron/core/changeset.cjs'))
const errorsCore = require(join(ROOT, 'electron/core/errors.cjs'))
const routerCore = require(join(ROOT, 'electron/core/router.cjs'))
const projectCore = require(join(ROOT, 'electron/core/project.cjs'))
const memSim = require(join(ROOT, 'electron/core/memory-similarity.cjs'))

/*
 * 测试用的沙箱目录，跑完删掉。
 *
 * ★ 必须落在**隔离数据目录**下（`paths.DIRS.data` —— 自检时是
 *   `data/selftest-data`），不能写成 `join(ROOT, 'data', ...)`：
 *   否则 `49-injection` 那类「越界写」测试（往 `SANDBOX/..` 写）会把文件落进
 *   用户的**真 data 根目录**，而且**不清理**（2026-10-07 真机查到 3 个残留：
 *   injected-outside.txt / injected-outside-full.txt / selftest-outside-secret.txt）。
 *   放在隔离目录下，`SANDBOX/..` 同样是隔离路径，`cleanupSelftest` 会一并删掉。
 */
const SANDBOX = join(isolated, 'selftest-workspace')

function setupSandbox() {
  assertOwned()
  if (existsSync(SANDBOX)) plainDir(SANDBOX)
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  writeFileSync(join(SANDBOX, 'hello.txt'), 'line one\nline two\nline three\n', 'utf8')
  writeFileSync(join(SANDBOX, 'dup.txt'), 'same\n', 'utf8')
}

/**
 * 自检开跑前的准备：① 数据目录切到**隔离目录**并重置；② 建沙箱。
 *
 * 数据目录为什么必须隔离：内核自检跑在**纯 Node** 环境，没有 Electron 的
 * `safeStorage`，而 `credentials.set()` 会把整个凭证文件的 backend 降级成
 * `plain`、**且不重新加密已有条目** —— 用户用 safeStorage 存过的 API Key 会因此
 * 解不开，看着就像「我填的 API 被清了」（2026-10-07 真机踩中）。
 * 跑自检时 `DIRS.data` 指向 `data/selftest-data`（见 electron/core/paths.cjs 的
 * dataDir()），config / 凭证 / 会话 / 任务 / 事件 / 技能全落那儿，**绝不碰用户真数据**。
 */
function prepareSelftest() {
  ensureParents()
  mkdirSync(isolated)
  owned = lstatSync(isolated, { bigint: true })
  assertOwned()
  paths.ensureDirs()
  console.log(`自检数据目录（隔离，不碰用户真数据）：${isolated}\n`)
  setupSandbox()
}

/** 自检跑完的清理：沙箱 + 隔离数据目录一起删 */
function cleanupSelftest() {
  assertOwned()
  rmSync(isolated, { recursive: true, force: true })
  owned = null
}

/*
 * 把测试建的任务删干净。
 *
 * ★ 为什么需要这个助手：`taskCore.removeSafe` **拒绝删在跑的任务**
 *   （内核拦住幽灵任务，这是对的）—— 而测试里 `create` 出来的任务默认就是 running，
 *   于是「finally 里删一下」看着做了，其实一条没删。
 *   后果不是测试红，而是**数据目录里堆任务**：2026-09-24 查到 `data/tasks/` 里
 *   堆了 647 个（582 个 `failed` 的「你好」+ 60 个 `selftest*`），
 *   全是历次测试和探针留下的，用户真要看任务列表得翻过这些。
 *
 * 所以：先把状态改成 cancelled（测试的任务不可能真在跑），再删。
 */
function disposeTasks(ids) {
  const left = []
  for (const id of ids ?? []) {
    const task = taskCore.get(String(id ?? ''))
    if (!task) continue
    if (task.status === 'running' || task.status === 'waiting_user') {
      taskCore.update(id, { status: 'cancelled' })
    }
    const result = taskCore.removeSafe(id)
    if (!result?.ok) left.push(id)
  }
  return left
}

/*
 * 工具执行用的公共上下文。
 *
 * 这是**跨测试组共享**的（01 里声明、03 里继续用）—— 原本它写在
 * 「工具 / read_file」那一组里，拆文件时才发现它是共享状态。
 * 想改 confirm 的行为：用 `{ ...ctx, confirm: ... }` 覆盖，别改这个对象。
 */
const asked = []
const ctx = {
  workdir: SANDBOX,
  permission: 'full',
  shellTimeout: 20,
  log: console,
  sessionId: 'selftest',
  taskId: 'selftest-task',
  shellPolicy: { medium: 'allow', high: 'ask', critical: 'block' },
  confirm: async (request) => {
    asked.push(request)
    return true
  },
}

export {
  require,
  ROOT,
  SANDBOX,
  setupSandbox,
  prepareSelftest,
  cleanupSelftest,
  disposeTasks,
  ctx,
  asked,
  createRequire,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  fileURLToPath,
  dirname,
  join,
  resolve,
  paths,
  configModule,
  session,
  tools,
  skills,
  memory,
  searchCore,
  statsCore,
  backupCore,
  fsCore,
  fsHandler,
  llmCore,
  redactCore,
  promptStackCore,
  machineEnvCore,
  mcpHintCore,
  contextDiagCore,
  conversationStateCore,
  contextBuilderCore,
  modeRouterCore,
  credentialCore,
  riskCore,
  capabilityCore,
  auditCore,
  taskCore,
  changesetCore,
  errorsCore,
  routerCore,
  projectCore,
  memSim,
}
