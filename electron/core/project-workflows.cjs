const { redact } = require('./redact.cjs')

const { kinds, limits } = require('./project-workflows.json')

/** 只存受支持的模板和文本。权限由固定模板类型决定，不能通过项目数据改变。 */
function normalizeWorkflows(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const workflows = {}
  for (const kind of kinds) {
    if (!Object.hasOwn(input, kind)) continue
    const item = input[kind]
    if (!item || typeof item !== 'object') return null
    const cleaned = {}
    for (const [key, limit] of Object.entries(limits)) {
      if (typeof item[key] !== 'string') return null
      const text = redact(item[key].trim())
      if (text.length > limit || (key !== 'verification' && !text)) return null
      cleaned[key] = key === 'verification' && kind === 'review' ? '' : text
    }
    workflows[kind] = cleaned
  }
  return workflows
}

module.exports = { normalizeWorkflows }
