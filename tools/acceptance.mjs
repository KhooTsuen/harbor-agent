import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const usage = [
  '用法：npm run acceptance -- --fixtures',
  'Windows 离线夹具：运行 API SSE / Codex CLI JSONL 适配器；不启动 Harbor，不联网，不读真实凭证。',
  '经验闭环另有 tools/e2e-real-experience.mjs：--selfcheck 只验判据；真实模型场景只覆盖 API，不覆盖 Codex CLI 或桌面 UI。',
].join('\n')

if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log(usage)
} else if (args.length !== 1 || args[0] !== '--fixtures') {
  console.error(`NOT_RUN：旧版真机验收及其参数已禁用，不会查找、启动或停止任何 Harbor 实例。\n${usage}`)
  process.exitCode = 2
} else if (process.platform !== 'win32') {
  console.error('NOT_RUN：Windows 命令启动夹具只能在 Windows 上运行。')
  process.exitCode = 2
} else {
  try {
    const { runFixtures } = await import('./acceptance-fixtures.mjs')
    runFixtures(fileURLToPath(new URL('../', import.meta.url)))
  } catch (error) {
    console.error(`FAIL：${error.message}`)
    process.exitCode = 1
  }
}
