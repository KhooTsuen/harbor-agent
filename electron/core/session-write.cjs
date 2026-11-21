/**
 * 会话存储：写
 *
 * 从 session.cjs 拆出来的（那边过 300 行了）。
 * 文件格式与按行读写见 session-io.cjs；读取见 session-read.cjs。
 */

const fs = require('node:fs')
const path = require('node:path')
const { DIRS } = require('./paths.cjs')
const log = require('./log.cjs')
const { fileFor, newId, safeTitle, readLines, writeLines, writeMetaLine, serializeLine } = require('./session-io.cjs')
/* 只读首行的工具：「改 meta」现在不必整篇读（见下方 updateMeta 的说明） */
const slot = require('./session-meta-slot.cjs')

function normalizeCollabRole(input) {
  if (!input || typeof input !== 'object') return null
  const kind = input.kind === 'openai' || input.kind === 'codex-cli' ? input.kind : ''
  const providerId = typeof input.providerId === 'string' ? input.providerId.trim() : ''
  const model = typeof input.model === 'string' ? input.model.trim() : ''
  if (!kind || !providerId || (kind === 'openai' && !model)) return null
  return {
    kind,
    ...(model ? { model } : {}),
    providerId,
  }
}

function normalizeCollab(input) {
  if (!input || typeof input !== 'object') return null
  const planner = normalizeCollabRole(input.planner)
  const executor = normalizeCollabRole(input.executor)
  return planner && executor ? { planner, executor } : null
}

/**
 * @param {{
 *   title?: string,
 *   mode?: string,
 *   model?: string,
 *   workdir?: string,
 *   reasoning?: unknown, threadSettings?: unknown, collab?: unknown, modelProviderId?: string,
 * }} options
 */
function create({
  title = '新对话',
  mode = 'pair',
  model = '',
  modelProviderId = '',
  workdir = '',
  reasoning,
  threadSettings,
  collab,
} = {}) {
  const id = newId()
  const dir = typeof workdir === 'string' ? workdir : ''
  /*
   * 属于哪个项目（一等实体，见 projects.cjs）。
   *
   * ★ 这里写进去之后，**项目就是显式的**，不再靠 workdir 现推。
   *   `ensureFor` 保证登记项一定在（不存在就按目录建一条），并且**不会覆盖**
   *   用户改过的名字/颜色 —— 它每次新建会话都会被调，顺手重置名字就白改了。
   *   没有工作目录的会话（纯聊天）没有项目，projectId 留空。
   */
  let projectId = ''
  if (dir) {
    try {
      projectId = require('./projects.cjs').ensureFor(dir)?.id ?? ''
    } catch (error) {
      /* 登记失败不该让「新建对话」失败 —— 但也不能一声不吭 */
      log.warn(`登记项目失败（会话照常创建）：${error instanceof Error ? error.message : error}`)
    }
  }

  const meta = {
    type: 'meta',
    id,
    title: safeTitle(title),
    mode,
    model,
    ...(model && typeof modelProviderId === 'string' && modelProviderId.trim() ? { modelProviderId: modelProviderId.trim() } : {}),
    /* 思考强度档位（low / high / max）—— 和 mode/model 一样随会话落盘 */
    ...(reasoning ? { reasoning: String(reasoning) } : {}),
    /*
     * 会话属于哪个工作目录。侧栏按它分组 —— 换了目录就只看那个目录的会话，
     * 否则一堆不相干的对话混在一起没法找。
     */
    workdir: dir,
    ...(projectId ? { projectId } : {}),
    ...(threadSettings && typeof threadSettings === 'object' ? { threadSettings } : {}),
    ...(normalizeCollab(collab) ? { collab: normalizeCollab(collab) } : {}),
    createdAt: Date.now(),
  }
  writeLines(id, [meta])
  return meta
}

/** 追加一条 JSONL 事件；和整体重写共用 session-io 的唯一序列化入口。 */
function appendEvent(file, event) {
  /* 前置换行隔开崩溃留下的半行；与事件一起追加，不先读文件尾再判定。读端跳过空行。 */
  fs.appendFileSync(file, `\n${serializeLine(event)}\n`, 'utf8')
}

