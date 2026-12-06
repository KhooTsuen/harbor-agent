const { goalPrefix, templatePrefix } = require('./project-workflows.json')
const { noWriteIn, noNetworkIn } = require('./user-constraints.cjs')

/** 看完整正文，保留限制但不从模板授予额外权限；重试同一消息亦然。 */
function workflowAuthorization(text) {
  if (typeof text !== 'string' || !text.startsWith(goalPrefix) || !text.includes(templatePrefix)) return text
  return [noWriteIn(text) ? '不修改文件' : '', noNetworkIn(text) ? '不要联网' : '']
    .filter(Boolean)
    .join('。')
}

module.exports = { workflowAuthorization }
