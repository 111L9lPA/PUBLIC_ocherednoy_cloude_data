/**
 * llm-fast.js —— 极速关闭思考（Thinking OFF）流式 LLM 适配层
 *
 * 支持双通道：
 *   1. DSH 原生通道（默认零配置）：直接调用 `ctx.llm.stream({ reasoningEffort: 'off' })` + `ctx.attachments.saveImage()`
 *      经实测本机 `dsh-llm-deepseek` 会自动发送 `thinking: { type: 'disabled' }`，复用已登录账号，免配 API Key。
 *   2. 外部 OpenAI-compatible 通道（可选）：支持直连 DeepSeek API / Cerebras / 本地 Ollama / vLLM，
 *      自动附带 `thinking: { type: 'disabled' }` 与 `enable_thinking: false` 兼容字段。
 */

import { randomUUID } from 'node:crypto'

export async function resolveDshRoute(ctx, preferred = {}) {
  const llm = ctx?.get?.('llm') ?? ctx?.llm
  if (!llm || typeof llm.stream !== 'function') return null

  let providers = []
  try {
    if (typeof llm.listProviders === 'function') {
      const res = await llm.listProviders()
      if (Array.isArray(res)) providers = res
    }
  } catch { /* ignore */ }

  let provider = preferred.provider || ''
  let model = preferred.model || ''

  const providerIds = providers.map((p) => (typeof p === 'string' ? p : String(p?.id ?? p?.provider ?? ''))).filter(Boolean)

  if (!provider) {
    provider =
      providerIds.find((id) => id === 'deepseek-account') ||
      providerIds.find((id) => id.includes('deepseek')) ||
      providerIds[0] ||
      'deepseek-account'
  }

  if (!model) {
    try {
      if (typeof llm.listModels === 'function') {
        const models = await llm.listModels(provider)
        const ids = (Array.isArray(models) ? models : []).map((m) => (typeof m === 'string' ? m : String(m?.id ?? ''))).filter(Boolean)
        model =
          ids.find((id) => id === 'deepseek-flash') ||
          ids.find((id) => id.includes('flash')) ||
          ids.find((id) => id.includes('chat')) ||
          ids[0] ||
          ''
      }
    } catch { /* ignore */ }
    if (!model) model = 'deepseek-flash'
  }

  return { llm, provider, model, availableProviders: providerIds }
}

/**
 * 通过 DSH 宿主原生 `ctx.llm.stream()` 发起关闭思考的流式推理
 */
export async function streamViaDshLlm({
  ctx,
  provider,
  model,
  system,
  turns,
  maxTokens = 260,
  temperature = 0,
  reasoningEffort = 'off',
  signal,
  onTextDelta,
}) {
  const resolved = await resolveDshRoute(ctx, { provider, model })
  if (!resolved) {
    throw new Error('DSH 宿主未挂载 llm 服务，请在 DSH 中运行或配置外部 OpenAI 兼容端点')
  }

  const attachments = ctx?.get?.('attachments') ?? ctx?.attachments
  const tAttach0 = performance.now()
  const messages = []

  for (const turn of turns) {
    if (turn.role === 'assistant') {
      messages.push({
        id: randomUUID(),
        role: 'assistant',
        source: { kind: 'model', provider: resolved.provider, model: resolved.model },
        content: [{ type: 'text', text: String(turn.text || '') }],
      })
      continue
    }

    const blocks = []
    if (turn.jpegBuffer && attachments?.saveImage) {
      let ref = turn._attachmentRef
      if (!ref) {
        ref = await attachments.saveImage({
          data: new Uint8Array(turn.jpegBuffer),
          mediaType: 'image/jpeg',
          name: `skydive-${turn.step ?? 0}.jpg`,
        })
        turn._attachmentRef = ref
      }
      blocks.push({ type: 'image', attachment: ref })
    }
    if (turn.text) {
      blocks.push({ type: 'text', text: String(turn.text) })
    }

    messages.push({
      id: randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: blocks,
    })
  }
  const attachMs = +(performance.now() - tAttach0).toFixed(1)

  const t0 = performance.now()
  let ttftMs = null
  let text = ''
  let reasoningChars = 0
  let usage = null
  let finishReason = null

  // 默认彻底禁用思考（reasoningEffort='off'），仅在慢速反思验证等显式场景按需启用 low
  const effort = reasoningEffort === 'low' ? 'low' : 'off'
  const stream = resolved.llm.stream({
    provider: resolved.provider,
    model: resolved.model,
    reasoningEffort: effort,
    temperature,
    maxTokens,
    system,
    messages,
    signal,
  })

  for await (const chunk of stream) {
    if (signal?.aborted) break
    if (!chunk || typeof chunk !== 'object') continue

    if (chunk.type === 'text-delta' && chunk.text) {
      if (ttftMs === null) ttftMs = +(performance.now() - t0).toFixed(1)
      text += chunk.text
      onTextDelta?.(chunk.text)
    } else if (chunk.type === 'reasoning-delta' && chunk.text) {
      reasoningChars += chunk.text.length
    } else if (chunk.type === 'usage') {
      usage = chunk.usage
    } else if (chunk.type === 'finish') {
      finishReason = chunk.reason
      if (chunk.reason?.kind === 'error') {
        const msg = chunk.reason?.failure?.message || JSON.stringify(chunk.reason)
        throw new Error(`DSH LLM 调用失败: ${msg}`)
      }
    }
  }

  const totalMs = +(performance.now() - t0).toFixed(1)
  return {
    provider: resolved.provider,
    model: resolved.model,
    text,
    reasoningChars,
    thinkingDisabled: true,
    attachMs,
    ttftMs: ttftMs ?? totalMs,
    totalMs,
    usage,
    finishReason,
  }
}

