import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { makeRunDir } from './acceptance-fixtures.mjs'

const root = resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)

async function isolated(fn) {
  const dir = makeRunDir(root)
  const unit = process.env.HARBOR_UNIT_TEST
  const data = process.env.HARBOR_UNIT_TEST_DATA_DIR
  process.env.HARBOR_UNIT_TEST = '1'
  process.env.HARBOR_UNIT_TEST_DATA_DIR = dir
  try {
    await fn(dir)
  } finally {
    for (const [key, previous] of [['HARBOR_UNIT_TEST', unit], ['HARBOR_UNIT_TEST_DATA_DIR', data]]) {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
    assert.equal(resolve(dir), dir)
    rmSync(dir, { recursive: true, force: true })
  }
}

test('MCP 不复用故障连接，手动重启健康连接也会再次握手', async (t) => isolated(async () => {
  const { McpConnection } = require('../electron/core/mcp-connection.cjs')
  const pool = require('../electron/core/mcp.cjs')
  let attempts = 0
  t.mock.method(McpConnection.prototype, 'start', async function () {
    if (++attempts === 1) throw Error('fixture handshake failed')
    this.alive = true
  })
  const servers = [{ id: 'fixture', command: 'fixture', enabled: true }]
  try {
    assert.equal((await pool.startAll(servers))[0].alive, false)
    assert.equal((await pool.startAll(servers))[0].alive, true)
    await pool.startAll(servers)
    assert.equal(attempts, 2)
    await pool.startAll(servers, { restart: true })
    assert.equal(attempts, 3)
    await pool.startAll([{ ...servers[0], cwd: 'fixture-workdir' }])
    assert.equal(attempts, 4)
  } finally {
    pool.stopAll()
  }
}))

test('四段下载只有单个并发连接', async (t) => isolated(async (dir) => {
  const engine = require('../electron/core/download-engine.cjs')
  const data = Buffer.alloc(4 * 1024 * 1024, 13)
  const file = join(dir, 'download.bin')
  const ranges = []
  let inflight = 0
  let peak = 0
  t.mock.method(globalThis, 'fetch', async (_url, { headers }) => {
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range)
    ranges.push([Number(first), Number(last)])
    inflight += 1
    peak = Math.max(peak, inflight)
    return new Response(new ReadableStream({
      async pull(controller) {
        await delay(5)
        controller.enqueue(data.subarray(Number(first), Number(last) + 1))
        inflight -= 1
        controller.close()
      },
    }), { status: 206, headers: { 'content-range': `bytes ${first}-${last}/${data.length}` } })
  })
  const result = await engine.downloadFile({ url: 'https://fixture.invalid/download', file, connections: 4 })
  assert.equal(ranges.length, 5)
  assert.equal(peak, 1)
  assert.equal(result.connections, 1)
  assert.deepEqual(readFileSync(file), data)
}))

test('修改插件子目录后刷新已缓存的工具 Schema', async () => isolated(async () => {
  const plugins = require('../electron/core/plugins.cjs')
  const watcher = require('../electron/core/plugin-watcher.cjs')
  const registry = require('../electron/core/tools/registry.cjs')
  const dir = join(plugins.pluginsDir(), 'fixture')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name_for_model: 'fixture_plugin' }))
  writeFileSync(join(dir, 'run.cjs'), 'exports.run = () => "fixture"')
  const schema = join(dir, 'schema.json')
  const stop = watcher.start()
  try {
    registry.reloadPlugins()
    assert.deepEqual(registry.byName('fixture_plugin').parameters.properties, {})
    writeFileSync(schema, JSON.stringify({ properties: { label: { type: 'string' } } }))
    const deadline = Date.now() + 5_000
    while (!registry.byName('fixture_plugin')?.parameters.properties.label && Date.now() < deadline) {
      await delay(25)
    }
    assert.equal(registry.byName('fixture_plugin').parameters.properties.label?.type, 'string')
  } finally {
    stop()
  }
}))
