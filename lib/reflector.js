/**
 * reflector.js —— 快慢双速架构中的「按需低思考核验器」与「视觉主动盯屏判断器」
 *
 * 借鉴 MiniSkydive「Fast Action (no-CoT) + Slow Reflect (low-think)」双速范式：
 *   - 95% 中间操控步保持 `reasoningEffort='off'`（极限低延迟，~500-900ms/步）；
 *   - 仅在多步骤长程任务准备宣告 `done` 时执行至多 1 次 `reasoningEffort='low'` 终态核验，
 *     精准拦下无思考模型偶尔漏填字段、漏写末行或副标题遗漏的虚假完成；
 *   - 视觉主动盯屏（Proactive Watch）仅在本地 4ms `fastHash` 检测到真实画面变化时才唤醒一次 `off` 判别，
 *     静默期 0 Token 消耗。
 */

import { streamViaDshLlm, streamViaExternalHttp } from './llm-fast.js'

const REFLECT_VERIFY_SYSTEM = `You are a strict visual completion auditor for a desktop agent.
Inspect the CURRENT screenshot, UIA control states, TASK_NOTES, and action trajectory against OVERALL_GOAL.
Return ONLY one compact JSON object on a single line, no markdown:
{"completed":true|false,"reason":"short factual reason","nextFix":"concrete next UI action if completed is false, else empty string"}

Rules:
- Be strictly factual and evidence-based. Do NOT rubber-stamp completion if any required line, title, subtitle, field value, checkbox [ON]/[OFF], dropdown val="...", file save, or modal confirmation is visibly missing or wrong on screen!
- Do NOT blindly trust TASK_NOTES if visible numbers/totals/fields on screen or in UIA contradict the goal — independently check arithmetic/totals and required closed/open window states against OPEN_WINDOWS & ENV_DIFF.
- If the screenshot and UIA/title/banner confirm every requirement in OVERALL_GOAL is satisfied (including earlier pages/slides already recorded in TASK_NOTES), return {"completed":true,"reason":"...","nextFix":""}.
- If a specific item is missing or wrong, return {"completed":false,"reason":"what is missing","nextFix":"exact concrete fix step"}.`

const WATCH_JUDGE_SYSTEM = `You are a proactive desktop screen watcher. The screen just changed pixels.
Check whether the user's WATCH_RULE condition has appeared on the CURRENT screenshot / UIA / DIALOG_ALERT.
Return ONLY one compact JSON object on a single line, no markdown:
{"triggered":true|false,"mode":"notify"|"act","message":"short Chinese alert for user","goal":"concrete desktop action goal if mode is act, else empty string"}

Rules:
- Only set triggered=true when the watch condition is CLEARLY visible right now (e.g. an error dialog, popup button, build completion, target notification).
- Use mode="act" ONLY if the user's WATCH_RULE explicitly asks to automatically click/handle/open it; otherwise use mode="notify".`

export function parseJsonObjectLoose(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const obj = JSON.parse(s.slice(start, end + 1))
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null
  } catch {
    return null
  }
}

async function callReflectorLlm({ ctx, config = {}, system, prompt, jpegBuffer, jpegBase64, reasoningEffort = 'low', maxTokens = 220, signal, llmCallImpl = null }) {
  if (typeof llmCallImpl === 'function') {
    const r = await llmCallImpl({ system, prompt, jpegBuffer, jpegBase64, reasoningEffort, signal })
    return typeof r === 'string' ? r : String(r?.text ?? '')
  }
  const turns = [{
    role: 'user',
    step: 'reflect',
    text: prompt,
    ...(jpegBuffer ? { jpegBuffer } : {}),
    ...(jpegBase64 ? { jpegBase64 } : {}),
  }]
  if (config.mode === 'external' && config.externalBaseUrl) {
    const res = await streamViaExternalHttp({
      baseUrl: config.externalBaseUrl,
      apiKey: config.externalApiKey,
      model: config.externalModel,
      system,
      turns,
      maxTokens,
      temperature: 0,
      reasoningEffort,
      signal,
    })
    return res?.text || ''
  }
  if (ctx?.get?.('llm') || ctx?.llm) {
    const res = await streamViaDshLlm({
      ctx,
      provider: config.provider,
      model: config.model,
      system,
      turns,
      maxTokens,
      temperature: 0,
      reasoningEffort,
      signal,
    })
    return res?.text || ''
  }
  return ''
}

