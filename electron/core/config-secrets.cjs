/** 设置保存：新配置只提交引用，绝不先改动旧配置依赖的凭证。 */
const { randomUUID } = require('node:crypto')

const MASK = '••••••••'

function refsOf(cfg) {
  return new Set([cfg.search.credentialRef, ...cfg.providers.map((p) => p.credentialRef)].filter(Boolean))
}

/** 依赖可注入，故障测试不加载磁盘配置或系统凭证库。 */
function patchWithSecrets(partial, { config, credentials, log } = {
  config: require('./config.cjs'), credentials: require('./credentials.cjs'), log: require('./log.cjs'),
}) {
  const current = config.get()
  const oldRefs = refsOf(current)
  const staged = new Set()
  const replaced = new Set()
  const incoming = { ...(partial ?? {}) }

  function freshRef(base) {
    let ref
    do {
      ref = `${base}:${randomUUID()}`
    } while (oldRefs.has(ref) || staged.has(ref) || credentials.has(ref))
    return ref
  }

  function updateRef(ref, draft, base) {
    if (typeof draft !== 'string' || draft === MASK) return ref
    const hadKey = ref && credentials.has(ref)
    if (!draft && !hadKey) return ref

    const nextRef = freshRef(base)
    if (hadKey) replaced.add(ref)
    if (draft) {
      credentials.set(nextRef, draft)
      staged.add(nextRef)
    }
    return nextRef
  }

  function cleanup(refs) {
    let missed = 0
    for (const ref of refs) {
      try {
        if (credentials.has(ref)) credentials.remove(ref)
      } catch {
        // 不让清理失败掩盖配置写入错误，也不在日志记录凭证内容。
        missed += 1
      }
    }
    if (missed) log.warn(`配置保存后的凭证清理未完成（${missed} 项未清理）`)
  }

  let saved
  try {
    if (Array.isArray(incoming.providers)) {
      const existing = new Map(current.providers.map((p) => [p.id, p.credentialRef]))
      incoming.providers = incoming.providers.map(({ apiKey, ...provider }) => {
        const base = credentials.refForProvider(provider.id)
        // 连续保存可能仍带 UI 的旧 ref；已存在的供应商以当前配置为准。
        const ref = existing.get(provider.id) || provider.credentialRef || base
        return { ...provider, credentialRef: updateRef(ref, apiKey, base) }
      })
    }
    if (incoming.search && typeof incoming.search === 'object') {
      const { apiKey, ...search } = incoming.search
      const base = credentials.refForSearch(search.provider || current.search.provider || 'custom')
      const ref = current.search.credentialRef || search.credentialRef || (apiKey === undefined ? '' : base)
      incoming.search = { ...search, credentialRef: updateRef(ref, apiKey, base) }
    }
    saved = config.patch(incoming)
  } catch (error) {
    cleanup(staged)
    throw error
  }

  // 必须用规范化后的已提交配置判定：不能删除仍被另一个供应商或搜索引用的凭证。
  const keep = refsOf(saved)
  const providerRefs = Array.isArray(incoming.providers) ? current.providers.map((p) => p.credentialRef) : []
  const retired = new Set([...providerRefs, ...replaced, ...staged])
  cleanup([...retired].filter((ref) => ref && !keep.has(ref)))
  return saved
}

module.exports = { patchWithSecrets }
