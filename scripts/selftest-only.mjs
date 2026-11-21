/**
 * 只跑指定的几组自检（**调试用**，不进 verify 链）
 *
 *   node scripts/selftest-only.mjs 193 194
 * 在加载业务模块之前选择独占目录；无匹配时不加载、也不创建目录。
 */
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { report } from './selftest/harness.mjs'

const want = process.argv.slice(2)
if (want.length === 0) {
  console.log('用法：node scripts/selftest-only.mjs <编号前缀...>   例：node scripts/selftest-only.mjs 193 194')
  process.exit(2)
}

/* GROUPS 里只有函数、没有名字 —— 按 groups.mjs 的 import 顺序建「编号 → 名字」再对下表 */
const fs = await import('node:fs')
const file = new URL('./selftest/groups.mjs', import.meta.url)
const src = fs.readFileSync(file, 'utf8')
const imported = [...src.matchAll(/import \{ run as (\w+) \} from '\.\/groups\/([\w-]+)\.mjs'/g)].map((m) => ({
  name: m[1],
  file: m[2],
}))
const names = (src.match(/export const GROUPS = \[([\s\S]*?)\n\]/)?.[1] ?? '')
  .split(',')
  .map((part) => part.trim())
  .filter(Boolean)

const picked = names
  .map((name, index) => ({ name, index }))
  .filter(({ name }) => {
    const entry = imported.find((item) => item.name === name)
    return entry && want.some((prefix) => entry.file.startsWith(prefix))
  })

if (picked.length === 0) {
  console.log(`没有匹配到任何组：${want.join(', ')}`)
  process.exit(2)
}

process.env.HARBOR_UNIT_TEST = '1'
process.env.HARBOR_UNIT_TEST_DATA_DIR = fileURLToPath(new URL(`../data/harbor-test/runs/selftest-${randomUUID()}`, import.meta.url))
const { prepareSelftest, cleanupSelftest } = await import('./selftest/env.mjs')
prepareSelftest()
try {
  for (const { name, index } of picked) {
    const { file } = imported.find((item) => item.name === name)
    const { run } = await import(`./selftest/groups/${file}.mjs`)
    console.log(`\n===== ${name}（GROUPS[${index}]）=====`)
    await run()
  }
} finally {
  cleanupSelftest()
}
process.exitCode = report()
