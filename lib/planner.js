/**
 * planner.js —— 长程任务分层里程碑拆解器与中途语音动态改计划引擎（Thinking OFF，~250-350ms 一次性执行）
 *
 * 解决无思考（reasoningEffort='off'）视觉模型在 15~50 步长程任务（如多页 PPT / 表单 / 报告）中的两大硬伤：
 *   1. 长程失忆与反复重做（切到第 2 页后又重读大目标开头，把第 1 页内容重新打一遍）；
 *   2. 边说话边修改时丢失已完成进度（语音插话改第 1 页或追加第 3 页时，自动保留 [DONE] 进度并精准插改/追加）。
 *
 * 原则：
 *   - 简单单步目标（如「打开计算器」「打开飞书」）直接跳过，0ms 开销；
 *   - 仅在多步骤/多页面/复合任务启动时或中途语音修改时调用一次无图禁思考 deepseek-flash。
 */

import { streamViaDshLlm, streamViaExternalHttp } from './llm-fast.js'

const LONG_HORIZON_HINT_RE = /(然后|接着|再|最后|之后|完成后|顺便|并且|同时|第一|第二|第三|第[1-9]|封面|副标题|正文|要点|总结|幻灯片|PPT|PowerPoint|演示文稿|then|next|finally|after that|slide\s*\d|step\s*\d)/i

const PLAN_BUILD_SYSTEM = `You decompose a multi-step desktop task into a concise, strictly ordered checklist of 2 to 6 concrete UI milestones (up to 8 only for very large multi-section tasks).
Each milestone must be visually verifiable on screen before advancing with "next".
Return ONLY a compact JSON array of short Chinese/English strings on a single line, no markdown.
Rules:
- Keep every exact title, text, number, path, or bullet content from the user's request verbatim inside the corresponding milestone.
- Group tightly coupled inputs on the SAME screen/form (e.g. filling 2-4 adjacent fields + clicking submit) into 1-2 cohesive milestones instead of 1 tiny field per milestone.
- Separate app launch / new blank document into milestone 1 when opening a creative app (e.g. PowerPoint/Word/Excel).
- Separate each slide / tab / page switch into its own milestone; if a page contains values needed on a later tab/app, state "读取并记住(n +...)" inside that milestone.
- Keep each milestone crisp (<= 70 chars when possible).`

const PLAN_UPDATE_SYSTEM = `You update an in-progress desktop task checklist after the user speaks a mid-flight voice instruction.
Return ONLY one compact JSON object on a single line, no markdown:
{"plan":["..."],"activeIndex":0,"summary":"..."}

Rules:
- Preserve already-completed milestones (indices < current activeIndex) as much as possible so the agent NEVER redoes finished work (like creating a new document again).
- If the user asks to edit something from an earlier slide/step, insert a concrete revision milestone at activeIndex (e.g. "切回第1页，将副标题全选替换为「...」") and keep remaining unfinished milestones right after it!
- If the user asks to add new slides/steps, append them cleanly to the end.
- If the user completely abandons the old task for a totally different task, replace from activeIndex onward with the new milestones.
- "activeIndex" must be an integer 0 <= activeIndex < plan.length.`

export function shouldDecomposeGoal(goal) {
  const s = String(goal || '').trim()
  if (!s) return false
  if (s.length >= 28 && LONG_HORIZON_HINT_RE.test(s)) return true
  const clauses = s.split(/[，,；;。\n]+/).filter((p) => p.trim().length >= 4)
  return clauses.length >= 3
}

function parseJsonLoose(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  const firstArr = s.indexOf('[')
  const firstObj = s.indexOf('{')
  const isArr = firstArr >= 0 && (firstObj < 0 || firstArr < firstObj)
  const start = isArr ? firstArr : firstObj
  const end = isArr ? s.lastIndexOf(']') : s.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(s.slice(start, end + 1))
  } catch {
    return null
  }
}

async function runFastTextLlm({ ctx, config = {}, system, prompt, maxTokens = 300, signal, llmCallImpl = null }) {
  if (typeof llmCallImpl === 'function') {
    const res = await llmCallImpl({ system, prompt, signal })
    return typeof res === 'string' ? res : String(res?.text ?? '')
  }
  if (config.mode === 'external' && config.externalBaseUrl) {
    const res = await streamViaExternalHttp({
      baseUrl: config.externalBaseUrl,
      apiKey: config.externalApiKey,
      model: config.externalModel,
      system,
      turns: [{ role: 'user', text: prompt }],
      maxTokens,
      temperature: 0,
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
      turns: [{ role: 'user', text: prompt }],
      maxTokens,
      temperature: 0,
      signal,
    })
    return res?.text || ''
  }
  return ''
}

