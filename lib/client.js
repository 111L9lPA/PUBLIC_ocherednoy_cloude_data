/**
 * client.js —— DSH 浏览器端「极简极速 Skydive 控制台 + 运行期高危审批/Экстренная остановка胶囊」
 *
 * 零构建依赖（直连 DSH ModuleLoader + React）：
 *   1. 在 DSH 设置导航挂载「⚡ Skydive 极速操控」完整控制面板
 *   2. 实时 SSE 订阅毫秒级延迟拆解（Снимок ms / TTFT ms / 执行 ms / 思考字符数）
 *   3. 仅在任务运行中或命中高危刹车时，在页面底部弹出轻量状态/审批条，平时 0 遮挡
 */

window.__ModuleLoader__.load({
  id: 'dsh-skydive',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const ReactDOM = (() => { try { return require('react-dom') } catch { return null } })()
    const { createElement: h, useCallback, useEffect, useRef, useState } = React

    const API = '/skydive'
    const NS = 'skydive'

    async function api(path, body) {
      try {
        const res = await fetch(API + path, body === undefined ? {} : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        return await res.json()
      } catch (err) {
        return { ok: false, error: String(err?.message ?? 'Ошибка запроса') }
      }
    }

    /* ============================================================
     * 20ms 帧级能量 VAD + 16kHz PCM16 WAV 编码 + 开口 Barge-in 控制器
     * ============================================================ */
    function encodePcm16Wav(int16Samples, sampleRate = 16000) {
      const dataLen = int16Samples.length * 2
      const buf = new ArrayBuffer(44 + dataLen)
      const view = new DataView(buf)
      const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)) }
      writeStr(0, 'RIFF')
      view.setUint32(4, 36 + dataLen, true)
      writeStr(8, 'WAVE')
      writeStr(12, 'fmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true)
      view.setUint16(22, 1, true)
      view.setUint32(24, sampleRate, true)
      view.setUint32(28, sampleRate * 2, true)
      view.setUint16(32, 2, true)
      view.setUint16(34, 16, true)
      writeStr(36, 'data')
      view.setUint32(40, dataLen, true)
      let pos = 44
      for (let i = 0; i < int16Samples.length; i++) {
        view.setInt16(pos, int16Samples[i], true)
        pos += 2
      }
      return new Uint8Array(buf)
    }

    function downsampleTo16k(float32, srcRate) {
      if (srcRate === 16000) {
        const out = new Int16Array(float32.length)
        for (let i = 0; i < float32.length; i++) {
          const s = Math.max(-1, Math.min(1, float32[i]))
          out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
        }
        return out
      }
      const ratio = srcRate / 16000
      const outLen = Math.max(1, Math.floor(float32.length / ratio))
      const out = new Int16Array(outLen)
      for (let i = 0; i < outLen; i++) {
        const start = Math.floor(i * ratio)
        const end = Math.min(float32.length, Math.floor((i + 1) * ratio) || start + 1)
        let sum = 0
        for (let j = start; j < end; j++) sum += float32[j]
        const avg = Math.max(-1, Math.min(1, sum / Math.max(1, end - start)))
        out[i] = avg < 0 ? avg * 0x8000 : avg * 0x7fff
      }
      return out
    }

    const voiceController = (() => {
      const TARGET_SR = 16000
      const FRAME_SAMPLES = 320 // 20ms @ 16kHz
      const PRE_ROLL_FRAMES = 14 // 280ms 前置防吞字
      const MIN_SPEECH_FRAMES = 7 // 140ms 开口触发录音 + 预СнимокПодготовить（Soft Barge-in：不盲目中断运行中任务）
      const HANGOVER_FRAMES = 30 // 600ms 短停顿即分句抢跑（说完半句顿一下就动手，后续子句无缝接力！）
      const MAX_UTTERANCE_FRAMES = 1500 // 最长 30s 完整口述指令

      const listeners = new Set()
      let state = {
        listening: false,
        speaking: false,
        transcribing: false,
        rms: 0,
        threshold: 0.028,
        lastText: '',
        lastReply: '',
        lastIntent: '',
        lastSttMs: 0,
        lastError: '',
      }

      let mediaStream = null
      let audioCtx = null
      let sourceNode = null
      let procNode = null
      let pendingSamples = []
      let preRoll = []
      let speechFrames = []
      let inSpeech = false
      let voicedCount = 0
      let silentCount = 0
      let lastWarmupTs = 0

      function emit() {
        const snap = { ...state }
        for (const fn of listeners) {
          try { fn(snap) } catch {}
        }
      }

      async function sendUtteranceWav(frames) {
        const totalLen = frames.reduce((s, f) => s + f.length, 0)
        const merged = new Int16Array(totalLen)
        let off = 0
        for (const f of frames) { merged.set(f, off); off += f.length }
        const wav = encodePcm16Wav(merged, TARGET_SR)

        state.transcribing = true
        state.lastError = ''
        emit()
        try {
          const res = await fetch(API + '/voice/utterance', {
            method: 'POST',
            headers: { 'content-type': 'audio/wav' },
            body: wav,
          })
          const data = await res.json()
          if (!data?.ok) {
            state.lastError = data?.error || 'Не удалось распознать речь'
          } else {
            state.lastText = data.text || ''
            state.lastReply = data.reply || ''
            state.lastIntent = data.intent || ''
            state.lastSttMs = data.stt?.sttMs || 0
          }
        } catch (err) {
          state.lastError = String(err?.message ?? 'Не удалось отправить аудио')
        } finally {
          state.transcribing = false
          emit()
        }
      }

      function process20msFrame(frame) {
        let sumSq = 0
        for (let i = 0; i < frame.length; i++) {
          const v = frame[i] / 32768
          sumSq += v * v
        }
        const rms = Math.sqrt(sumSq / frame.length)
        state.rms = +rms.toFixed(4)
        const voiced = rms >= state.threshold

        if (!inSpeech) {
          preRoll.push(frame)
          if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift()
          voicedCount = voiced ? voicedCount + 1 : 0
          if (voicedCount >= MIN_SPEECH_FRAMES) {
            inSpeech = true
            silentCount = 0
            speechFrames = preRoll.slice()
            preRoll = []
            state.speaking = true
            emit()
            // 开口 140ms 即后台预Снимок + 预传图（Speculative Warmup），停顿出字瞬间 0ms 进推理！
            const now = Date.now()
            if (now - lastWarmupTs >= 900) {
              lastWarmupTs = now
              fetch(API + '/voice/warmup', { method: 'POST' }).catch(() => {})
            }
            // Soft Barge-in：不再凭 140ms 原始音量盲目掐断正在运行的视觉流，
            // 等录音转写+语义确认是有效指令（stop/retarget/steer）再精准接管，彻底消除杂音/口头禅造成的卡顿
          }
          return
        }

        speechFrames.push(frame)
        silentCount = voiced ? 0 : silentCount + 1
        if (silentCount >= HANGOVER_FRAMES || speechFrames.length >= MAX_UTTERANCE_FRAMES) {
          const captured = speechFrames
          speechFrames = []
          inSpeech = false
          voicedCount = 0
          silentCount = 0
          state.speaking = false
          emit()
          sendUtteranceWav(captured)
        }
      }

      let lastMeterEmit = 0
      function onAudioProcess(ev) {
        if (!state.listening) return
        const input = ev.inputBuffer.getChannelData(0)
        const pcm16 = downsampleTo16k(input, audioCtx?.sampleRate || 48000)
        for (let i = 0; i < pcm16.length; i++) pendingSamples.push(pcm16[i])
        while (pendingSamples.length >= FRAME_SAMPLES) {
          const frame = new Int16Array(pendingSamples.splice(0, FRAME_SAMPLES))
          process20msFrame(frame)
        }
        const now = Date.now()
        if (now - lastMeterEmit >= 120) {
          lastMeterEmit = now
          emit()
        }
      }

      return {
        getState: () => ({ ...state }),
        flushNow() {
          if (!inSpeech || speechFrames.length === 0) return false
          const captured = speechFrames
          speechFrames = []
          inSpeech = false
          voicedCount = 0
          silentCount = 0
          state.speaking = false
          emit()
          sendUtteranceWav(captured)
          return true
        },
        setThreshold(th) {
          const n = Number(th)
          if (Number.isFinite(n) && n >= 0.005 && n <= 0.2) {
            state.threshold = n
            emit()
          }
        },
        subscribe(fn) {
          listeners.add(fn)
          fn({ ...state })
          return () => listeners.delete(fn)
        },
        async start(threshold) {
          if (state.listening) return { ok: true }
          if (threshold) this.setThreshold(threshold)
          if (!navigator?.mediaDevices?.getUserMedia) {
            state.lastError = 'Браузер не поддерживает микрофон'
            emit()
            return { ok: false, error: state.lastError }
          }
          try {
            mediaStream = await navigator.mediaDevices.getUserMedia({
              audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            })
            const AC = window.AudioContext || window.webkitAudioContext
            audioCtx = new AC()
            sourceNode = audioCtx.createMediaStreamSource(mediaStream)
            procNode = audioCtx.createScriptProcessor(1024, 1, 1)
            procNode.onaudioprocess = onAudioProcess
            sourceNode.connect(procNode)
            procNode.connect(audioCtx.destination)

            pendingSamples = []
            preRoll = []
            speechFrames = []
            inSpeech = false
            voicedCount = 0
            silentCount = 0
            state.listening = true
            state.speaking = false
            state.lastError = ''
            emit()
            return { ok: true }
          } catch (err) {
            state.lastError = `Не удалось включить микрофон: ${String(err?.message ?? err)}`
            emit()
            return { ok: false, error: state.lastError }
          }
        },
        stop() {
          state.listening = false
          state.speaking = false
          state.rms = 0
          inSpeech = false
          voicedCount = 0
          silentCount = 0
          pendingSamples = []
          preRoll = []
          speechFrames = []
          try { procNode?.disconnect() } catch {}
          try { sourceNode?.disconnect() } catch {}
          try { audioCtx?.close() } catch {}
          try { mediaStream?.getTracks?.().forEach((t) => t.stop()) } catch {}
          procNode = null
          sourceNode = null
          audioCtx = null
          mediaStream = null
          emit()
        },
      }
    })()

    const STATUS_META = {
      idle: { label: 'Ожидание', color: '#64748b', bg: '#f1f5f9' },
      running: { label: 'Выполняется', color: '#059669', bg: '#d1fae5' },
      awaiting_approval: { label: 'Требуется подтверждение', color: '#d97706', bg: '#fef3c7' },
      paused_takeover: { label: 'Пауза: управление передано вам', color: '#0284c7', bg: '#e0f2fe' },
      completed: { label: 'Выполнено', color: '#2563eb', bg: '#dbeafe' },
      preempted: { label: 'Остановлено пользователем', color: '#dc2626', bg: '#fee2e2' },
      stopped: { label: 'Остановлено', color: '#475569', bg: '#e2e8f0' },
      failed: { label: 'Ошибка или остановка', color: '#dc2626', bg: '#fee2e2' },
    }

    function escHtml(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
    }

    const PET_CSS = `
      .sd-pet-root{position:fixed;z-index:2147483000;display:flex;flex-direction:column;align-items:flex-end;gap:10px;font-family:system-ui,-apple-system,Segoe UI,sans-serif;user-select:none;-webkit-app-region:no-drag}
      .sd-pet-bubble{position:relative;width:320px;max-width:calc(100vw - 32px);background:rgba(15,23,42,.94);color:#f8fafc;border:1.5px solid rgba(56,189,248,.52);border-radius:18px;padding:12px 14px;box-shadow:0 16px 40px rgba(0,0,0,.46);backdrop-filter:blur(12px)}
      .sd-pet-bubble.warn{border-color:#f59e0b;box-shadow:0 16px 44px rgba(245,158,11,.28)}
      .sd-pet-bubble.speak{border-color:#ef4444;box-shadow:0 16px 44px rgba(239,68,68,.28)}
      .sd-pet-bubble.run{border-color:#10b981;box-shadow:0 16px 44px rgba(16,185,129,.22)}
      .sd-pet-bubble::after{content:'';position:absolute;right:28px;bottom:-7px;width:12px;height:12px;background:rgba(15,23,42,.94);border-right:1.5px solid inherit;border-bottom:1.5px solid inherit;transform:rotate(45deg)}
      .sd-pet-stage{position:relative;width:78px;height:78px;cursor:grab;display:flex;align-items:center;justify-content:center;transition:transform .16s cubic-bezier(.34,1.56,.64,1)}
      .sd-pet-stage:hover{transform:scale(1.06)}
      .sd-pet-stage:active{cursor:grabbing;transform:scale(.96)}
      .sd-pet-img{width:76px;height:76px;object-fit:contain;pointer-events:none;filter:drop-shadow(0 8px 18px rgba(15,23,42,.45));animation:sd-float 3.2s ease-in-out infinite}
      .sd-pet-img.inspect{animation:sd-inspect 1.4s ease-in-out infinite}
      .sd-pet-img.alert{animation:sd-bounce .9s ease-in-out infinite}
      .sd-pet-ring{position:absolute;inset:-4px;border-radius:50%;pointer-events:none;border:2px solid transparent;transition:all .15s ease}
      .sd-pet-ring.listen{border-color:rgba(56,189,248,.65);box-shadow:0 0 18px rgba(56,189,248,.35)}
      .sd-pet-ring.speak{border-color:#ef4444;box-shadow:0 0 24px rgba(239,68,68,.65);animation:sd-pulse .75s ease-out infinite}
      .sd-pet-ring.run{border-color:#10b981;box-shadow:0 0 20px rgba(16,185,129,.45)}
      .sd-pet-ring.warn{border-color:#f59e0b;box-shadow:0 0 24px rgba(245,158,11,.6);animation:sd-pulse 1s ease-out infinite}
      .sd-pet-badge{position:absolute;top:-2px;right:-4px;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:800;color:#fff;background:#0284c7;box-shadow:0 2px 8px rgba(0,0,0,.35);pointer-events:none}
      .sd-pet-btn{border:1px solid rgba(148,163,184,.3);background:rgba(30,41,59,.9);color:#e2e8f0;border-radius:999px;padding:4px 10px;font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:all .14s}
      .sd-pet-btn:hover{background:#334155}
      .sd-pet-btn.primary{background:#0284c7;border-color:#0284c7;color:#fff}
      .sd-pet-btn.green{background:#10b981;border-color:#10b981;color:#fff}
      .sd-pet-btn.red{background:#ef4444;border-color:#ef4444;color:#fff}
      .sd-pet-btn.amber{background:#f59e0b;border-color:#f59e0b;color:#0f172a}
      .sd-pet-iconbtn{border:none;background:transparent;color:#94a3b8;cursor:pointer;font-size:13px;padding:2px 5px;border-radius:6px;line-height:1}
      .sd-pet-iconbtn:hover{background:rgba(148,163,184,.18);color:#fff}
      @keyframes sd-pop{0%{opacity:0;transform:translateY(6px) scale(.96)}100%{opacity:1;transform:translateY(0) scale(1)}}
      @keyframes sd-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}}
      @keyframes sd-inspect{0%,100%{transform:translateY(0) rotate(-3deg)}50%{transform:translateY(-4px) rotate(4deg)}}
      @keyframes sd-bounce{0%,100%{transform:translateY(0) scale(1)}50%{transform:translateY(-5px) scale(1.04)}}
      @keyframes sd-pulse{0%{transform:scale(.96);opacity:1}100%{transform:scale(1.16);opacity:.25}}
    `

    function ensurePetStyles() {
      if (typeof document === 'undefined' || document.getElementById('sd-pet-style')) return
      const el = document.createElement('style')
      el.id = 'sd-pet-style'
      el.textContent = PET_CSS
      document.head?.appendChild?.(el)
    }

    const petUiBus = (() => {
      const handlers = { wake: null, openConsole: null, stateListeners: new Set() }
      let active = false
      return {
        isActive: () => active,
        setActive(val) {
          const next = Boolean(val)
          if (active === next) return
          active = next
          try { window.__DSH_SKYDIVE_PET_ACTIVE__ = next } catch {}
          try {
            if (typeof CustomEvent === 'function') {
              window.dispatchEvent?.(new CustomEvent('skydive:pet-active', { detail: { active: next } }))
            }
          } catch {}
          for (const fn of handlers.stateListeners) { try { fn(next) } catch {} }
        },
        subscribe(fn) {
          handlers.stateListeners.add(fn)
          return () => handlers.stateListeners.delete(fn)
        },
        bindWake(fn) { handlers.wake = fn },
        bindOpenConsole(fn) { handlers.openConsole = fn },
        wake(opts) { handlers.wake?.(opts) },
        openConsole() { handlers.openConsole?.() },
      }
    })()

    /* ============================================================
     * 鲸鱼娘语音桌宠 + 悬浮对话框（替代居中大弹窗，支持语音操控/插话/Подтверждение действия）
     * 与 dsh-soul-fish 共享 sf_float_xy 位置坐标并自动无重叠避让联动
     * ============================================================ */
    function mountPetCompanion() {
      if (typeof document === 'undefined') return () => {}
      ensurePetStyles()
      const host = document.createElement('div')
      host.id = 'dsh-skydive-pet-root'
      document.body.appendChild(host)

      let snap = null
      let voiceInfo = null
      let vState = voiceController.getState()
      let es = null
      let awake = false
      let useNativePet = true
      let bubbleCollapsed = false
      let showTypeInput = false
      let holdUntilTs = 0
      let holdTimer = null
      let lastDomKey = ''
      let lastSyncKey = ''
      let lastRmsSyncTs = 0
      let pos = { right: 20, bottom: 20 }

      const syncToNativePet = (force = false) => {
        if (!useNativePet) return
        const now = Date.now()
        const baseKey = JSON.stringify({
          awake,
          listening: vState.listening,
          speaking: vState.speaking,
          transcribing: vState.transcribing,
          lastText: vState.lastText,
          lastReply: vState.lastReply,
          lastSttMs: vState.lastSttMs,
          lastError: vState.lastError,
        })
        const rmsChanged = vState.listening && (now - lastRmsSyncTs >= 180)
        if (!force && baseKey === lastSyncKey && !rmsChanged) return
        lastSyncKey = baseKey
        if (vState.listening) lastRmsSyncTs = now
        api('/pet/sync', {
          awake,
          listening: vState.listening,
          speaking: vState.speaking,
          transcribing: vState.transcribing,
          rms: vState.rms,
          threshold: vState.threshold,
          lastText: vState.lastText,
          lastReply: vState.lastReply,
          lastSttMs: vState.lastSttMs,
          lastError: vState.lastError,
        }).then((r) => {
          if (r && r.ok && r.nativePet === false && useNativePet) {
            useNativePet = false
            render()
          }
        }).catch(() => {})
      }

      const refreshVoiceInfo = async () => {
        const res = await api('/status')
        if (res?.ok) {
          if (res.voice) voiceInfo = res.voice
          if (typeof res.nativePet === 'boolean') useNativePet = res.nativePet
          render()
        }
      }

      const applyPos = (el) => {
        if (!el) return
        const winW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
        const winH = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800
        const w = el.offsetWidth || 320
        const h = el.offsetHeight || 220
        if (pos && pos.left !== undefined && pos.top !== undefined) {
          el.style.left = `${Math.max(12, Math.min(Math.max(12, winW - w - 12), pos.left))}px`
          el.style.top = `${Math.max(12, Math.min(Math.max(12, winH - h - 12), pos.top))}px`
          el.style.right = 'auto'
          el.style.bottom = 'auto'
        } else {
          el.style.right = `${pos?.right ?? 20}px`
          el.style.bottom = `${pos?.bottom ?? 20}px`
          el.style.left = 'auto'
          el.style.top = 'auto'
        }
      }

      const choosePetSprite = (st) => {
        if (st === 'awaiting_approval' || st === 'paused_takeover') {
          return { src: `${API}/assets/pet-ask.png`, imgCls: 'alert', ringCls: st === 'awaiting_approval' ? 'warn' : 'listen' }
        }
        if (st === 'running' || vState.speaking) {
          return { src: `${API}/assets/pet-inspect.png`, imgCls: 'inspect', ringCls: vState.speaking ? 'speak' : 'run' }
        }
        if (st === 'failed' || st === 'preempted' || st === 'stopped') {
          return { src: `${API}/assets/pet-dizzy.png`, imgCls: '', ringCls: vState.listening ? 'listen' : '' }
        }
        return { src: `${API}/assets/pet-happy.png`, imgCls: '', ringCls: vState.listening ? 'listen' : '' }
      }

      function render() {
        const st = snap?.status || 'idle'
        const activeSnap = st === 'running' || st === 'awaiting_approval' || st === 'paused_takeover'
        const inHold = Date.now() < holdUntilTs
        const visible = awake || activeSnap || vState.listening || inHold

        petUiBus.setActive(visible)
        if (useNativePet) {
          // Windows 系统级桌面透明桌宠托管渲染：自由拖到桌面任意位置、硬件合成零闪烁、不裁切
          if (host.innerHTML) {
            host.innerHTML = ''
            lastDomKey = ''
          }
          syncToNativePet(false)
          return
        }

        if (!visible) {
          if (host.innerHTML) host.innerHTML = ''
          lastDomKey = ''
          return
        }

        const apr = snap?.pendingApproval
        const m = snap?.lastMetrics
        const sprite = choosePetSprite(st)
        const rmsPct = Math.min(100, Math.round((vState.rms / Math.max(0.01, vState.threshold * 3)) * 100))

        // 关键防闪烁：仅音量条变化时绝不重建 innerHTML，只局部更新进度条宽度！
        const domKey = JSON.stringify({
          st,
          step: snap?.step || 0,
          goal: snap?.goal || '',
          summary: snap?.summary || '',
          lastPetReply: snap?.lastPetReply || '',
          aprId: apr?.id || '',
          listening: vState.listening,
          speaking: vState.speaking,
          transcribing: vState.transcribing,
          lastText: vState.lastText,
          lastReply: vState.lastReply,
          lastError: vState.lastError,
          svReady: voiceInfo?.senseVoiceReady,
          svPhase: voiceInfo?.senseVoicePhase,
          bubbleCollapsed,
          showTypeInput,
        })
        if (domKey === lastDomKey && host.firstChild) {
          const bar = host.querySelector('#sd-pet-rms-bar')
          if (bar) {
            bar.style.width = `${rmsPct}%`
            bar.style.background = vState.speaking ? '#ef4444' : '#38bdf8'
          }
          return
        }
        lastDomKey = domKey
        const micLabel = vState.listening ? (vState.speaking ? '🔴 Слушаю' : (vState.transcribing ? '⏳ Распознавание' : '🎤 Микрофон включён')) : '🎤 Включить микрофон'
        const badgeText = apr ? 'Подтвердите' : (st === 'paused_takeover' ? 'Пауза' : (st === 'running' ? `S${snap.step}` : (vState.speaking ? 'Слушаю' : (vState.listening ? 'MIC' : '⚡'))))
        const badgeBg = apr ? '#d97706' : (vState.speaking ? '#dc2626' : (st === 'running' ? '#059669' : '#0284c7'))

        let bubbleHtml = ''
        const forceBubble = Boolean(apr || st === 'paused_takeover' || vState.speaking || vState.transcribing || showTypeInput)

        if (!bubbleCollapsed || forceBubble) {
          const svNotice = voiceInfo?.preferredProvider !== 'whisper-ru' && voiceInfo?.dshSpeechMounted && !voiceInfo?.senseVoiceReady
            ? `<div style="margin-top:6px;display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:#93c5fd;background:rgba(56,189,248,.12);padding:4px 8px;border-radius:8px;">
                <span>Локальный SenseVoiceSmall: ${escHtml(voiceInfo.senseVoicePhase)}</span>
                <button id="sd-pet-prep" class="sd-pet-btn primary" style="padding:2px 8px;font-size:10px;">⬇️ Подготовить</button>
              </div>`
            : ''

          if (apr) {
            // 1. Подтверждение действия悬浮对话框（支持语音“Подтвердить/Пропустить/取消”+ 一键点击）
            bubbleHtml = `
              <div class="sd-pet-bubble warn">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                  <span style="font-weight:800;color:#fbbf24;font-size:13px;">⚠️ Подтвердите действие · ${escHtml(apr.label)}</span>
                  <button id="sd-pet-cfg" class="sd-pet-iconbtn" title="Открыть панель управления">⚙️</button>
                </div>
                <div style="font-size:12px;color:#e2e8f0;line-height:1.45;margin-bottom:6px;">${escHtml(apr.reason)}</div>
                <div style="font-family:monospace;font-size:11px;background:#1e293b;padding:5px 8px;border-radius:8px;color:#38bdf8;margin-bottom:8px;word-break:break-all;">${escHtml(apr.actionText)}</div>
                <div style="font-size:11px;color:#fde68a;margin-bottom:8px;display:flex;align-items:center;justify-content:space-between;gap:6px;">
                  <span>${vState.listening ? '🎤 скажите ваше решение' : 'Включите микрофон для голосового ответа'}</span>
                  ${!vState.listening ? '<button id="sd-pet-mic" class="sd-pet-btn primary" style="padding:2px 8px;font-size:10px;">🎤 Голосовой ответ</button>' : ''}
                </div>
                <div style="display:flex;gap:6px;">
                  <button id="sd-pet-approve" class="sd-pet-btn green" style="flex:1;justify-content:center;">✓ Подтвердить</button>
                  <button id="sd-pet-skip" class="sd-pet-btn">Пропустить</button>
                  <button id="sd-pet-abort" class="sd-pet-btn red">Остановить</button>
                </div>
              </div>
            `
          } else if (st === 'paused_takeover') {
            // 2. 开口插话 / Пауза: управление передано вам对话框
            const title = snap.preemptReason === 'voice_barge_in' ? '🎤 Я остановился и слушаю вас' : '🖐️ Пауза. Жду ваших указаний'
            bubbleHtml = `
              <div class="sd-pet-bubble${vState.speaking ? ' speak' : ''}">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
                  <span style="font-weight:800;color:#38bdf8;font-size:13px;">${title}</span>
                  <div>
                    <button id="sd-pet-type-toggle" class="sd-pet-iconbtn" title="Ввести текст">⌨️</button>
                    <button id="sd-pet-cfg" class="sd-pet-iconbtn" title="Открыть панель управления">⚙️</button>
                  </div>
                </div>
                <div style="font-size:12px;color:#cbd5e1;line-height:1.45;margin-bottom:6px;">
                  ${vState.speaking ? '🔴 Слушаю вас...' : (vState.transcribing ? '⏳ Обрабатываю вашу команду...' : (snap.lastPetReply || vState.lastReply || 'Скажите, что сделать дальше, изменить или остановить'))}
                </div>
                ${vState.lastText ? `<div style="font-size:11px;color:#93c5fd;margin-bottom:6px;">Распознано: 「${escHtml(vState.lastText)}」(${vState.lastSttMs}ms)</div>` : ''}
                ${showTypeInput ? `<div style="display:flex;gap:6px;margin-bottom:8px;"><input id="sd-pet-input" placeholder="Введите уточнение или новую команду и нажмите Enter..." style="flex:1;min-width:0;padding:5px 8px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#fff;font-size:12px;outline:none;" /><button id="sd-pet-send" class="sd-pet-btn primary">Отправить</button></div>` : ''}
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <button id="sd-pet-mic" class="sd-pet-btn ${vState.listening ? 'primary' : ''}">${micLabel}</button>
                  ${vState.speaking ? '<button id="sd-pet-flush" class="sd-pet-btn amber">⚡ Закончил говорить</button>' : ''}
                  <button id="sd-pet-resume" class="sd-pet-btn green" style="flex:1;justify-content:center;">▶ Продолжить</button>
                  <button id="sd-pet-stop" class="sd-pet-btn red">Остановить</button>
                </div>
              </div>
            `
          } else if (st === 'running') {
            // 3. Выполняется气泡（举放大镜盯屏 + 随时开口打断）
            const perf = m ? `Снимок ${m.captureMs}ms · Первый ответ ${m.ttftMs}ms` : 'Подготовка снимка экрана...'
            bubbleHtml = `
              <div class="sd-pet-bubble ${vState.speaking ? 'speak' : 'run'}">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px;">
                  <span style="font-weight:800;color:#34d399;font-size:12.5px;">⚡ Step ${snap.step} · Выполняется</span>
                  <div style="display:flex;align-items:center;gap:2px;">
                    <button id="sd-pet-collapse" class="sd-pet-iconbtn" title="Свернуть окно">—</button>
                    <button id="sd-pet-cfg" class="sd-pet-iconbtn" title="Открыть панель управления">⚙️</button>
                  </div>
                </div>
                <div style="font-size:12px;color:#f1f5f9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:4px;">🎯 ${escHtml(snap.goal || '')}</div>
                ${(snap.lastPetReply || vState.lastReply) ? `<div style="font-size:11px;color:#7dd3fc;margin-bottom:4px;">🐳 ${escHtml(snap.lastPetReply || vState.lastReply)}</div>` : ''}
                <div style="font-size:11px;color:#94a3b8;margin-bottom:8px;">${perf} · ${vState.listening ? 'Можно в любой момент заговорить' : 'Движение мыши или Esc — остановка'}</div>
                <div style="display:flex;align-items:center;gap:6px;">
                  <button id="sd-pet-mic" class="sd-pet-btn ${vState.listening ? (vState.speaking ? 'red' : 'primary') : ''}">${micLabel}</button>
                  <button id="sd-pet-stop" class="sd-pet-btn red" style="margin-left:auto;">🛑 Экстренная остановка</button>
                </div>
              </div>
            `
          } else {
            // 4. 语音Ожидание / 刚完成汇报气泡
            const petLine = vState.lastReply || snap?.lastPetReply || ''
            const headText = vState.speaking
              ? '🔴 Слушаю вас...'
              : vState.transcribing
                ? '⏳ Распознаю и обрабатываю вашу команду...'
                : st === 'completed' && snap?.summary
                  ? `✓ Готово：${escHtml(snap.summary)}`
                  : (st === 'failed' || st === 'preempted' || st === 'stopped') && snap?.summary
                    ? `💫 ${escHtml(snap.summary)}`
                    : petLine
                      ? `🐳 ${escHtml(petLine)}`
                      : '🐳 Просто скажите, что нужно сделать'
            const subText = vState.lastError
              ? `⚠️ ${escHtml(vState.lastError)}`
              : vState.lastText
                ? `Распознано: 「${escHtml(vState.lastText)}」(${vState.lastSttMs}ms)`
                : 'Например: открой Блокнот и напиши заметку'

            bubbleHtml = `
              <div class="sd-pet-bubble${vState.speaking ? ' speak' : ''}">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:5px;">
                  <span style="font-weight:800;font-size:12.5px;color:#38bdf8;">⚡ Skydive голосовой помощник</span>
                  <div style="display:flex;align-items:center;gap:2px;">
                    <button id="sd-pet-type-toggle" class="sd-pet-iconbtn" title="Ввести текст">⌨️</button>
                    <button id="sd-pet-cfg" class="sd-pet-iconbtn" title="Скорость и настройки">⚙️</button>
                    <button id="sd-pet-dismiss" class="sd-pet-iconbtn" title="Свернуть">×</button>
                  </div>
                </div>
                <div style="font-size:12px;color:#f8fafc;line-height:1.45;margin-bottom:4px;">${headText}</div>
                <div style="font-size:11px;color:#94a3b8;line-height:1.4;margin-bottom:8px;">${subText}</div>
                ${vState.listening ? `
                  <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;">
                    <div style="flex:1;height:5px;border-radius:99px;background:#1e293b;overflow:hidden;">
                      <div id="sd-pet-rms-bar" style="width:${rmsPct}%;height:100%;background:${vState.speaking ? '#ef4444' : '#38bdf8'};transition:width 70ms linear;"></div>
                    </div>
                    <span style="font-size:10px;color:#94a3b8;font-variant-numeric:tabular-nums;">VAD</span>
                  </div>
                ` : ''}
                ${showTypeInput ? `
                  <div style="display:flex;gap:6px;margin-bottom:8px;">
                    <input id="sd-pet-input" placeholder="Введите команду и нажмите Enter..." style="flex:1;min-width:0;padding:6px 9px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#fff;font-size:12px;outline:none;" />
                    <button id="sd-pet-send" class="sd-pet-btn green">⚡</button>
                  </div>
                ` : ''}
                <div style="display:flex;align-items:center;gap:6px;">
                  <button id="sd-pet-mic" class="sd-pet-btn ${vState.listening ? (vState.speaking ? 'red' : 'primary') : 'green'}" style="flex:1;justify-content:center;">
                    ${vState.listening ? (vState.speaking ? '🔴 Слушаю вас...' : '🎤 Микрофон включён (нажмите, чтобы выключить)') : '🎤 Включить микрофон'}
                  </button>
                  ${vState.speaking ? '<button id="sd-pet-flush" class="sd-pet-btn amber">⚡ Закончил говорить</button>' : ''}
                </div>
                ${svNotice}
              </div>
            `
          }
        }

        host.innerHTML = `
          <div class="sd-pet-root" id="sd-pet-box">
            ${bubbleHtml}
            <div class="sd-pet-stage" id="sd-pet-avatar" title="Нажмите для включения микрофона · перетащите для перемещения · правая кнопка сворачивает окно">
              <span class="sd-pet-ring ${sprite.ringCls}"></span>
              <img class="sd-pet-img ${sprite.imgCls}" src="${sprite.src}" alt="Skydive голосовой помощник" draggable="false" />
              <span class="sd-pet-badge" style="background:${badgeBg};">${badgeText}</span>
            </div>
          </div>
        `

        const box = host.querySelector('#sd-pet-box')
        applyPos(box)

        // 绑定气泡内按钮
        host.querySelector('#sd-pet-mic')?.addEventListener('click', () => {
          if (voiceController.getState().listening) {
            voiceController.stop()
          } else {
            awake = true
            voiceController.start()
          }
        })
        host.querySelector('#sd-pet-flush')?.addEventListener('click', () => voiceController.flushNow())
        host.querySelector('#sd-pet-approve')?.addEventListener('click', () => api('/approve', { decision: 'approve' }))
        host.querySelector('#sd-pet-skip')?.addEventListener('click', () => api('/approve', { decision: 'skip' }))
        host.querySelector('#sd-pet-abort')?.addEventListener('click', () => api('/approve', { decision: 'abort' }))
        host.querySelector('#sd-pet-stop')?.addEventListener('click', () => api('/stop', { reason: 'pet_stop' }))
        host.querySelector('#sd-pet-resume')?.addEventListener('click', () => {
          const val = host.querySelector('#sd-pet-input')?.value || ''
          showTypeInput = false
          api('/resume', { steer: val })
        })
        host.querySelector('#sd-pet-collapse')?.addEventListener('click', () => { bubbleCollapsed = true; render() })
        host.querySelector('#sd-pet-type-toggle')?.addEventListener('click', () => {
          showTypeInput = !showTypeInput
          render()
          if (showTypeInput) setTimeout(() => host.querySelector('#sd-pet-input')?.focus?.(), 25)
        })
        host.querySelector('#sd-pet-cfg')?.addEventListener('click', () => petUiBus.openConsole())
        host.querySelector('#sd-pet-dismiss')?.addEventListener('click', () => {
          awake = false
          showTypeInput = false
          holdUntilTs = 0
          if (voiceController.getState().listening) voiceController.stop()
          render()
        })
        host.querySelector('#sd-pet-prep')?.addEventListener('click', async () => {
          await api('/voice/prepare', {})
          refreshVoiceInfo()
        })

        const sendTyped = async () => {
          const val = String(host.querySelector('#sd-pet-input')?.value || '').trim()
          if (!val) return
          showTypeInput = false
          if (st === 'paused_takeover') {
            await api('/resume', { steer: val })
          } else {
            await api('/voice/text-steer', { text: val, provider: 'pet-text' })
          }
          render()
        }
        host.querySelector('#sd-pet-send')?.addEventListener('click', sendTyped)
        host.querySelector('#sd-pet-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendTyped() })

        // 桌宠拖拽 + 单击开/Выключить микрофон + 右键折叠气泡
        const avatar = host.querySelector('#sd-pet-avatar')
        if (avatar && box) {
          avatar.onmousedown = (e) => {
            if (e.button !== 0) return
            const startX = e.clientX
            const startY = e.clientY
            const rect = box.getBoundingClientRect()
            let moved = false
            const onMove = (ev) => {
              const dx = ev.clientX - startX
              const dy = ev.clientY - startY
              if (Math.hypot(dx, dy) > 5) moved = true
              if (moved) {
                pos = { left: rect.left + dx, top: rect.top + dy }
                applyPos(box)
              }
            }
            const onUp = () => {
              window.removeEventListener('mousemove', onMove)
              window.removeEventListener('mouseup', onUp)
              if (moved) {
                try { localStorage.setItem('sf_float_xy', JSON.stringify(pos)) } catch {}
              } else if (bubbleCollapsed) {
                bubbleCollapsed = false
                render()
              } else if (voiceController.getState().listening) {
                voiceController.stop()
              } else {
                awake = true
                voiceController.start()
              }
            }
            window.addEventListener('mousemove', onMove)
            window.addEventListener('mouseup', onUp)
          }
          avatar.oncontextmenu = (e) => {
            e.preventDefault()
            bubbleCollapsed = !bubbleCollapsed
            render()
          }
        }
      }

      const wakeFn = ({ toggle = true, autoListen = true } = {}) => {
        if (toggle && awake && !snap?.pendingApproval && snap?.status !== 'running' && snap?.status !== 'paused_takeover') {
          awake = false
          showTypeInput = false
          holdUntilTs = 0
          if (voiceController.getState().listening) voiceController.stop()
          if (useNativePet) api('/pet/hide', {}).catch(() => {})
          render()
          return
        }
        awake = true
        bubbleCollapsed = false
        refreshVoiceInfo()
        if (autoListen && !voiceController.getState().listening) {
          voiceController.start()
        }
        render()
        syncToNativePet(true)
      }
      petUiBus.bindWake(wakeFn)
      try { window.__DSH_SKYDIVE_WAKE_PET__ = wakeFn } catch {}

      const offVoice = voiceController.subscribe((vs) => {
        vState = vs
        if (vs.listening) awake = true
        render()
      })

      try {
        es = new EventSource(API + '/events')
        const onSnap = (e) => {
          try {
            const next = JSON.parse(e.data).data
            const prevStatus = snap?.status
            snap = next
            if (next?.status === 'running' || next?.status === 'awaiting_approval' || next?.status === 'paused_takeover') {
              bubbleCollapsed = false
            } else if (prevStatus === 'running' && (next?.status === 'completed' || next?.status === 'failed' || next?.status === 'stopped' || next?.status === 'preempted')) {
              holdUntilTs = Date.now() + 6500
              clearTimeout(holdTimer)
              holdTimer = setTimeout(() => render(), 6600)
            }
            render()
          } catch {}
        }
        es.addEventListener('snapshot', onSnap)
        es.addEventListener('state', onSnap)
        es.addEventListener('pet_command', (e) => {
          try {
            const cmd = JSON.parse(e.data)?.data?.action
            if (cmd === 'toggle_mic') {
              if (voiceController.getState().listening) {
                voiceController.stop()
              } else {
                awake = true
                voiceController.start()
              }
            } else if (cmd === 'flush_voice') {
              voiceController.flushNow()
            } else if (cmd === 'open_console') {
              petUiBus.openConsole()
            } else if (cmd === 'dismiss') {
              awake = false
              holdUntilTs = 0
              if (voiceController.getState().listening) voiceController.stop()
              render()
            }
          } catch {}
        })
      } catch { /* ignore */ }

      refreshVoiceInfo()
      // 通知 dsh-soul-fish 刷新悬停操作条，立刻显示「🎤语音操控」入口
      try {
        if (typeof CustomEvent === 'function') {
          window.dispatchEvent?.(new CustomEvent('skydive:pet-active', { detail: { active: false } }))
        }
      } catch {}

      return () => {
        clearTimeout(holdTimer)
        petUiBus.setActive(false)
        try { delete window.__DSH_SKYDIVE_WAKE_PET__ } catch {}
        try { offVoice?.() } catch {}
        try { es?.close() } catch {}
        if (host.parentNode) host.parentNode.removeChild(host)
      }
    }

    /* ============================================================
     * DSH 内置极简极速控制面板（settings.section）
     * ============================================================ */
    function SkydiveConsoleSection(props = {}) {
      const onStarted = props?.onStarted
      const [snap, setSnap] = useState(null)
      const [dshRoute, setDshRoute] = useState(null)
      const [voiceInfo, setVoiceInfo] = useState(null)
      const [vState, setVState] = useState(() => voiceController.getState())
      const [goal, setGoal] = useState('')
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const [bench, setBench] = useState(null)
      const [preview, setPreview] = useState(null)
      const [showAdv, setShowAdv] = useState(false)
      const inputRef = useRef(null)

      const loadStatus = useCallback(async () => {
        const r = await api('/status')
        if (r?.ok) {
          setSnap(r.snapshot)
          setDshRoute(r.dshRoute)
          if (r.voice) setVoiceInfo(r.voice)
          if (r.snapshot?.config?.voiceVadThreshold) {
            voiceController.setThreshold(r.snapshot.config.voiceVadThreshold)
          }
        }
      }, [])

      useEffect(() => {
        return voiceController.subscribe((vs) => setVState(vs))
      }, [])

      useEffect(() => {
        loadStatus()
        let es = null
        try {
          es = new EventSource(API + '/events')
          const onUpdate = (e) => {
            try {
              const ev = JSON.parse(e.data)
              if (ev.data) setSnap(ev.data)
            } catch {}
          }
          es.addEventListener('snapshot', onUpdate)
          es.addEventListener('state', onUpdate)
          es.addEventListener('log', () => loadStatus())
          es.addEventListener('metrics', () => loadStatus())
          es.addEventListener('voice', () => loadStatus())
        } catch {}
        return () => { try { es?.close() } catch {} }
      }, [loadStatus])

      const onToggleVoice = async () => {
        if (vState.listening) {
          voiceController.stop()
          return
        }
        const r = await voiceController.start(snap?.config?.voiceVadThreshold || 0.022)
        if (!r.ok) setMsg(r.error || 'Не удалось включить микрофон')
      }

      const onPrepareSenseVoice = async () => {
        setBusy(true)
        setMsg('Подготовка SenseVoiceSmall и Silero VAD...')
        const r = await api('/voice/prepare', {})
        setBusy(false)
        if (r?.ok) {
          setMsg('SenseVoiceSmall готовится в фоне. Через несколько секунд обновите состояние.')
          setTimeout(loadStatus, 2000)
        } else {
          setMsg(r?.error || 'Не удалось подготовить')
        }
      }

      const onRun = async () => {
        const g = goal.trim()
        if (!g) return
        setBusy(true)
        setMsg('')
        const r = await api('/run', { goal: g })
        setBusy(false)
        if (!r?.ok) setMsg(r?.error || 'Не удалось запустить')
        else {
          if (r.snapshot) setSnap(r.snapshot)
          if (typeof onStarted === 'function') setTimeout(() => onStarted(), 80)
        }
      }

      const onStop = async () => {
        const r = await api('/stop', { reason: 'panel_stop' })
        if (r?.snapshot) setSnap(r.snapshot)
      }

      const onResume = async (steer = '') => {
        const r = await api('/resume', { steer })
        if (r?.ok) {
          if (r.snapshot) setSnap(r.snapshot)
          if (typeof onStarted === 'function') setTimeout(() => onStarted(), 80)
        }
      }

      const onApprove = async (decision) => {
        const r = await api('/approve', { decision })
        if (r?.snapshot) setSnap(r.snapshot)
      }

      const onToggleConfig = async (patch) => {
        const r = await api('/config', patch)
        if (r?.ok) loadStatus()
      }

      const onBench = async () => {
        setBusy(true)
        setMsg('Измерение скорости снимка экрана...')
        const r = await api('/bench', { frames: 5 })
        setBusy(false)
        if (r?.ok) {
          setBench(r)
          setMsg(`Среднее время снимка: ${r.steadyAvgMs} ms`)
        } else {
          setMsg(r?.error || 'Не удалось измерить скорость')
        }
      }

      const onObserve = async () => {
        setBusy(true)
        const r = await api('/observe', {})
        setBusy(false)
        if (r?.ok) setPreview(r)
        else setMsg(r?.error || 'Не удалось сделать снимок')
      }

      const cfg = snap?.config || {}
      const st = STATUS_META[snap?.status || 'idle'] || STATUS_META.idle
      const m = snap?.lastMetrics
      const isRunning = snap?.status === 'running' || snap?.status === 'awaiting_approval'
      const apr = snap?.pendingApproval
      const routeText = snap?.route
        ? `${snap.route.provider} / ${snap.route.model} (thinking=disabled)`
        : dshRoute
          ? `${dshRoute.provider} / ${dshRoute.model} (thinking=disabled)`
          : 'Проверка подключения модели DSH...'

      const cardStyle = {
        background: 'var(--bg-secondary, #0f172a0d)',
        border: '1px solid var(--border-color, #e2e8f0)',
        borderRadius: 12,
        padding: 16,
        marginBottom: 14,
      }

      return h('div', { style: { maxWidth: 860, padding: '8px 4px', fontFamily: 'system-ui,-apple-system,sans-serif' } },
        // 顶栏
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 } },
          h('div', null,
            h('div', { style: { fontSize: 18, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 8 } },
              '⚡ dsh-skydive',
              h('span', {
                style: {
                  fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 999,
                  background: st.bg, color: st.color,
                },
              }, st.label),
            ),
            h('div', { style: { fontSize: 12, opacity: 0.72, marginTop: 3 } },
              `Управление компьютером · Модель: ${routeText} · Экстренная остановка：Esc / Ctrl+Shift+Space / движение мыши`
            ),
          ),
          h('div', { style: { display: 'flex', gap: 8 } },
            h('button', {
              onClick: onBench,
              disabled: busy || isRunning,
              style: { padding: '6px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 12 },
            }, '⏱ Проверить скорость снимка экрана'),
            h('button', {
              onClick: onObserve,
              disabled: busy || isRunning,
              style: { padding: '6px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 12 },
            }, '📸 Снимок экрана'),
          ),
        ),

        // 高危审批横幅
        apr ? h('div', {
          style: {
            background: '#fffbeb', border: '2px solid #f59e0b', borderRadius: 12,
            padding: 14, marginBottom: 14, color: '#78350f',
          },
        },
          h('div', { style: { fontWeight: 800, fontSize: 14, marginBottom: 6 } }, `⚠️ Требуется подтверждение: ${apr.label}`),
          h('div', { style: { fontSize: 13, marginBottom: 6 } }, apr.reason),
          h('div', { style: { fontFamily: 'monospace', fontSize: 12, background: '#fef3c7', padding: '6px 10px', borderRadius: 8, marginBottom: 10 } }, apr.actionText),
          h('div', { style: { display: 'flex', gap: 8 } },
            h('button', {
              onClick: () => onApprove('approve'),
              style: { padding: '7px 14px', borderRadius: 8, border: 'none', background: '#10b981', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 12 },
            }, '✓ Подтвердить'),
            h('button', {
              onClick: () => onApprove('skip'),
              style: { padding: '7px 14px', borderRadius: 8, border: '1px solid #d97706', background: '#fff', color: '#b45309', fontWeight: 600, cursor: 'pointer', fontSize: 12 },
            }, 'Пропустить шаг'),
            h('button', {
              onClick: () => onApprove('abort'),
              style: { padding: '7px 14px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 12 },
            }, 'Остановить задачу'),
          ),
        ) : null,

        // Пауза: управление передано вам恢复条
        snap?.status === 'paused_takeover' ? h('div', {
          style: {
            background: '#0c4a6e33', border: '2px solid #38bdf8', borderRadius: 12,
            padding: 14, marginBottom: 14,
          },
        },
          h('div', { style: { fontWeight: 800, fontSize: 14, marginBottom: 6, color: '#38bdf8' } }, '🖐️ Пауза: управление передано вам'),
          h('div', { style: { fontSize: 12, opacity: 0.85, marginBottom: 10 } }, `Задача: ${snap.goal}${snap.notes ? ` · Заметки: ${snap.notes}` : ''}`),
          h('div', { style: { display: 'flex', gap: 8 } },
            h('button', {
              onClick: () => onResume(''),
              style: { padding: '7px 14px', borderRadius: 8, border: 'none', background: '#0284c7', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 12 },
            }, '▶ Продолжить с текущего экрана'),
            h('button', {
              onClick: onStop,
              style: { padding: '7px 14px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 12 },
            }, 'Остановить задачу'),
          ),
        ) : null,

        // 语音全双工插话栏（20ms 本地 VAD + SenseVoiceSmall）
        h('div', {
          style: {
            ...cardStyle,
            borderColor: vState.speaking ? '#ef4444' : (vState.listening ? '#0284c7' : 'var(--dsw-alias-border-l2, #3f3f46)'),
            padding: '12px 14px',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
              h('button', {
                onClick: onToggleVoice,
                style: {
                  padding: '7px 14px', borderRadius: 999, border: 'none', cursor: 'pointer', fontWeight: 700, fontSize: 12,
                  background: vState.listening ? (vState.speaking ? '#ef4444' : '#0284c7') : '#10b981',
                  color: '#fff',
                },
              }, vState.listening ? (vState.speaking ? '🔴 Слушаю вас...' : '🎤 Микрофон включён (нажмите, чтобы выключить)') : '🎤 Включить голосовое управление'),
              h('span', { style: { fontSize: 12, opacity: 0.8 } },
                voiceInfo?.preferredProvider === 'whisper-ru'
                  ? 'Whisper: русский язык (локально)'
                  : voiceInfo?.dshSpeechMounted
                  ? `SenseVoiceSmall: ${voiceInfo.senseVoicePhase}${voiceInfo.senseVoiceReady ? ' ✓' : ''}`
                  : (cfg.voiceAsrUrl ? 'Свой сервис распознавания речи' : 'Локальное распознавание речи не включено')
              ),
              voiceInfo?.preferredProvider !== 'whisper-ru' && voiceInfo?.dshSpeechMounted && !voiceInfo?.senseVoiceReady
                ? h('button', {
                    onClick: onPrepareSenseVoice,
                    disabled: busy,
                    style: { padding: '4px 10px', borderRadius: 6, border: '1px solid #38bdf8', background: 'transparent', color: '#38bdf8', cursor: 'pointer', fontSize: 11, fontWeight: 600 },
                  }, '⬇️ Скачать и подготовить SenseVoiceSmall')
                : null,
            ),
            vState.listening ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, opacity: 0.78 } },
              'Громкость:',
              h('div', { style: { width: 64, height: 7, background: '#334155', borderRadius: 99, overflow: 'hidden' } },
                h('div', {
                  style: {
                    width: `${Math.min(100, Math.round((vState.rms / Math.max(0.01, vState.threshold * 3)) * 100))}%`,
                    height: '100%',
                    background: vState.speaking ? '#ef4444' : '#38bdf8',
                    transition: 'width 80ms linear',
                  },
                }),
              ),
            ) : null,
          ),
          h('div', { style: { fontSize: 11, opacity: 0.7, marginTop: 6 } },
            vState.lastError
              ? `⚠️ ${vState.lastError}`
              : vState.lastText
                ? `Последнее распознавание: 「${vState.lastText}」 → действие=${vState.lastIntent || '?'} (${vState.lastSttMs}ms)`
                : 'Можно голосом уточнить задачу, остановить работу или подтвердить действие.'
          ),
        ),

        // 指令发射区
        h('div', { style: cardStyle },
          h('div', { style: { display: 'flex', gap: 8 } },
            h('input', {
              ref: inputRef,
              value: goal,
              onChange: (e) => setGoal(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter' && !isRunning) onRun() },
              placeholder: 'Введите задачу, например: открой Блокнот и напиши текст',
              disabled: isRunning,
              style: {
                flex: 1, padding: '10px 12px', borderRadius: 8,
                border: '1px solid var(--dsw-alias-border-l2, #3f3f46)',
                background: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.05))',
                color: 'var(--dsw-alias-label-primary, inherit)',
                fontSize: 13, outline: 'none',
              },
            }),
            isRunning
              ? h('button', {
                  onClick: onStop,
                  style: { padding: '10px 18px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 13 },
                }, '🛑 Экстренная остановка')
              : h('button', {
                  onClick: onRun,
                  disabled: busy || !goal.trim(),
                  style: { padding: '10px 18px', borderRadius: 8, border: 'none', background: '#10b981', color: '#fff', fontWeight: 700, cursor: 'pointer', fontSize: 13 },
                }, '⚡ Запустить'),
          ),

          // 核心速度开关行
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 12, fontSize: 12, alignItems: 'center' } },
            h('span', {
              style: {
                display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 700,
                padding: '2px 8px', borderRadius: 6, background: '#dcfce7', color: '#166534',
              },
            }, '🚫 Режим размышлений выключен'),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: cfg.safetyBrake !== false,
                onChange: (e) => onToggleConfig({ safetyBrake: e.target.checked }),
              }),
              'Подтверждать опасные действия',
            ),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: cfg.includeUia !== false,
                onChange: (e) => onToggleConfig({ includeUia: e.target.checked }),
              }),
              'Использовать элементы интерфейса Windows (UIA)',
            ),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 5 } },
              'Ширина снимка:',
              h('select', {
                value: cfg.maxWidth || 1280,
                onChange: (e) => onToggleConfig({ maxWidth: Number(e.target.value) }),
                style: {
                  padding: '2px 6px', borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l2, #3f3f46)',
                  background: 'var(--dsw-alias-bg-layer-2, #27272a)',
                  color: 'var(--dsw-alias-label-primary, inherit)',
                  fontSize: 12,
                },
              },
                h('option', { value: 768 }, '768px (экономия токенов)'),
                h('option', { value: 1024 }, '1024px (сбалансировано)'),
                h('option', { value: 1280 }, '1280px (рекомендуется)'),
                h('option', { value: 1920 }, '1920px (высокое качество · OSWorld-G 83%+)'),
              ),
            ),
            h('button', {
              onClick: () => setShowAdv(!showAdv),
              style: { marginLeft: 'auto', background: 'none', border: 'none', color: '#3b82f6', cursor: 'pointer', fontSize: 12 },
            }, showAdv ? 'Скрыть дополнительные настройки ▲' : 'Дополнительные настройки ▼'),
          ),

          showAdv ? h('div', { style: { marginTop: 12, paddingTop: 10, borderTop: '1px dashed #cbd5e1', display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10, fontSize: 12 } },
            h('label', null, 'Максимум действий за один шаг',
              h('input', {
                type: 'number', min: 1, max: 8, value: cfg.maxActionsPerStep || 4,
                onChange: (e) => onToggleConfig({ maxActionsPerStep: Number(e.target.value) }),
                style: { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', marginTop: 3 },
              }),
            ),
            h('label', null, 'Остановка после шагов без прогресса',
              h('input', {
                type: 'number', min: 2, max: 30, value: cfg.maxStuckSteps || 6,
                onChange: (e) => onToggleConfig({ maxStuckSteps: Number(e.target.value) }),
                style: { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', marginTop: 3 },
              }),
            ),
            h('label', null, 'Порог движения мыши для паузы (пикс.)',
              h('input', {
                type: 'number', min: 40, max: 400, value: cfg.mousePreemptPx || 150,
                onChange: (e) => onToggleConfig({ mousePreemptPx: Number(e.target.value) }),
                style: { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', marginTop: 3 },
              }),
            ),
            h('label', null, 'Чувствительность микрофона',
              h('input', {
                type: 'number', step: '0.003', min: 0.005, max: 0.15, value: cfg.voiceVadThreshold || 0.022,
                onChange: (e) => {
                  const v = Number(e.target.value)
                  voiceController.setThreshold(v)
                  onToggleConfig({ voiceVadThreshold: v })
                },
                style: { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', marginTop: 3 },
              }),
            ),
            h('label', { style: { gridColumn: 'span 2' } }, 'Адрес своего сервиса распознавания речи (пусто — встроенный SenseVoiceSmall)',
              h('input', {
                type: 'text', placeholder: 'Например: http://127.0.0.1:8000/v1/audio/transcriptions',
                value: cfg.voiceAsrUrl || '',
                onChange: (e) => onToggleConfig({ voiceAsrUrl: e.target.value }),
                style: { width: '100%', padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit', marginTop: 3 },
              }),
            ),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', alignSelf: 'end', paddingBottom: 6 } },
              h('input', {
                type: 'checkbox',
                checked: Boolean(cfg.dexterEnabled),
                onChange: (e) => onToggleConfig({ dexterEnabled: e.target.checked }),
              }),
              '🧠 Dexter-1 0.8B управление мышью (134ms)',
            ),
            h('label', { style: { gridColumn: 'span 2' } }, 'Dexter-1 WebSocket адрес (vla_protocol v106)',
              h('div', { style: { display: 'flex', gap: 6, marginTop: 3 } },
                h('input', {
                  type: 'text', placeholder: 'ws://127.0.0.1:8765/ws',
                  value: cfg.dexterWsUrl || 'ws://127.0.0.1:8765/ws',
                  onChange: (e) => onToggleConfig({ dexterWsUrl: e.target.value }),
                  style: { flex: 1, padding: '5px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2, #3f3f46)', background: 'transparent', color: 'inherit' },
                }),
                h('button', {
                  onClick: async () => {
                    setMsg('Проверка подключения Dexter-1...')
                    const r = await api('/dexter/status')
                    setMsg(r?.ok ? `✅ Dexter-1 готов (${r.model}, ${r.controlHz}Hz, ${r.connectMs}ms)` : `⚠️ Dexter-1 не подключён: ${r?.error || 'сначала запустите dexter-server'}`)
                  },
                  style: { padding: '5px 10px', borderRadius: 6, border: '1px solid #38bdf8', background: 'transparent', color: '#38bdf8', cursor: 'pointer', fontSize: 11, fontWeight: 600 },
                }, 'Проверить соединение'),
              ),
            ),
          ) : null,

          msg ? h('div', { style: { marginTop: 8, fontSize: 12, color: '#0284c7' } }, msg) : null,
        ),

        // 实时毫秒级延迟遥测仪表盘
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 10, marginBottom: 14 } },
          [
            ['Снимок экрана + UIA', m ? `${m.captureMs} ms` : (bench ? `${bench.steadyAvgMs} ms` : '--')],
            ['Первый ответ', m ? `${m.ttftMs} ms` : '--'],
            ['Время модели', m ? `${m.llmMs} ms` : '--'],
            ['Время действий', m ? `${m.execMs} ms` : '--'],
            ['Режим размышлений', m ? `${m.reasoningChars} символов` : 'OFF (0)'],
          ].map(([k, v]) => h('div', {
            key: k,
            style: {
              border: '1px solid var(--border-color, #e2e8f0)', borderRadius: 10, padding: '10px 12px',
              background: 'var(--bg-secondary, #0f172a08)',
            },
          },
            h('div', { style: { fontSize: 11, opacity: 0.65 } }, k),
            h('div', { style: { fontSize: 16, fontWeight: 800, marginTop: 2, fontVariantNumeric: 'tabular-nums' } }, v),
          )),
        ),

        // 执行结果与实时轨迹
        snap?.summary ? h('div', { style: { ...cardStyle, padding: '10px 14px', fontSize: 13 } },
          h('strong', null, 'Последний результат: '),
          `${snap.summary}（${snap.step} шагов / ${snap.totalActions} действий / ${snap.elapsedMs}ms）`,
        ) : null,

        // 抓帧预览
        preview ? h('div', { style: cardStyle },
          h('div', { style: { fontSize: 12, fontWeight: 700, marginBottom: 8 } },
            `📸 Снимок экрана：${preview.foreground?.process || '?'} 「${preview.foreground?.title || ''}」 · ${preview.width}x${preview.height} (${(preview.bytes / 1024).toFixed(1)}KB) · Снимок ${preview.timingMs?.captureEncode}ms / UIA ${preview.timingMs?.uia}ms (${preview.elements?.length || 0} элементов)`
          ),
          h('img', {
            src: preview.previewDataUrl,
            style: { width: '100%', maxHeight: 280, objectFit: 'contain', borderRadius: 8, border: '1px solid #cbd5e1' },
          }),
        ) : null,

        // 动作时间线日志
        h('div', { style: cardStyle },
          h('div', { style: { fontSize: 12, fontWeight: 700, marginBottom: 8 } }, 'Журнал действий (последние 20)'),
          h('div', { style: { maxHeight: 220, overflowY: 'auto', fontFamily: 'monospace', fontSize: 11, lineHeight: 1.6 } },
            (snap?.history || []).length === 0
              ? h('div', { style: { opacity: 0.55 } }, 'Пока нет записей. Введите задачу или проверьте скорость снимка экрана.')
              : (snap.history.slice(-20).reverse()).map((item, idx) =>
                  h('div', { key: `${item.ts}-${idx}`, style: { borderBottom: '1px solid #e2e8f022', padding: '2px 0' } },
                    `[${new Date(item.ts).toTimeString().slice(0, 8)}] [${item.kind}] ` +
                    (item.kind === 'approval_required'
                      ? `${item.label || 'Подтверждение действия'}: ${item.actionText || ''} (${item.reason || ''})`
                      : typeof item.action === 'string' && item.action
                        ? `${item.action} (${item.ms ?? 0}ms)`
                        : item.kind === 'step_done' ? `Step ${item.step}: cap=${item.captureMs}ms ttft=${item.ttftMs}ms exec=${item.execMs}ms total=${item.stepTotalMs}ms [${(item.actions || []).join(', ')}]`
                        : item.reason || item.error || item.goal || JSON.stringify(item))
                  )
                ),
          ),
        ),
      )
    }

    /* ============================================================
     * 左下角 Remote 旁边的一键直达按钮（sidebar.footer.action）+ 居中模态面板
     * ============================================================ */
    function SkydiveBoltIcon(props) {
      return h('svg', {
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: { width: props?.wide ? 16 : 18, height: props?.wide ? 16 : 18, flex: '0 0 auto' },
      }, h('polygon', { points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' }))
    }

    function SkydiveSidebarAction(props) {
      const wide = Boolean(props?.wide)
      const [open, setOpen] = useState(false)
      const [running, setRunning] = useState(false)
      const [petActive, setPetActive] = useState(() => petUiBus.isActive())

      useEffect(() => {
        petUiBus.bindOpenConsole(() => setOpen(true))
        const offPet = petUiBus.subscribe((a) => setPetActive(a))
        let es = null
        try {
          es = new EventSource(API + '/events')
          const onEv = (e) => {
            try {
              const s = JSON.parse(e.data)?.data
              if (s) setRunning(s.status === 'running' || s.status === 'awaiting_approval')
            } catch {}
          }
          es.addEventListener('snapshot', onEv)
          es.addEventListener('state', onEv)
        } catch {}
        return () => {
          try { offPet?.() } catch {}
          try { es?.close() } catch {}
        }
      }, [])

      useEffect(() => {
        if (!open) return
        const onKey = (e) => {
          if (e.key === 'Escape') setOpen(false)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      const modal = open ? h('div', {
        onClick: (e) => { if (e.target === e.currentTarget) setOpen(false) },
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 2147482000,
          background: 'rgba(0, 0, 0, 0.52)',
          backdropFilter: 'blur(3px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 20,
          WebkitAppRegion: 'no-drag',
        },
      },
        h('div', {
          style: {
            width: 'min(880px, 96vw)',
            maxHeight: 'min(820px, calc(100vh - 48px))',
            display: 'flex',
            flexDirection: 'column',
            background: 'var(--dsw-alias-bg-layer-1, #18181b)',
            color: 'var(--dsw-alias-label-primary, #f4f4f5)',
            border: '1px solid var(--dsw-alias-border-l2, #27272a)',
            borderRadius: 14,
            boxShadow: '0 24px 64px rgba(0,0,0,0.55)',
            overflow: 'hidden',
          },
        },
          h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 18px',
              borderBottom: '1px solid var(--dsw-alias-border-l2, #27272a)',
            },
          },
            h('div', { style: { fontWeight: 800, fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 } },
              '⚡ Skydive управление компьютером',
              h('span', {
                style: {
                  fontSize: 11, fontWeight: 700, padding: '2px 7px', borderRadius: 999,
                  background: '#16653433', color: '#4ade80',
                },
              }, 'Размышления выключены'),
            ),
            h('button', {
              type: 'button',
              onClick: () => setOpen(false),
              'aria-label': 'Закрыть панель Skydive',
              style: {
                width: 32, height: 32, border: 0, borderRadius: 8,
                background: 'transparent', color: 'inherit', fontSize: 20, cursor: 'pointer',
              },
            }, '×'),
          ),
          h('div', { style: { overflowY: 'auto', padding: '14px 18px' } },
            h(SkydiveConsoleSection, { onStarted: () => setOpen(false) }),
          ),
        ),
      ) : null

      const portalNode = modal && ReactDOM?.createPortal && typeof document !== 'undefined'
        ? ReactDOM.createPortal(modal, document.body)
        : modal

      return h(React.Fragment, null,
        h('div', {
          style: {
            boxSizing: 'border-box',
            flex: wide ? '0 1 auto' : 'none',
            width: wide ? 'fit-content' : 36,
            minWidth: 36,
            maxWidth: '100%',
            height: 36,
            display: 'block',
          },
        },
          h('button', {
            type: 'button',
            onClick: () => petUiBus.wake({ toggle: true, autoListen: true }),
            onContextMenu: (e) => { e.preventDefault(); setOpen((v) => !v) },
            title: 'Левая кнопка — голосовой помощник; правая — панель управления',
            'aria-label': 'Skydive',
            style: {
              boxSizing: 'border-box',
              width: wide ? 'auto' : 36,
              height: 36,
              minHeight: 36,
              border: 0,
              borderRadius: wide ? 8 : '50%',
              padding: wide ? '0 8px' : 0,
              background: (open || petActive) ? 'var(--dsw-alias-interactive-bg-hover, rgba(56,189,248,0.14))' : 'transparent',
              color: running ? '#10b981' : (petActive ? '#38bdf8' : 'var(--dsw-alias-label-primary, inherit)'),
              display: 'flex',
              alignItems: 'center',
              justifyContent: wide ? 'flex-start' : 'center',
              gap: wide ? 6 : 0,
              font: 'inherit',
              fontSize: 14,
              lineHeight: '20px',
              cursor: 'pointer',
            },
          },
            h(SkydiveBoltIcon, { wide }),
            wide ? h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, petActive ? 'Skydive голос включён' : 'Skydive') : null,
          ),
        ),
        portalNode,
      )
    }

    const inject = ['slots']

    function apply(ctx) {
      ctx.effect(() => {
        const disposePet = mountPetCompanion()
        const disposeSidebar = ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            { name: 'sidebar.footer.action', id: `${NS}-sidebar`, order: -10 },
            SkydiveSidebarAction,
          ),
          'dsh-skydive: sidebar footer action',
        )
        const disposeSlot = ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: NS, order: 8, label: () => '⚡ Skydive' },
            SkydiveConsoleSection,
          ),
          'dsh-skydive: settings section',
        )
        return () => {
          try { disposePet?.() } catch {}
          try { disposeSidebar?.() } catch {}
          try { disposeSlot?.() } catch {}
        }
      }, 'dsh-skydive: client ui')
    }

    exports.apply = apply
    exports.inject = inject
    exports.SkydiveConsoleSection = SkydiveConsoleSection
    exports.SkydiveSidebarAction = SkydiveSidebarAction
    return module.exports
  },
})
