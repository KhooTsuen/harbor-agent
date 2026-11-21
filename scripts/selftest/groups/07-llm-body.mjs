import { check, group } from '../harness.mjs'
import { ROOT, join, require } from '../env.mjs'

/* ══════════════════════════════════════════════════════════════
   请求体适配（中转站兼容）

   这一组盯的都是「配置改了没反应」或者「上游直接 400」的事，
   **全都不需要联网** —— 构造请求体是纯函数，断言最终对象即可。

   为什么要有这一组：用户要接 OpenRouter 和硅基流动，
   两家的模型名都带 `vendor/` 前缀（`openai/o3-mini`、
   `deepseek-ai/DeepSeek-R1`），参数写法又和官方端点不一样。

   返回来的流（SSE 解析 / 流内错误 / 空闲看门狗）在 79-llm-stream.mjs。
   ══════════════════════════════════════════════════════════════ */

export async function run() {
  const bodyCore = require(join(ROOT, 'electron/core/llm-body.cjs'))
  const { buildChatBody, isReasoningModel, buildUrl } = bodyCore

  group('请求体 / 模型族适配')

  /* ── 推理模型家族：官方端点不接受 max_tokens / temperature ── */

  check('o1 被认出来', isReasoningModel('o1'))
  check('o3-mini 被认出来', isReasoningModel('o3-mini'))
  check('gpt-5 被认出来', isReasoningModel('gpt-5-turbo'))
  check('普通模型不误判', !isReasoningModel('gpt-4o') && !isReasoningModel('deepseek-chat'))

  /*
   * ★ 这条是中转站的真坑：模型名带 vendor 前缀。
   * 只写 /^(o1|o3)/ 的话，`openai/o3-mini` 认不出来 → 照样 400。
   */
  check('★ 带前缀的 openai/o3-mini 也认得出', isReasoningModel('openai/o3-mini'))
  check('★ 带前缀的 openai/gpt-5 也认得出', isReasoningModel('openai/gpt-5'))
  /* 边界：名字里恰好含 o1/gpt-5 但其实是别的模型，不能被误判 */
  check('o1x 不误判', !isReasoningModel('x/o1x'))
  check('★ gpt-50 不误判成 gpt-5', !isReasoningModel('gpt-50'))
  check('gpt-4o 不误判', !isReasoningModel('gpt-4o'))

  const reasoning = buildChatBody({
    model: 'openai/o3-mini',
    messages: [],
    temperature: 0.7,
    topP: 0.9,
    maxTokens: 512,
  })
  check('★ max_tokens 改名为 max_completion_tokens', reasoning.max_completion_tokens === 512)
  check('★ 不再带 max_tokens（官方端点会 400）', reasoning.max_tokens === undefined)
  check('★ 丢掉 temperature', reasoning.temperature === undefined)
  check('★ 丢掉 top_p', reasoning.top_p === undefined)

  for (const model of ['gpt-6-astra', 'openai/gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol']) {
    const body = buildChatBody({ model, messages: [], temperature: 0.7, topP: 0.9, maxTokens: 256, reasoningEffort: 'low' })
    check(`${model} 采用新版 GPT 请求参数`, body.model === model && body.max_completion_tokens === 256 &&
      body.max_tokens === undefined && body.temperature === undefined && body.top_p === undefined && body.reasoning_effort === 'low')
  }
  check('GPT-6 标签后缀不影响家族识别，GPT-60 不误判', isReasoningModel('openai/gpt-6:free') && !isReasoningModel('gpt-60'))
  check('中转站仍可显式覆盖 GPT-6 的参数', buildChatBody({ model: 'gpt-6.2-sol', messages: [],
    maxTokens: 256, provider: { omitParams: ['max_completion_tokens'], extraBody: { max_tokens: 512 } } }).max_tokens === 512)

  const normal = buildChatBody({ model: 'gpt-4o', messages: [], temperature: 0.7, maxTokens: 512 })
  check('普通模型照旧带 temperature', normal.temperature === 0.7)
  check('普通模型照旧带 max_tokens', normal.max_tokens === 512)

  /* ── 输出上限：0 = 不限（2026-09-29 当晚改了两幕）─────────
   *
   * 第一幕：设置里 `assistant.maxTokens = 4096`，用户 363 次请求里输出 token
   * 的最大值**正好是 4096**（两次卡在 4095/4096），长回复被硬切在半句话上，
   * 他问出「你怎么中断了？？」。所以默认改成不限。
   *
   * 第二幕（同一天晚上）：上一版把「不限」实现成「补上模型声明的最大输出」，
   * 于是每次请求都带 `max_tokens: 8192`（deepseek-flash 的声明值），
   * 用户照样看到「说到一半就没了」—— 墙只是从 4096 挪到了 8192，而且没人处理
   * `finish_reason === 'length'`，他连「被截断了」都不知道。
   * 实测（打包版、同一条「写 1500 行」请求）：带 20000 → out=**9341**；
   * **不带** → out=**8033**，两个都超过 8192。所以上游不是只能写 8192，
   * **那堵墙是我们自己发出去的**（老注释里「不发会退到 4096」实测不成立）。
   *
   * 口径：想砍就砍 —— 填了值照发，没填就是**不设限**。
   */
  check(
    '★ 输出不限（0）→ 请求体里没有 max_tokens（别自己砌墙）',
    buildChatBody({ model: 'deepseek-flash', messages: [], maxTokens: 0 }).max_tokens === undefined,
  )
  check(
    '★ 没有预设的模型也一样：不带这个参数（绝不发 0 或负数）',
    buildChatBody({ model: '没有预设的模型名', messages: [], maxTokens: 0 }).max_tokens ===
      undefined,
  )
  check(
    '★ 什么都没传（老调用方）= 不限，不会变成「发一个 0」',
    buildChatBody({ model: 'deepseek-flash', messages: [] }).max_tokens === undefined &&
      buildChatBody({ model: '没有预设的模型名', messages: [] }).max_tokens === undefined,
  )
  check(
    '用户自己填了数字就听用户的（不限只影响「0 / 没填」）',
    buildChatBody({ model: 'deepseek-flash', messages: [], maxTokens: 512 }).max_tokens === 512,
  )
  check(
    '不限时推理模型照样改名（不带 max_tokens）',
    (() => {
      const body = buildChatBody({ model: 'openai/gpt-5', messages: [], maxTokens: 0 })
      return body.max_tokens === undefined && body.max_completion_tokens === undefined
    })(),
  )

  /* ── include_usage ── */

  check(
    '默认带上 stream_options.include_usage',
    buildChatBody({ model: 'm', messages: [] }).stream_options?.include_usage === true,
  )
  check(
    '供应商关掉时不带（有些站点不认这个字段）',
    buildChatBody({ model: 'm', messages: [], provider: { streamUsage: false } }).stream_options ===
      undefined,
  )
  check(
    '非流式请求不带 stream_options',
    buildChatBody({ model: 'm', messages: [], stream: false }).stream_options === undefined,
  )

  /* ── extraBody / omitParams ── */

  const extra = buildChatBody({
    model: 'm',
    messages: [],
    provider: { extraBody: { provider: { order: ['DeepInfra'], allow_fallbacks: true } } },
  })
  check('★ extraBody 原样 merge 进请求体', extra.provider?.order?.[0] === 'DeepInfra')

  const omitted = buildChatBody({
    model: 'm',
    messages: [],
    temperature: 1,
    maxTokens: 10,
    provider: { omitParams: ['temperature', 'max_tokens'] },
  })
  check(
    '★ omitParams 能删掉字段',
    omitted.temperature === undefined && omitted.max_tokens === undefined,
  )

  const override = buildChatBody({
    model: 'm',
    messages: [],
    maxTokens: 10,
    provider: { extraBody: { max_tokens: 999 } },
  })
  check('★ extraBody 优先级最高（用户手写的赢）', override.max_tokens === 999)

  check(
    'extraBody 不是对象时忽略（别把请求体搞坏）',
    buildChatBody({ model: 'm', messages: [], provider: { extraBody: 'nope' } }).model === 'm',
  )
  check(
    'omitParams 里有非字符串时忽略',
    buildChatBody({
      model: 'm',
      messages: [],
      temperature: 1,
      provider: { omitParams: [1, null, 'x'] },
    }).temperature === 1,
  )

  /* ── 工具与基础字段没被搞坏 ── */

  const withTools = buildChatBody({ model: 'm', messages: [], tools: [{ type: 'function' }] })
  check(
    '带工具时仍然设 tool_choice=auto',
    withTools.tool_choice === 'auto' && withTools.tools.length === 1,
  )
  check(
    '没有工具时不发 tools 字段',
    buildChatBody({ model: 'm', messages: [] }).tools === undefined,
  )

  /* ── strict 模式：只给插件（名单里的）加 strict:true ── */
  const strictOn = buildChatBody({
    model: 'm',
    messages: [],
    tools: [
      { type: 'function', function: { name: 'a', parameters: {} } },
      { type: 'function', function: { name: 'b', parameters: {} } },
      { type: 'function', function: { name: 'c', parameters: {} } },
    ],
    strictToolNames: ['a', 'b'],
  })
  check(
    'strictToolNames 只给名单里的 function 加 strict:true',
    strictOn.tools[0].function.strict === true &&
      strictOn.tools[1].function.strict === true &&
      strictOn.tools[2].function.strict === undefined,
  )
  check(
    '不传 strictToolNames 时 function 没有 strict 字段',
    buildChatBody({
      model: 'm',
      messages: [],
      tools: [{ type: 'function', function: { name: 'a' } }],
    }).tools[0].function.strict === undefined,
  )
  check(
    'strictToolNames 空数组也不加 strict',
    buildChatBody({
      model: 'm',
      messages: [],
      tools: [{ type: 'function', function: { name: 'a' } }],
      strictToolNames: [],
    }).tools[0].function.strict === undefined,
  )

  /* ── 思考强度（reasoning_effort）—— 这个档位以前是「假功能」，从没进过请求体 ── */

  check(
    '★ 传了 reasoningEffort 就进请求体',
    buildChatBody({ model: 'm', messages: [], reasoningEffort: 'high' }).reasoning_effort ===
      'high',
  )
  check(
    'max / low / none 都原样透传',
    ['low', 'max', 'none'].every(
      (v) => buildChatBody({ model: 'm', messages: [], reasoningEffort: v }).reasoning_effort === v,
    ),
  )
  check(
    '不传 reasoningEffort 就不发这个字段',
    buildChatBody({ model: 'm', messages: [] }).reasoning_effort === undefined,
  )
  check(
    '空字符串也不发（不做无意义的字段）',
    buildChatBody({ model: 'm', messages: [], reasoningEffort: '' }).reasoning_effort === undefined,
  )

  group('请求体 / URL 拼接')

  check(
    'baseUrl 末尾有斜杠不会拼成双斜杠',
    buildUrl('https://a.b/v1/', '/chat/completions') === 'https://a.b/v1/chat/completions',
  )
  check(
    'chatPath 不带前导斜杠也能拼',
    buildUrl('https://a.b/v1', 'chat/completions') === 'https://a.b/v1/chat/completions',
  )
  check('不传 chatPath 时用默认', buildUrl('https://a.b/v1').endsWith('/chat/completions'))
}
