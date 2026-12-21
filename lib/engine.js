/**
 * engine.js —— dsh-skydive 极速桌面操控主循环引擎（Skydive 连续流工程范式）
 *
 * 核心链路：
 *   1. 原生守护进程采屏 + 并行 UIA 树（~45ms）+ 后台预采入库折叠本地等待
 *   2. 单轮无污染状态机 + 时间/物理状态头 + 320 字 VFS 笔记槽（notes）
 *   3. 强制彻底关闭思考（reasoningEffort: 'off' -> thinking: disabled）
 *   4. 逐行极简文本 DSL + Token 级 begin(预移光标) / delta(边吐边敲) 抢跑执行
 *   5. 过期帧时间戳校验（captureTs + maxStaleMs），防网络抖动点错新弹窗
 *   6. 人工抢控 NACK（物理动鼠标/点击 → 释放按键暂停接管，支持一键无缝续跑；Esc/热键 → 瞬时彻底急停）
 *   7. 取消总步数硬上限（maxSteps=0），改为连续无进展熔断（maxStuckSteps=6）
 */

import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { NativeBridge } from './native-bridge.js'
import {
  SYSTEM_PROMPT,
  SYSTEM_PROMPT_DEXTER,
  getSystemPrompt,
  StreamingActionParser,
  formatUiaContext,
  formatOpenWindowsContext,
  extractEnvSnapshot,
  formatEnvDiff,
  formatActionShort,
} from './protocol.js'
import { assessActionRisk } from './safety.js'
import { streamViaDshLlm, streamViaExternalHttp, resolveDshRoute } from './llm-fast.js'
import { getVoiceStatus, interpretVoiceCommand, prepareLocalSenseVoice, buildScreenContextForVoice } from './voice.js'
import { buildLongHorizonPlan, updateLongHorizonPlan, formatPlanForPrompt } from './planner.js'
import { ComputerMemoryStore, sanitizeCaptureForMemory } from './memory-store.js'
import { verifyTaskCompletion, evaluateWatchCondition } from './reflector.js'
import { DexterMotorClient } from './dexter-motor.js'
import {
  CROP_ZOOM_SYSTEM_PROMPT,
  computeAdaptiveCropSizes,
  groundWithExternalModel,
  mapCropNormToScreenNorm,
  parseGroundingPoint,
} from './grounder.js'

const PET_ASSET_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'pet')

export const DEFAULT_CONFIG = {
  disableThinking: true,
  provider: '',
  model: '',
  maxWidth: 1280, // 经 OSWorld-G & ScreenSpot-Pro 实测：1280px 较 1024px 首击命中率提升 4× 且消除 16:9 纵向偏置（仅 +55ms）
  jpegQuality: 68,
  includeUia: true,
  includeGrid: false, // 实测青色网格在 deepseek-flash 上反向降精度，默认关闭（仅保留 0px 精准 UIA Set-of-Mark）
  includeSom: true,
  uiaMaxNodes: 48,
  uiaBudgetMs: 75,
  cropZoomSize: 0, // 0 = 按显示器分辨率自适应两级渐进裁切（mid 28% 屏宽 + tight 14% 2× 放大）；>0 则固定首级裁切边长
  progressiveCropZoom: true, // 开启纯 DS 两级渐进精定位（512/768px 中焦 -> 256px 2× 紧焦，防飘移限幅）
  grounderEnabled: false, // 可选外部定位端点（默认关闭，纯 DS 零本地模型开箱即用）
  grounderBaseUrl: '',
  grounderApiKey: '',
  grounderModel: '',
  grounderCoordMode: 'auto',
  maxSteps: 0, // 0 = 不限总步数
  maxStuckSteps: 6,
  maxWaitSteps: 14, // 慢页面/Steam 等重应用允许最多连续等待 14 拍（画变即归零），不计入卡死熔断
  maxActionsPerStep: 4,
  maxTokens: 260,
  temperature: 0,
  verifyBeforeDone: true, // 快慢双速：多步长程任务宣告 done 前执行至多 1 次 low-think 终态视觉核验，拦截漏填/漏行
  safetyBrake: true,
  mousePreemptPx: 150,
  maxStaleMs: 5000,
  postActionSettleMs: 55,
  maxSettleWaitMs: 200,
  visualHistoryFrames: 1,
  voiceProvider: 'auto', // 'auto' (优先 sensevoice-local，未就绪自动回退 deepseek-asr) | 'sensevoice-local' | 'custom-http'
  voiceLanguage: 'auto',
  voiceVadThreshold: 0.028,
  voiceAsrUrl: '',
  voiceAsrModel: 'sensevoice-small',
  mode: 'dsh', // 'dsh' | 'external'
  externalBaseUrl: '',
  externalApiKey: '',
  externalModel: 'deepseek-chat',
  externalOmniAudio: false, // 外部 Omni 模型（如 DashScope Qwen3-Omni / vLLM-Omni）直传 16kHz WAV，省掉串行 ASR
  showOverlayHud: true, // AI 动作视觉反馈 HUD（开启 WDA_EXCLUDEFROMCAPTURE，绝不污染截屏）
  dexterEnabled: false, // 可选 System-1 本地 Dexter-1 0.8B 视觉-运动皮层（134ms / 5Hz 控鼠）
  dexterWsUrl: 'ws://127.0.0.1:8765/ws',
  dexterApiKey: '',
  dexterMaxTicks: 40,
}

const GENERIC_MILESTONE_NOTE_RE = /^(ok|done|next|completed?|finished|继续|完成|已完成|好了|已打开|已点击|已切换|已提交|已关闭|已保存)[。！!., ]*$/i
const INCOMPLETE_NEXT_NOTE_RE = /(待补|待填|待写|待改|待创建|待确认|需确认|需重命名|需修改|需补充|未完成|尚未|还没|未写入|未保存|未找到|路径不存在|找不到|并非|不是目标|选错|点错|是否已选|不确定|not yet|still need|missing|incomplete|unsure|need to verify|needs verification|wrong\s+(?:item|file|page|folder))/i

/**
 * 检验 `next <note>` 是否自相矛盾地承认当前里程碑仍未完成/有误（如「副标题待补」「但文件名不对，需重命名」）。
 */
export function isIncompleteNextNote(note) {
  const s = String(note || '').trim()
  return s.length > 0 && INCOMPLETE_NEXT_NOTE_RE.test(s)
}

/**
 * 从 `next <note>` 附带说明中提取值得跨页持久化的客观事实（数字/键值/名称等），避免模型忘了单独发 `n +...` 导致切页失忆。
 */
export function extractPersistableMilestoneFact(note) {
  const s = String(note || '').replace(/\s+/g, ' ').trim()
  if (s.length < 4) return ''
  if (GENERIC_MILESTONE_NOTE_RE.test(s)) return ''
  if (/\d|[=:：]/.test(s) || s.length >= 10) {
    return s.slice(0, 120)
  }
  return ''
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t)
      resolve()
    }
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

export class SkydiveEngine extends EventEmitter {
  constructor(ctx, opts = {}) {
    super()
    this.ctx = ctx
    this.log = opts.log || (() => {})
    this.config = { ...DEFAULT_CONFIG, ...(opts.config || {}), disableThinking: true }
    this.native = opts.native || new NativeBridge({ log: this.log })
    this.streamImpl = opts.streamImpl || null
    this.voiceInterpretImpl = opts.voiceInterpretImpl || null
    this.planLlmImpl = opts.planLlmImpl || null
    this.reflectLlmImpl = opts.reflectLlmImpl || null
    this.watchLlmImpl = opts.watchLlmImpl || null
    this.grounderImpl = opts.grounderImpl || null
    this.dexter = opts.dexter || null
    this.memory = opts.memory || new ComputerMemoryStore({ filePath: opts.memoryFilePath || '', maxEntries: 500 })
    this.memory.load().catch(() => {})
    this.platform = opts.platform || this.native?.platform || process.platform
    this._watchTimer = null
    this._watchState = { active: false, rule: '', lastHash: '', checks: 0, triggers: 0, lastMessage: '', startedAt: 0 }

    this.state = {
      status: 'idle', // idle | running | awaiting_approval | paused_takeover | completed | preempted | failed | stopped
      runId: null,
      goal: '',
      plan: [],
      planIdx: 0,
      step: 0,
      startedAt: 0,
      endedAt: 0,
      summary: '',
      preemptReason: '',
      pendingApproval: null,
      notes: '',
      taskNotes: [],
      lastPetReply: '',
      totalActions: 0,
      lastMetrics: null,
      route: null,
    }

    this.history = []
    this._abortController = null
    this._approvalResolver = null
    this._runPromise = null
    this._sessionCtx = null // 供 paused_takeover 无缝续跑保留 trajectory / notes / cfg
    this._prefetched = null // { cap, jpegBuffer, attachmentRef, ts, maxAgeMs? }
    this._warmupFrame = null // 开口 140ms 期间预采屏+预传图缓存，停顿出字即 0ms 进推理
    this._warmupPromise = null
    this._lastCap = null // 最近一帧观测缓存，供语音入口做通用实时屏幕上下文音近纠错
    this._pendingClarification = null // 听不清/低置信度语音反问态 { rawText, suggestedGoal, question, ts }
    this._recentCompleted = null // 最近 45s 内完成的子句记忆，供后续分句无缝衔接上下文

    this._onPreempt = (ev) => this._handlePreempt(ev)
    this.native.on('preempt', this._onPreempt)

    this._petUi = {
      awake: false,
      listening: false,
      speaking: false,
      transcribing: false,
      rms: 0,
      threshold: this.config.voiceVadThreshold || 0.022,
      lastText: '',
      lastReply: '',
      lastSttMs: 0,
      lastError: '',
    }
    this._nativePetShown = false
    this._petHoldUntil = 0
    this._petHoldTimer = null
    this._petLastKey = ''
    this._onPetAction = (ev) => this._handleNativePetAction(ev)
    this.native.on?.('pet_action', this._onPetAction)
    this._userAnnotations = []
    this._annotateInteractive = false
    this._onOverlayAnnotated = (ev) => {
      this._userAnnotations = Array.isArray(ev?.annotations) ? ev.annotations : []
      this._annotateInteractive = Boolean(ev?.interactive)
      this._pushLog({ kind: 'overlay_annotated', count: this._userAnnotations.length, annotations: this._userAnnotations })
      this._emitEvent('overlay_annotated', { count: this._userAnnotations.length, annotations: this._userAnnotations, interactive: this._annotateInteractive })
      this._syncDesktopPet()
    }
    this.native.on?.('overlay_annotated', this._onOverlayAnnotated)
  }

  hasNativePet() {
    if (this.native?.readyInfo && typeof this.native.readyInfo.nativePet === 'boolean') {
      return this.native.readyInfo.nativePet
    }
    if (typeof this.native?.supportsNativePet === 'boolean') {
      return this.native.supportsNativePet
    }
    return typeof this.native?.petUpdate === 'function'
  }

  updatePetUi(patch = {}) {
    if (!patch || typeof patch !== 'object') return { ok: true, nativePet: this.hasNativePet() }
    const allowed = ['awake', 'listening', 'speaking', 'transcribing', 'rms', 'threshold', 'lastText', 'lastReply', 'lastSttMs', 'lastError']
    for (const k of allowed) {
      if (k in patch) this._petUi[k] = patch[k]
    }
    if (this._petUi.listening) this._petUi.awake = true
    if (patch.awake === false && !this._petUi.listening) {
      this._petHoldUntil = 0
    }
    this._syncDesktopPet()
    return { ok: true, nativePet: this.hasNativePet(), visible: this._nativePetShown }
  }

  hideDesktopPet() {
    this._petUi.awake = false
    this._petUi.listening = false
    this._petUi.speaking = false
    this._petHoldUntil = 0
    clearTimeout(this._petHoldTimer)
    if (this._nativePetShown && typeof this.native?.petHide === 'function') {
      this._nativePetShown = false
      this._petLastKey = ''
      this.native.petHide().catch(() => {})
    }
    return { ok: true }
  }

  _buildDesktopPetPayload() {
    const st = this.state.status || 'idle'
    const activeSnap = st === 'running' || st === 'awaiting_approval' || st === 'paused_takeover'
    const inHold = Date.now() < this._petHoldUntil
    const visible = this._petUi.awake || activeSnap || this._petUi.listening || inHold
    if (!visible) return { visible: false }

    const v = this._petUi
    const apr = this.state.pendingApproval
    const m = this.state.lastMetrics
    const voiceInfo = getVoiceStatus(this.ctx, this.config)
    const rmsPct = Math.min(100, Math.round((Number(v.rms || 0) / Math.max(0.01, Number(v.threshold || 0.022) * 3)) * 100))

    let spriteFile = 'pet-happy.png'
    let tone = 'listen'
    let badge = v.listening ? 'MIC' : '⚡'
    let title = '⚡ Skydive голосовой помощник'
    let body = ''
    let detail = ''
    let sub = ''
    let showRms = Boolean(v.listening)
    let forceExpand = false
    let buttons = []

    if (apr) {
      spriteFile = 'pet-ask.png'
      tone = 'warn'
      badge = 'Подтвердите'
      title = `⚠️ Подтвердите действие · ${apr.label || 'опасное действие'}`
      body = apr.reason || 'Подтвердите выполнение действия'
      detail = apr.actionText || ''
      sub = v.listening
        ? '🎤 Скажите своё решение вслух'
        : 'Подтвердите кнопкой или включите микрофон'
      forceExpand = true
      buttons = [
        { id: 'approve', label: '✓ Подтвердить', style: 'green' },
        { id: 'skip', label: 'Пропустить', style: 'default' },
        { id: 'abort', label: 'Остановить', style: 'red' },
      ]
      if (!v.listening) buttons.unshift({ id: 'toggle_mic', label: '🎤 Включить микрофон', style: 'primary' })
    } else if (st === 'paused_takeover') {
      spriteFile = 'pet-ask.png'
      tone = this.state.preemptReason === 'uipi_elevated_window' ? 'warn' : (v.speaking ? 'speak' : 'listen')
      badge = this.state.preemptReason === 'uipi_elevated_window' ? 'Вручную' : (v.speaking ? 'Слушаю' : 'Пауза')
      title = this.state.preemptReason === 'uipi_elevated_window'
        ? '🛡️ Окно администратора требует ваших действий'
        : (this.state.preemptReason === 'voice_barge_in' ? '🎤 Я остановился и слушаю вас' : '🖐️ Пауза. Жду ваших указаний')
      body = v.speaking
        ? '🔴 Слушаю вас...'
        : (v.transcribing
            ? '⏳ Обрабатываю вашу команду...'
            : (this.state.preemptReason === 'uipi_elevated_window'
                ? (this.state.summary || 'Это окно запущено от администратора. Выполните действие вручную и нажмите «Продолжить».')
                : (this.state.lastPetReply || v.lastReply || 'Скажите, что сделать дальше, изменить или остановить')))
      sub = v.lastText
        ? `Распознано: 「${v.lastText}」(${v.lastSttMs || 0}ms)`
        : (this.state.preemptReason === 'uipi_elevated_window'
            ? 'После действия вручную нажмите «Продолжить». Для автоматического управления такими окнами запустите DSH от администратора.'
            : `Текущая задача: ${this.state.goal || ''}`)
      forceExpand = true
      buttons = [
        { id: 'toggle_mic', label: v.listening ? (v.speaking ? '🔴 Слушаю' : '🎤 Выключить микрофон') : '🎤 Включить микрофон', style: v.speaking ? 'red' : 'primary' },
        ...(v.speaking ? [{ id: 'flush_voice', label: '⚡ Закончил говорить', style: 'amber' }] : []),
        { id: 'resume', label: '▶ Продолжить', style: 'green' },
        { id: 'stop', label: 'Остановить', style: 'red' },
      ]
    } else if (st === 'running') {
      spriteFile = 'pet-inspect.png'
      tone = v.speaking ? 'speak' : 'run'
      const hasPlan = Array.isArray(this.state.plan) && this.state.plan.length >= 2
      const pIdx = Math.min(this.state.planIdx || 0, Math.max(0, (this.state.plan?.length || 1) - 1))
      badge = v.speaking ? 'Слушаю' : (hasPlan ? `${pIdx + 1}/${this.state.plan.length}` : `S${this.state.step}`)
      title = hasPlan
        ? `⚡ [${pIdx + 1}/${this.state.plan.length}] Step ${this.state.step} · Выполняется`
        : `⚡ Step ${this.state.step} · Выполняется`
      body = hasPlan ? `🎯 ${this.state.plan[pIdx]}` : `🎯 ${this.state.goal || ''}`
      const perf = m ? `Снимок ${m.captureMs}ms · Первый ответ ${m.ttftMs}ms` : 'Подготовка снимка экрана...'
      sub = (this.state.lastPetReply || v.lastReply)
        ? `🐳 ${this.state.lastPetReply || v.lastReply} · ${perf}`
        : `${perf} · ${v.listening ? 'Можно в любой момент заговорить' : 'Движение мыши или Esc — остановка'}`
      buttons = [
        { id: 'toggle_mic', label: v.listening ? (v.speaking ? '🔴 Слушаю' : '🎤 Микрофон включён') : '🎤 Включить микрофон', style: v.speaking ? 'red' : (v.listening ? 'primary' : 'default') },
        ...(v.speaking ? [{ id: 'flush_voice', label: '⚡ Закончил говорить', style: 'amber' }] : []),
        { id: 'stop', label: '🛑 Экстренная остановка', style: 'red' },
      ]
    } else {
      if (v.speaking) {
        spriteFile = 'pet-inspect.png'
        tone = 'speak'
        badge = 'Слушаю'
      } else if (st === 'failed' || st === 'preempted' || st === 'stopped') {
        spriteFile = 'pet-dizzy.png'
        tone = 'listen'
        badge = v.listening ? 'MIC' : 'Остановлено'
      } else {
        spriteFile = 'pet-happy.png'
        tone = 'listen'
        badge = v.listening ? 'MIC' : '⚡'
      }
      const petLine = v.lastReply || this.state.lastPetReply || ''
      body = v.speaking
        ? '🔴 Слушаю вас...'
        : v.transcribing
          ? '⏳ Распознаю и обрабатываю вашу команду...'
          : st === 'completed' && this.state.summary
            ? `✓ Готово：${this.state.summary}`
            : (st === 'failed' || st === 'preempted' || st === 'stopped') && this.state.summary
              ? `💫 ${this.state.summary}`
              : petLine
                ? `🐳 ${petLine}`
                : '🐳 Просто скажите, что нужно сделать'
      sub = v.lastError
        ? `⚠️ ${v.lastError}`
        : v.lastText
          ? `Распознано: 「${v.lastText}」(${v.lastSttMs || 0}ms)`
          : 'Можно перетащить помощника · правая кнопка сворачивает окно'
      forceExpand = Boolean(v.speaking || v.transcribing)
      buttons = [
        { id: 'toggle_mic', label: v.listening ? (v.speaking ? '🔴 Слушаю вас' : '🎤 Микрофон включён') : '🎤 Включить микрофон', style: v.speaking ? 'red' : (v.listening ? 'primary' : 'green') },
        ...(v.speaking ? [{ id: 'flush_voice', label: '⚡ Закончил говорить', style: 'amber' }] : []),
        ...(this.native?.overlayAnnotate ? [{ id: this._userAnnotations.length ? 'clear_annotations' : 'toggle_annotate', label: this._userAnnotations.length ? `🧹 Очистить отметки(${this._userAnnotations.length})` : '✏️ Отметить на экране', style: 'default' }] : []),
      ]
      if (voiceInfo.preferredProvider !== 'whisper-ru' && voiceInfo.dshSpeechMounted && !voiceInfo.senseVoiceReady) {
        buttons.push({ id: 'prepare_voice', label: '⬇ Распознавание речи', style: 'default' })
      }
    }

    return {
      visible: true,
      spritePath: join(PET_ASSET_DIR, spriteFile),
      tone,
      badge,
      title,
      body,
      detail,
      sub,
      showRms,
      rmsPct,
      forceExpand,
      buttons,
    }
  }

