/**
 * voice.js —— 本地 SenseVoiceSmall 语音转写 + 零关键字完整自然语言语义理解器
 *
 * 转写优先级：
 *   1. DSH 官方内置 `ctx.speechToText`（优先本地 ONNX INT8 `sensevoice-local`；未预热完前 auto 自动回退已就绪 provider）
 *   2. 可选外部本地 ASR HTTP 端点（支持 OpenAI `/v1/audio/transcriptions` 或纯 `audio/wav` 直传）
 *
 * 语义理解原则（零关键字作弊、通用上下文音近纠错）：
 *   - 空闲/结束态：结合预采帧的实时桌面上下文（前台窗口、打开应用、托盘、可见标签/控件名）做通用音近 ASR 纠错、
 *     环境杂音过滤（ignore）与低置信度反问澄清（clarify）；离线无模型时平滑降级为 direct_full_goal；
 *   - 运行/暂停/高危待确认/待澄清态：100% 由关闭思考的 `deepseek-flash (reasoningEffort: 'off')` 结合上下文理解完整口语；
 *   - 模型不可用时严格 Fail-Closed：高危待确认态绝不靠关键字猜批准，保持挂起由用户点按钮确认。
 */

import { streamViaDshLlm, streamViaExternalHttp } from './llm-fast.js'
import { transcribeRussianWhisper } from './russian-whisper.js'

const VOICE_INTERPRETER_SYSTEM = `You are the ultra-fast natural voice command interpreter & ASR phonetic grounder for a desktop automation agent (Whale-Girl pet).
Understand the user's FULL natural spoken sentence in context. Never require magic keywords.
Local speech-to-text frequently produces phonetic / cross-lingual homophone errors (especially mixed Chinese+English technical/UI/app/site terms) or picks up ambient chatter.
Use SCREEN_CONTEXT (foreground window, open apps, tray apps, visible tab/button labels) and RECENT_CONTEXT as a dynamic phonetic reference to repair obvious ASR typos WITHOUT inventing unrelated targets. Never replace an unclear target with a guessed application. If the request is ambiguous, ask a short question in Russian before taking action.
Return ONLY one compact JSON object on a single line, no markdown:
{"intent":"...","newGoal":"...","steer":"...","reply":"..."}

Allowed intents:
- If STATUS is idle (or completed/stopped/failed/preempted):
  - "start": the user gave an actionable desktop task. Repair obvious ASR phonetic/homophone errors using SCREEN_CONTEXT and general computing knowledge, and write the clean, executable instruction in "newGoal".
  - "clarify": the user appears to be giving a task, BUT key target words are garbled, phonetically broken, or genuinely ambiguous and cannot be confidently grounded against SCREEN_CONTEXT or common computing tasks. Put your best guess (or "") in "newGoal", and ask ONE brief natural Russian question in "reply" to confirm before acting (NEVER launch a blind search on garbled text!).
  - "ignore": ambient chatter, self-talk, random mumbling, complaints, or incoherent background speech that is NOT an instruction to operate the computer. Set "reply":"".
- If STATUS is awaiting_clarification:
  - "start": user confirms the pending suggested goal (e.g. "对/是的/没错/打开吧") OR provides the corrected target/instruction. Put the final clear goal in "newGoal".
  - "clarify": still ambiguous; ask one brief question in "reply" and put updated best guess in "newGoal".
  - "ignore": user cancels (e.g. "算了/不用了") or unrelated ambient noise.
- If STATUS is awaiting_approval:
  - "approve": ONLY when the user gives CLEAR, EXPLICIT affirmative consent to execute the pending action (e.g. "好/确认/发吧/执行/没问题/yes"). NEVER return "approve" for filler words ("嗯", "啊", "什么"), ambient chatter, or unrelated complaints! Put updated full goal in "newGoal" if user also added follow-up steps, else "". Put any extra follow-up instruction in "steer".
  - "skip": user rejects this specific pending action and wants to change/edit/do something else instead. Put updated full goal in "newGoal" and concrete instruction in "steer".
  - "retarget": user ignores/cancels the pending action and directly gives a NEW task/goal. Repair ASR typos using SCREEN_CONTEXT, put the complete new goal in "newGoal" and brief hint in "steer".
  - "abort_approval": user wants to cancel/stop the entire task.
  - "ignore": filler sounds ("嗯", "什么？", "啊"), self-talk, complaints, or unrelated speech that is NOT a clear decision or task instruction. Keep pending approval untouched.
- If STATUS is running or paused_takeover:
  - "stop": user wants to stop/cancel/end the task, take over manually, OR signals that it is already done/enough (including natural Chinese/English cues like "好了/好了好了/行了/可以了/够了/停/停一下/别弄了/先这样/不用了/我自己来/ok stop/that's enough/I got it" — EVEN IF prefixed with a filler like "嗯，" or "哎，"! Prioritize "stop" whenever the user signals "done/enough/stop"!).
  - "retarget": user changes the task goal OR modifies/appends requirements to the goal. Repair ASR typos using SCREEN_CONTEXT; put the complete updated goal in "newGoal" and brief hint in "steer".
  - "steer": same overall goal, user gives a natural UI correction, follow-up clause, or hint. Repair ASR typos using SCREEN_CONTEXT; put exact guidance in "steer", "newGoal":"".
  - "ignore": ONLY pure standalone filler sounds ("嗯", "哦", "啊") or clearly unrelated background talk/complaints with NO stop/done/enough/task meaning.

"reply": short warm 1-sentence Russian acknowledgement or confirmation question (<=28 chars) for the desktop pet bubble (use "" when intent is "ignore").`