/**
 * 多步长程任务宣告 `done` 前执行一次低思考视觉终态核验
 */
export async function verifyTaskCompletion({
  ctx,
  config = {},
  goal = '',
  claimedSummary = '',
  plan = [],
  taskNotes = [],
  trajectory = [],
  uiaText = '',
  openWindowsLine = '',
  envDiffLine = '',
  jpegBuffer = null,
  jpegBase64 = '',
  signal,
  llmCallImpl = null,
}) {
  const t0 = performance.now()
  const prompt = [
    `OVERALL_GOAL: ${goal}`,
    `CLAIMED_DONE_SUMMARY: ${claimedSummary || '(none)'}`,
    ...(plan.length ? [`PLAN: ${plan.map((p, i) => `${i + 1}. ${p}`).join(' -> ')}`] : []),
    ...(taskNotes.length ? [`TASK_NOTES: ${taskNotes.join(' | ')}`] : []),
    ...(trajectory.length ? [`RECENT_STEPS:\n${trajectory.slice(-6).join('\n')}`] : []),
    ...(envDiffLine ? [envDiffLine] : []),
    ...(openWindowsLine ? [openWindowsLine] : []),
    uiaText || 'UIA(0)',
    'Audit completion strictly (trust OPEN_WINDOWS & ENV_DIFF as objective OS truth for open/closed windows) and return JSON now:',
  ].join('\n')

  try {
    const raw = await callReflectorLlm({
      ctx,
      config,
      system: REFLECT_VERIFY_SYSTEM,
      prompt,
      jpegBuffer,
      jpegBase64,
      reasoningEffort: 'low',
      maxTokens: 1024,
      signal,
      llmCallImpl,
    })
    const parsed = parseJsonObjectLoose(raw)
    if (parsed && typeof parsed.completed === 'boolean') {
      return {
        ok: true,
        completed: parsed.completed,
        reason: String(parsed.reason || '').trim().slice(0, 180),
        nextFix: String(parsed.nextFix || parsed.next_fix || '').trim().slice(0, 180),
        ms: +(performance.now() - t0).toFixed(1),
      }
    }
  } catch { /* fail-open so a reflector error never blocks a completed task */ }

  return { ok: false, completed: true, reason: 'reflect_unavailable', nextFix: '', ms: +(performance.now() - t0).toFixed(1) }
}

/**
 * 视觉主动盯屏（Proactive Watch）：画面变化后快速判断是否命中用户盯屏条件
 */
export async function evaluateWatchCondition({
  ctx,
  config = {},
  watchRule = '',
  uiaText = '',
  jpegBuffer = null,
  jpegBase64 = '',
  signal,
  llmCallImpl = null,
}) {
  const t0 = performance.now()
  const prompt = [
    `WATCH_RULE: ${watchRule}`,
    uiaText || 'UIA(0)',
    'Check if WATCH_RULE triggered now and return JSON:',
  ].join('\n')

  try {
    const raw = await callReflectorLlm({
      ctx,
      config,
      system: WATCH_JUDGE_SYSTEM,
      prompt,
      jpegBuffer,
      jpegBase64,
      reasoningEffort: 'off',
      maxTokens: 160,
      signal,
      llmCallImpl,
    })
    const parsed = parseJsonObjectLoose(raw)
    if (parsed && typeof parsed.triggered === 'boolean') {
      return {
        ok: true,
        triggered: parsed.triggered,
        mode: parsed.mode === 'act' ? 'act' : 'notify',
        message: String(parsed.message || '').trim().slice(0, 140),
        goal: String(parsed.goal || '').trim().slice(0, 220),
        ms: +(performance.now() - t0).toFixed(1),
      }
    }
  } catch { /* ignore */ }

  return { ok: false, triggered: false, mode: 'notify', message: '', goal: '', ms: +(performance.now() - t0).toFixed(1) }
}