export async function buildLongHorizonPlan({ ctx, goal, config = {}, signal, llmCallImpl = null }) {
  if (!shouldDecomposeGoal(goal)) return null
  const t0 = performance.now()
  try {
    const raw = await runFastTextLlm({
      ctx,
      config,
      system: PLAN_BUILD_SYSTEM,
      prompt: `TASK:\n${goal}\n\nReturn compact JSON array of milestones:`,
      maxTokens: 320,
      signal,
      llmCallImpl,
    })
    const parsed = parseJsonLoose(raw)
    if (Array.isArray(parsed)) {
      const items = parsed.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 10)
      if (items.length >= 2) {
        return { items, ms: +(performance.now() - t0).toFixed(1) }
      }
    }
  } catch {
    // 拆解失败静默回退单目标直跑，绝不阻塞任务
  }
  return null
}

export async function updateLongHorizonPlan({
  ctx,
  currentPlan = [],
  activeIndex = 0,
  currentGoal = '',
  userSpoke = '',
  newGoal = '',
  config = {},
  signal,
  llmCallImpl = null,
}) {
  const hasExisting = Array.isArray(currentPlan) && currentPlan.length >= 2
  if (!hasExisting) {
    if (shouldDecomposeGoal(newGoal || currentGoal)) {
      const built = await buildLongHorizonPlan({ ctx, goal: newGoal || currentGoal, config, signal, llmCallImpl })
      if (built) return { plan: built.items, activeIndex: 0, ms: built.ms }
    }
    return null
  }

  const t0 = performance.now()
  const rendered = currentPlan
    .map((item, i) => `${i < activeIndex ? '[DONE]' : (i === activeIndex ? '[CURRENT]' : '[TODO]')} ${i + 1}. ${item}`)
    .join('\n')
  const prompt = [
    `OVERALL_GOAL: ${currentGoal}`,
    `CURRENT_PLAN (activeIndex=${activeIndex}):`,
    rendered,
    `USER_VOICE_UPDATE: ${userSpoke}`,
    ...(newGoal ? [`MERGED_GOAL: ${newGoal}`] : []),
    'Return updated JSON {"plan":[...],"activeIndex":N}:',
  ].join('\n')

  try {
    const raw = await runFastTextLlm({
      ctx,
      config,
      system: PLAN_UPDATE_SYSTEM,
      prompt,
      maxTokens: 360,
      signal,
      llmCallImpl,
    })
    const parsed = parseJsonLoose(raw)
    if (parsed && Array.isArray(parsed.plan)) {
      const items = parsed.plan.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 12)
      if (items.length >= 1) {
        const idx = Math.max(0, Math.min(items.length - 1, Number(parsed.activeIndex) || 0))
        return { plan: items, activeIndex: idx, ms: +(performance.now() - t0).toFixed(1) }
      }
    }
  } catch { /* ignore */ }
  return null
}

export function formatPlanForPrompt(plan, activeIndex) {
  if (!Array.isArray(plan) || !plan.length) return ''
  const idx = Math.max(0, Math.min(plan.length - 1, Number(activeIndex) || 0))
  const lines = ['PLAN (ONLY execute [CURRENT]; NEVER redo [DONE] items!):']
  for (let i = 0; i < plan.length; i++) {
    const tag = i < idx ? '[DONE]' : (i === idx ? '--> [CURRENT]' : '[TODO]')
    lines.push(`${tag} ${i + 1}/${plan.length}. ${plan[i]}`)
  }
  lines.push(`CURRENT_SUBGOAL: ${plan[idx]}`)
  if (idx < plan.length - 1) {
    lines.push(`NEXT_SUBGOAL: ${plan[idx + 1]}`)
    lines.push('MEMORY & STRICT VERIFY: If CURRENT_SUBGOAL reads/calculates any value needed later, emit "n +<key=value, ...>" BEFORE leaving this screen! Compare the exact item/title/filename/value visible on screen against CURRENT_SUBGOAL — if you selected or opened the WRONG item/page/filename, do NOT emit "next", go back and fix it first! Once you visually verify CURRENT_SUBGOAL matches and is finished on THIS screenshot, emit "next <brief fact/summary>" on line 1 (and if NEXT_SUBGOAL is already visible here, you may immediately emit its action(s) on the next lines in the same turn!).')
  } else {
    lines.push('This is the FINAL item. Strictly compare the visible result (item/title/filename/values) against the goal — when visually verified complete, emit "done <summary>" alone!')
  }
  return lines.join('\n')
}
