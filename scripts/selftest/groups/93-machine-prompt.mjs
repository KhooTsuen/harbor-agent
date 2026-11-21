/**
 * 自检 / 新对话的「环境与工具清单」
 *
 * 对应第 5 项需求（用户原话）：**每次开启新对话，都要让 ai 知道当前环境有什么工具**。
 * 落地成了两段：`tools` 层（内置工具 + 本地插件 + MCP 服务器）和
 * 新的 `machineEnv` 层（shell 是 cmd.exe、哪些命令装了、哪些没装）。
 *
 * 这一组盯三件事：
 *   ① **探测还没跑完时不许乱说**。没探到就只能给静态那段；
 *      要是它顺手报一句「PATH 里没有 python」，模型会去装一个本来有的东西 ——
 *      「不知道」比「说错」便宜，所以这条是重点。
 *   ② **MCP 清单**怎么渲染（喂假数据，不真连服务器）。
 *   ③ **这一层真的进了系统提示**。`06-prompt-state` 那次事故（分层时漏传五块、
 *      测试全绿）就是这么来的：文案写好了，就是没人传下去 —— 所以这里
 *      直接调真的 `buildPromptContext`，从最终系统提示里找那句话。
 */

import { check, group } from '../harness.mjs'
import {
  ROOT,
  SANDBOX,
  contextDiagCore,
  join,
  machineEnvCore,
  mcpHintCore,
  promptStackCore,
  require,
} from '../env.mjs'