const RECORDABLE_PHASES = new Set(['ready', 'standby', 'waking'])

/**
 * 从采屏/预采帧提取轻量级实时屏幕上下文（<80 tokens），供语音理解做通用动态音近纠错
 */
export function buildScreenContextForVoice(capture) {
  if (!capture || typeof capture !== 'object') return ''
  const parts = []
  const fg = capture.foreground || {}
  if (fg.process || fg.title) {
    parts.push(`fg=${fg.process || '?'}${fg.title ? ` "${String(fg.title).slice(0, 48)}"` : ''}`)
  }
  const openApps = Array.isArray(capture.openApps) ? capture.openApps.filter(Boolean).slice(0, 8) : []
  if (openApps.length) parts.push(`open_apps=[${openApps.join(', ')}]`)
  const trayApps = Array.isArray(capture.trayApps) ? capture.trayApps.filter(Boolean).slice(0, 6) : []
  if (trayApps.length) parts.push(`tray=[${trayApps.join(', ')}]`)
  const els = Array.isArray(capture.elements) ? capture.elements : []
  if (els.length) {
    const labels = []
    const seen = new Set()
    for (const el of els) {
      const name = String(el?.n || '').trim().slice(0, 32)
      if (!name || name.length < 2) continue
      const key = name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      labels.push(name)
      if (labels.length >= 16) break
    }
    if (labels.length) parts.push(`visible_labels=[${labels.join(' | ')}]`)
  }
  return parts.join(' ; ')
}

/**
 * 清理 SenseVoice 输出里可能带有的语种/情绪特殊标签（如 `<|zh|><|NEUTRAL|><|Speech|>`）
 */
