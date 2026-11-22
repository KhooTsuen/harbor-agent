import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { app, candidatePaths, entry, info, inspect, installation, moveKnown, plainDir, unlinkDuplicate } from './sync-candidate-three-paths.mjs'
import { readPlan, readState, record, writeState } from './sync-candidate-three-state.mjs'

const group = (dir, index, kind) => join(dir, `${index}-${kind}`)
const count = (batch) => batch.next.reduce((total, item) => total + item.files, 0)
const exact = (actual, expected) => actual && expected && actual.digest === expected.digest &&
  String(actual.stat.dev) === expected.dev && String(actual.stat.ino) === expected.ino

export async function preflight(config, source) {
  assert.equal(dirname(source).toLowerCase(), config.candidates.toLowerCase(), '请指定候选目录下的直接子目录')
  assert.match(basename(source), /^Harbor-[\w.-]+$/, '候选目录名称无效')
  await plainDir(config.candidates)
  const paths = await candidatePaths(source)
  const expected = []
  for (const rel of paths) {
    const item = await inspect(source, rel)
    assert.ok(item, `候选包程序文件缺失：${rel}`)
    expected.push(item)
  }
  config.verify(source)
  const baseStat = await info(dirname(config.base))
  const old = []
  for (const target of config.targets) {
    await installation(target)
    assert.ok(await info(join(target, app)), `安装缺少应用目录：${target}`)
    for (const path of [target, join(target, 'resources')]) {
      assert.equal((await info(path)).dev, baseStat.dev, `安装与事务目录必须同卷：${path}`)
    }
    const snapshot = []
    for (const rel of paths) snapshot.push(record(await inspect(target, rel)))
    old.push(snapshot)
  }
  return { paths, expected, old }
}

export async function prepare(config, dir, source, { paths, expected, old }) {
  const staging = await mkdtemp(join(dir, 'stage-'))
  const batches = []
  for (const [index, target] of config.targets.entries()) {
    const incoming = group(staging, index, 'incoming')
    const backup = group(staging, index, 'backup')
    await mkdir(join(incoming, 'resources'), { recursive: true })
    await mkdir(join(backup, 'resources'), { recursive: true })
    const next = []
    for (const [item, rel] of paths.entries()) {
      await cp(join(source, rel), join(incoming, rel), { recursive: true, errorOnExist: true, force: false })
      const observed = await inspect(incoming, rel)
      assert.equal(observed?.digest, expected[item].digest, `暂存内容与候选清单不一致：${rel}`)
      next.push(record(observed))
    }
    config.verify(incoming)
    batches.push({ target, old: old[index], next })
  }
  const plan = readPlan({ version: 1, attempt: basename(staging), paths, batches }, config.targets)
  await writeState(dir, 'plan.json', plan)
  return plan
}

function classify(actual, locations, old, next) {
  const key = actual.map((item, slot) => {
    if (!item) return '-'
    if (exact(item, old)) return 'o'
    if (exact(item, next)) return 'n'
    throw new Error(`发现未知或已变化的程序路径，拒绝覆盖：${locations[slot]}`)
  }).join('')
  // Positions: installation, backup, incoming. Two links mean a move was interrupted.
  const phases = old ? { 'o-n': 0, oon: 0.5, '-on': 1, non: 1.5, 'no-': 2 }
    : { '--n': 1, 'n-n': 1.5, 'n--': 2 }
  assert.ok(Object.hasOwn(phases, key), `程序位置与事务清单不符：${locations[0]} (${key})`)
  return phases[key]
}

async function scan(config, dir, plan) {
  await plainDir(dir)
  const staging = join(dir, plan.attempt)
  await plainDir(staging)
  const steps = []
  for (const [index, { target, old, next }] of plan.batches.entries()) {
    const backup = group(staging, index, 'backup')
    const incoming = group(staging, index, 'incoming')
    for (const base of [target, backup, incoming]) await installation(base)
    const pairs = new Map()
    for (const [item, rel] of plan.paths.entries()) {
      const bases = [target, backup, incoming]
      const locations = bases.map((base) => join(base, rel))
      const actual = []
      for (const base of bases) actual.push(await inspect(base, rel))
      pairs.set(rel, { actual, locations, phase: classify(actual, locations, old[item], next[item]), hadOld: !!old[item] })
    }
    const others = plan.paths.filter((rel) => rel !== entry)
    for (const rel of [entry, ...others]) {
      const pair = pairs.get(rel)
      if (pair.hadOld) steps.push({ index, rel, kind: 'backup', from: 0, to: 1, pair, progress: Math.min(pair.phase, 1) })
    }
    for (const rel of [...others, entry]) {
      const pair = pairs.get(rel)
      steps.push({ index, rel, kind: 'install', from: 2, to: 0, pair, progress: Math.max(0, pair.phase - 1) })
    }
  }
  const prefix = steps.findIndex(({ progress }) => progress !== 1)
  assert.ok(prefix < 0 || steps.slice(prefix + 1).every(({ progress }) => progress === 0), '安装状态不是合法的事务进度')
  return steps
}

export async function execute(config, dir, plan, { rollback, stopHost }) {
  const steps = await scan(config, dir, plan)
  if (rollback && !await readState(dir, 'rollback.json')) await writeState(dir, 'rollback.json', { status: 'rolling-back' })
  const active = rollback ? steps.reverse().filter(({ progress }) => progress > 0) : steps.filter(({ progress }) => progress < 1)
  let previous = -1
  for (const { index, rel, kind, from, to, progress, pair } of active) {
    if (previous !== index) {
      await config.guard(stopHost)
      previous = index
    }
    const [start, end] = rollback ? [to, from] : [from, to]
    const tag = `${rollback ? 'rollback-' : ''}${kind}:${index}:${rel}`
    if (progress === 0.5) {
      await unlinkDuplicate(pair.locations[start], pair.locations[end], pair.actual[start].stat)
    } else {
      await moveKnown(pair.locations[start], pair.locations[end], pair.actual[start], () => config.checkpoint(`linked:${tag}`))
      pair.actual[end] = pair.actual[start]
      pair.actual[start] = null
    }
    await config.checkpoint(`moved:${tag}`)
  }
  const status = rollback ? 'rolled-back' : 'committed'
  const final = await scan(config, dir, plan)
  assert.ok(final.every(({ progress }) => progress === (rollback ? 0 : 1)), '事务未达到预期终态')
  if (!rollback) for (const target of config.targets) config.verify(target)
  await config.checkpoint(`finishing:${status}`)
  await writeState(dir, 'finished.json', { status })
  const files = count(plan.batches[0])
  console.log(rollback ? `已回滚全部目标。备份及暂存目录：${dir}` : `三套程序一致：每套 ${files} 个文件。原程序备份保留在 ${dir}`)
}