  _syncDesktopPet() {
    if (!this.hasNativePet()) return
    const payload = this._buildDesktopPetPayload()
    if (!payload.visible) {
      if (this._nativePetShown) {
        this._nativePetShown = false
        this._petLastKey = ''
        this.native.petHide().catch(() => {})
      }
      return
    }
    const key = JSON.stringify(payload)
    if (key === this._petLastKey && this._nativePetShown) return
    this._petLastKey = key
    this._nativePetShown = true
    this.native.petUpdate(payload).catch(() => {})
  }

  async _handleNativePetAction(ev) {
    const action = String(ev?.action || '')
    if (!action) return
    if (action === 'approve' || action === 'skip' || action === 'abort') {
      this.resolveApproval(action)
      return
    }
    if (action === 'stop') {
      await this.stop('desktop_pet_stop')
      return
    }
    if (action === 'resume') {
      try { await this.resume('') } catch { /* ignore */ }
      return
    }
    if (action === 'prepare_voice') {
      prepareLocalSenseVoice(this.ctx)
      this._syncDesktopPet()
      return
    }
    if (action === 'toggle_annotate') {
      this._annotateInteractive = !this._annotateInteractive
      this.setAnnotateMode({ active: this._annotateInteractive }).catch(() => {})
      this._syncDesktopPet()
      return
    }
    if (action === 'clear_annotations') {
      this.clearOverlay('annotation').catch(() => {})
      return
    }
    if (action === 'dismiss') {
      this.hideDesktopPet()
      this._emitEvent('pet_command', { action: 'dismiss' })
      return
    }
    this._emitEvent('pet_command', { action })
  }

  getConfig() {
    return {
      ...this.config,
      externalApiKey: this.config.externalApiKey ? '***' : '',
      hasExternalApiKey: Boolean(this.config.externalApiKey),
      dexterApiKey: this.config.dexterApiKey ? '***' : '',
      hasDexterApiKey: Boolean(this.config.dexterApiKey),
    }
  }