export function cleanTranscript(raw) {
  return String(raw ?? '')
    .replace(/<\|[^|>]+\|>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseJsonObjectLoose(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(s.slice(start, end + 1))
  } catch {
    return null
  }
}

/**
 * 完整自然语音语义理解器（零关键字触发，关闭思考 deepseek-flash 纯文本路由 ~200-350ms）
 */
export async function interpretVoiceCommand({
  ctx,
  text,
  engineStatus = 'idle',
  currentGoal = '',
  notes = '',
  pendingApproval = null,
  pendingClarification = null,
  screenContext = '',
  recentContext = '',
  config = {},
  signal,
  llmCallImpl = null,
}) {
  const cleaned = cleanTranscript(text)
  if (!cleaned) return { intent: 'empty', text: '', reply: '' }

  const active = engineStatus === 'running' || engineStatus === 'paused_takeover'
  const awaiting = engineStatus === 'awaiting_approval'
  const clarifying = !active && !awaiting && Boolean(pendingClarification)
  const effectiveStatus = clarifying ? 'awaiting_clarification' : (active || awaiting ? engineStatus : 'idle')

  const hasLlmBackend = Boolean(
    typeof llmCallImpl === 'function' ||
    (config.mode === 'external' && config.externalBaseUrl) ||
    ctx?.get?.('llm') ||
    ctx?.llm
  )

  // 空闲/已结束态：单字杂音直接过滤；无 LLM 后端时平滑降级为 direct_full_goal
  if (!active && !awaiting && !clarifying) {
    if (cleaned.replace(/[。！!.,?？\s]/g, '').length <= 1) {
      return { intent: 'empty', text: '', reply: '' }
    }
    if (!hasLlmBackend) {
      return {
        intent: 'start',
        text: cleaned,
        newGoal: cleaned,
        steer: '',
        reply: `Понял, выполняю: ${cleaned.slice(0, 20)}${cleaned.length > 20 ? '…' : ''}`,
        routeMode: 'direct_full_goal',
      }
    }
  }

  // 全部状态统一走关闭思考的纯文本语义理解 + 实时屏幕上下文音近纠错（~200-300ms）
  const promptLines = [
    `STATUS: ${effectiveStatus}`,
    `CURRENT_GOAL: ${currentGoal || '(none)'}`,
  ]
  if (notes) promptLines.push(`NOTES: ${notes}`)
  if (screenContext) promptLines.push(`SCREEN_CONTEXT: ${screenContext}`)
  if (recentContext) promptLines.push(`RECENT_CONTEXT: ${recentContext}`)
  if (awaiting && pendingApproval) {
    promptLines.push(`PENDING_APPROVAL: ${pendingApproval.label || ''} | ${pendingApproval.reason || ''} | action=${pendingApproval.actionText || ''}`)
  }
  if (clarifying && pendingClarification) {
    promptLines.push(`PENDING_CLARIFICATION: raw="${pendingClarification.rawText || ''}" | suggestedGoal="${pendingClarification.suggestedGoal || ''}" | question="${pendingClarification.question || ''}"`)
  }
  promptLines.push(`USER_SPOKE: ${cleaned}`)

  const t0 = performance.now()
  try {
    let rawOut = ''
    if (typeof llmCallImpl === 'function') {
      const res = await llmCallImpl({
        system: VOICE_INTERPRETER_SYSTEM,
        prompt: promptLines.join('\n'),
        signal,
      })
      rawOut = typeof res === 'string' ? res : String(res?.text ?? '')
    } else if (config.mode === 'external' && config.externalBaseUrl) {
      const res = await streamViaExternalHttp({
        baseUrl: config.externalBaseUrl,
        apiKey: config.externalApiKey,
        model: config.externalModel,
        system: VOICE_INTERPRETER_SYSTEM,
        turns: [{ role: 'user', text: promptLines.join('\n') }],
        maxTokens: 160,
        temperature: 0,
        signal,
      })
      rawOut = res?.text || ''
    } else if (ctx?.get?.('llm') || ctx?.llm) {
      const res = await streamViaDshLlm({
        ctx,
        provider: config.provider,
        model: config.model,
        system: VOICE_INTERPRETER_SYSTEM,
        turns: [{ role: 'user', text: promptLines.join('\n') }],
        maxTokens: 160,
        temperature: 0,
        signal,
      })
      rawOut = res?.text || ''
    }

    const parsed = parseJsonObjectLoose(rawOut)
    const allowed = awaiting
      ? new Set(['approve', 'skip', 'retarget', 'abort_approval', 'ignore'])
      : (active
          ? new Set(['stop', 'retarget', 'steer', 'ignore'])
          : new Set(['start', 'clarify', 'ignore']))

    if (parsed && allowed.has(parsed.intent)) {
      const newGoal = String(parsed.newGoal || '').trim()
      const defaultReply = parsed.intent === 'ignore'
        ? ''
        : (parsed.intent === 'clarify'
            ? (newGoal ? `Не расслышал. Вы хотите: «${newGoal.slice(0, 18)}»?` : 'Не расслышал. Повторите, что нужно сделать?')
            : (parsed.intent === 'start'
                ? `Понял, выполняю: ${(newGoal || cleaned).slice(0, 18)}${(newGoal || cleaned).length > 18 ? '…' : ''}`
                : 'Понял, выполняю.'))
      return {
        intent: parsed.intent,
        text: cleaned,
        newGoal: parsed.intent === 'start' ? (newGoal || cleaned) : newGoal,
        steer: String(parsed.steer || '').trim(),
        reply: parsed.intent === 'ignore'
          ? String(parsed.reply || '').trim()
          : (String(parsed.reply || '').trim() || defaultReply),
        routeMode: 'llm_semantic',
        interpretMs: +(performance.now() - t0).toFixed(1),
      }
    }
  } catch {
    // 进入下方安全降级（绝不靠正则关键字猜审批）
  }

  // Fail-closed 降级：高危审批绝不靠正则猜批准，保持挂起提示手动点击
  if (awaiting) {
    return {
      intent: 'unresolved',
      text: cleaned,
      newGoal: '',
      steer: '',
      reply: 'Не удалось понять ответ. Пожалуйста, подтвердите действие кнопкой ниже.',
      routeMode: 'fail_closed_approval',
    }
  }

  // 空闲/待澄清态若语义路由暂不可用，降级为直接执行原口语
  if (!active) {
    return {
      intent: 'start',
      text: cleaned,
      newGoal: cleaned,
      steer: '',
      reply: `Понял, выполняю: ${cleaned.slice(0, 20)}${cleaned.length > 20 ? '…' : ''}`,
      routeMode: 'direct_full_goal',
    }
  }

  // 运行/暂停态若语义路由暂不可用，原样把完整自然口语转交下一帧视觉模型理解
  return {
    intent: 'steer',
    text: cleaned,
    newGoal: '',
    steer: cleaned,
    reply: `Понял: «${cleaned.slice(0, 18)}${cleaned.length > 18 ? '…' : ''}»`,
    routeMode: 'passthrough_steer',
  }
}

export function getSpeechService(ctx) {
  try {
    return ctx?.get?.('speechToText') ?? ctx?.speechToText ?? null
  } catch {
    return null
  }
}

export function getVoiceStatus(ctx, config = {}) {
  const stt = getSpeechService(ctx)
  const customUrl = String(config.voiceAsrUrl || '').trim()
  if (!stt) {
    return {
      available: Boolean(customUrl || config.voiceProvider === 'whisper-ru'),
      dshSpeechMounted: false,
      preferredProvider: config.voiceProvider === 'whisper-ru' ? 'whisper-ru' : customUrl ? 'custom-http' : 'none',
      senseVoicePhase: 'not_mounted',
      senseVoiceReady: false,
      providers: [],
      customAsrUrl: customUrl,
    }
  }

  let snap = null
  try {
    snap = typeof stt.snapshot === 'function' ? stt.snapshot() : null
  } catch { /* ignore */ }

  let providers = []
  try {
    providers = typeof stt.listProviders === 'function' ? stt.listProviders() : []
  } catch { /* ignore */ }

  const readPhase = (sp, fallback = 'unknown') => sp?.preparation?.phase || sp?.phase || fallback
  const svState = snap?.providers?.find?.((p) => p.id === 'sensevoice-local') || null
  const svInfo = providers.find((p) => p.id === 'sensevoice-local') || null
  const phase = svState ? readPhase(svState, 'unprepared') : (svInfo ? 'unprepared' : 'not_registered')
  const senseVoiceReady = RECORDABLE_PHASES.has(phase)

  const mappedProviders = providers.map((p) => {
    const sp = snap?.providers?.find?.((x) => x.id === p.id)
    return {
      id: p.id,
      name: p.name,
      languages: p.languages,
      phase: readPhase(sp, 'unknown'),
    }
  })

  const activeAuto = senseVoiceReady
    ? 'sensevoice-local'
    : (mappedProviders.find((p) => RECORDABLE_PHASES.has(p.phase))?.id || 'sensevoice-local')

  return {
    available: Boolean(svInfo || providers.length || customUrl || config.voiceProvider === 'whisper-ru'),
    dshSpeechMounted: true,
    preferredProvider: config.voiceProvider && config.voiceProvider !== 'auto' ? config.voiceProvider : activeAuto,
    senseVoicePhase: phase,
    senseVoiceReady,
    senseVoicePreparation: svState?.preparation || null,
    providers: mappedProviders,
    customAsrUrl: customUrl,
  }
}

export function prepareLocalSenseVoice(ctx) {
  const stt = getSpeechService(ctx)
  if (!stt || typeof stt.prepare !== 'function') {
    return { ok: false, error: 'Служба распознавания речи не подключена. Включите @deepseek-ai/dsh-experimental-voice-input-bundle.' }
  }
  try {
    stt.prepare('sensevoice-local')
    return { ok: true, status: getVoiceStatus(ctx) }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) }
  }
}

