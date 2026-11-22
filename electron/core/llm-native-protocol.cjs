const { isResponsesPath } = require('./llm-responses-body.cjs')
const { isAnthropicPath } = require('./llm-anthropic-body.cjs')

function nativeStreamFor(chatPath) {
  if (isResponsesPath(chatPath)) return require('./llm-responses.cjs').chatResponsesStream
  if (isAnthropicPath(chatPath)) return require('./llm-anthropic.cjs').chatAnthropicStream
  const gemini = require('./llm-gemini.cjs')
  if (gemini.isGeminiPath(chatPath)) return gemini.chatGeminiStream
  const ollama = require('./llm-ollama.cjs')
  if (ollama.isOllamaPath(chatPath)) return ollama.chatOllamaStream
  return null
}

function bindNativeMessage(result, message) {
  require('./llm-responses-replay.cjs').bindResponseMessage(result, message)
  require('./llm-gemini.cjs').bindGeminiMessage(result, message)
  require('./llm-anthropic.cjs').bindAnthropicMessage(result, message)
  return message
}

module.exports = { nativeStreamFor, isAnthropicPath, bindNativeMessage }