/**
 * 可选外部 OpenAI-compatible 极速流式通道（独立 CLI / 外部低延迟端点可用）
 */
export async function streamViaExternalHttp({
  baseUrl,
  apiKey,
  model,
  system,
  turns,
  maxTokens = 260,
  temperature = 0,
  reasoningEffort = 'off',
  signal,
  onTextDelta,
  fetchImpl = fetch,
}) {
  if (!baseUrl) throw new Error('外部推理模式缺少 externalBaseUrl')
  const url = baseUrl.replace(/\/+$/, '') + '/chat/completions'
  const messages = [{ role: 'system', content: system }]

  let hasAudio = false
  const isDashScope = /dashscope/i.test(baseUrl)

  for (const turn of turns) {
    if (turn.role === 'assistant') {
      messages.push({ role: 'assistant', content: String(turn.text || '') })
      continue
    }
    const content = []
    if (turn.jpegBase64) {
      content.push({
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${turn.jpegBase64}`, detail: 'low' },
      })
    }
    if (turn.wavBase64) {
      hasAudio = true
      const audioData = isDashScope ? `data:audio/wav;base64,${turn.wavBase64}` : String(turn.wavBase64)
      content.push({
        type: 'input_audio',
        input_audio: { data: audioData, format: 'wav' },
      })
    }
    if (turn.text) {
      content.push({ type: 'text', text: String(turn.text) })
    }
    messages.push({ role: 'user', content })
  }

  const enableThink = reasoningEffort === 'low'
  const body = {
    model: model || 'deepseek-chat',
    messages,
    stream: true,
    temperature,
    max_tokens: maxTokens,
    thinking: { type: enableThink ? 'enabled' : 'disabled' },
    enable_thinking: enableThink,
    ...(enableThink ? { reasoning_effort: 'low' } : {}),
    ...(hasAudio ? { modalities: ['text'] } : {}),
  }

  const headers = { 'content-type': 'application/json' }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`

  const t0 = performance.now()
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`外部 LLM HTTP ${res.status}: ${errText.slice(0, 240)}`)
  }

  let ttftMs = null
  let text = ''
  let reasoningChars = 0
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let sseBuf = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    sseBuf += decoder.decode(value, { stream: true })
    let idx
    while ((idx = sseBuf.indexOf('\n')) >= 0) {
      const line = sseBuf.slice(0, idx).trim()
      sseBuf = sseBuf.slice(idx + 1)
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const parsed = JSON.parse(payload)
        const delta = parsed?.choices?.[0]?.delta
        if (delta?.content) {
          if (ttftMs === null) ttftMs = +(performance.now() - t0).toFixed(1)
          text += delta.content
          onTextDelta?.(delta.content)
        }
        if (delta?.reasoning_content) {
          reasoningChars += delta.reasoning_content.length
        }
      } catch { /* ignore partial */ }
    }
  }

  const totalMs = +(performance.now() - t0).toFixed(1)
  return {
    provider: 'external-http',
    model: body.model,
    text,
    reasoningChars,
    thinkingDisabled: true,
    attachMs: 0,
    ttftMs: ttftMs ?? totalMs,
    totalMs,
    usage: null,
    finishReason: { kind: 'stop' },
  }
}
