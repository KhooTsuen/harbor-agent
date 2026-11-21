const { readLines, writeLines, newId, safeTitle } = require('./session-io.cjs')
const { collapseByKey } = require('./session-collapse.cjs')
const { groupAnswers } = require('./session-answers.cjs')

function samePoint(message, point) {
  if (message.role !== point.role || (message.versionIndex ?? 0) !== point.version) return false
  if (typeof point.key === 'string' && point.key) return message.key === point.key
  return message.ts === point.ts && message.content === point.content
}

function validPoint(point) {
  return point && ['user', 'assistant'].includes(point.role) &&
    Number.isInteger(point.version) && point.version >= 0 &&
    ((typeof point.key === 'string' && point.key.length > 0) ||
      (Number.isFinite(point.ts) && typeof point.content === 'string'))
}

/* Keep message identities: answer links and version selections are scoped to one session file. */
function eventOf(message) {
  const { answerRecords, answerIndex, ...event } = message
  return event
}

function branch(id, point) {
  if (!validPoint(point)) return { ok: false, error: '未找到可保存的分支切点' }
  const lines = readLines(id)
  const meta = lines.find((line) => line?.type === 'meta')
  if (!meta) return { ok: false, error: '源会话不可读' }
  const raw = lines.filter((line) => line?.type === 'message')
  const collapsed = collapseByKey(raw)
  const visible = groupAnswers(collapsed)
  const matches = visible.flatMap((message, index) => samePoint(message, point) ? [index] : [])
  if (matches.length !== 1 || visible[matches[0]]?.partial === true) {
    return { ok: false, error: '分支切点尚未保存、已变化或无法唯一定位' }
  }
  const cut = matches[0]
  const events = visible.slice(0, cut + 1).flatMap((message) => {
    if (message.role === 'user') {
      const event = eventOf(message)
      const version = message.versionIndex ?? 0
      if (Array.isArray(event.versions)) event.versions = event.versions.slice(0, version + 1)
      if (event.answerIndexByVersion) {
        event.answerIndexByVersion = Object.fromEntries(
          Object.entries(event.answerIndexByVersion).filter(([key]) => Number(key) <= version),
        )
      }
      return [event]
    }
    if (message.role !== 'assistant' || !Array.isArray(message.answerRecords)) return [eventOf(message)]

    /* 只保留不晚于所见版本的回答；后续重新生成不会随分支继承。 */
    const records = message.answerRecords
    const at = records.findIndex((answer) => message.key
      ? answer.key === message.key
      : answer.ts === message.ts && answer.content === message.content &&
        answer.answersVersion === message.answersVersion)
    return at < 0 ? [eventOf(message)] : records.slice(0, at + 1)
      .filter((answer) => answer.answersVersion <= message.answersVersion)
      .map(eventOf)
  })

  const now = Date.now()
  const nextId = newId()
  const title = safeTitle(`${safeTitle(meta.title).slice(0, 55)} · 分支`)
  const next = {
    type: 'meta', id: nextId, title, createdAt: now,
    mode: meta.mode, model: meta.model, reasoning: meta.reasoning, workdir: meta.workdir,
    modelProviderId: meta.modelProviderId,
    projectId: meta.projectId, threadSettings: meta.threadSettings, collab: meta.collab,
  }
  // Summary/state events may include content beyond the branch point; rebuild them in the new session.
  writeLines(nextId, [next, ...events])
  return { ok: true, id: nextId, title, createdAt: now }
}

module.exports = { branch }
