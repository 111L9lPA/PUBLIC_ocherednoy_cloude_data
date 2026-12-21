/**
 * http.js —— 挂载在 DSH 宿主 webServer 上的 `/skydive/*` REST + SSE 实时控制接口
 */

import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { resolveDshRoute } from './llm-fast.js'
import { parseCommandLine } from './protocol.js'
import { getVoiceStatus, prepareLocalSenseVoice, transcribeWav } from './voice.js'

export const HTTP_PREFIX = '/skydive'
const PET_ASSET_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'pet')
const ALLOWED_PET_ASSETS = new Set(['pet-inspect.png', 'pet-happy.png', 'pet-ask.png', 'pet-dizzy.png'])
const petAssetCache = new Map()

function sendJson(res, code, obj) {
  const text = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function readBody(req, limit = 1024 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体超过限制')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function readRawBuffer(req, limit = 16 * 1024 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('音频体积超过 16MB 限制')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function registerHttp(ctx, { engine, saveConfig, log }) {
  const webServer = (() => {
    try { return ctx.get?.('webServer') ?? ctx.webServer } catch { return null }
  })()
  if (!webServer?.register) return { dispose() {}, ok: false, handle: () => {} }

  const sseClients = new Set()

  const broadcast = (ev) => {
    const payload = `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`
    for (const res of sseClients) {
      try { res.write(payload) } catch { sseClients.delete(res) }
    }
  }
  engine.on('event', broadcast)

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try { res.write(': ping\n\n') } catch { sseClients.delete(res) }
    }
  }, 15000)
  heartbeat.unref?.()

  async function handle(req, res) {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': 'content-type',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
        })
        return res.end()
      }

      const u = new URL(req.url || '/', 'http://127.0.0.1')
      let path = u.pathname
      if (path.startsWith(HTTP_PREFIX)) path = path.slice(HTTP_PREFIX.length) || '/'

      // 鲸鱼娘桌宠透明立绘静态资源（白名单防路径穿越 + 内存缓存）
      if (req.method === 'GET' && path.startsWith('/assets/')) {
        const file = path.slice('/assets/'.length)
        if (!ALLOWED_PET_ASSETS.has(file)) {
          return sendJson(res, 404, { ok: false, error: '未找到桌宠资源' })
        }
        let buf = petAssetCache.get(file)
        if (!buf) {
          buf = await readFile(join(PET_ASSET_DIR, file))
          petAssetCache.set(file, buf)
        }
        res.writeHead(200, {
          'content-type': 'image/png',
          'cache-control': 'public, max-age=86400',
          'access-control-allow-origin': '*',
          'content-length': buf.length,
        })
        return res.end(buf)
      }

      // 实时 SSE 事件流
      if (req.method === 'GET' && path === '/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'access-control-allow-origin': '*',
        })
        res.write(`event: snapshot\ndata: ${JSON.stringify({ type: 'snapshot', ts: Date.now(), data: engine.getSnapshot() })}\n\n`)
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }

      if (req.method === 'GET' && path === '/status') {
        const route = await resolveDshRoute(ctx, engine.config).catch(() => null)
        return sendJson(res, 200, {
          ok: true,
          platform: engine.platform || process.platform,
          snapshot: engine.getSnapshot(),
          voice: getVoiceStatus(ctx, engine.config),
          nativePet: engine.hasNativePet(),
          dshRoute: route ? { provider: route.provider, model: route.model, providers: route.availableProviders } : null,
        })
      }

      if (req.method === 'GET' && path === '/voice/status') {
        return sendJson(res, 200, { ok: true, voice: getVoiceStatus(ctx, engine.config) })
      }

      if (req.method === 'POST' && path === '/voice/prepare') {
        const out = prepareLocalSenseVoice(ctx)
        engine._syncDesktopPet?.()
        return sendJson(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && path === '/pet/sync') {
        const body = await readBody(req)
        const out = engine.updatePetUi(body || {})
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/pet/hide') {
        const out = engine.hideDesktopPet()
        return sendJson(res, 200, out)
      }

      if (req.method === 'GET' && path === '/overlay/status') {
        const out = await engine.getOverlayStatus()
        return sendJson(res, 200, out)
      }

      if (req.method === 'GET' && path === '/dexter/status') {
        const out = await engine.getDexterStatus()
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/overlay/draw') {
        const body = await readBody(req)
        const out = await engine.drawOverlay(body || {})
        return sendJson(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && path === '/overlay/annotate') {
        const body = await readBody(req)
        const out = await engine.setAnnotateMode(body || {})
        return sendJson(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && path === '/overlay/clear') {
        const body = await readBody(req)
        const out = await engine.clearOverlay(String(body.layer || 'all'))
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/overlay/probe') {
        const body = await readBody(req)
        const out = await engine.probeOverlay(body || {})
        return sendJson(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && path === '/voice/barge-in') {
        const out = await engine.voiceBargeIn()
        return sendJson(res, 200, { ...out, snapshot: engine.getSnapshot() })
      }

      if (req.method === 'POST' && path === '/voice/warmup') {
        const out = await engine.warmupSpeculativeFrame()
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/voice/text-steer') {
        const body = await readBody(req)
        const out = await engine.handleVoiceText(String(body.text || ''), { provider: body.provider || 'browser-text', sttMs: Number(body.sttMs) || 0 })
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/voice/utterance') {
        const ct = String(req.headers['content-type'] || '').toLowerCase()
        let wavBytes = null
        let language = engine.config.voiceLanguage || 'auto'
        if (ct.includes('audio/wav') || ct.includes('application/octet-stream')) {
          wavBytes = await readRawBuffer(req)
          language = u.searchParams.get('language') || language
        } else {
          const body = await readBody(req, 16 * 1024 * 1024)
          if (body.wavBase64) wavBytes = Buffer.from(String(body.wavBase64), 'base64')
          if (body.language) language = String(body.language)
        }
        if (!wavBytes || wavBytes.length < 64) {
          return sendJson(res, 400, { ok: false, error: '未收到有效 WAV 音频' })
        }
        // 可选外部 Omni 音频直传模式（如 DashScope Qwen3-Omni / vLLM-Omni）：零串行 ASR 往返
        if (engine.config.mode === 'external' && engine.config.externalOmniAudio && engine.config.externalBaseUrl) {
          const out = await engine.handleOmniAudioWav(wavBytes)
          return sendJson(res, 200, { ...out, stt: { provider: 'omni-direct', sttMs: 0, text: '(音频已直传 Omni 模型)' } })
        }
        const sttRes = await transcribeWav({
          ctx,
          wavBytes,
          language,
          config: engine.config,
        })
        const out = await engine.handleVoiceText(sttRes.text, sttRes)
        return sendJson(res, 200, { ...out, stt: sttRes })
      }

      if (req.method === 'POST' && path === '/run') {
        const body = await readBody(req)
        const goal = String(body.goal || '').trim()
        if (!goal) return sendJson(res, 400, { ok: false, error: '请输入目标指令' })
        const started = await engine.start(goal, body.overrides || {})
        return sendJson(res, 200, { ok: true, runId: started.runId, snapshot: engine.getSnapshot() })
      }

      if (req.method === 'POST' && path === '/stop') {
        const body = await readBody(req)
        const out = await engine.stop(String(body.reason || 'ui_stop'))
        return sendJson(res, 200, { ...out, snapshot: engine.getSnapshot() })
      }

      if (req.method === 'POST' && path === '/resume') {
        const body = await readBody(req)
        const out = await engine.resume(String(body.steer || ''))
        return sendJson(res, 200, { ok: true, runId: out.runId, snapshot: engine.getSnapshot() })
      }

      if (req.method === 'POST' && path === '/approve') {
        const body = await readBody(req)
        const out = engine.resolveApproval(String(body.decision || 'abort'))
        return sendJson(res, out.ok ? 200 : 400, { ...out, snapshot: engine.getSnapshot() })
      }

      if (req.method === 'POST' && path === '/config') {
        const body = await readBody(req)
        const cfg = engine.updateConfig(body || {})
        await saveConfig?.(engine.config).catch(() => {})
        return sendJson(res, 200, { ok: true, config: cfg })
      }

      if (req.method === 'POST' && path === '/observe') {
        const cap = await engine.observe()
        return sendJson(res, 200, {
          ok: true,
          width: cap.width,
          height: cap.height,
          bytes: cap.bytes,
          foreground: cap.foreground,
          cursor: cap.cursor,
          elements: cap.elements,
          timingMs: cap.timingMs,
          previewDataUrl: `data:image/jpeg;base64,${cap.jpegBase64}`,
        })
      }

      if (req.method === 'GET' && path === '/memory') {
        const q = String(u.searchParams.get('q') || u.searchParams.get('query') || '').trim()
        const app = String(u.searchParams.get('app') || '').trim()
        const lastMinutes = u.searchParams.get('lastMinutes') ? Number(u.searchParams.get('lastMinutes')) : null
        const limit = u.searchParams.get('limit') ? Number(u.searchParams.get('limit')) : 12
        const resMem = engine.recallMemory({ ...(q ? { raw: q } : {}), ...(app ? { app } : {}), ...(lastMinutes ? { lastMinutes } : {}), limit })
        return sendJson(res, 200, { ok: true, ...resMem })
      }

      if (req.method === 'POST' && path === '/memory/clear') {
        await engine.clearMemory()
        return sendJson(res, 200, { ok: true })
      }

      if (req.method === 'GET' && path === '/watch') {
        return sendJson(res, 200, { ok: true, watch: engine.getWatchStatus() })
      }

      if (req.method === 'POST' && path === '/watch') {
        const body = await readBody(req)
        const out = engine.startWatch(body.rule || body.goal || '', body || {})
        return sendJson(res, out.ok ? 200 : 400, out)
      }

      if (req.method === 'POST' && path === '/watch/stop') {
        const out = engine.stopWatch()
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/bench') {
        const body = await readBody(req)
        const frames = Math.max(2, Math.min(10, Number(body.frames) || 5))
        const out = await engine.benchmark(frames)
        return sendJson(res, 200, out)
      }

      if (req.method === 'POST' && path === '/eval-frame') {
        const body = await readBody(req, 16 * 1024 * 1024)
        const rawImages = Array.isArray(body.images) && body.images.length
          ? body.images.map((x) => (typeof x === 'string' ? x : String(x?.base64 || '')))
          : (body.jpegBase64 ? [String(body.jpegBase64)] : [])
        const instruction = String(body.instruction || '').trim()
        const userPromptOverride = String(body.userPrompt || '').trim()
        const systemOverride = String(body.system || '').trim()
        const reasoningEffort = ['off', 'low', 'medium', 'high'].includes(body.reasoningEffort) ? body.reasoningEffort : 'off'
        const temperature = Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : 0
        const maxTokens = Math.max(16, Math.min(2048, Number(body.maxTokens) || (reasoningEffort === 'off' ? 64 : 1024)))
        if (!rawImages.length || (!instruction && !userPromptOverride)) {
          return sendJson(res, 400, { ok: false, error: 'missing images/jpegBase64 or instruction' })
        }
        const resolved = await resolveDshRoute(ctx, { provider: body.provider || engine.config.provider, model: body.model || engine.config.model })
        if (!resolved) return sendJson(res, 503, { ok: false, error: 'DSH llm service unavailable' })
        const attachments = ctx?.get?.('attachments') ?? ctx?.attachments
        const tAttach0 = performance.now()
        const contentBlocks = []
        for (let idx = 0; idx < rawImages.length; idx++) {
          const buf = Buffer.from(rawImages[idx], 'base64')
          const isPng = buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
          const mediaType = isPng ? 'image/png' : 'image/jpeg'
          const ext = isPng ? 'png' : 'jpg'
          const ref = await attachments.saveImage({ data: new Uint8Array(buf), mediaType, name: `eval-${Date.now()}-${idx}.${ext}` })
          contentBlocks.push({ type: 'image', attachment: ref })
        }
        const attachMs = +(performance.now() - tAttach0).toFixed(1)

        const sys = systemOverride ||
          'You are Skydive, a precision desktop GUI grounding engine.\nCoordinates are normalized integers x y in 0..1000 relative to this image (0,0 = top-left, 1000,1000 = bottom-right).\nOutput ONLY one single minimalist click command line: `c x y` (no explanation, no markdown, no extra text).'
        contentBlocks.push({
          type: 'text',
          text: userPromptOverride || `Click target: ${instruction}\nOutput \`c x y\` now:`,
        })

        const t0 = performance.now()
        let ttftMs = null
        let text = ''
        let reasoningChars = 0
        const stream = resolved.llm.stream({
          provider: resolved.provider,
          model: resolved.model,
          reasoningEffort,
          temperature,
          maxTokens,
          system: sys,
          messages: [{
            id: randomUUID(),
            role: 'user',
            source: { kind: 'user' },
            content: contentBlocks,
          }],
        })
        for await (const chunk of stream) {
          if (!chunk || typeof chunk !== 'object') continue
          if (chunk.type === 'text-delta' && chunk.text) {
            if (ttftMs === null) ttftMs = +(performance.now() - t0).toFixed(1)
            text += chunk.text
          } else if (chunk.type === 'reasoning-delta' && chunk.text) {
            reasoningChars += chunk.text.length
          } else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
            throw new Error(chunk.reason?.failure?.message || JSON.stringify(chunk.reason))
          }
        }
        const totalMs = +(performance.now() - t0).toFixed(1)
        let parsed = null
        for (const line of text.split(/\r?\n/)) {
          const act = parseCommandLine(line)
          if (act && (act.a === 'click' || act.a === 'double_click' || act.a === 'right_click' || act.a === 'move')) {
            parsed = act
            break
          }
        }
        return sendJson(res, 200, {
          ok: true,
          provider: resolved.provider,
          model: resolved.model,
          reasoningEffort,
          attachMs,
          ttftMs: ttftMs ?? totalMs,
          totalMs,
          reasoningChars,
          rawText: text.trim().slice(0, 400),
          action: parsed,
        })
      }

      return sendJson(res, 404, { ok: false, error: `未找到接口: ${req.method} ${path}` })
    } catch (err) {
      log?.(`HTTP 异常: ${String(err?.message ?? err).slice(0, 200)}`)
      try {
        return sendJson(res, 500, { ok: false, error: String(err?.message ?? err).slice(0, 240) })
      } catch { /* ignore */ }
    }
  }

  let disposeRoute = null
  try {
    const d = webServer.register({ kind: 'prefix', path: HTTP_PREFIX, handler: handle })
    disposeRoute = typeof d === 'function' ? d : () => d?.dispose?.()
  } catch (err) {
    log?.(`HTTP 路由注册失败: ${String(err?.message ?? err).slice(0, 160)}`)
    clearInterval(heartbeat)
    engine.off('event', broadcast)
    return { dispose() {}, ok: false, handle }
  }

  return {
    ok: true,
    handle,
    dispose() {
      clearInterval(heartbeat)
      engine.off('event', broadcast)
      for (const res of sseClients) {
        try { res.end() } catch { /* ignore */ }
      }
      sseClients.clear()
      try { disposeRoute?.() } catch { /* ignore */ }
    },
  }
}