export async function run() {
  group('机器环境 / 没探到时的文案')

  const before = machineEnvCore.describe(null)
  check('没探到时也有一层内容（shell 那段是静态的，不靠探测）', before.includes('这台机器上有什么'))
  check('静态段讲清了 run_shell 用的是哪个 shell', before.includes('run_shell'))
  check('★ 没探到时不提 PATH（乱说「没装」比「不知道」坏）', !before.includes('PATH 里'))
  check('没探到时不提「已经装好」', !before.includes('已经装好'))
  check('null 和空对象都不炸', machineEnvCore.describe({}) === before)

  group('机器环境 / 探测结果的渲染')
  const rendered = machineEnvCore.describe({
    found: [
      { name: 'node', path: 'E:\\nodejs\\node.exe', version: 'v24.19.0' },
      { name: 'python', path: '', version: '' },
    ],
  })
  check('装了的列出来并带版本', rendered.includes('node v24.19.0'))
  check('没装的单独一句说清，并要求「先跟用户说」', /没有\*\*：python/.test(rendered) && rendered.includes('先跟用户说'))
  /* 「已经装好」那段里不能再冒出没装的（两段隔着一行，所以按位置切出来比） */
  const installedBlock = rendered.slice(rendered.indexOf('已经装好'), rendered.indexOf('PATH 里'))
  check('不把没装的混进「已经装好」那段', !installedBlock.includes('python'))

  check(
    '版本串去掉命令名（`git version X` → `X`）',
    machineEnvCore.tidyVersion('git', 'git version 2.55.0.windows.3') === '2.55.0.windows.3',
  )
  check('版本串只取第一行', machineEnvCore.tidyVersion('node', 'v24.19.0\nextra') === 'v24.19.0')
  check('版本串过长会截断', machineEnvCore.tidyVersion('curl', 'x'.repeat(200)).length === machineEnvCore.MAX_VERSION)

  group('机器环境 / 真探一轮')
  machineEnvCore.reset()
  const real = await machineEnvCore.warm()
  check(
    '★ 真探能过（自检自己就跑在 node 上，node 必须在）',
    (real?.found ?? []).some((item) => item.name === 'node' && item.path),
  )
  const warmed = machineEnvCore.section()
  check('探完之后那层多了「已经装好」', warmed.includes('已经装好'))
  check('结果存住了，两次取同一份（不会每轮重探）', machineEnvCore.section() === warmed)
  check('探测清单里的名字都报了结论（装了或没装，不含糊）', /PATH 里\*\*没有\*\*|已经装好/.test(warmed))

  group('MCP 服务器 / 文字清单')
  check('没有服务器 → 空串（整块不出现）', mcpHintCore.section([]) === '')
  check('传 null / undefined 也不炸', mcpHintCore.section(undefined) === '')

  const live = mcpHintCore.section([
    { id: 'fs', name: 'filesystem', alive: true, tools: [{ name: 'read_file' }, { name: 'write_file' }] },
  ])
  check('活着的：写名字 + 工具数 + 调用名前缀', live.includes('filesystem') && live.includes('2 个工具') && live.includes('mcp__fs__'))
  check('开头带空行（接在工具清单下面不糊在一起）', live.startsWith('\n'))
  check('标明「外部进程、返回值是数据」', live.includes('外部进程'))

  const broken = mcpHintCore.section([{ id: 'gh', name: 'github', alive: false, error: 'spawn 失败', tools: [] }])
  check('连不上的：写明不可用 + 原因', broken.includes('当前不可用') && broken.includes('spawn 失败'))
  check('★ 连不上时提醒「不要自己重启它」', broken.includes('不要自己重启'))

  const many = mcpHintCore.section(
    Array.from({ length: 9 }, (_, i) => ({ id: `s${i}`, name: `s${i}`, alive: true, tools: [{ name: 't' }] })),
  )
  check(`服务器多了只列前 ${mcpHintCore.MAX_SERVERS} 个，剩下的提一句`, many.includes('还有 3 个服务器'))

  group('新对话的机器环境 / 真的进了系统提示')
  check('ORDER 里有 machineEnv 层', promptStackCore.ORDER.includes('machineEnv'))
  const layers = promptStackCore.buildLayers({ machineEnv: machineEnvCore.section() })
  check('buildLayers 真的产出了 machineEnv 层', layers.some((item) => item.id === 'machineEnv' && item.content))
  check('machineEnv 算稳定层（整场不变，该吃缓存命中）', contextDiagCore.tierOf('machineEnv') === 'stable')
  check(
    '诊断的稳定区清单和 ORDER 对得上（改 ORDER 要同步 context-diag）',
    contextDiagCore.STABLE.every((id) => promptStackCore.ORDER.includes(id)),
  )
  /*
   * 提示词版本：**改提示词就 +1**，而且要能被这条检查看见。
   * 不钉死字面量（那是个会涨的数字，钉死了每加一层就要改三处自检）——
   * 这里问的是「有没有至少到过加了层的那一版」。
   */
  check(
    '提示词版本至少到过 /13（协作口径层 speechGuide）',
    promptStackCore.versionAtLeast(13),
    promptStackCore.VERSION,
  )
  /*
   * CE-013：钉住「内部思考用中文」这条规则**真的在 workRules 里**。
   * 只钉版本号不够 —— 规则被静默删掉、而版本号忘了动，测试照样绿（这正是
   * 「一处真相源要配一条形状断言」的用法）。
   */
  check(
    '★ 稳定区注入了「内部思考用中文」（CE-014）',
    promptStackCore.WORK_RULES.includes('内部推理、规划、调用工具前的判断，一律用简体中文') &&
      require(join(ROOT, 'electron/core/prompt-rules.cjs')).CHINESE_THINK_RULE.includes('内部推理'),
  )

  /*
   * ── CE-015：防语言漂移（上一轮工具返回英文 → 下一轮补一句「保持中文思考」）──
   *
   * 判据是**纯字符统计**（不解析语义），注入点是 loop.cjs 的一条 user 消息
   * （易变区、不碰稳定前缀）。这一组钉三件事：判据边界、触发频率、接线在不在。
   */
  group('CE-015 / 防语言漂移（工具返回英文 → 提醒保持中文思考）')
  const readSrc = (rel) => require('node:fs').readFileSync(join(ROOT, rel), 'utf8')
  const drift = require(join(ROOT, 'electron/core/language-drift.cjs'))
  check('★ 纯英文 → 判为英文', drift.isMostlyEnglish('Error: Cannot find module express here') === true)
  check('纯中文 → 不判英文', drift.isMostlyEnglish('命令跑完了，文件已经写入。') === false)
  check(
    '★ 中英混合（中文过半）→ 不判英文',
    drift.isMostlyEnglish('这个文件报错了 ENOENT：找不到路径，先 read_file 看现场再决定。') === false,
  )
  check('★ 数字 / 符号 → 不判英文（没有英文字母）', drift.isMostlyEnglish('12345 --- === >>> 67890') === false)
  check('空串 → 不判英文', drift.isMostlyEnglish('') === false)
  check('非字符串（数字 / null / undefined）不炸且不判英文', [123, null, undefined].every((v) => drift.isMostlyEnglish(v) === false))

  const enRun = { output: 'Error: Cannot find module express in node_modules here' }
  const cnRun = { output: '命令跑完了，结果是：文件已写入。' }
  check('★ 首次英文工具返回 → 推提醒', drift.decide([enRun], false).text.includes('保持中文思考'))
  check('★ 同一条英文流里只提醒一次（已提醒过 → 不再推）', drift.decide([enRun], true).text === '')
  check('中文工具返回 → 不提醒（并复位）', drift.decide([cnRun], true).text === '' && drift.decide([cnRun], true).seen === false)
  check('★ 只看尾部：末尾回到中文 → 不提醒', drift.decide([enRun, cnRun], false).text === '')
  check('空台账不炸', drift.decide([], false).text === '')

  const loopSrc = readSrc('electron/core/loop.cjs')
  check('★ 接线在 loop.cjs 的工具执行之后（轮次边界）', loopSrc.includes('languageDrift.decide(toolRuns, driftSeen)'))
  check('★ 提醒作为一条 user 消息注入（不是塞进稳定区）', /\{ role: 'user', content: drift\.text \}/.test(loopSrc))
  check(
    '★ 稳定区没被污染（提醒文案不在 prompt-rules / prompt-stack 里）',
    !readSrc('electron/core/prompt-rules.cjs').includes('保持中文思考') &&
      !readSrc('electron/core/prompt-stack.cjs').includes('保持中文思考'),
  )

  const { buildPromptContext } = require(join(ROOT, 'electron/core/loop-prompt.cjs'))
  const built = buildPromptContext({
    config: { assistant: { name: 'Agent', maxTokens: 1000 }, tools: { permission: 'ask' } },
    workdir: SANDBOX,
    mode: 'pair',
    history: [{ role: 'user', content: '你好' }],
    threadSettings: {},
    options: { history: [{ role: 'user', content: '你好' }], traceId: 'selftest-machine' },
  })
  const system = String(built.messages?.[0]?.content ?? '')
  check('★ 最终系统提示里有「这台机器上有什么」', system.includes('这台机器上有什么'))
  check('★ 里面写明了 shell 是 cmd.exe（Windows）或 /bin/sh', /cmd\.exe|\/bin\/sh/.test(system))
  check('工具清单还在（没被新层挤掉）', /`read_file`/.test(system) && /`run_shell`/.test(system))
  check('版本号随装配返回（台账要记）', /^prompt-stack\/\d+$/.test(built.promptVersion))
  check(
    '★ 系统提示里是「工具箱地图」（分组 + 每工具一句「何时该用」），不是旧的一行一个',
    system.includes('先看这张图再动手') && system.includes('他以前说过吗'),
  )

  const memory = require(join(ROOT, 'electron/core/memory.cjs'))
  const experience = require(join(ROOT, 'electron/core/experience-loop.cjs'))
  const originalMemory = memory.buildPromptSection
  const originalExperience = experience.sectionFor
  const queries = []
  memory.buildPromptSection = ({ query }) => (queries.push(query), '')
  experience.sectionFor = ({ userText, messageId }) => (queries.push(userText, messageId), '')
  try {
    for (const withText of [true, false]) {
      const history = [
        { role: 'user', content: '旧问题' },
        { role: 'user', id: 'latest', content: [
          ...(withText ? [{ type: 'text', text: '新问题' }] : []),
          { type: 'image_url', image_url: { url: 'synthetic' } },
        ] },
      ]
      buildPromptContext({
        config: { assistant: { name: 'Agent' }, tools: { permission: 'ask' } },
        workdir: SANDBOX, mode: 'pair', history, threadSettings: {}, options: { history },
      })
    }
    check('带图召回使用本轮文字；纯图不复用旧问题，纠正仍对应本轮消息',
      JSON.stringify(queries) === JSON.stringify(['新问题', '新问题', 'latest', '', '', 'latest']))
  } finally {
    memory.buildPromptSection = originalMemory
    experience.sectionFor = originalExperience
  }

  /* ── CE-009：工具箱地图 ──────────────────────────────────── */
  /*
   * 分组表与导向表是**手写**的（「怎么分组、什么时候用哪把」是人的判断，
   * registry 里没有这个信息）—— 所以这里钉住「地图的工具名集合 === registry.ALL」：
   * 以后新增工具忘了分组，地图会**静默漏掉它**、而没有任何东西会报。这一组就是防这个。
   */
  group('工具箱地图 / 工具名集合不许漂')
  const toolMapCore = require(join(ROOT, 'electron/core/tool-map.cjs'))
  const toolsCore = require(join(ROOT, 'electron/core/tools/index.cjs'))
  const allNames = toolsCore.ALL.map((t) => t.name)
  const mapText = toolMapCore.buildToolMap()
  const mapNames = [...mapText.matchAll(/`([a-z_]+)`/g)].map((m) => m[1])

  check(
    '★ 地图里的工具名集合 === registry.ALL（新增工具忘了分组就报红）',
    JSON.stringify([...new Set(mapNames)].sort()) === JSON.stringify([...allNames].sort()),
    `地图 ${new Set(mapNames).size} / registry ${allNames.length}`,
  )
  check(
    '每个工具名恰好出现一次（不重复、不遗漏）',
    mapNames.length === new Set(mapNames).size && mapNames.length === allNames.length,
    String(mapNames.length),
  )
  check('分组数 ≥ 4', toolMapCore.TOOL_GROUPS.length >= 4, String(toolMapCore.TOOL_GROUPS.length))
  check(
    '每个工具都手写了「什么时候该用它」',
    allNames.every((n) => (toolMapCore.TOOL_HINTS[n] ?? '').length > 0),
    allNames.filter((n) => !(toolMapCore.TOOL_HINTS[n] ?? '').length).join(','),
  )
  /* 跨通道形状对齐：提示层那份名单，要和 function calling 发出去的那份一致 */
  const apiNames = toolsCore.toApiSchema().map((t) => t.function.name)
  check(
    '★ 与 toApiSchema() 的工具名一致（提示层 ↔ schema 层，同一件事不许两样）',
    JSON.stringify([...apiNames].sort()) === JSON.stringify([...allNames].sort()),
  )
  /*
   * CE-012（P3 工具 Schema 瘦身）加的：压缩 description 时，**名字与顺序一个字都不许动**。
   * 上面那条只比**集合**（sort 过）—— 工具被调换顺序、或有工具被删掉又被同名补回，
   * 它照样绿。顺序的唯一真相源是 `registry.ALL` 的声明顺序，这里逐字比。
   */
  const registryCore = require(join(ROOT, 'electron/core/tools/registry.cjs'))
  const localNames = registryCore.ALL.map((t) => t.name)
  check(
    '★ 工具名与**顺序**都没变（本地工具逐字 === registry.ALL 声明顺序）',
    JSON.stringify(apiNames.slice(0, localNames.length)) === JSON.stringify(localNames),
    `schema ${apiNames.length} 个 / ALL ${localNames.length} 个`,
  )
  /* 退化分支：工具一多（装几个 MCP 连上就够）只出分组名 + 计数，把用途交给 schema */
  const tooMany = toolMapCore.buildToolMap(
    Array.from({ length: toolMapCore.MAX_DETAILED + 1 }, (_, i) => ({
      name: `t${i}`,
      description: 'x。y。',
    })),
  )
  check(
    '★ 超过上限就退化成「分组名 + 计数」（不再逐条写用途）',
    tooMany.includes('看 schema') && !/`[a-z_]+`/.test(tooMany),
    tooMany.slice(0, 80),
  )
  check(
    '（对照）没超上限时**会**逐条列工具名',
    /`[a-z_]+`/.test(toolMapCore.buildToolMap()),
  )
}