function appendState(id, state) {
  const file = fileFor(id)
  if (!fs.existsSync(file)) return { ok: false, error: '会话不存在' }
  appendEvent(file, { type: 'conversation_state', state, ts: Date.now() })
  return { ok: true }
}

function append(id, message) {
  const file = fileFor(id)
  if (!fs.existsSync(file)) {
    writeLines(id, [
      { type: 'meta', id, title: '新对话', mode: 'pair', model: '', createdAt: Date.now() },
    ])
  }
  appendEvent(file, { type: 'message', ...message })
  /*
   * 收尾那条（非 partial）落盘后顺手看一眼要不要压实（D 案）：
   * 流式快照会把文件撑大，而读的时候本来就会按 key 把它们收敛掉
   * （见 session-read.cjs 的 collapseByKey）—— 磁盘上那些是白占地方。
   * 只在收尾时看（不是每次快照），且超阈值 + 又长够了才真做，开销可忽略。
   * 细节与三条自我约束见 session-compact.cjs。
   */
  if (message?.partial !== true) {
    try {
      require('./session-compact.cjs').maybeCompact(id)
    } catch (error) {
      log.warn(`会话压实检查失败：${error instanceof Error ? error.message : error}`)
    }
  }
  return { ok: true }
}

/**
 * 记一个压缩点。
 *
 * @param {string} id
 * @param {string} summary 摘要文本
 * @param {number} upTo 摘要覆盖到第几条消息（消息数组下标 + 1）
 */
