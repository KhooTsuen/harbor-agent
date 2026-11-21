const path = require('node:path')
const approvals = require('./approval.cjs')
const { isInside, realpath, sensitiveReason, pathsEqual } = require('../capability-rules.cjs')

const WRITERS = new Set(['write_file', 'edit_file'])

function targetOf(args, workdir) {
  if (!workdir || typeof args?.path !== 'string' || !args.path) return ''
  const requested = path.resolve(workdir, args.path)
  const target = realpath(requested)
  return isInside(target, realpath(workdir)) && !sensitiveReason(requested) && !sensitiveReason(target)
    ? target
    : ''
}

/** 只在这次执行中放行一个明确的文件操作，不创建任务或会话授权。 */
async function request(name, args, ctx) {
  if (!ctx.canApproveWriteException || ctx.permission === 'readonly' || !WRITERS.has(name) ||
      typeof ctx.confirm !== 'function' || ctx.signal?.aborted) return null
  const target = targetOf(args, ctx.workdir)
  if (!target) return null
  const approvedArgs = { ...args, path: target }
  const action = name === 'write_file' ? '写入文件' : '修改文件'
  const approved = await approvals.ask({ ...ctx, freshApproval: true }, {
    kind: 'write-exception',
    name,
    args: { ...approvedArgs },
    scope: 'once',
    summary: `本轮当前禁止写入。是否仅允许这一次${action}？`,
    impact: [`目标：${target}`, '只解除这一次文件操作的禁写限制；后续操作仍需单独批准。'],
  })
  if (approved !== true || ctx.signal?.aborted || !pathsEqual(target, targetOf(args, ctx.workdir))) return null
  return approvedArgs
}

module.exports = { request }
