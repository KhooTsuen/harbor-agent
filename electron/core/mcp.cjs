/**
 * MCP 客户端（Model Context Protocol）
 *
 * 只实现真正用得到的部分：**stdio 传输 + 工具**。
 * resources / prompts / 采样回调这些先不做 —— 没有实际用途之前不值得写。
 *
 * 单个连接的一生在 mcp-connection.cjs（起进程、握手、JSON-RPC、超时）。
 * 这一个文件是**连接池**：有哪几个服务器、谁活着、工具怎么汇总、什么时候重启。
 *
 * 生命周期：启动时把所有 enabled 的服务器拉起来、缓存工具清单。
 * 之所以「预加载」而不是「用到再连」，是因为工具清单要同步喂给
 * tools.toApiSchema()，而那是同步函数。
 */

const log = require('./log.cjs')
const { McpConnection, PROTOCOL_VERSION } = require('./mcp-connection.cjs')
const netGuard = require('./mcp-network-guard.cjs')
const observer = require('./error-observer.cjs')

/* ══════════════════════════════════════════════════════════════
   连接池
   ══════════════════════════════════════════════════════════════ */

/** serverId -> McpConnection */
const connections = new Map()

/** 已启动过的配置指纹，用来判断要不要重启 */
let lastFingerprint = ''

function fingerprint(servers) {
  return JSON.stringify(
    servers
      /* network / url / transport 也会决定「要不要拦」→ 必须进指纹，改了才重启 */
      .map((s) => [s.id, s.name, s.command, s.args, s.env, s.enabled, s.network, s.url, s.transport,
        s.cwd, s.useBundledNode, s.timeoutMs, s.inheritEnvironment, s.envAllowlist, s.permission])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  )
}

/** 启动配置里所有 enabled 的服务器 */
async function startAll(servers, { restart = false } = {}) {
  const next = fingerprint(servers)
  if (!restart && next === lastFingerprint && connections.size > 0 &&
      [...connections.values()].every((conn) => conn.alive && !conn.error)) return status()

  stopAll()
  lastFingerprint = next

  const enabled = (servers ?? []).filter((s) => s.enabled && s.command)
  if (enabled.length === 0) return status()

  /*
   * ★ 启动之前先过一遍网络策略（见 mcp-network-guard.cjs）：
   * 「声明不给网络」却又要联网的服务器，这次不启动。
   */
  const { blocked } = netGuard.guardServers(enabled)

  /*
   * 被拦下的**也留在表里** —— 和「启动失败」一个待遇。
   * 不留的话，设置页就显示不出「为什么它没起来」，那正是用户最想知道的。
   */
  for (const entry of blocked) {
    const conn = new McpConnection(enabled.find((s) => s.id === entry.id))
    conn.error = entry.reason
    conn.blockedReason = entry.reason
    connections.set(entry.id, conn)
    log.warn(`MCP「${entry.id}」被网络策略拦下：${entry.reason}`)
  }

  const blockedIds = new Set(blocked.map((entry) => entry.id))

  await Promise.all(
    enabled
      .filter((server) => !blockedIds.has(server.id))
      .map(async (server) => {
        const conn = new McpConnection(server)
        connections.set(server.id, conn)
        try {
          await conn.start()
          if (connections.get(server.id) !== conn) return conn.stop()
          log.info(`MCP「${server.id}」已连接，${conn.tools.length} 个工具`)
        } catch (error) {
          conn.stop()
          if (connections.get(server.id) !== conn) return
          conn.error = error instanceof Error ? error.message : String(error)
          log.warn(`MCP「${server.id}」启动失败：${conn.error}`)
          /* 记一笔：MCP 起不来用户只看到「工具没了」，而且它平时只落一行 warn */
          observer.record(error, { source: 'mcp', location: server.id, tool: server.id })
        }
      }),
  )

  return status()
}

function stopAll() {
  for (const conn of connections.values()) conn.stop()
  connections.clear()
}

function status() {
  return [...connections.values()].map((conn) => {
    const net = netGuard.statusOf(conn.config)
    return {
      id: conn.id,
      name: conn.config.name || conn.id,
      alive: conn.alive,
      error: conn.error,
      toolCount: conn.tools.length,
      tools: conn.tools.map((t) => ({ name: t.name, description: t.description })),
      /* ── 2026-09-24 新增（上面那些老字段一个没动）── */
      blockedReason: conn.blockedReason ?? '',
      networkStatus: conn.blockedReason ? 'blocked' : net.status,
      networkNote: net.note,
    }
  })
}

/** 所有 MCP 工具（展开成统一格式） */
function listTools() {
  const out = []
  for (const conn of connections.values()) {
    if (conn.alive) out.push(...conn.tools)
  }
  return out
}

/** 按完整名调用；名字不是 MCP 工具时返回 null（交给本地工具处理） */
async function callTool(fullName, args, signal) {
  for (const conn of connections.values()) {
    const tool = conn.tools.find((t) => t.fullName === fullName)
    if (!tool) continue
    if (!conn.alive) throw new Error(`MCP 服务器「${conn.id}」不在运行`)
    return await conn.call(tool.name, args, signal)
  }
  return null
}

/** 启动时初始化（app ready 之后调） */
async function boot(configModule) {
  try {
    const servers = configModule.get().mcp?.servers ?? []
    await startAll(servers)
  } catch (error) {
    log.warn(`MCP 初始化失败：${error instanceof Error ? error.message : error}`)
  }
}

module.exports = {
  boot,
  startAll,
  stopAll,
  status,
  listTools,
  callTool,
  PROTOCOL_VERSION,
}
