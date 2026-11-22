# 模型专项检测

在「设置 → 服务商 → 模型能力」展开单个模型，手动选择工具续轮、上下文限额或输出限额。专项检测会产生合成 API 请求，服务商可能按 token 收费。结果随当前服务商配置显示，存在当前页面内存中。原有一键测试和批量重测继续执行连接、工具调用和图片检测。

- 工具续轮最多请求 2 次，每次最多 256 个输出 token。首轮验证单个指定函数及参数，第二轮按调用 ID 回填仅此次已知的随机字符串。模型准确复述字符串并正常结束即可确认通过。
- 上下文限额最多请求 3 次，分别生成 4、16、64 KiB 的 ASCII 合成填充，每次输出预算 256 tokens。通过需要正确复述填充两端随机值并回传输入用量。结果中的输入下界来自上游报告的 token 用量。
- 输出限额最多请求 3 次，输出预算依次为 256、1,024、4,096 tokens。上游返回有效输出、有效终态和实际输出用量时更新下界。服务商报告的输出用量可能包含推理 token。
- 每个请求最多等待 30 秒并读取 2 MiB 响应。失败或证据缺失时停止加档。上游在拒绝请求时明确给出的上下文总上限、输入上限、输出上限各自标注。`length` 说明本次输出达到请求或服务商的截断条件，仍然需要用量字段来报告下界。数值只作为检测结果展示。

## 上游官方资料

- [OpenAI 函数调用](https://developers.openai.com/api/docs/guides/function-calling)
- [OpenAI Chat Completions 参数、用量及结束原因](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
- [DeepSeek 思考模式和工具续轮中的 reasoning_content](https://api-docs.deepseek.com/guides/thinking_mode)
- [Claude 工具定义和续轮](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools)

## 隔离验证

```powershell
node --test tools/model-probe-deep.test.mjs tools/model-probe-compat-regression.test.mjs
.\node_modules\.bin\vitest.cmd run src/components/settings/providers/__tests__/modelDeepProbe.test.tsx src/components/settings/providers/__tests__/modelCapabilityList.test.tsx src/lib/__tests__/providerProbe.test.ts
```

内核测试注入 `fetchImpl` 并断言请求形状。界面测试注入 `window.workbench` 并验证点击、费用提示及结果展示。