/**
 * 将 16kHz PCM16 WAV 字节流转写为文本：
 * 优先走 DSH 本地 SenseVoiceSmall ONNX Worker；未预热完前 auto 模式自动回退已就绪 provider；支持自定义本地 ASR HTTP 端点
 */
export async function transcribeWav({ ctx, wavBytes, language = 'auto', config = {}, signal, fetchImpl = fetch }) {
  const bytes = wavBytes instanceof Uint8Array ? wavBytes : new Uint8Array(wavBytes)
  if (!bytes || bytes.byteLength < 64) {
    throw new Error('Запись слишком короткая для распознавания речи')
  }

  const t0 = performance.now()
  const customUrl = String(config.voiceAsrUrl || '').trim()
  const preferCustom = config.voiceProvider === 'custom-http' && Boolean(customUrl)

  if (config.voiceProvider === 'whisper-ru') {
    const result = await transcribeRussianWhisper(bytes)
    return { text: cleanTranscript(result.text), provider: 'whisper-ru', sttMs: +(performance.now() - t0).toFixed(1), audioSeconds: null, inferenceSeconds: result.seconds }
  }

  if (!preferCustom) {
    const stt = getSpeechService(ctx)
    if (stt && typeof stt.resolve === 'function' && typeof stt.transcribe === 'function') {
      const status = getVoiceStatus(ctx, config)
      const requested = config.voiceProvider && config.voiceProvider !== 'auto' ? config.voiceProvider : ''
      const fallbackReady = status.providers.find((p) => RECORDABLE_PHASES.has(p.phase))?.id
      const providerId = requested || (status.senseVoiceReady ? 'sensevoice-local' : fallbackReady)

      if (providerId === 'sensevoice-local' && !status.senseVoiceReady) {
        if (typeof stt.prepare === 'function') {
          try { stt.prepare('sensevoice-local') } catch { /* ignore */ }
        }
        throw new Error(`SenseVoiceSmall ещё не готов (состояние: ${status.senseVoicePhase}). Подготовка запущена, попробуйте позже`)
      }

      const spec = stt.resolve({
        audio: bytes,
        language: language || 'auto',
        ...(providerId ? { providerId } : {}),
      })
      const ac = signal || new AbortController().signal
      const res = await stt.transcribe(spec, ac)
      const rawText = typeof res === 'string' ? res : String(res?.text ?? '')
      return {
        text: cleanTranscript(rawText),
        provider: spec.provider?.info?.id || providerId || 'dsh-stt',
        sttMs: +(performance.now() - t0).toFixed(1),
        audioSeconds: typeof res?.audioSeconds === 'number' ? res.audioSeconds : null,
        inferenceSeconds: typeof res?.inferenceSeconds === 'number' ? res.inferenceSeconds : null,
      }
    }
  }

  if (customUrl) {
    const isOpenAiForm = /\/audio\/transcriptions/i.test(customUrl)
    let resp
    if (isOpenAiForm) {
      const form = new FormData()
      form.append('file', new Blob([bytes], { type: 'audio/wav' }), 'utterance.wav')
      form.append('model', config.voiceAsrModel || 'sensevoice-small')
      if (language && language !== 'auto') form.append('language', language)
      resp = await fetchImpl(customUrl, { method: 'POST', body: form, signal })
    } else {
      resp = await fetchImpl(customUrl, {
        method: 'POST',
        headers: { 'content-type': 'audio/wav' },
        body: Buffer.from(bytes),
        signal,
      })
    }
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '')
      throw new Error(`Сервис распознавания речи вернул HTTP ${resp.status}: ${errText.slice(0, 160)}`)
    }
    const json = await resp.json()
    return {
      text: cleanTranscript(json?.text ?? json?.transcript ?? ''),
      provider: 'custom-http',
      sttMs: +(performance.now() - t0).toFixed(1),
      audioSeconds: null,
      inferenceSeconds: null,
    }
  }

  throw new Error('SenseVoiceSmall не найден и внешний сервис распознавания речи не настроен.')
}