function appendCompact(id, summary, upTo) {
  const file = fileFor(id)
  if (!fs.existsSync(file)) return { ok: false, error: '会话不存在' }
  /*
   * ★ 2026-10-23（P0-2）：「假压缩成功」的根子有两层，这里修第一层。
   *
   * 以前这里直接 `appendEvent`，写失败会**抛**出去；而渲染层 `backend.ts` 的
   * `appendCompact` 把所有异常吞掉、返回 `void` —— 于是 `runCompact` 以为写成了，
   * 照样插压缩点、弹「已压缩」，而磁盘上根本没有那条摘要。
   * 现在写盘结果**如实返回**（`{ ok, error }`），供调用方决定要不要改界面。
   */
  try {
    appendEvent(file, {
      type: 'compact',
      summary: String(summary),
      upTo: Number(upTo) || 0,
      ts: Date.now(),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.warn(`记压缩点失败 ${id}（覆盖前 ${upTo} 条）：${message}`)
    return { ok: false, error: message }
  }
  log.info(`压缩会话 ${id}（覆盖前 ${upTo} 条）`)
  return { ok: true }
}

/**
 * 改 meta。
 *
 * 只换第一行、其余字节原样保留（含解不开的坏行），落盘走原子写 ——
 * 细节与理由见 `session-io.cjs` 的 `writeMetaLine`。
 *
 * 以前是「整篇读 → 整篇重写」：改个标题就可能把坏行永久删掉，
 * 并在写一半时把长会话截断成半个文件。
 *
 * ── 2026-10-20：连**取 meta 那一遍**也不整篇读了 ──────────────
 * 上一版已经把「写」改成只覆盖首行，但这里仍然 `readLines(id)` 整篇解析
 * 一次 —— 141 MB 的会话实测 2.2 秒，白读了 1100 条消息只为拿第一行。
 * 现在先用 `slot.readMeta` 只读首行；读不到（老格式 / 坏首行 / 加密换账户）
 * 才回退整篇，行为与以前一致。
 */
function updateMeta(id, patch) {
  if (!fs.existsSync(fileFor(id))) return null

  let meta = slot.readMeta(fileFor(id))?.meta
  if (!meta) {
    /* 回退：首行不是可用 meta（老格式 / 坏行）→ 按老办法整篇找 */
    const lines = readLines(id)
    meta = lines.find((l) => l.type === 'meta')
  }
  if (!meta) {
    meta = { type: 'meta', id, title: '新对话', mode: 'pair', model: '', createdAt: Date.now() }
  }

  if (patch.title !== undefined) meta.title = safeTitle(patch.title)
  if (patch.mode !== undefined) meta.mode = String(patch.mode)
  if (patch.model !== undefined) {
    if (meta.model !== String(patch.model)) delete meta.modelProviderId
    meta.model = String(patch.model)
  }
  if (patch.modelProviderId !== undefined) {
    if (meta.model && typeof patch.modelProviderId === 'string' && patch.modelProviderId.trim()) meta.modelProviderId = patch.modelProviderId.trim()
    else delete meta.modelProviderId
  }
  if (patch.workdir !== undefined) meta.workdir = String(patch.workdir)
  if (patch.reasoning !== undefined) meta.reasoning = String(patch.reasoning)
  if (patch.threadSettings !== undefined) meta.threadSettings = patch.threadSettings
  if (patch.collab !== undefined) {
    if (patch.collab === null) delete meta.collab
    else {
      const normalized = normalizeCollab(patch.collab)
      if (normalized) meta.collab = normalized
      else delete meta.collab
    }
  }

  const written = writeMetaLine(id, meta)
  return written.ok ? meta : null
}

function remove(id) {
  const file = fileFor(id)
  if (fs.existsSync(file)) fs.rmSync(file, { force: true })
  /* 会话没了，它那份上下文诊断快照也没主了（审计问题 10）—— 顺手一起清。
     路径与删除都归 `diag-retention.cjs`（那边和 `context-diag` 是配对的两半） */
  require('./diag-retention.cjs').removeSnap(id)
  return { ok: true }
}

function removeAll() {
  if (!fs.existsSync(DIRS.sessions)) return { ok: true, count: 0 }
  let count = 0
  for (const name of fs.readdirSync(DIRS.sessions)) {
    if (!name.endsWith('.jsonl')) continue
    fs.rmSync(path.join(DIRS.sessions, name), { force: true })
    count += 1
  }
  /* 会话全没了 → 那些快照全是无主的。调既有的那个扫描（它只认 `sess_*.json`
     这个形状，别的东西一律不碰），不在这个文件里再写一遍命名规则（问题 10） */
  try {
    require('./diag-retention.cjs').pruneOrphanDiags()
  } catch {
    /* 清不掉快照不影响删会话 */
  }
  return { ok: true, count }
}

/**
 * 批量导入线程：每条写成一个新的 jsonl 文件。
 *
 * 返回**带新 id** 的线程数组（新 id 来自文件名），调用方要用返回值更新界面，
 * 否则 store 里的 id 和磁盘上的对不上，点开就读不到。
 */
function importThreads(threadList) {
  const imported = []

  for (const thread of threadList) {
    if (!thread || typeof thread !== 'object') continue

    const meta = create({
      title: typeof thread.title === 'string' ? thread.title : '导入的对话',
      mode: typeof thread.mode === 'string' ? thread.mode : 'pair',
      model: typeof thread.model === 'string' ? thread.model : '',
      collab: thread.collab,
    })

    const list = Array.isArray(thread.messages) ? thread.messages : []
    for (const message of list) {
      if (!message || typeof message !== 'object') continue
      if (typeof message.content !== 'string') continue
      append(meta.id, {
        role: typeof message.role === 'string' ? message.role : 'user',
        content: message.content,
        ts: typeof message.timestamp === 'number' ? message.timestamp : Date.now(),
        ...(message.reasoning ? { reasoning: message.reasoning } : {}),
        ...(message.toolRuns ? { toolRuns: message.toolRuns } : {}),
        ...(message.errorText ? { error: message.errorText } : {}),
      })
    }

    imported.push({ ...thread, id: meta.id, projectId: thread.projectId ?? 'imported' })
  }

  log.info(`导入 ${imported.length} 条对话`)
  return imported
}

module.exports = {
  create,
  append,
  appendCompact,
  appendState,
  updateMeta,
  remove,
  removeAll,
  importThreads,
}