  updateConfig(patch = {}) {
    const next = { ...this.config }
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULT_CONFIG)) continue
      if ((k === 'externalApiKey' || k === 'dexterApiKey') && v === '***') continue
      next[k] = v
    }
    next.maxWidth = Math.max(480, Math.min(1600, Number(next.maxWidth) || 1024))
    next.jpegQuality = Math.max(35, Math.min(90, Number(next.jpegQuality) || 65))
    next.maxSteps = Math.max(0, Math.min(500, Number(next.maxSteps) || 0))
    next.maxStuckSteps = Math.max(2, Math.min(30, Number(next.maxStuckSteps) || 6))
    next.maxWaitSteps = Math.max(4, Math.min(40, Number(next.maxWaitSteps) || 14))
    next.maxActionsPerStep = Math.max(1, Math.min(8, Number(next.maxActionsPerStep) || 4))
    next.maxTokens = Math.max(80, Math.min(800, Number(next.maxTokens) || 260))
    next.mousePreemptPx = Math.max(40, Math.min(400, Number(next.mousePreemptPx) || 150))
    next.maxStaleMs = Math.max(800, Math.min(10000, Number(next.maxStaleMs) || 2200))
    next.voiceVadThreshold = Math.max(0.005, Math.min(0.2, Number(next.voiceVadThreshold) || 0.022))
    next.dexterMaxTicks = Math.max(5, Math.min(120, Number(next.dexterMaxTicks) || 40))
    next.visualHistoryFrames = 1
    next.disableThinking = true
    next.safetyBrake = Boolean(next.safetyBrake)
    next.includeUia = Boolean(next.includeUia)
    next.showOverlayHud = next.showOverlayHud !== false
    next.dexterEnabled = Boolean(next.dexterEnabled)
    this.config = next
    this._emitEvent('config', this.getConfig())
    return this.getConfig()
  }

  _ensureDexter(cfg = this.config) {
    const wsUrl = String(cfg.dexterWsUrl || 'ws://127.0.0.1:8765/ws').trim()
    const apiKey = String(cfg.dexterApiKey || '').trim()
    if (!this.dexter) {
      this.dexter = new DexterMotorClient({ wsUrl, apiKey, log: this.log })
    } else if (this.dexter.wsUrl !== wsUrl || this.dexter.apiKey !== apiKey) {
      this.dexter.close?.()
      this.dexter = new DexterMotorClient({ wsUrl, apiKey, log: this.log })
    }
    return this.dexter
  }

  async getDexterStatus() {
    const cfg = this.config
    if (!cfg.dexterWsUrl) return { ok: false, enabled: false, error: '未配置 dexterWsUrl' }
    const client = this._ensureDexter(cfg)
    const st = await client.healthCheck()
    return { ...st, enabled: Boolean(cfg.dexterEnabled) }
  }

  getSnapshot() {
    const elapsedMs = this.state.startedAt
      ? (this.state.endedAt || Date.now()) - this.state.startedAt
      : 0
    return {
      ...this.state,
      elapsedMs,
      config: this.getConfig(),
      history: this.history.slice(-80),
    }
  }

  _emitEvent(type, data) {
    const ev = { type, ts: Date.now(), data }
    this.emit('event', ev)
    if (type === 'state') {
      const st = this.state.status
      if (st === 'completed' || st === 'failed' || st === 'stopped' || st === 'preempted') {
        if (this._nativePetShown) {
          this._petHoldUntil = Date.now() + 6500
          clearTimeout(this._petHoldTimer)
          this._petHoldTimer = setTimeout(() => this._syncDesktopPet(), 6600)
          this._petHoldTimer.unref?.()
        }
      }
      this._syncDesktopPet()
    }
  }

  _pushLog(entry) {
    const item = { ts: Date.now(), ...entry }
    this.history.push(item)
    if (this.history.length > 120) this.history.splice(0, this.history.length - 120)
    this._emitEvent('log', item)
  }

  _handlePreempt(ev) {
    if (this.state.status !== 'running' && this.state.status !== 'awaiting_approval') return
    const reason = ev?.reason || 'user_preempt'
    this.state.preemptReason = reason
    this._prefetched = null

    if (this._approvalResolver) {
      const r = this._approvalResolver
      this._approvalResolver = null
      this.state.pendingApproval = null
      r('abort')
    }

    // 区分：物理鼠标接管或语音开口插话 -> paused_takeover（可纠偏/改任务续跑）；Esc/热键 -> 立即彻底终止
    const isTakeover = reason === 'physical_mouse_takeover' || reason === 'voice_barge_in'
    if (isTakeover) {
      this.state.status = 'paused_takeover'
      this.state.summary = reason === 'voice_barge_in'
        ? '🎤 检测到开口插话，已停手并释放按键，正在听取新指令...'
        : '检测到人工接管鼠标，已释放按键并暂停（调整好画面后可点击「继续」或「终止」）'
    } else {
      this.state.status = 'preempted'
      this.state.summary = `已由人工急停 (${reason})`
      this.state.endedAt = Date.now()
      this._sessionCtx = null
    }

    try { this._abortController?.abort(new Error(`preempt:${reason}`)) } catch { /* ignore */ }
    this._pushLog({ kind: isTakeover ? 'takeover_pause' : 'preempt', reason })
    this._emitEvent('state', this.getSnapshot())
  }

  async stop(reason = 'manual_stop') {
    if (
      this.state.status !== 'running' &&
      this.state.status !== 'awaiting_approval' &&
      this.state.status !== 'paused_takeover'
    ) {
      return { ok: true, status: this.state.status }
    }
    this.state.status = 'stopped'
    this.state.summary = `已手动停止 (${reason})`
    this.state.endedAt = Date.now()
    this._sessionCtx = null
    this._prefetched = null
    if (this._approvalResolver) {
      const r = this._approvalResolver
      this._approvalResolver = null
      this.state.pendingApproval = null
      r('abort')
    }
    try { this._abortController?.abort(new Error(reason)) } catch { /* ignore */ }
    try { await this.native.disarmGuard() } catch { /* ignore */ }
    this._pushLog({ kind: 'stop', reason })
    this._emitEvent('state', this.getSnapshot())
    return { ok: true, status: this.state.status }
  }

  resolveApproval(decision) {
    if (!this._approvalResolver) {
      return { ok: false, error: '当前没有待审批的高危动作' }
    }
    const d = ['approve', 'skip', 'abort'].includes(decision) ? decision : 'abort'
    const resolver = this._approvalResolver
    this._approvalResolver = null
    this.state.pendingApproval = null
    resolver(d)
    return { ok: true, decision: d }
  }

  async observe() {
    return this.native.capture({
      maxWidth: this.config.maxWidth,
      quality: this.config.jpegQuality,
      includeUia: this.config.includeUia,
      includeGrid: Boolean(this.config.includeGrid),
      includeSom: this.config.includeSom !== false,
      uiaMaxNodes: this.config.uiaMaxNodes,
      uiaBudgetMs: this.config.uiaBudgetMs,
    })
  }

  async benchmark(frames = 5) {
    const results = []
    for (let i = 0; i < frames; i++) {
      const t0 = performance.now()
      const cap = await this.observe()
      const roundtripMs = +(performance.now() - t0).toFixed(1)
      results.push({
        frame: i + 1,
        roundtripMs,
        captureEncodeMs: cap?.timingMs?.captureEncode ?? 0,
        uiaMs: cap?.timingMs?.uia ?? 0,
        bytes: cap?.bytes ?? 0,
        elements: cap?.elements?.length ?? 0,
        resolution: `${cap?.width ?? 0}x${cap?.height ?? 0}`,
      })
    }
    const steady = results.slice(1)
    const avgMs = steady.length
      ? +(steady.reduce((s, r) => s + r.roundtripMs, 0) / steady.length).toFixed(1)
      : results[0]?.roundtripMs ?? 0
    return { ok: true, frames: results, steadyAvgMs: avgMs }
  }

  async start(goal, overrides = {}) {
    const trimmed = String(goal || '').trim()
    if (!trimmed) throw new Error('请提供桌面操作目标指令')
    if (this.state.status === 'running' || this.state.status === 'awaiting_approval') {
      throw new Error('已有 Skydive 任务正在运行，请先停止或等待完成')
    }

    const runCfg = { ...this.config, ...overrides, disableThinking: true }
    const runId = `sd-${randomUUID().slice(0, 8)}`
    this._abortController = new AbortController()
    this._pendingClarification = null
    // 复用开口说话期间 Speculative Warmup 预采并预上传好的首帧（1.5s 内有效，首步采屏+传图 0ms！）
    if (this._warmupFrame && (Date.now() - this._warmupFrame.ts) < 1500 && !this._warmupFrame.cap?.hasZoom) {
      this._prefetched = { ...this._warmupFrame, maxAgeMs: 1500 }
    } else {
      this._prefetched = null
    }
    this._warmupFrame = null

    const recentContext = (this._recentCompleted && (Date.now() - this._recentCompleted.endedAt) <= 45000)
      ? { ...this._recentCompleted }
      : null

    this.state = {
      status: 'running',
      runId,
      goal: trimmed,
      plan: [],
      planIdx: 0,
      step: 0,
      startedAt: Date.now(),
      endedAt: 0,
      summary: '',
      preemptReason: '',
      pendingApproval: null,
      notes: '',
      taskNotes: [],
      lastPetReply: this.state.lastPetReply || '',
      totalActions: 0,
      lastMetrics: null,
      route: null,
    }
    this.history = []

    this._sessionCtx = {
      runId,
      goal: trimmed,
      plan: [],
      planIdx: 0,
      planInitialized: false,
      planPromise: null,
      liveVoiceQueue: [],
      recentContext,
      goalSource: overrides._goalSource || '',
      rawVoiceText: overrides._rawVoiceText || '',
      pendingWavBase64: overrides._initialWavBase64 || '',
      cursorTrail: [],
      cfg: runCfg,
      trajectory: [],
      nextStep: 1,
      lastActionSummary: 'none (initial frame)',
      lastActionDoneTs: 0,
      nackNotice: '',
    }

    this._pushLog({ kind: 'start', goal: trimmed, disableThinking: true })
    this._emitEvent('state', this.getSnapshot())

    this._runPromise = this._executeLoop(this._sessionCtx, this._abortController.signal)
    return { ok: true, runId, promise: this._runPromise }
  }

  async voiceBargeIn() {
    if (this.state.status !== 'running') {
      return { ok: true, bargedIn: false, status: this.state.status }
    }
    this._handlePreempt({ reason: 'voice_barge_in', ts: Date.now() })
    try { await this.native.releaseInputs() } catch { /* ignore */ }
    return { ok: true, bargedIn: true, status: this.state.status }
  }

  /**
   * 开口 140ms 触发的后台预采屏 + 预上传图片（Speculative Frame Warmup）：
   * 用户说完短停顿（280ms）+ 本地 STT（~50ms）出字瞬间，首帧已经预热完毕，0ms 直奔推理。
   */
  async warmupSpeculativeFrame() {
    if (this.state.status === 'running' || this.state.status === 'awaiting_approval') {
      return { ok: true, warmed: false, reason: 'busy' }
    }
    if (this._warmupFrame && (Date.now() - this._warmupFrame.ts) < 600) {
      return { ok: true, warmed: true, reused: true }
    }
    if (this._warmupPromise) {
      return { ok: true, warmed: true, inflight: true }
    }
    const t0 = performance.now()
    const ac = new AbortController()
    const p = this._prefetchFrame(this.config, ac.signal, { includeZoom: false })
      .then((res) => {
        if (res && this.state.status !== 'running') {
          this._warmupFrame = res
        } else if (res && this.state.status === 'running' && !this._prefetched) {
          this._prefetched = { ...res, maxAgeMs: 1500 }
        }
        return res
      })
      .catch(() => null)
      .finally(() => {
        if (this._warmupPromise === p) this._warmupPromise = null
      })
    this._warmupPromise = p
    const res = await p
    return { ok: true, warmed: Boolean(res), ms: +(performance.now() - t0).toFixed(1) }
  }

  /**
   * 外部 Omni 模型原生音频直传入口（Qwen3-Omni / vLLM-Omni 零 ASR 往返）：
   * 直接将 16kHz WAV Base64 注入下一帧视觉请求（modalities=['text']）
   */
  async handleOmniAudioWav(wavBytes) {
    const wavBase64 = Buffer.from(wavBytes).toString('base64')
    if (this.state.status === 'running') {
      await this.voiceBargeIn()
    }
    if (this._runPromise) {
      await Promise.race([this._runPromise.catch(() => {}), new Promise((r) => setTimeout(r, 300))])
    }
    if (this.state.status === 'paused_takeover' && this._sessionCtx) {
      this._sessionCtx.pendingWavBase64 = wavBase64
      const out = await this.resume('User audio attached: listen to the spoken instruction directly and follow it immediately.')
      return { ok: true, intent: 'omni_audio_steer', runId: out.runId, snapshot: this.getSnapshot() }
    }
    const out = await this.start('(语音指令已附带在原生音频中，请直接聆听并执行)', { _initialWavBase64: wavBase64 })
    return { ok: true, intent: 'omni_audio_start', runId: out.runId, snapshot: this.getSnapshot() }
  }

  /**
   * 完整自然语言语音指挥统一入口（零关键字触发）：
   *   - 空闲态：直接以完整自然语音起飞执行；
   *   - 运行/暂停/高危确认态：由关闭思考的 deepseek-flash 语义理解器判断真实意图
   *     （支持自然语言批准并追加后续目标 / 拒发并修改内容 / 自然切换新任务 / 中途纠偏 / 自然叫停）
   */
  async handleVoiceText(rawText, meta = {}) {
    // 防御性自愈：若已无挂起的审批回调，绝不允许引擎停留在僵尸 awaiting_approval 状态
    if (this.state.status === 'awaiting_approval' && !this._approvalResolver) {
      this.state.status = 'stopped'
      this.state.pendingApproval = null
      this._sessionCtx = null
      this._emitEvent('state', this.getSnapshot())
    }

    // 若空闲态预采帧仍在路上，最多等 120ms 拿到当前桌面标签/应用上下文供音近纠错
    if (this.state.status !== 'running' && !this._warmupFrame && this._warmupPromise) {
      await Promise.race([this._warmupPromise.catch(() => {}), new Promise((r) => setTimeout(r, 120))])
    }
    const screenContext = buildScreenContextForVoice(this._warmupFrame?.cap || this._prefetched?.cap || this._lastCap)
    const recentContext = (this._recentCompleted && (Date.now() - this._recentCompleted.endedAt) <= 45000)
      ? `Previous goal "${this._recentCompleted.goal}" finished (${this._recentCompleted.summary})`
      : ''
    const activeClarification = (this._pendingClarification && (Date.now() - this._pendingClarification.ts) <= 60000)
      ? this._pendingClarification
      : null
    if (!activeClarification) this._pendingClarification = null

    const classified = await interpretVoiceCommand({
      ctx: this.ctx,
      text: rawText,
      engineStatus: this.state.status,
      currentGoal: this._sessionCtx?.goal || this.state.goal || '',
      notes: this.state.notes || '',
      pendingApproval: this.state.pendingApproval,
      pendingClarification: activeClarification,
      screenContext,
      recentContext,
      config: this.config,
      llmCallImpl: this.voiceInterpretImpl,
    })

    if (classified.reply) {
      this.state.lastPetReply = classified.reply
    }

    this._pushLog({
      kind: 'voice',
      text: classified.text,
      intent: classified.intent,
      routeMode: classified.routeMode || '',
      reply: classified.reply || '',
      sttMs: meta.sttMs ?? 0,
      interpretMs: classified.interpretMs ?? 0,
      provider: meta.provider || 'text',
    })
    this._emitEvent('voice', { ...classified, sttMs: meta.sttMs ?? 0, provider: meta.provider || 'text' })

    if (classified.intent === 'empty' || classified.intent === 'ignore') {
      if (classified.intent === 'ignore' && this._pendingClarification && this.state.status !== 'running') {
        this._pendingClarification = null
      }
      // Soft Barge-in：运行中若只是环境杂音/口头禅/吐槽，全程零打断、零清空预采帧！
      if (this.state.status === 'running') {
        return {
          ok: true,
          intent: classified.intent === 'ignore' ? 'soft_ignored' : 'empty',
          text: classified.text,
          reply: '',
          routeMode: classified.routeMode || '',
          snapshot: this.getSnapshot(),
        }
      }
      // 若是被手动/API 触发的 voice_barge_in 暂停且转写为空或杂音，自动静默续跑
      if (this.state.status === 'paused_takeover' && this.state.preemptReason === 'voice_barge_in' && this._sessionCtx) {
        if (this._runPromise) {
          await Promise.race([this._runPromise.catch(() => {}), new Promise((r) => setTimeout(r, 250))])
        }
        await this.resume('', { silent: true })
        return {
          ok: true,
          intent: classified.intent === 'ignore' ? 'ignore_resumed' : 'empty_resumed',
          text: classified.text,
          reply: classified.reply || '',
          routeMode: classified.routeMode || '',
          snapshot: this.getSnapshot(),
        }
      }
      return {
        ok: true,
        intent: classified.intent,
        text: classified.text,
        reply: classified.reply || '',
        routeMode: classified.routeMode || '',
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'clarify') {
      this._pendingClarification = {
        rawText: classified.text,
        suggestedGoal: classified.newGoal || '',
        question: classified.reply || '刚刚没太听清，能再说一下想做什么吗？',
        ts: Date.now(),
      }
      this.state.lastPetReply = this._pendingClarification.question
      this._pushLog({
        kind: 'voice_clarify',
        rawText: classified.text,
        suggestedGoal: this._pendingClarification.suggestedGoal,
        question: this._pendingClarification.question,
      })
      this._emitEvent('state', this.getSnapshot())
      this._syncDesktopPet()
      return {
        ok: true,
        intent: 'clarify',
        text: classified.text,
        suggestedGoal: this._pendingClarification.suggestedGoal,
        reply: this._pendingClarification.question,
        routeMode: classified.routeMode || '',
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'unresolved') {
      this._emitEvent('state', this.getSnapshot())
      return {
        ok: false,
        intent: 'unresolved',
        text: classified.text,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'stop') {
      await this.stop(`voice_stop:${classified.text}`)
      return {
        ok: true,
        intent: 'stop',
        text: classified.text,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'approve') {
      if (this._sessionCtx) {
        if (classified.newGoal) {
          this._sessionCtx.goal = classified.newGoal
          this.state.goal = classified.newGoal
        }
        if (classified.steer) {
          this._sessionCtx.nackNotice = `USER_VOICE_FOLLOWUP: After executing the approved action, user also asked by voice: "${classified.steer}".`
        }
      }
      const r = this.resolveApproval('approve')
      return {
        ok: r.ok,
        intent: 'approve',
        text: classified.text,
        goal: this.state.goal,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'skip') {
      if (this._sessionCtx) {
        if (classified.newGoal) {
          this._sessionCtx.goal = classified.newGoal
          this.state.goal = classified.newGoal
        }
        const guide = classified.steer || classified.text
        this._sessionCtx.nackNotice = `HUMAN_TAKEOVER_NACK: User rejected the previous pending action via voice and instructed: "${guide}". Do NOT execute the rejected action; follow the user's updated instruction on the current screen.`
      }
      const r = this.resolveApproval('skip')
      return {
        ok: r.ok,
        intent: 'skip',
        text: classified.text,
        goal: this.state.goal,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    if (classified.intent === 'abort_approval') {
      const r = this._approvalResolver ? this.resolveApproval('abort') : { ok: false }
      if (this._runPromise) {
        await Promise.race([this._runPromise.catch(() => {}), new Promise((r2) => setTimeout(r2, 350))])
      }
      if (this.state.status === 'awaiting_approval' || this.state.status === 'running') {
        await this.stop(`voice_abort_approval:${classified.text}`)
      }
      return {
        ok: true,
        resolved: r.ok,
        intent: 'abort_approval',
        text: classified.text,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    // 竞态/审批中直接换任务保护：若语音理解返回 retarget/steer 时引擎正处于 awaiting_approval，
    // 绝不放行未批准的高危动作，而是直接跳过它并把新目标写入同一会话立即续跑
    if (this.state.status === 'awaiting_approval' && this._approvalResolver) {
      if (this._sessionCtx) {
        const nextGoal = classified.intent === 'retarget' ? (classified.newGoal || classified.text) : ''
        if (nextGoal) {
          this._sessionCtx.goal = nextGoal
          this.state.goal = nextGoal
          this._sessionCtx.plan = []
          this._sessionCtx.planIdx = 0
          this._sessionCtx.planInitialized = false
          this.state.plan = []
          this.state.planIdx = 0
        }
        const guide = classified.steer || nextGoal || classified.text
        this._sessionCtx.nackNotice = `HUMAN_TAKEOVER_NACK: User bypassed the pending risky action by giving a new voice instruction: "${guide}". Do NOT execute the skipped action; follow the user's updated goal immediately.`
      }
      this.resolveApproval('skip')
      return {
        ok: true,
        intent: classified.intent,
        text: classified.text,
        goal: this.state.goal,
        reply: classified.reply,
        routeMode: classified.routeMode,
        snapshot: this.getSnapshot(),
      }
    }

    // 运行中收到增量纠偏/后续子句（steer）：零打断热注入！不杀当前推理流、不等 300ms 退出，下一拍立刻连贯吸收
    if (this.state.status === 'running' && classified.intent === 'steer' && this._sessionCtx) {
      const steerMsg = classified.steer || classified.text
      if (!Array.isArray(this._sessionCtx.liveVoiceQueue)) this._sessionCtx.liveVoiceQueue = []
      this._sessionCtx.liveVoiceQueue.push(steerMsg)
      this._pushLog({ kind: 'voice_hot_inject', text: classified.text, steer: steerMsg })
      this._emitEvent('state', this.getSnapshot())
      return {
        ok: true,
        intent: 'steer',
        hotInjected: true,
        text: classified.text,
        goal: this.state.goal,
        reply: classified.reply,
        routeMode: classified.routeMode,
        runId: this._sessionCtx.runId,
        snapshot: this.getSnapshot(),
      }
    }

    // 若当前仍在 running（用户发出彻底换方向 retarget 且没提前 barge-in），安全打断当前流并快速接管
    if (this.state.status === 'running') {
      await this.voiceBargeIn()
    }
    if (this._runPromise) {
      await Promise.race([
        this._runPromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 300)),
      ])
    }

    if (this.state.status === 'paused_takeover' && this._sessionCtx) {
      if (classified.intent === 'retarget') {
        const nextGoal = classified.newGoal || classified.text
        const prevGoal = this._sessionCtx.goal
        this._sessionCtx.goal = nextGoal
        this.state.goal = nextGoal
        // 同步外科手术式更新长程 Checklist（保留 [DONE] 进度，精准插改或追加新页）
        const updatedPlan = await updateLongHorizonPlan({
          ctx: this.ctx,
          currentPlan: this._sessionCtx.plan,
          activeIndex: this._sessionCtx.planIdx,
          currentGoal: prevGoal,
          userSpoke: classified.text,
          newGoal: nextGoal,
          config: this.config,
          llmCallImpl: this.planLlmImpl,
        })
        if (updatedPlan) {
          this._sessionCtx.plan = updatedPlan.plan
          this._sessionCtx.planIdx = updatedPlan.activeIndex
          this._sessionCtx.planInitialized = true
          this.state.plan = updatedPlan.plan.slice()
          this.state.planIdx = updatedPlan.activeIndex
          this._pushLog({ kind: 'plan_updated', plan: updatedPlan.plan, activeIndex: updatedPlan.activeIndex, ms: updatedPlan.ms })
        }
        const steerText = classified.steer || `用户通过完整语音更新了任务目标为「${nextGoal}」，请严格按最新 PLAN 的 [CURRENT] 继续，绝不重做 [DONE] 项`
        const out = await this.resume(steerText)
        return {
          ok: true,
          intent: 'retarget',
          text: classified.text,
          goal: nextGoal,
          plan: this.state.plan,
          planIdx: this.state.planIdx,
          reply: classified.reply,
          routeMode: classified.routeMode,
          runId: out.runId,
          snapshot: this.getSnapshot(),
        }
      }
      const out = await this.resume(classified.steer || classified.text)
      return {
        ok: true,
        intent: 'steer',
        text: classified.text,
        goal: this.state.goal,
        reply: classified.reply,
        routeMode: classified.routeMode,
        runId: out.runId,
        snapshot: this.getSnapshot(),
      }
    }

    // 空闲/已完成状态：通用音近纠错后的完整目标直接起飞（并标记 GOAL_SOURCE=voice_asr）
    const nextGoal = classified.newGoal || classified.text
    this._pendingClarification = null
    if (classified.reply) this.state.lastPetReply = classified.reply
    const out = await this.start(nextGoal, { _goalSource: 'voice_asr', _rawVoiceText: classified.text })
    return {
      ok: true,
      intent: 'start',
      text: classified.text,
      goal: nextGoal,
      reply: classified.reply,
      routeMode: classified.routeMode,
      runId: out.runId,
      snapshot: this.getSnapshot(),
    }
  }

  async resume(steerText = '', { silent = false } = {}) {
    if (this.state.status !== 'paused_takeover' || !this._sessionCtx) {
      throw new Error('当前没有处于人工接管暂停状态的任务')
    }
    const steer = String(steerText || '').trim()
    this._abortController = new AbortController()
    this._prefetched = null
    this.state.status = 'running'
    this.state.preemptReason = ''
    this.state.summary = ''

    if (!silent) {
      this._sessionCtx.nackNotice = steer
        ? `HUMAN_TAKEOVER_NACK: User intervened manually and says: "${steer}". Do NOT repeat earlier applied actions; inspect the fresh screen and continue.`
        : 'HUMAN_TAKEOVER_NACK: User intervened manually and adjusted the screen. Do NOT repeat earlier applied actions; inspect the fresh screen and continue.'
    }

    this._pushLog({ kind: 'resume', steer: silent ? '(杂音误触自动续跑)' : (steer || '(直接从当前画面继续)') })
    this._emitEvent('state', this.getSnapshot())

    this._runPromise = this._executeLoop(this._sessionCtx, this._abortController.signal)
    return { ok: true, runId: this._sessionCtx.runId, promise: this._runPromise }
  }

  async runToCompletion(goal, overrides = {}) {
    const { promise } = await this.start(goal, overrides)
    return promise
  }

  async _prefetchFrame(cfg, signal, { includeZoom = false } = {}) {
    if (signal?.aborted) return null
    try {
      const cap = await this.native.capture({
        maxWidth: cfg.maxWidth,
        quality: cfg.jpegQuality,
        includeUia: cfg.includeUia,
        includeGrid: Boolean(cfg.includeGrid),
        includeSom: cfg.includeSom !== false,
        includeZoom,
        uiaMaxNodes: cfg.uiaMaxNodes,
        uiaBudgetMs: cfg.uiaBudgetMs,
      })
      if (!cap?.ok || signal?.aborted) return null
      const jpegBuffer = Buffer.from(cap.jpegBase64, 'base64')
      let attachmentRef = null
      const attachments = this.ctx?.get?.('attachments') ?? this.ctx?.attachments
      if (cfg.mode !== 'external' && !this.streamImpl && attachments?.saveImage) {
        attachmentRef = await attachments.saveImage({
          data: new Uint8Array(jpegBuffer),
          mediaType: 'image/jpeg',
          name: `skydive-pre-${Date.now()}.jpg`,
        })
      }
      return { cap, jpegBuffer, attachmentRef, ts: Date.now() }
    } catch {
      return null
    }
  }

  async _executeLoop(session, signal) {
    const { cfg, trajectory } = session
    let prevUiaSig = null
    let repeatActionCount = 0
    const failedClicks = [] // [{ x, y, count }]
    const failedActionLabels = new Set()
    // 抗动态轮播/视频干扰：改为最近 6 步滑动窗口追踪（覆盖点击、打字与快捷键，既拦 Steam 轮播死循环也拦无限新建桌面/标签页）
    let currentWindowSig = ''
    const recentWindowSteps = [] // [{ clicks: [{k,x,y}], types: ["text"], keys: ["ctrl+d+win"] }], max 6
    let macroRepeatSteps = 0
    let prevEnvSnap = null
    let consecutiveStandaloneConfirms = 0
    const justSucceededCreateKeys = new Set() // 上一步刚成功触发画面/桌面变化的一次性创建热键，防紧接下一拍盲目重发

    const ONE_SHOT_CREATE_KEYS = new Set(['ctrl+d+win', 'ctrl+n', 'ctrl+t', 'e+win', 'n+win', 't+win'])
    const normalizeKeyCombo = (combo) => String(combo || '')
      .toLowerCase()
      .split('+')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((t) => (t === 'control' ? 'ctrl' : (t === 'meta' || t === 'cmd' || t === 'lwin' ? 'win' : (t === 'return' ? 'enter' : t))))
      .sort()
      .join('+')

    const clickBucketKey = (x, y) => `${Math.round(x / 24)},${Math.round(y / 24)}`

    const countRecentClicks = (bucket) => {
      let c = 0
      for (const stEntry of recentWindowSteps) {
        if (stEntry.clicks.some((item) => item.k === bucket)) c++
      }
      return c
    }

    const countRecentTypes = (txt) => {
      let c = 0
      for (const stEntry of recentWindowSteps) {
        if (stEntry.types.includes(txt)) c++
      }
      return c
    }

    const countRecentKeys = (normK) => {
      let c = 0
      for (const stEntry of recentWindowSteps) {
        if (stEntry.keys.includes(normK)) c++
      }
      return c
    }

    const isBlockedAction = (act) => {
      if (!act) return false
      if (act.a === 'click' || act.a === 'double_click') {
        if (failedClicks.some((fc) => fc.count >= 2 && Math.abs(fc.x - act.x) <= 22 && Math.abs(fc.y - act.y) <= 22)) {
          return true
        }
        if (countRecentClicks(clickBucketKey(act.x, act.y)) >= 3) return true
        return false
      }
      if (act.a === 'key' && act.k) {
        const nk = normalizeKeyCombo(act.k)
        if (ONE_SHOT_CREATE_KEYS.has(nk) && countRecentKeys(nk) >= 2) return true
      }
      if (act.a === 'type') return false
      return failedActionLabels.has(formatActionShort(act))
    }

    const recordWindowActionFreq = (acts) => {
      const clicks = []
      const types = []
      const keys = []
      for (const act of acts) {
        if (act.a === 'click' || act.a === 'double_click') {
          clicks.push({ k: clickBucketKey(act.x, act.y), x: act.x, y: act.y })
        } else if (act.a === 'type' && act.t) {
          types.push(act.t)
        } else if (act.a === 'key' && act.k) {
          keys.push(normalizeKeyCombo(act.k))
        }
      }
      recentWindowSteps.push({ clicks, types, keys })
      if (recentWindowSteps.length > 6) recentWindowSteps.shift()
      let sawRepeated = false
      for (const item of clicks) {
        if (countRecentClicks(item.k) >= 3) sawRepeated = true
      }
      for (const t of types) {
        if (countRecentTypes(t) >= 3) sawRepeated = true
      }
      for (const nk of keys) {
        if (ONE_SHOT_CREATE_KEYS.has(nk) && countRecentKeys(nk) >= 2) sawRepeated = true
        else if (countRecentKeys(nk) >= 4) sawRepeated = true
      }
      return sawRepeated
    }

    const getRecentForbiddenClicks = () => {
      const counts = new Map()
      for (const stEntry of recentWindowSteps) {
        for (const item of stEntry.clicks) {
          const cur = counts.get(item.k) || { x: item.x, y: item.y, count: 0 }
          cur.count++
          counts.set(item.k, cur)
        }
      }
      const out = []
      for (const cur of counts.values()) {
        if (cur.count >= 3) out.push(`c ${cur.x} ${cur.y}`)
      }
      return out
    }

    const recordUnchangedAction = (act) => {
      if (!act) return
      if (act.a === 'click' || act.a === 'double_click') {
        const hit = failedClicks.find((fc) => Math.abs(fc.x - act.x) <= 22 && Math.abs(fc.y - act.y) <= 22)
        if (hit) hit.count++
        else failedClicks.push({ x: act.x, y: act.y, count: 1 })
      } else if (act.a !== 'type' && repeatActionCount >= 2) {
        failedActionLabels.add(formatActionShort(act))
      }
    }

    try {
      if (cfg.mode !== 'external' && !this.streamImpl) {
        const route = await resolveDshRoute(this.ctx, { provider: cfg.provider, model: cfg.model })
        if (route) {
          this.state.route = { provider: route.provider, model: route.model, thinking: 'disabled' }
        }
      }

      // 长程多步任务改为后台异步并行拆解（不阻塞 Step 1 零等待起飞！Step 1 立即动手，计划就绪后无缝挂载到 Step 2+）
      if (!session.planInitialized && !signal.aborted) {
        session.planInitialized = true
        const planJob = buildLongHorizonPlan({
          ctx: this.ctx,
          goal: session.goal,
          config: cfg,
          signal,
          llmCallImpl: this.planLlmImpl,
        })
          .then((built) => {
            if (!signal.aborted && this._sessionCtx === session && built && built.items.length >= 2 && session.plan.length === 0) {
              session.plan = built.items
              session.planIdx = 0
              this.state.plan = built.items.slice()
              this.state.planIdx = 0
              this._pushLog({ kind: 'plan_built', plan: built.items, ms: built.ms })
              this._emitEvent('state', this.getSnapshot())
            }
          })
          .catch(() => {})
        session.planPromise = planJob
      }

      await this.native.armGuard({ mouseThresholdPx: cfg.mousePreemptPx, graceMs: 650 })

      let prevStepActions = []
      let prevAdvancedMilestone = false
      let stuckSteps = 0
      let consecutiveWaitSteps = 0

      for (let step = session.nextStep; !cfg.maxSteps || step <= cfg.maxSteps; step++) {
        if (signal.aborted) break
        session.nextStep = step + 1
        this.state.step = step
        this._emitEvent('state', this.getSnapshot())

        const stepT0 = performance.now()
        const capT0 = performance.now()
        let cap
        let jpegBuffer
        let prefetchedRef = null

        // 仅在刚输入文本需要核对文字、或连续无变化卡顿时叠加 1:1 放大镜，避免普通点击帧被右上角 360x110 放大镜遮挡按钮并干扰全局坐标感知
        const wantZoom = step > 1 && (
          stuckSteps > 0 ||
          prevStepActions.some((a) => a.a === 'type')
        )
        // 若 Step 1 启动时开口预采仍在进行中，最多等 120ms 直接承接，避免重复采屏
        if (step === 1 && !this._prefetched && this._warmupPromise) {
          await Promise.race([this._warmupPromise.catch(() => {}), sleep(120, signal)])
        }
        // 若后台预采帧新鲜且缩放需求匹配，零等待直接复用
        const prefetchMaxAge = this._prefetched?.maxAgeMs || 400
        if (this._prefetched && (Date.now() - this._prefetched.ts) < prefetchMaxAge && Boolean(this._prefetched.cap?.hasZoom) === wantZoom) {
          cap = this._prefetched.cap
          jpegBuffer = this._prefetched.jpegBuffer
          prefetchedRef = this._prefetched.attachmentRef
          this._prefetched = null
        } else {
          this._prefetched = null
          cap = await this.native.capture({
            maxWidth: cfg.maxWidth,
            quality: cfg.jpegQuality,
            includeUia: cfg.includeUia,
            includeGrid: Boolean(cfg.includeGrid),
            includeSom: cfg.includeSom !== false,
            includeZoom: wantZoom,
            uiaMaxNodes: cfg.uiaMaxNodes,
            uiaBudgetMs: cfg.uiaBudgetMs,
          })
          if (!cap?.ok) throw new Error(cap?.message || cap?.error || '采屏失败')
          jpegBuffer = Buffer.from(cap.jpegBase64, 'base64')
        }
        const captureMs = +(performance.now() - capT0).toFixed(1)
        this._lastCap = cap
        if (signal.aborted) break

        // Windows UIPI 安全隔离检测：前台窗口为管理员高权限而当前引擎为普通权限时，SendInput 会被内核静默丢弃
        // 立刻优雅暂停并由桌宠清晰告知用户手动处理，绝不傻傻空耗 6 步
        if (cap?.foreground?.isElevated) {
          const fgLabel = cap.foreground.title || cap.foreground.process || '管理员窗口'
          this.state.status = 'paused_takeover'
          this.state.preemptReason = 'uipi_elevated_window'
          this.state.summary = `当前窗口「${fgLabel}」为管理员权限，受 Windows UIPI 隔离限制无法直接点击/按键；请手动操作或关闭后再点「▶ 继续」`
          this._pushLog({
            kind: 'uipi_elevated_pause',
            step,
            process: cap.foreground.process || '',
            title: cap.foreground.title || '',
          })
          this._emitEvent('state', this.getSnapshot())
          break
        }

        // 真实像素差分 + 焦点控件文本客观验证（彻底告别 9x8 dHash 盲区与虚假成功）
        const hadNack = Boolean(session.nackNotice)
        const hasPixelMetric = typeof cap.changedPixels === 'number'
        const changedPx = hasPixelMetric ? cap.changedPixels : ((cap.hammingDiff ?? 0) >= 3 ? 100 : 0)
        const diffBoxStr = Array.isArray(cap.diffBox) ? `[${cap.diffBox.join(',')}]` : ''
        const focusText = String(cap?.foreground?.focusText || '')

        const prevTypeActs = prevStepActions.filter((a) => a.a === 'type' && a.t)
        let typeVerifyLine = ''
        let typeVerified = false
        if (step > 1 && prevTypeActs.length > 0) {
          const lastTyped = prevTypeActs[prevTypeActs.length - 1].t
          if (focusText && focusText.includes(lastTyped.slice(0, 12))) {
            typeVerified = true
            typeVerifyLine = `TYPE_VERIFY: CONFIRMED_IN_FOCUS_TEXT("${lastTyped.slice(0, 30)}")`
          } else if (changedPx >= 12) {
            typeVerified = true
            typeVerifyLine = `TYPE_VERIFY: VISUAL_CHANGE_DETECTED(changedPixels=${changedPx}${diffBoxStr ? ` at ${diffBoxStr}` : ''} — READ the screenshot / yellow 1:1 ZOOM inset to verify "${lastTyped.slice(0, 30)}" actually appeared; selection boxes alone do NOT mean text was entered!)`
          } else {
            typeVerified = false
            typeVerifyLine = `TYPE_VERIFY: FAILED_NO_VISUAL_OR_FOCUS_CHANGE! Your last type("${lastTyped.slice(0, 30)}") caused 0 visible change (changedPixels=${changedPx}, focusText="${focusText}"). The input box was likely NOT focused — click the true input area first!`
          }
        }

        // 通用 OS 环境前后对比 Diff（<0.1ms：覆盖虚拟桌面、前台进程/标题、打开/关闭应用、焦点切换，零额外图片 Token）
        const curEnvSnap = extractEnvSnapshot(cap)
        const envDiff = formatEnvDiff(prevEnvSnap, curEnvSnap)
        const curVd = curEnvSnap.desktop
        let desktopChangedLine = ''
        const desktopJustCreated = envDiff.desktopCreated
        if (envDiff.desktopSwitched && prevEnvSnap?.desktop && curVd) {
          desktopChangedLine = `DESKTOP_CHANGED: Virtual desktop changed ${prevEnvSnap.desktop.index}/${prevEnvSnap.desktop.count} -> ${curVd.index}/${curVd.count}` +
            (desktopJustCreated
              ? ' (NEW VIRTUAL DESKTOP CREATED! A new desktop naturally shows an empty wallpaper — DO NOT press ctrl+win+d or click "新建桌面" again; emit "done" immediately if your goal was to create a new desktop!)'
              : ' (Virtual desktop switched.)')
        }
        prevEnvSnap = curEnvSnap

        // 检测窗口切换（仅真正切换应用/标题页时清空抗动画频次表）
        const winSig = `${cap?.foreground?.process || ''}|${cap?.foreground?.title || ''}`
        const sameWindowAsPrev = (winSig === currentWindowSig)
        if (!sameWindowAsPrev) {
          currentWindowSig = winSig
          recentWindowSteps.length = 0
          macroRepeatSteps = 0
        }
        const prevTypedInWindow = sameWindowAsPrev && prevStepActions.some((a) => a.a === 'type')

        // 记录刚刚成功触发桌面/窗口切换的一次性创建热键，防止模型紧接下一拍盲目重发
        justSucceededCreateKeys.clear()
        let actionSucceededLine = ''
        if (step > 1 && !hadNack) {
          const succeededCreates = []
          for (const pa of prevStepActions) {
            if (pa.a === 'key' && pa.k) {
              const nk = normalizeKeyCombo(pa.k)
              if (ONE_SHOT_CREATE_KEYS.has(nk) && (desktopJustCreated || !sameWindowAsPrev || changedPx >= 120 || (cap.hammingDiff ?? 0) >= 4)) {
                justSucceededCreateKeys.add(nk)
                succeededCreates.push(`key(${pa.k})`)
              }
            }
          }
          if (desktopJustCreated) justSucceededCreateKeys.add('ctrl+d+win')
          if (succeededCreates.length > 0) {
            actionSucceededLine = `ACTION_ALREADY_SUCCEEDED: ${succeededCreates.join(', ')} ALREADY succeeded on the previous step and changed desktop/window state — DO NOT repeat it! If the goal is complete, emit "done" now.`
          }
        }

        const prevWasPureWait = prevStepActions.length > 0 && prevStepActions.every((a) => a.a === 'wait')
        const prevWasSmallClick = prevStepActions.length > 0 && prevStepActions.some((a) => a.a === 'click' || a.a === 'double_click')
        const localizedSmallDiff = prevWasSmallClick && changedPx >= 6 && Array.isArray(cap.diffBox) &&
          (cap.diffBox[2] - cap.diffBox[0]) <= 120 && (cap.diffBox[3] - cap.diffBox[1]) <= 120
        const screenChanged = step === 1 || hadNack || prevAdvancedMilestone || typeVerified || envDiff.changed || localizedSmallDiff || changedPx >= 18 || (cap.hammingDiff ?? 0) >= 3
        prevAdvancedMilestone = false
        if (step > 1 && !hadNack) {
          const prevWasBlockedOrHeld = prevStepActions.length === 0 && /^(BLOCKED_REPEAT|BATCH_HELD)\(/.test(session.lastActionSummary)
          const prevWasMacroRepeat = prevWasBlockedOrHeld || (!prevWasPureWait && prevStepActions.length > 0 && recordWindowActionFreq(prevStepActions))
          if (prevWasMacroRepeat) {
            macroRepeatSteps++
            if (cfg.maxStuckSteps > 0 && macroRepeatSteps >= cfg.maxStuckSteps) {
              this.state.status = 'failed'
              this.state.summary = `在窗口「${cap?.foreground?.title || cap?.foreground?.process || '?'}」内连续 ${macroRepeatSteps} 步重复相同动作无实质推进（抗动态页面循环熔断），最近动作：${session.lastActionSummary}`
              this._pushLog({ kind: 'macro_loop_abort', step, macroRepeatSteps, lastActionSummary: session.lastActionSummary })
              break
            }
          } else if (!prevWasPureWait && prevStepActions.length > 0) {
            macroRepeatSteps = 0
          }

          if (screenChanged) {
            stuckSteps = 0
            consecutiveWaitSteps = 0
            if (changedPx >= 120 || (cap.hammingDiff ?? 0) >= 5) {
              failedClicks.length = 0
              failedActionLabels.clear()
              repeatActionCount = 0
            }
          } else if (prevWasPureWait) {
            // 显式等待加载（如 Steam 启动 / 大网页渲染）：走独立的宽松加载预算，不计入误点卡死
            consecutiveWaitSteps++
            if (cfg.maxWaitSteps > 0 && consecutiveWaitSteps >= cfg.maxWaitSteps) {
              this.state.status = 'failed'
              this.state.summary = `连续等待加载 ${consecutiveWaitSteps} 拍后画面仍无变化，已自动停止`
              this._pushLog({ kind: 'wait_timeout', step, consecutiveWaitSteps })
              break
            }
          } else {
            consecutiveWaitSteps = 0
            stuckSteps++
            for (const pa of prevStepActions) recordUnchangedAction(pa)
            if (cfg.maxStuckSteps > 0 && stuckSteps >= cfg.maxStuckSteps) {
              this.state.status = 'failed'
              this.state.summary = `连续 ${stuckSteps} 步画面无进展/重复停滞，已自动熔断（最近动作：${session.lastActionSummary}）`
              this._pushLog({ kind: 'stuck_abort', step, stuckSteps, lastActionSummary: session.lastActionSummary })
              break
            }
          }
        } else if (hadNack) {
          stuckSteps = 0
          consecutiveWaitSteps = 0
          macroRepeatSteps = 0
          failedClicks.length = 0
          failedActionLabels.clear()
          recentWindowSteps.length = 0
          repeatActionCount = 0
        }

        const uiaInfo = formatUiaContext(cap, prevUiaSig)
        prevUiaSig = uiaInfo.sigSet

        const sinceLastActionMs = session.lastActionDoneTs ? Math.max(0, Date.now() - session.lastActionDoneTs) : 0
        const screenDiffTag = step === 1
          ? 'INITIAL'
          : (hadNack
              ? 'HUMAN_ADJUSTED'
              : (screenChanged
                  ? `CHANGED(px=${changedPx}${diffBoxStr ? `,box=${diffBoxStr}` : ''})`
                  : `NO_CHANGE(px=${changedPx})`))

        const openApps = Array.isArray(cap.openApps) && cap.openApps.length ? cap.openApps.join(', ') : ''
        const openWindowsLine = formatOpenWindowsContext(cap.openWindows)
        const trayApps = Array.isArray(cap.trayApps) && cap.trayApps.length ? cap.trayApps.join(', ') : ''
        const forbiddenSet = new Set([
          ...failedClicks.filter((fc) => fc.count >= 2).map((fc) => `c ${fc.x} ${fc.y}`),
          ...getRecentForbiddenClicks(),
          ...failedActionLabels,
        ])
        const forbiddenList = [...forbiddenSet]
        const trajText = trajectory.length
          ? `HISTORY:\n${trajectory.slice(-8).join('\n')}`
          : 'HISTORY: (none)'

        const waitStallNotice = (consecutiveWaitSteps >= 2 && changedPx === 0)
          ? (this.platform === 'darwin'
              ? `WAIT_STALL_WARNING: Screen has been 100% static (0 pixels changed) across ${consecutiveWaitSteps} consecutive waits! Nothing is loading. STOP waiting immediately — take concrete action now (e.g. click the target app in the Dock, or open Spotlight with "k cmd+space").`
              : `WAIT_STALL_WARNING: Screen has been 100% static (0 pixels changed) across ${consecutiveWaitSteps} consecutive waits! Nothing is loading. STOP waiting immediately — take concrete action now (e.g. click the target app on the taskbar/tray, open Start Menu with "k win", or press "k win+e" for File Explorer).`)
          : ''

        const nowMs = Date.now()
        if (!Array.isArray(session.cursorTrail)) session.cursorTrail = []
        if (cap?.cursor && typeof cap.cursor.x === 'number' && typeof cap.cursor.y === 'number') {
          session.cursorTrail.push({ x: cap.cursor.x, y: cap.cursor.y, ts: nowMs })
          session.cursorTrail = session.cursorTrail.filter((p) => (nowMs - p.ts) <= 6000).slice(-5)
        }
        const cursorTrailStr = session.cursorTrail.length >= 2
          ? session.cursorTrail.map((p) => `(${p.x},${p.y})`).join('->')
          : ''

        const planBlock = formatPlanForPrompt(session.plan, session.planIdx)
        const nowClock = new Date().toTimeString().slice(0, 8)
        const pendingWav = session.pendingWavBase64 || ''
        session.pendingWavBase64 = ''
        const annSummary = this._userAnnotations.length
          ? `USER_SCREEN_DRAWING: User drew ${this._userAnnotations.length} visible mark(s) on screen (` +
            this._userAnnotations.slice(-4).map((a, idx) => `#${idx + 1} center=@(${a.cx},${a.cy}) box=[${a.x1},${a.y1},${a.x2},${a.y2}]`).join('; ') +
            ') — prioritize the circled/marked region!'
          : ''
        const taskNotesLine = Array.isArray(this.state.taskNotes) && this.state.taskNotes.length
          ? `TASK_NOTES: ${this.state.taskNotes.map((t, i) => `${i + 1}. ${t}`).join(' | ')}`
          : ''
        const stepLabel = cfg.maxSteps ? `${step}/${cfg.maxSteps}` : `${step}`
        const liveVoices = Array.isArray(session.liveVoiceQueue) && session.liveVoiceQueue.length
          ? session.liveVoiceQueue.splice(0, session.liveVoiceQueue.length)
          : []
        const liveVoiceLine = liveVoices.length
          ? `LIVE_USER_VOICE (HOT-INJECTED WHILE RUNNING — FOLLOW IMMEDIATELY): ${liveVoices.map((v) => `"${v}"`).join(' -> ')}`
          : ''
        const recentCtxLine = (step <= 2 && session.recentContext)
          ? `RECENT_CONTEXT: Just finished "${session.recentContext.goal}" (${Math.max(1, Math.round((Date.now() - session.recentContext.endedAt) / 1000))}s ago; result: ${session.recentContext.summary}). Continue seamlessly from the current screen if this follow-up clause builds on it.`
          : ''
        const voiceSourceLine = (step <= 2 && session.goalSource === 'voice_asr')
          ? `GOAL_SOURCE: voice_asr${session.rawVoiceText && session.rawVoiceText !== session.goal ? ` (repaired from raw_asr="${session.rawVoiceText.slice(0, 60)}")` : ''} — verify target against visible tabs/apps/UI; NEVER blindly search garbled text and click random images.`
          : ''
        const hasOscillation = (() => {
          if (trajectory.length < 4) return false
          const normTraj = (s) => String(s || '').replace(/^S\d+:\s*/, '').trim()
          const t4 = trajectory.slice(-4).map(normTraj)
          return t4[0] && t4[1] && t4[0] !== t4[1] && t4[0] === t4[2] && t4[1] === t4[3]
        })()
        const oscillationNotice = hasOscillation
          ? 'OSCILLATION_WARNING: You are alternating back and forth between the exact same two steps (A -> B -> A -> B)! STOP repeating this cycle immediately: check HISTORY and the current screen — if you already clicked Save/Confirm and the modal/dialog closed with updated data on the main page, emit "next" NOW and move to the next milestone!'
          : ''
        const stuckRecoveryHint = (stuckSteps >= 2 || macroRepeatSteps >= 3)
          ? `STUCK_RECOVERY_HINT: Recent actions made no progress (stuck=${stuckSteps}, repeat=${macroRepeatSteps}). Try a DIFFERENT path immediately: press "k esc" if an open dropdown/popup is blocking clicks, use "z x y <target>" for 1:1 precision zoom-click on small widgets, use keyboard shortcuts ("k tab"/"k space"/"k enter"/"k alt+n"/"k alt+d"/"k ctrl+l"), or emit "replan <reason>" if the subgoal is blocked.`
          : ''
        const userLines = [
          planBlock ? `OVERALL_GOAL: ${session.goal}\n${planBlock}` : `GOAL: ${session.goal}`,
          `STATE: time=${nowClock} | step=${stepLabel} | last=${session.lastActionSummary} | sinceLastActionMs=${sinceLastActionMs}ms | diff=${screenDiffTag}${curVd ? ` | desktop=${curVd.index}/${curVd.count}` : ''}${cursorTrailStr ? ` | trail=${cursorTrailStr}` : ''}${cap.hasZoom ? ' | zoom=1:1_INSET' : ''}${pendingWav ? ' | audio=ATTACHED_LISTEN_NOW' : ''}${consecutiveWaitSteps > 0 ? ` | waiting=${consecutiveWaitSteps}/${cfg.maxWaitSteps}` : ''}${stuckSteps > 0 ? ` | stuck=${stuckSteps}/${cfg.maxStuckSteps}` : ''}`,
          ...(voiceSourceLine ? [voiceSourceLine] : []),
          ...(recentCtxLine ? [recentCtxLine] : []),
          ...(liveVoiceLine ? [liveVoiceLine] : []),
          ...(envDiff.line ? [envDiff.line] : []),
          ...(desktopChangedLine ? [desktopChangedLine] : []),
          ...(actionSucceededLine ? [actionSucceededLine] : []),
          ...(openWindowsLine ? [openWindowsLine] : []),
          ...(openApps ? [`OPEN_APPS: ${openApps}`] : []),
          ...(trayApps ? [`TRAY_RUNNING: ${trayApps}`] : []),
          ...(annSummary ? [annSummary] : []),
          ...(typeVerifyLine ? [typeVerifyLine] : []),
          ...(waitStallNotice ? [waitStallNotice] : []),
          ...(stuckRecoveryHint ? [stuckRecoveryHint] : []),
          ...(oscillationNotice ? [oscillationNotice] : []),
          ...(taskNotesLine ? [taskNotesLine] : []),
          ...(this.state.notes ? [`NOTE: ${this.state.notes}`] : []),
          ...(session.nackNotice ? [session.nackNotice] : []),
          ...(session.recoveryNotice ? [session.recoveryNotice] : []),
          trajText,
          ...(forbiddenList.length ? [`FORBIDDEN_ALREADY_FAILED (DO NOT REPEAT): ${forbiddenList.join(', ')}. Use "z x y <target>" (1:1 precision zoom-click), pick a DIFFERENT target, press "k esc"/"k tab"/"k space"/"k enter", or type directly!`] : []),
          uiaInfo.text,
          'Emit minimalist command lines now:',
        ]
        session.nackNotice = ''
        session.recoveryNotice = ''

        const stepTurns = [{
          role: 'user',
          step,
          text: userLines.join('\n'),
          jpegBuffer,
          jpegBase64: cap.jpegBase64,
          ...(pendingWav ? { wavBase64: pendingWav } : {}),
          _attachmentRef: prefetchedRef || undefined,
        }]

        const stepCfg = forbiddenList.length > 0
          ? { ...cfg, temperature: Math.max(Number(cfg.temperature) || 0, 0.45) }
          : cfg

        // Token 级抢跑执行队列（begin 预移动 + delta 边吐边敲 + 完整行派发）
        const executed = []
        const executedRaw = []
        let terminalAction = null
        let advanceMilestone = null
        let replanRequest = null
        let recallRequest = null
        let dropRemainingTurn = false
        let execMsTotal = 0
        let queueChain = Promise.resolve()
        let actionCount = 0
        let streamTypeFailed = false

        const resolveElementCoord = (elId) => {
          const els = Array.isArray(cap?.elements) ? cap.elements : []
          if (!els.length || !Number.isInteger(elId) || elId <= 0) return null
          const exact = els.find((e) => Number(e?.id) === elId)
          if (exact && Number.isFinite(Number(exact.x)) && Number.isFinite(Number(exact.y))) return exact
          const byIdx = els[elId - 1]
          if (byIdx && Number.isFinite(Number(byIdx.x)) && Number.isFinite(Number(byIdx.y))) return byIdx
          return null
        }

        const onBegin = (ev) => {
          if (signal.aborted || terminalAction || actionCount >= cfg.maxActionsPerStep) return
          let bx = ev.x
          let by = ev.y
          if (ev.kind === 'pre_move_id') {
            const hit = resolveElementCoord(ev.elId)
            if (!hit) return
            bx = Math.round(Number(hit.x))
            by = Math.round(Number(hit.y))
          }
          if ((ev.kind === 'pre_move' || ev.kind === 'pre_move_id') && !isBlockedAction({ a: ev.a, x: bx, y: by })) {
            if (cfg.showOverlayHud && this.native.overlayDraw) {
              this.native.overlayDraw({
                layer: 'hud',
                replace: false,
                sync: false,
                shapes: [{ type: 'ripple', x: bx, y: by, radius: 14, color: '#38bdf8', ttlMs: 360 }],
              }).catch(() => {})
            }
            queueChain = queueChain.then(async () => {
              if (signal.aborted || terminalAction) return
              const t0 = performance.now()
              await this.native.act({ action: 'move', x: bx, y: by, expectedFrameGen: cap.frameGen }).catch(() => {})
              execMsTotal += +(performance.now() - t0).toFixed(1)
            })
          }
        }

        const onTypeDelta = (chunk) => {
          if (signal.aborted || terminalAction || !chunk) return
          queueChain = queueChain.then(async () => {
            if (signal.aborted || dropRemainingTurn || streamTypeFailed) return
            const t0 = performance.now()
            const r = await this.native.act({ action: 'type_delta', text: chunk, expectedFrameGen: cap.frameGen }).catch(() => ({ ok: false }))
            execMsTotal += +(performance.now() - t0).toFixed(1)
            if (!r?.ok) {
              streamTypeFailed = true
            }
          })
        }

        const enqueueAction = (act) => {
          if (signal.aborted || terminalAction) return
          if (act.a === 'done' || act.a === 'fail' || act.a === 'ask') {
            terminalAction = act
            return
          }
          if (act.a === 'next') {
            advanceMilestone = { ...act, _beforeActions: actionCount === 0 }
            return
          }
          if (act.a === 'replan') {
            replanRequest = act
            dropRemainingTurn = true
            return
          }
          if (act.a === 'recall') {
            recallRequest = act
            return
          }
          if (act.a === 'note') {
            const rawNote = String(act.m || '').trim()
            if (rawNote.startsWith('+')) {
              const item = rawNote.slice(1).trim().slice(0, 120)
              if (item) {
                if (!Array.isArray(this.state.taskNotes)) this.state.taskNotes = []
                if (!this.state.taskNotes.includes(item)) {
                  this.state.taskNotes.push(item)
                  if (this.state.taskNotes.length > 12) this.state.taskNotes.shift()
                }
                this._pushLog({ kind: 'task_note_add', step, note: item, count: this.state.taskNotes.length })
              }
            } else if (rawNote.startsWith('-')) {
              const needle = rawNote.slice(1).trim()
              if (needle && Array.isArray(this.state.taskNotes)) {
                const idxNum = Number(needle)
                if (Number.isInteger(idxNum) && idxNum >= 1 && idxNum <= this.state.taskNotes.length) {
                  this.state.taskNotes.splice(idxNum - 1, 1)
                } else {
                  this.state.taskNotes = this.state.taskNotes.filter((x) => !x.includes(needle))
                }
                this._pushLog({ kind: 'task_note_del', step, needle, count: this.state.taskNotes.length })
              }
            } else {
              this.state.notes = rawNote.slice(0, 320)
              this._pushLog({ kind: 'note', step, note: this.state.notes })
            }
            return
          }
          if (act.a === 'say') {
            const spoken = String(act.m || '').trim().slice(0, 120)
            if (spoken) {
              this.state.lastPetReply = spoken
              this._pushLog({ kind: 'say', step, text: spoken })
              this._emitEvent('say', { step, text: spoken })
              this._syncDesktopPet()
            }
            return
          }
          if (act.a === 'confirm') {
            queueChain = queueChain.then(async () => {
              if (signal.aborted || dropRemainingTurn) return
              const risk = {
                safe: false,
                level: 'high',
                category: 'model_confirm',
                label: '模型主动请求确认',
                reason: act.m || '模型判断下一步操作不可逆或存在歧义，需要你的确认。',
                matchedTarget: 'confirm',
              }
              const decision = await this._awaitApproval(act, risk, cap, signal)
              if (decision === 'abort' || signal.aborted) {
                if (decision === 'abort' && !signal.aborted) {
                  this.state.status = 'stopped'
                  this.state.summary = `用户拒绝确认: ${risk.reason}`
                }
                terminalAction = { a: 'fail', m: `用户拒绝确认: ${risk.reason}` }
                try { this._abortController?.abort(new Error('confirm_aborted')) } catch { /* ignore */ }
                return
              }
              if (decision === 'skip') {
                dropRemainingTurn = true
                executed.push(`SKIP(confirm)`)
                this._pushLog({ kind: 'skip', step, action: 'confirm', reason: risk.reason })
                return
              }
              executed.push(`CONFIRMED(${act.m.slice(0, 24)})`)
              session._stepHadConfirm = true
            })
            return
          }
          if (actionCount >= cfg.maxActionsPerStep) return
          actionCount++

          queueChain = queueChain.then(async () => {
            if (signal.aborted || dropRemainingTurn) return

            // 现存窗口原子切换原语（`sw W2`）：严格按当前帧 OPEN_WINDOWS 句柄解析，绝不启动外部程序
            if (act.a === 'switch_window') {
              const wins = Array.isArray(cap.openWindows) ? cap.openWindows : []
              const targetWin = wins.find((w, idx) => (Number(w.id) || (idx + 1)) === act.winId)
              if (!targetWin) {
                const label = formatActionShort(act)
                executed.push(`UNKNOWN_WIN(${label})`)
                session.recoveryNotice = `UNKNOWN_WINDOW_ID: "W${act.winId}" is not in OPEN_WINDOWS (valid: W1..W${wins.length}). Check OPEN_WINDOWS and pick a valid W# id.`
                dropRemainingTurn = true
                actionCount = cfg.maxActionsPerStep
                return
              }
              act.handle = String(targetWin.handle || '')
              act.pid = Number(targetWin.pid || 0)
              act._winTitle = String(targetWin.title || targetWin.process || '')
            }

            // 若指令按 Set-of-Mark 元素编号点击或选择下拉项（`c #3` / `sel #5 High`），解析为当前帧 UIA 精确中心坐标（0px 误差）
            if ((act.a === 'click' || act.a === 'double_click' || act.a === 'right_click' || act.a === 'move' || act.a === 'select_option') && act.elId && (act.x === undefined || act.y === undefined)) {
              const hit = resolveElementCoord(act.elId)
              if (!hit) {
                const label = formatActionShort(act)
                const curUiaCount = Array.isArray(cap?.elements) ? cap.elements.length : 0
                executed.push(`BATCH_HELD(${label}:unknown_el_id)`)
                this._pushLog({ kind: 'batch_held', step, action: label, error: 'unknown_el_id', ms: 0 })
                session.recoveryNotice = curUiaCount === 0
                  ? `UNKNOWN_EL_ID: "#${act.elId}" does NOT exist because UIA(0) has NO numbered badges on this frame! Do NOT emit "c #id" — use "c x y", "z x y <target>", or hotkeys (e.g. "k alt+n", "k enter").`
                  : `UNKNOWN_EL_ID: "#${act.elId}" does NOT exist (valid UIA range is #1..#${curUiaCount}). Pick an actual [#id] from the UIA list or use "c x y" / "z x y <target>".`
                dropRemainingTurn = true
                actionCount = cfg.maxActionsPerStep
                return
              }
              act.x = Math.round(Number(hit.x))
              act.y = Math.round(Number(hit.y))
              act._targetName = hit.n || ''
            }

            // 坐标点击也自动反查当前帧最近 UIA 控件名，写入 HISTORY 避免无状态单帧模型忘记上一步点的是什么按钮
            if ((act.a === 'click' || act.a === 'double_click' || act.a === 'right_click') && !act._targetName && typeof act.x === 'number' && typeof act.y === 'number' && Array.isArray(cap.elements) && cap.elements.length) {
              let best = null
              let bestD2 = 36 * 36
              for (const el of cap.elements) {
                if (!el?.n) continue
                const dx = Number(el.x) - act.x
                const dy = Number(el.y) - act.y
                const d2 = dx * dx + dy * dy
                if (d2 < bestD2) { bestD2 = d2; best = el }
              }
              if (best?.n) act._targetName = String(best.n).trim()
            }

            // 一次性创建动作刚生效后的紧邻防重发硬保护（如刚新建桌面/窗口/标签页，拦截模型紧接下一拍盲目再按 ctrl+win+d 或连点「新建桌面」）
            const isDupCreateKey = act.a === 'key' && act.k && justSucceededCreateKeys.has(normalizeKeyCombo(act.k))
            const isDupCreateDesktopClick = desktopJustCreated && (act.a === 'click' || act.a === 'double_click') && /新建桌面|new desktop/i.test(String(act._targetName || ''))
            if (isDupCreateKey || isDupCreateDesktopClick) {
              const label = formatActionShort(act)
              executed.push(`BLOCKED_REPEAT_CREATE(${label})`)
              this._pushLog({ kind: 'blocked_repeat_create', step, action: label, reason: '上一步创建动作已生效（如已新建虚拟桌面），拦截连续重复创建' })
              dropRemainingTurn = true
              actionCount = cfg.maxActionsPerStep
              return
            }

            if (isBlockedAction(act)) {
              const label = formatActionShort(act)
              executed.push(`BLOCKED_REPEAT(${label})`)
              this._pushLog({ kind: 'blocked_repeat', step, action: label, reason: '该坐标已连续无变化，已拦截重复点击并挂起同批剩余动作 (BatchStatus.HELD)' })
              if (typeof act.x === 'number' && typeof act.y === 'number') {
                session.recoveryNotice = `BLOCKED_REPEAT: Repeating click near (${act.x},${act.y}) is blocked. Try "z ${act.x} ${act.y} <target>" for 1:1 precision zoom-click, press "k esc" if a dropdown/popup is intercepting clicks, or use keyboard navigation ("k tab" / "k space" / "k enter").`
              }
              // BatchStatus.HELD：前置重复死点被拦截时立即挂起同轮剩余动作（防后续 type/enter 敲偏）
              dropRemainingTurn = true
              actionCount = cfg.maxActionsPerStep
              return
            }

            // 若已在流式 delta 期间成功输入了全部或部分文本，仅补齐未输入尾段；若流式写入失败则回退到完整 type 派发
            if (act.a === 'type' && act._streamedLen > 0 && !streamTypeFailed) {
              const remainder = act.t.slice(act._streamedLen)
              if (remainder) {
                const t0 = performance.now()
                const remRes = await this.native.act({ action: 'type_delta', text: remainder, expectedFrameGen: cap.frameGen }).catch(() => ({ ok: false }))
                execMsTotal += +(performance.now() - t0).toFixed(1)
                if (!remRes?.ok) {
                  streamTypeFailed = true
                }
              }
              if (!streamTypeFailed) {
                this.state.totalActions++
                session.lastActionDoneTs = Date.now()
                executed.push(`${formatActionShort(act)}[streamed]`)
                executedRaw.push(act)
                this._pushLog({ kind: 'act', step, action: `${formatActionShort(act)} [stream]`, ms: 0 })
                return
              }
            }

            // <1ms 本地高危自动刹车
            const risk = assessActionRisk(act, cap, { enabled: cfg.safetyBrake, prevTypedInWindow })
            if (!risk.safe) {
              const decision = await this._awaitApproval(act, risk, cap, signal)
              if (decision === 'abort' || signal.aborted) {
                if (decision === 'abort' && !signal.aborted) {
                  this.state.status = 'stopped'
                  this.state.summary = `用户拒绝高危动作: ${risk.label}`
                }
                terminalAction = { a: 'fail', m: `用户拒绝高危动作: ${risk.label}` }
                try { this._abortController?.abort(new Error('approval_aborted')) } catch { /* ignore */ }
                return
              }
              if (decision === 'skip') {
                executed.push(`SKIP(${formatActionShort(act)})`)
                this._pushLog({ kind: 'skip', step, action: formatActionShort(act), reason: risk.label })
                return
              }
              act._approvedByUser = true
            }

            const tExec0 = performance.now()
            const res = await this._dispatchNativeAction(act, cap, cfg, signal, executedRaw.length === 0)
            const dt = +(performance.now() - tExec0).toFixed(1)
            execMsTotal += dt

            if (!res?.ok) {
              const errMsg = res?.error || res?.status || 'err'
              executed.push(`BATCH_HELD(${formatActionShort(act)}:${errMsg})`)
              this._pushLog({ kind: 'batch_held', step, action: formatActionShort(act), error: errMsg, ms: dt })
              // BatchStatus.HELD（借鉴 Dexter-1）：批次任一动作失败/过期/impossible，立刻挂起同轮剩余动作，防止后续 type/key 落错位置！
              dropRemainingTurn = true
              actionCount = cfg.maxActionsPerStep
              if (res?.status === 'impossible') {
                session.nackNotice = `DEXTER_IMPOSSIBLE: Pointer task "${act.m}" was reported impossible by local Dexter-1 VLA (batch held; remaining actions skipped). Inspect the current screen and replan or choose a different visible target.`
              }
              return
            }

            this.state.totalActions++
            session.lastActionDoneTs = Date.now()
            executed.push(formatActionShort(act))
            executedRaw.push(act)
            this._pushLog({ kind: 'act', step, action: formatActionShort(act), ms: dt })
          })
        }

        const parser = new StreamingActionParser({
          onAction: enqueueAction,
          onBegin,
          onTypeDelta,
          // 仅当 `t` 是本轮首条指令且非密码框时启用边吐边敲，避免与前置点击或高危检查撕裂
          canStreamType: () => actionCount === 0 && (!cfg.safetyBrake || !cap?.foreground?.focusIsPassword),
        })

        const llmRes = await this._callFastLlm(stepCfg, stepTurns, signal, (delta) => {
          parser.push(delta)
        })
        parser.flush()
        await queueChain

        if (llmRes?.provider && llmRes?.model) {
          this.state.route = {
            provider: llmRes.provider,
            model: llmRes.model,
            thinking: 'disabled',
          }
        }

        const stepTotalMs = +(performance.now() - stepT0).toFixed(1)
        const metrics = {
          step,
          captureMs,
          attachMs: llmRes.attachMs ?? 0,
          ttftMs: llmRes.ttftMs ?? 0,
          llmMs: llmRes.totalMs ?? 0,
          execMs: +execMsTotal.toFixed(1),
          stepTotalMs,
          actionsInStep: executed.length,
          reasoningChars: llmRes.reasoningChars ?? 0,
          thinkingDisabled: true,
          frameBytes: cap.bytes,
        }
        this.state.lastMetrics = metrics
        this._pushLog({ kind: 'step_done', ...metrics, actions: executed })
        this._emitEvent('metrics', metrics)

        if (signal.aborted) break

        // 纯提问型 confirm 连续自循环防死锁：无物理动作的 confirm 被确认后不再允许无限重发同一句 confirm
        if (session._stepHadConfirm && executedRaw.length === 0 && !terminalAction && !replanRequest) {
          session._stepHadConfirm = false
          consecutiveStandaloneConfirms++
          if (consecutiveStandaloneConfirms >= 2) {
            this.state.status = 'paused_takeover'
            this.state.preemptReason = 'confirm_loop_paused'
            this.state.summary = '连续两次无动作确认仍受阻，已暂停等待人工协助或提供新指引'
            this._pushLog({ kind: 'confirm_loop_pause', step, count: consecutiveStandaloneConfirms })
            this._emitEvent('state', this.getSnapshot())
            break
          }
          session.recoveryNotice = 'CONFIRM_ACKNOWLEDGED: User acknowledged your previous confirm. Do NOT emit another standalone confirm — check OPEN_WINDOWS (use "sw W#" if target window is already open), take a concrete next action, or emit "fail <reason>" if truly impossible.'
        } else {
          session._stepHadConfirm = false
          consecutiveStandaloneConfirms = 0
        }

        if (recallRequest) {
          const rec = this.memory.recall(recallRequest.m)
          const formatted = this.memory.formatRecallForPrompt(rec)
          session.recoveryNotice = formatted
          this._pushLog({ kind: 'memory_recall', step, query: recallRequest.m, hits: rec.items.length })
          if (executedRaw.length === 0 && !terminalAction && !replanRequest) {
            continue
          }
        }

        if (replanRequest) {
          if (session.planPromise) {
            await Promise.race([session.planPromise.catch(() => {}), sleep(500, signal)])
          }
          const reason = replanRequest.m || '当前子目标在画面上受阻'
          this._pushLog({ kind: 'replan_requested', step, reason })
          if (Array.isArray(session.plan) && session.plan.length > 0) {
            const revised = await updateLongHorizonPlan({
              ctx: this.ctx,
              currentPlan: session.plan,
              activeIndex: session.planIdx,
              currentGoal: session.goal,
              userSpoke: `当前子目标执行受阻（${reason}），请根据现状调整后续里程碑步骤以绕过障碍`,
              newGoal: session.goal,
              config: cfg,
              llmCallImpl: this.planLlmImpl,
            })
            if (revised) {
              session.plan = revised.plan
              session.planIdx = revised.activeIndex
              this.state.plan = revised.plan.slice()
              this.state.planIdx = revised.activeIndex
              failedClicks.length = 0
              failedActionLabels.clear()
              recentWindowSteps.length = 0
              stuckSteps = 0
              session.nackNotice = `REPLAN_APPLIED: Replanned around blocker "${reason}". Follow the updated --> [CURRENT] milestone now.`
              this._pushLog({ kind: 'plan_updated', step, reason, plan: revised.plan, activeIndex: revised.activeIndex, ms: revised.ms })
              this._emitEvent('state', this.getSnapshot())
              continue
            }
          }
          this.state.status = 'paused_takeover'
          this.state.preemptReason = 'replan_needed'
          this.state.lastPetReply = `遇到卡点啦：${reason.slice(0, 48)}，帮我处理一下或语音告诉我怎么继续～`
          this.state.summary = `执行受阻需要协助：${reason}`
          this._emitEvent('state', this.getSnapshot())
          break
        }

        if (advanceMilestone && Array.isArray(session.plan) && session.plan.length > 0) {
          // 防偷跑：
          // 1) 若模型自己在 `next <note>` 里明确写了「待补/需重命名/未完成/错选」等自相矛盾说明，拒绝推进并留在当前里程碑补全；
          // 2) 若 "next" 位于本轮物理动作之后（还没看到画面反馈就想勾选完成）则推迟；
          // 3) 若 "next" 位于本轮首行（对当前截图视觉核验 [CURRENT] 完成后顺手启动 [NEXT_UP]），安全零延迟推进！
          const selfContradictoryNext = isIncompleteNextNote(advanceMilestone.m)
          const shouldDeferNext = selfContradictoryNext || (executedRaw.length > 0 && !advanceMilestone._beforeActions && (!cfg.maxSteps || step < cfg.maxSteps))
          if (shouldDeferNext) {
            if (selfContradictoryNext) {
              session.recoveryNotice = `INCOMPLETE_SUBGOAL_BLOCKED: Your "next" note ("${String(advanceMilestone.m || '').slice(0, 80)}") indicates CURRENT_SUBGOAL is still incomplete or wrong! Finish/fix CURRENT_SUBGOAL completely BEFORE advancing.`
              this._pushLog({ kind: 'defer_next', step, reason: 'incomplete_note', note: advanceMilestone.m || '' })
            } else {
              this._pushLog({ kind: 'defer_next', step, note: '本轮刚执行动作且 next 在动作之后，需先观察下一帧真实画面再勾选当前里程碑' })
            }
          } else {
            const doneItem = session.plan[session.planIdx] || ''
            const persistFact = extractPersistableMilestoneFact(advanceMilestone.m)
            if (persistFact) {
              if (!Array.isArray(this.state.taskNotes)) this.state.taskNotes = []
              const entry = `[M${(session.planIdx || 0) + 1}] ${persistFact}`
              if (!this.state.taskNotes.includes(entry) && !this.state.taskNotes.includes(persistFact)) {
                this.state.taskNotes.push(entry)
                if (this.state.taskNotes.length > 12) this.state.taskNotes.shift()
                this._pushLog({ kind: 'task_note_add', step, note: entry, count: this.state.taskNotes.length, auto: true })
              }
            }
            session.planIdx = Math.min(session.plan.length, (session.planIdx || 0) + 1)
            this.state.planIdx = session.planIdx
            prevAdvancedMilestone = true
            failedClicks.length = 0
            failedActionLabels.clear()
            recentWindowSteps.length = 0
            stuckSteps = 0
            macroRepeatSteps = 0
            this._pushLog({ kind: 'milestone_done', step, idx: session.planIdx, total: session.plan.length, item: doneItem, note: advanceMilestone.m || '' })
            this.memory.record({
              kind: 'milestone',
              ...sanitizeCaptureForMemory(cap),
              goal: session.goal,
              actions: executed,
              notes: this.state.taskNotes,
              summary: `完成里程碑 ${session.planIdx}/${session.plan.length}: ${doneItem}${advanceMilestone.m ? ` (${advanceMilestone.m})` : ''}`,
            })
            this._emitEvent('state', this.getSnapshot())
            if (session.planIdx >= session.plan.length && executedRaw.length === 0) {
              this.state.status = 'completed'
              this.state.summary = advanceMilestone.m || `已完成全部 ${session.plan.length} 项长程里程碑`
              this._recentCompleted = {
                goal: session.goal,
                summary: this.state.summary,
                trajectory: trajectory.slice(-4),
                endedAt: Date.now(),
              }
              this._pushLog({ kind: 'done', step, summary: this.state.summary })
              this._sessionCtx = null
              break
            }
          }
        }

        if (terminalAction) {
          // 防偷跑：若本轮末尾刚执行 wait、还有剩余里程碑、或运行中刚收到用户热注入的后续子句，推迟 done 继续连贯执行！
          const endedWithWait = executedRaw.length > 0 && executedRaw[executedRaw.length - 1]?.a === 'wait'
          const hasRemainingPlan = Array.isArray(session.plan) && session.planIdx < session.plan.length - 1
          const hasQueuedVoice = Array.isArray(session.liveVoiceQueue) && session.liveVoiceQueue.length > 0
          if (terminalAction.a === 'done' && (endedWithWait || hasRemainingPlan || hasQueuedVoice) && (!cfg.maxSteps || step < cfg.maxSteps)) {
            if (hasQueuedVoice) {
              this._pushLog({ kind: 'defer_done_for_voice', step, queued: session.liveVoiceQueue.length })
            } else if (hasRemainingPlan) {
              session.planIdx++
              this.state.planIdx = session.planIdx
              failedClicks.length = 0
              recentWindowSteps.length = 0
              stuckSteps = 0
              this._pushLog({ kind: 'milestone_auto_advance', step, idx: session.planIdx, total: session.plan.length, note: '还有未完成的后续里程碑，自动推进至下一项' })
              this._emitEvent('state', this.getSnapshot())
            } else {
              this._pushLog({ kind: 'defer_done', step, note: '本轮刚执行 wait，需先观察下一帧真实画面再确认完成' })
            }
          } else {
            if (terminalAction.a === 'done') {
              // 快慢双速终态核验：多步长程任务宣告 done 时执行按需 low-think 视觉审计（最多 2 次；首次通过零额外开销），拦下漏字/漏行/漏改字段
              const reflectCount = Number(session.reflectCount || 0)
              const shouldReflect = Boolean(cfg.verifyBeforeDone) &&
                reflectCount < 2 &&
                Array.isArray(session.plan) &&
                session.plan.length >= 2 &&
                (!cfg.maxSteps || step < cfg.maxSteps) &&
                (typeof this.reflectLlmImpl === 'function' || !this.streamImpl)
              if (shouldReflect) {
                session.reflectCount = reflectCount + 1
                session.reflectedOnce = true
                const audit = await verifyTaskCompletion({
                  ctx: this.ctx,
                  config: cfg,
                  goal: session.goal,
                  claimedSummary: terminalAction.m || '',
                  plan: session.plan,
                  taskNotes: this.state.taskNotes || [],
                  trajectory,
                  uiaText: uiaInfo.text,
                  openWindowsLine,
                  envDiffLine: envDiff.line,
                  jpegBuffer,
                  jpegBase64: cap.jpegBase64,
                  signal,
                  llmCallImpl: this.reflectLlmImpl,
                })
                this._pushLog({ kind: 'reflect_audit', step, completed: audit.completed, reason: audit.reason, nextFix: audit.nextFix, ms: audit.ms })
                if (audit.ok && audit.completed === false && !signal.aborted) {
                  session.recoveryNotice = `REFLECT_REJECTED_DONE: Final visual audit found the task is NOT complete yet (${audit.reason || 'missing requirement'}). Fix it now: ${audit.nextFix || 'inspect the current screen and complete the missing requirement before emitting done.'}`
                  stuckSteps = 0
                  continue
                }
              }
              this.state.status = 'completed'
              this.state.summary = terminalAction.m || '任务已完成'
              this._recentCompleted = {
                goal: session.goal,
                summary: this.state.summary,
                trajectory: trajectory.slice(-4),
                endedAt: Date.now(),
              }
              this.memory.record({
                kind: 'completed',
                ...sanitizeCaptureForMemory(cap),
                goal: session.goal,
                actions: executed,
                notes: this.state.taskNotes,
                summary: this.state.summary,
              })
            } else {
              this.state.status = 'failed'
              this.state.summary = terminalAction.m || '任务无法继续'
            }
            this._sessionCtx = null
            break
          }
        }

        const nextSummary = executed.length ? executed.join(' -> ') : 'no_op'
        trajectory.push(`#${step} [${screenDiffTag}] ${nextSummary}`)
        if (nextSummary === session.lastActionSummary && nextSummary !== 'no_op') {
          repeatActionCount++
        } else {
          repeatActionCount = 1
        }
        session.lastActionSummary = nextSummary
        prevStepActions = executedRaw

        // 自适应极速 settle + 预采下一帧入库（仅在刚执行 type 时附带 1:1 放大镜）
        if (executedRaw.length > 0 && (!cfg.maxSteps || step < cfg.maxSteps)) {
          await this._adaptiveSettle(cap.hash, cfg, signal)
          if (!signal.aborted) {
            const nextWantZoom = executedRaw.some((a) => a.a === 'type')
            this._prefetched = await this._prefetchFrame(cfg, signal, { includeZoom: nextWantZoom })
          }
        }
      }

      if (this.state.status === 'running' || this.state.status === 'awaiting_approval') {
        if (signal.aborted) {
          this.state.status = (this.state.preemptReason === 'physical_mouse_takeover' || this.state.preemptReason === 'voice_barge_in')
            ? 'paused_takeover'
            : (this.state.preemptReason ? 'preempted' : 'stopped')
          if (!this.state.summary) {
            this.state.summary = this.state.preemptReason ? `已暂停 (${this.state.preemptReason})` : '已取消当前任务'
          }
        } else {
          this.state.status = 'completed'
          if (!this.state.summary && cfg.maxSteps) {
            this.state.summary = `已达到最大步数上限 (${cfg.maxSteps})`
          }
        }
        if (this.state.status !== 'paused_takeover') this._sessionCtx = null
      }
    } catch (err) {
      if (signal.aborted) {
        if (this.state.status === 'running' || this.state.status === 'awaiting_approval') {
          this.state.status = (this.state.preemptReason === 'physical_mouse_takeover' || this.state.preemptReason === 'voice_barge_in')
            ? 'paused_takeover'
            : (this.state.preemptReason ? 'preempted' : 'stopped')
        }
      } else {
        this.state.status = 'failed'
        this.state.summary = String(err?.message || err)
        this._sessionCtx = null
        this._pushLog({ kind: 'error', error: this.state.summary })
      }
    } finally {
      const isCurrentLoop = this._abortController?.signal === signal
      if (isCurrentLoop) {
        if (this.state.status === 'running' || this.state.status === 'awaiting_approval') {
          this.state.status = 'stopped'
          if (!this.state.summary) this.state.summary = '任务已结束'
          this._sessionCtx = null
        }
        if (this.state.status !== 'paused_takeover') {
          this.state.endedAt = Date.now()
        }
        this.state.pendingApproval = null
        this._approvalResolver = null
        try { await this.native.disarmGuard() } catch { /* ignore */ }
        this._emitEvent('state', this.getSnapshot())
      }
    }

    return this.getSnapshot()
  }

  async _callFastLlm(cfg, turns, signal, onTextDelta) {
    const sysPrompt = getSystemPrompt(this.platform, { dexter: Boolean(cfg.dexterEnabled && cfg.dexterWsUrl) })
    if (this.streamImpl) {
      return this.streamImpl({
        cfg,
        system: sysPrompt,
        turns,
        signal,
        onTextDelta,
      })
    }
    if (cfg.mode === 'external') {
      return streamViaExternalHttp({
        baseUrl: cfg.externalBaseUrl,
        apiKey: cfg.externalApiKey,
        model: cfg.externalModel,
        system: sysPrompt,
        turns,
        maxTokens: cfg.maxTokens,
        temperature: cfg.temperature,
        signal,
        onTextDelta,
      })
    }
    return streamViaDshLlm({
      ctx: this.ctx,
      provider: cfg.provider,
      model: cfg.model,
      system: sysPrompt,
      turns,
      maxTokens: cfg.maxTokens,
      temperature: cfg.temperature,
      signal,
      onTextDelta,
    })
  }

  async _querySingleCrop(crop, targetText, cfg, signal) {
    const cropBuf = Buffer.from(crop.jpegBase64, 'base64')
    const cropTurn = [{
      role: 'user',
      step: 0,
      text: `Click target: ${targetText}\nOutput \`c x y\` now:`,
      jpegBuffer: cropBuf,
      jpegBase64: crop.jpegBase64,
    }]
    let rawText = ''
    try {
      if (this.grounderImpl) {
        const r = await this.grounderImpl({ kind: 'crop_zoom', crop, target: targetText, system: CROP_ZOOM_SYSTEM_PROMPT, signal })
        rawText = typeof r === 'string' ? r : String(r?.text ?? r?.rawText ?? '')
      } else if (cfg.mode === 'external') {
        const r = await streamViaExternalHttp({
          baseUrl: cfg.externalBaseUrl,
          apiKey: cfg.externalApiKey,
          model: cfg.externalModel,
          system: CROP_ZOOM_SYSTEM_PROMPT,
          turns: cropTurn,
          maxTokens: 32,
          temperature: 0,
          signal,
        })
        rawText = r?.text || ''
      } else {
        const r = await streamViaDshLlm({
          ctx: this.ctx,
          provider: cfg.provider,
          model: cfg.model,
          system: CROP_ZOOM_SYSTEM_PROMPT,
          turns: cropTurn,
          maxTokens: 32,
          temperature: 0,
          signal,
        })
        rawText = r?.text || ''
      }
    } catch {
      return null
    }
    const pt = parseGroundingPoint(rawText, { imgW: crop.outWidth || crop.width, imgH: crop.outHeight || crop.height, coordMode: 'auto' })
    if (!pt) return null
    return mapCropNormToScreenNorm(pt.x, pt.y, crop, crop.monitorW || 1920, crop.monitorH || 1080)
  }

  async _refineClickWithCropZoom(coarseX, coarseY, targetText, cfg, signal) {
    const t0 = performance.now()
    if (!this.native?.crop) {
      return { ok: false, x: coarseX, y: coarseY, error: 'native_crop_unavailable', ms: 0 }
    }
    const initSizes = computeAdaptiveCropSizes(this._lastMonitorW || 1920, this._lastMonitorH || 1080, cfg.cropZoomSize || 0)
    const midCrop = await this.native.crop({
      x: coarseX,
      y: coarseY,
      size: initSizes.midCropPx,
      resizeTo: initSizes.midResizeTo,
      quality: 84,
    })
    if (!midCrop?.ok || !midCrop.jpegBase64) {
      return { ok: false, x: coarseX, y: coarseY, error: midCrop?.error || 'crop_failed', ms: +(performance.now() - t0).toFixed(1) }
    }
    const monW = midCrop.monitorW || this._lastMonitorW || 1920
    const monH = midCrop.monitorH || this._lastMonitorH || 1080
    this._lastMonitorW = monW
    this._lastMonitorH = monH

    const pMid = await this._querySingleCrop(midCrop, targetText, cfg, signal)
    if (!pMid) {
      return { ok: false, x: coarseX, y: coarseY, error: 'crop_unparseable', ms: +(performance.now() - t0).toFixed(1) }
    }

    // 防飘移保护：Stage-2 最多允许在裁剪框半宽 45% 内微调，防止失去全局表头上下文时乱跳
    const midJumpPx = Math.hypot(((pMid.x - coarseX) / 1000) * monW, ((pMid.y - coarseY) / 1000) * monH)
    let best = midJumpPx <= Math.max(220, midCrop.width * 0.45) ? pMid : { x: coarseX, y: coarseY }

    // 可选 Stage-3：高分辨率 / 极小图标两级渐进 2× 紧焦精定位（ScreenSpot-Pro 4K/2.5K 实测提分核心）
    if (cfg.progressiveCropZoom !== false) {
      const sizes = computeAdaptiveCropSizes(monW, monH, cfg.cropZoomSize || 0)
      if (sizes.tightCropPx < midCrop.width * 0.85) {
        const tightCrop = await this.native.crop({
          x: best.x,
          y: best.y,
          size: sizes.tightCropPx,
          resizeTo: sizes.tightResizeTo,
          quality: 86,
        }).catch(() => null)
        if (tightCrop?.ok && tightCrop.jpegBase64) {
          const pTight = await this._querySingleCrop(tightCrop, targetText, cfg, signal)
          if (pTight) {
            const tightJumpPx = Math.hypot(((pTight.x - best.x) / 1000) * monW, ((pTight.y - best.y) / 1000) * monH)
            // Stage-3 紧焦只做小范围精细居中（<=36px），严禁在表格/列表中跨行误跳到相邻同名按钮（如相邻行的 Select/Edit）
            if (tightJumpPx <= Math.min(36, Math.max(24, sizes.tightCropPx * 0.14))) {
              best = pTight
            }
          }
        }
      }
    }

    return { ok: true, x: best.x, y: best.y, ms: +(performance.now() - t0).toFixed(1) }
  }

  async _groundClickWithSystem1(targetText, cap, cfg, signal) {
    if (this.grounderImpl) {
      const r = await this.grounderImpl({ kind: 'system1', target: targetText, cap, cfg, signal })
      if (r && typeof r.x === 'number' && typeof r.y === 'number') {
        return { ok: true, x: r.x, y: r.y, provider: r.provider || 'custom-grounder', ms: r.ms || 0 }
      }
      const pt = parseGroundingPoint(typeof r === 'string' ? r : String(r?.text ?? ''), { imgW: cap.width || 1280, imgH: cap.height || 720 })
      if (pt) return { ok: true, x: pt.x, y: pt.y, provider: 'custom-grounder', ms: 0 }
      return { ok: false, error: 'custom_grounder_failed' }
    }
    if (cfg.grounderEnabled && cfg.grounderBaseUrl) {
      return groundWithExternalModel({
        baseUrl: cfg.grounderBaseUrl,
        apiKey: cfg.grounderApiKey,
        model: cfg.grounderModel,
        jpegBase64: cap.jpegBase64,
        instruction: targetText,
        imgW: cap.width || 1280,
        imgH: cap.height || 720,
        coordMode: cfg.grounderCoordMode || 'auto',
        signal,
      })
    }
    return { ok: false, error: 'grounder_not_configured' }
  }

  async _dispatchNativeAction(act, cap, cfg, signal, isFirstInTurn = true) {
    const frameGen = cap.frameGen
    // 过期帧校验仅保护本轮首条物理鼠标动作（防思考期间外部弹窗插入）；
    // 本轮前序动作刚改过画面（如选完下拉框再点下方复选框）或用户刚手动审批放行，绝不能用旧 captureTs 自杀！
    const staleGuard = (isFirstInTurn && !act._approvedByUser && cap.captureTs)
      ? { captureTs: cap.captureTs, maxStaleMs: cfg.maxStaleMs || 5000 }
      : {}
    switch (act.a) {
      case 'zoom_click': {
        const refined = await this._refineClickWithCropZoom(act.x, act.y, act.m, cfg, signal)
        const fx = refined.ok ? refined.x : act.x
        const fy = refined.ok ? refined.y : act.y
        const risk = assessActionRisk({ a: 'click', x: fx, y: fy }, cap, { enabled: cfg.safetyBrake })
        if (!risk.safe) {
          return { ok: false, error: `safety_blocked:${risk.category}` }
        }
        if (this.config.showOverlayHud && this.native.overlayDraw) {
          this.native.overlayDraw({
            layer: 'hud',
            replace: false,
            sync: false,
            shapes: [{ type: 'ripple', x: fx, y: fy, radius: 22, color: '#06b6d4', label: '精定位', ttlMs: 650 }],
          }).catch(() => {})
        }
        this._pushLog({
          kind: 'crop_zoom_click',
          target: act.m,
          coarse: `${act.x},${act.y}`,
          refined: `${fx},${fy}`,
          ok: refined.ok,
          ms: refined.ms || 0,
        })
        // 刚基于最新原生 1:1 裁切图完成精定位，严禁再用 2~3 秒前的旧 cap.captureTs 触发 stale_frame_changed 误杀
        return this.native.act({
          action: 'click',
          x: fx,
          y: fy,
          button: 'left',
          expectedFrameGen: frameGen,
        })
      }
      case 'ground_click': {
        const g = await this._groundClickWithSystem1(act.m, cap, cfg, signal)
        if (!g.ok) {
          return { ok: false, error: g.error || 'grounder_failed' }
        }
        const risk = assessActionRisk({ a: 'click', x: g.x, y: g.y }, cap, { enabled: cfg.safetyBrake })
        if (!risk.safe) {
          return { ok: false, error: `safety_blocked:${risk.category}` }
        }
        if (this.config.showOverlayHud && this.native.overlayDraw) {
          this.native.overlayDraw({
            layer: 'hud',
            replace: false,
            sync: false,
            shapes: [{ type: 'ripple', x: g.x, y: g.y, radius: 22, color: '#a855f7', label: 'S1定位', ttlMs: 650 }],
          }).catch(() => {})
        }
        this._pushLog({
          kind: 'ground_click',
          target: act.m,
          provider: g.provider || 'grounder',
          coord: `${g.x},${g.y}`,
          ms: g.ms || 0,
        })
        return this.native.act({
          action: 'click',
          x: g.x,
          y: g.y,
          button: 'left',
          expectedFrameGen: frameGen,
        })
      }
      case 'pointer': {
        const client = this._ensureDexter(cfg)
        const r = await client.runPointer({
          instruction: act.m,
          native: this.native,
          monitor: cap.monitor,
          signal,
          maxTicks: cfg.dexterMaxTicks || 40,
          maxWidth: cfg.maxWidth,
          jpegQuality: cfg.jpegQuality,
          showHud: cfg.showOverlayHud !== false,
        })
        this._pushLog({
          kind: 'dexter_pointer',
          instruction: act.m,
          status: r.status,
          ticks: r.ticks,
          medianInferenceMs: r.medianInferenceMs,
          totalMs: r.totalMs,
        })
        return r
      }
      case 'click':
      case 'double_click':
      case 'right_click':
      case 'move':
        if (this.config.showOverlayHud && this.native.overlayDraw && act.a !== 'move') {
          this.native.overlayDraw({
            layer: 'hud',
            replace: false,
            sync: false,
            shapes: [{
              type: 'ripple',
              x: act.x,
              y: act.y,
              radius: 22,
              color: act.a === 'right_click' ? '#f59e0b' : '#10b981',
              label: act.a === 'double_click' ? '双击' : (act.a === 'right_click' ? '右键' : ''),
              ttlMs: 650,
            }],
          }).catch(() => {})
        }
        return this.native.act({
          action: act.a,
          x: act.x,
          y: act.y,
          button: act.button || (act.a === 'right_click' ? 'right' : 'left'),
          expectedFrameGen: frameGen,
          ...staleGuard,
        })
      case 'select_option':
        if (this.config.showOverlayHud && this.native.overlayDraw) {
          this.native.overlayDraw({
            layer: 'hud',
            replace: false,
            sync: false,
            shapes: [{
              type: 'ripple',
              x: act.x,
              y: act.y,
              radius: 22,
              color: '#06b6d4',
              label: `选:${(act.m || '').slice(0, 12)}`,
              ttlMs: 700,
            }],
          }).catch(() => {})
        }
        return this.native.act({
          action: 'select_option',
          x: act.x,
          y: act.y,
          option: act.m,
          expectedFrameGen: frameGen,
          ...staleGuard,
        })
      case 'drag':
        if (this.config.showOverlayHud && this.native.overlayDraw) {
          this.native.overlayDraw({
            layer: 'hud',
            replace: false,
            sync: false,
            shapes: [{
              type: 'drag',
              x1: act.x1,
              y1: act.y1,
              x2: act.x2,
              y2: act.y2,
              color: '#38bdf8',
              label: '拖拽',
              ttlMs: 850,
            }],
          }).catch(() => {})
        }
        return this.native.act({
          action: 'drag',
          x1: act.x1,
          y1: act.y1,
          x2: act.x2,
          y2: act.y2,
          steps: act.steps || 8,
          expectedFrameGen: frameGen,
          ...staleGuard,
        })
      case 'switch_window':
        return this.native.act({
          action: 'switch_window',
          winId: act.winId,
          handle: act.handle || '',
          pid: act.pid || 0,
        })
      case 'scroll':
        return this.native.act({
          action: 'scroll',
          x: act.x,
          y: act.y,
          dy: act.dy,
          dx: act.dx,
          expectedFrameGen: frameGen,
        })
      case 'type':
        return this.native.act({
          action: 'type',
          text: act.t,
          enter: Boolean(act.enter),
          expectedFrameGen: frameGen,
        })
      case 'key': {
        const res = await this.native.act({
          action: 'key',
          combo: act.k,
          expectedFrameGen: frameGen,
        })
        // 通用防 Save-vs-Close 竞态：发送保存热键（ctrl+s / cmd+s）后自动留出落盘缓冲，避免同拍紧跟 alt+f4/ctrl+w 打断磁盘保存
        if (res?.ok && /^(ctrl|control|cmd|command|meta)\+s$/i.test(String(act.k || '').trim())) {
          await this.native.act({ action: 'wait', ms: 550, smart: false }).catch(() => {})
        }
        return res
      }
      case 'wait':
        return this.native.act({ action: 'wait', ms: act.ms })
      default:
        return { ok: false, error: `unsupported action ${act.a}` }
    }
  }

  async _awaitApproval(act, risk, cap, signal) {
    try { await this.native.disarmGuard() } catch { /* ignore */ }

    const approval = {
      id: `apr-${Date.now()}`,
      action: act,
      actionText: formatActionShort(act),
      category: risk.category,
      label: risk.label,
      reason: risk.reason,
      matchedTarget: risk.matchedTarget,
      foreground: cap?.foreground?.title || cap?.foreground?.process || '',
      ts: Date.now(),
    }
    this.state.status = 'awaiting_approval'
    this.state.pendingApproval = approval
    this._pushLog({ kind: 'approval_required', ...approval, action: approval.actionText })
    this._emitEvent('approval', approval)
    this._emitEvent('state', this.getSnapshot())

    const decision = await new Promise((resolve) => {
      this._approvalResolver = resolve
      if (signal?.aborted) {
        this._approvalResolver = null
        resolve('abort')
      }
    })

    if (!signal?.aborted && decision !== 'abort') {
      this.state.status = 'running'
      this._emitEvent('state', this.getSnapshot())
      try { await this.native.armGuard({ mouseThresholdPx: this.config.mousePreemptPx, graceMs: 500 }) } catch { /* ignore */ }
    }
    return decision
  }

  async _adaptiveSettle(prevHash, cfg, signal) {
    const baseWait = Math.max(20, Number(cfg.postActionSettleMs) || 55)
    await sleep(baseWait, signal)
    if (signal.aborted) return

    const deadline = performance.now() + Math.max(0, (Number(cfg.maxSettleWaitMs) || 200) - baseWait)
    while (!signal.aborted && performance.now() < deadline) {
      try {
        const h = await this.native.fastHash()
        if (h?.ok && h.hash && h.hash !== prevHash && (h.hammingDiff ?? 0) >= 2) {
          return
        }
      } catch {
        return
      }
      await sleep(35, signal)
    }
  }

  async drawOverlay(payload = {}) {
    if (!this.native?.overlayDraw) return { ok: false, error: 'native overlay unavailable' }
    return this.native.overlayDraw(payload)
  }

  async setAnnotateMode(payload = {}) {
    if (!this.native?.overlayAnnotate) return { ok: false, error: 'native overlay unavailable' }
    this._annotateInteractive = payload.active !== false
    return this.native.overlayAnnotate(payload)
  }

  async clearOverlay(layer = 'all') {
    if (layer === 'all' || layer === 'annotation') {
      this._userAnnotations = []
      this._annotateInteractive = false
      this._syncDesktopPet()
    }
    if (!this.native?.overlayClear) return { ok: true, layer }
    return this.native.overlayClear(layer)
  }

  async getOverlayStatus() {
    if (!this.native?.overlayStatus) {
      return { ok: true, hudCount: 0, annotationCount: this._userAnnotations.length, annotateInteractive: this._annotateInteractive, annotations: this._userAnnotations }
    }
    return this.native.overlayStatus()
  }

  async probeOverlay(payload = {}) {
    if (!this.native?.overlayProbe) return { ok: false, error: 'native overlay unavailable' }
    return this.native.overlayProbe(payload)
  }

  recallMemory(queryOrOpts = {}) {
    return this.memory.recall(queryOrOpts)
  }

  async clearMemory() {
    await this.memory.clear()
    return { ok: true }
  }

  getWatchStatus() {
    return { ...this._watchState }
  }

  startWatch(rule, opts = {}) {
    const cleanRule = String(rule || '').trim()
    if (!cleanRule) return { ok: false, error: '请输入盯屏规则' }
    this.stopWatch()
    const intervalMs = Math.max(50, Math.min(5000, Number(opts.intervalMs) || 1000))
    const autoAct = opts.autoAct !== false
    const minHamming = Math.max(2, Number(opts.minHamming) || 5)
    this._watchState = {
      active: true,
      rule: cleanRule,
      lastHash: '',
      checks: 0,
      triggers: 0,
      lastMessage: '',
      startedAt: Date.now(),
    }
    this._pushLog({ kind: 'watch_started', rule: cleanRule, intervalMs })
    let busy = false

    const tick = async () => {
      if (!this._watchState.active || busy) return
      if (this.state.status === 'running' || this.state.status === 'awaiting_approval') return
      busy = true
      try {
        this._watchState.checks++
        const h = await this.native.fastHash().catch(() => null)
        if (!h?.ok || !h.hash) return
        const prevHash = this._watchState.lastHash
        this._watchState.lastHash = h.hash
        if (!prevHash) return
        if (h.hash === prevHash || (typeof h.hammingDiff === 'number' && h.hammingDiff < minHamming)) {
          return // 画面未变：0 LLM Token 消耗
        }
        const cap = await this.native.capture({
          maxWidth: this.config.maxWidth,
          quality: this.config.jpegQuality,
          includeUia: this.config.includeUia,
          includeGrid: false,
          includeSom: this.config.includeSom !== false,
          includeZoom: false,
          uiaMaxNodes: this.config.uiaMaxNodes,
          uiaBudgetMs: this.config.uiaBudgetMs,
        }).catch(() => null)
        if (!cap?.ok || !this._watchState.active) return
        const uia = formatUiaContext(cap)
        const jpegBuffer = cap.jpegBase64 ? Buffer.from(cap.jpegBase64, 'base64') : null
        const judged = await evaluateWatchCondition({
          ctx: this.ctx,
          config: this.config,
          watchRule: cleanRule,
          uiaText: uia.text,
          jpegBuffer,
          jpegBase64: cap.jpegBase64,
          llmCallImpl: this.watchLlmImpl,
        })
        if (judged.triggered && this._watchState.active) {
          this._watchState.triggers++
          this._watchState.lastMessage = judged.message || cleanRule
          this.state.lastPetReply = judged.message || `盯屏命中：${cleanRule.slice(0, 40)}`
          this._pushLog({ kind: 'watch_triggered', rule: cleanRule, mode: judged.mode, message: judged.message, goal: judged.goal, ms: judged.ms })
          const triggerPayload = { rule: cleanRule, ...judged }
          this._emitEvent('watch_triggered', triggerPayload)
          this.emit('watch_triggered', triggerPayload)
          this.memory.record({
            kind: 'watch_triggered',
            ...sanitizeCaptureForMemory(cap),
            goal: cleanRule,
            summary: judged.message || judged.goal,
          })
          this._syncDesktopPet()
          if (opts.once !== false) {
            this.stopWatch()
          }
          if (autoAct && judged.mode === 'act' && judged.goal) {
            this.start(judged.goal).catch(() => {})
          }
        }
      } finally {
        busy = false
      }
    }

    // 立即记录首帧基线哈希，避免多等一个完整周期
    tick().catch(() => {})
    this._watchTimer = setInterval(() => { tick().catch(() => {}) }, intervalMs)
    if (typeof this._watchTimer.unref === 'function') this._watchTimer.unref()
    return { ok: true, watch: this.getWatchStatus() }
  }

  stopWatch() {
    if (this._watchTimer) {
      clearInterval(this._watchTimer)
      this._watchTimer = null
    }
    if (this._watchState?.active) {
      this._watchState.active = false
      this._pushLog({ kind: 'watch_stopped', rule: this._watchState.rule, checks: this._watchState.checks, triggers: this._watchState.triggers })
    }
    return { ok: true, watch: this.getWatchStatus() }
  }

  async dispose() {
    this.stopWatch()
    clearTimeout(this._petHoldTimer)
    this.hideDesktopPet()
    try { this.dexter?.close?.() } catch { /* ignore */ }
    try { await this.native.overlayClear?.('all') } catch { /* ignore */ }
    await this.stop('plugin_disposed')
    this.native.off('preempt', this._onPreempt)
    this.native.off?.('pet_action', this._onPetAction)
    this.native.off?.('overlay_annotated', this._onOverlayAnnotated)
    await this.native.dispose()
  }
}
