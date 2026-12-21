import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { NativeBridge } from '../lib/native-bridge.js'
import { SkydiveEngine } from '../lib/engine.js'
import { apply } from '../lib/index.js'

function percentile(arr, p) {
  if (!arr.length) return 0
  const s = arr.slice().sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))
  return +s[idx].toFixed(2)
}

function avg(arr) {
  if (!arr.length) return 0
  return +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)
}

test('Engine wires auto HUD overlays on click/drag and injects USER_SCREEN_DRAWING into next LLM prompt', async () => {
  const hudCalls = []
  const llmCalls = []
  class FakeNative extends EventEmitter {
    async armGuard() { return { ok: true } }
    async disarmGuard() { return { ok: true } }
    async releaseInputs() { return { ok: true } }
    async capture() {
      return {
        ok: true, frameGen: 1, hash: 'h1', hammingDiff: 10, changedPixels: 5000,
        width: 1024, height: 640, bytes: 64, jpegBase64: Buffer.from('jpg').toString('base64'),
        cursor: { x: 100, y: 100 }, foreground: { process: 'app', title: 'App' }, elements: [],
        timingMs: { captureEncode: 10, uia: 5, total: 15 }, captureTs: Date.now(),
      }
    }
    async fastHash() { return { ok: true, hash: 'h2', hammingDiff: 10, frameGen: 1, ms: 2 } }
    async act(p) { return { ok: true, action: p.action, ms: 2 } }
    async overlayDraw(p) { hudCalls.push(p); return { ok: true, renderMs: 0.8 } }
    async overlayAnnotate(p) { return { ok: true, active: Boolean(p.active) } }
    async overlayClear(layer) { return { ok: true, layer } }
    async overlayStatus() { return { ok: true, hudCount: 0, annotationCount: 1, annotateInteractive: false, annotations: [] } }
    async dispose() {}
  }

  const fakeNative = new FakeNative()
  const ctx = {
    logger: { info() {} },
    tools: { register() { return () => {} } },
    webServer: { register() { return () => {} } },
    attachments: { async saveImage() { return { attachmentId: 'a1', mediaType: 'image/jpeg' } } },
    llm: {
      listProviders() { return [{ id: 'deepseek-account' }] },
      async listModels() { return [{ id: 'deepseek-flash' }] },
      async *stream(opts) {
        llmCalls.push(opts)
        yield { type: 'text-delta', text: 'c 420 310\nd 100 200 600 400\ndone 搞定\n' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get(k) { return this[k] ?? null },
  }

  const engine = new SkydiveEngine(ctx, { native: fakeNative })
  // 模拟用户在屏幕上画了一个红圈
  fakeNative.emit('overlay_annotated', {
    event: 'overlay_annotated',
    count: 1,
    interactive: false,
    annotations: [{ type: 'polyline', x1: 380, y1: 280, x2: 460, y2: 340, cx: 420, cy: 310, label: '' }],
  })

  const snap = await engine.runToCompletion('点击我画圈的地方并拖拽')
  assert.equal(snap.status, 'completed')

  // 1. 验证 USER_SCREEN_DRAWING 坐标注入到 Prompt
  const promptText = llmCalls[0].messages[0].content.at(-1).text
  assert.match(promptText, /USER_SCREEN_DRAWING:.*center=@\(420,310\).*box=\[380,280,460,340\]/)

  // 2. 验证 click 和 drag 自动触发了异步 HUD 绘制（layer='hud', sync=false）
  assert.ok(hudCalls.some((c) => c.layer === 'hud' && c.sync === false && c.shapes?.[0]?.type === 'ripple' && c.shapes[0].x === 420 && c.shapes[0].y === 310))
  assert.ok(hudCalls.some((c) => c.layer === 'hud' && c.sync === false && c.shapes?.[0]?.type === 'drag' && c.shapes[0].x1 === 100 && c.shapes[0].x2 === 600))

  await engine.dispose()
})

test('Live Windows Overlay: real-screen pixel accuracy (<1.5px), WDA_EXCLUDEFROMCAPTURE isolation, and render speed benchmark', { skip: process.platform !== 'win32' }, async () => {
  const bridge = new NativeBridge()
  try {
    await bridge.ensureStarted()
    const status0 = await bridge.overlayStatus()
    assert.equal(status0.ok, true)
    assert.ok(status0.monitor.width >= 640 && status0.monitor.height >= 480)

    // 1. 实机桌面像素级真值精度测试（annotation 层：WDA_NONE，BitBlt 应 100% 看见且质心误差 < 1.5px）
    const testPoints = [
      { x: 120, y: 140 },
      { x: 880, y: 140 },
      { x: 500, y: 500 },
      { x: 180, y: 820 },
      { x: 820, y: 820 },
    ]
    const accuracyRows = []
    for (const pt of testPoints) {
      const drawRes = await bridge.overlayDraw({
        layer: 'annotation',
        replace: true,
        sync: true,
        shapes: [{ type: 'dot', x: pt.x, y: pt.y, radius: 10, color: '#ff00ff' }],
      })
      assert.equal(drawRes.ok, true)
      assert.equal(drawRes.excludeFromCapture, false)

      // 等待一帧 DWM 合成（~20ms）后用真实桌面 BitBlt 探针测质心
      await new Promise((r) => setTimeout(r, 25))
      const probe = await bridge.overlayProbe({ x: pt.x, y: pt.y, radiusPx: 32, color: '#ff00ff', tolerance: 25 })
      assert.equal(probe.ok, true)
      assert.ok(probe.matchedPixels >= 150, `Expected visible magenta dot at (${pt.x},${pt.y}), got ${probe.matchedPixels}px`)
      assert.ok(probe.errorPx >= 0 && probe.errorPx <= 1.5, `Expected <=1.5px error at (${pt.x},${pt.y}), got ${probe.errorPx}px`)
      accuracyRows.push({
        norm: `(${pt.x},${pt.y})`,
        expected: `(${probe.expectedScreenX},${probe.expectedScreenY})`,
        actual: `(${probe.centroidScreenX},${probe.centroidScreenY})`,
        errorPx: probe.errorPx,
        matchedPx: probe.matchedPixels,
        renderMs: drawRes.renderMs,
      })
    }
    await bridge.overlayClear('annotation')
    await new Promise((r) => setTimeout(r, 25))

    // 2. HUD 截屏隐身隔离测试（hud 层：WDA_EXCLUDEFROMCAPTURE，BitBlt 必须 0 像素泄漏！）
    const hudTest = await bridge.overlayDraw({
      layer: 'hud',
      replace: true,
      sync: true,
      shapes: [{ type: 'dot', x: 500, y: 500, radius: 14, color: '#ff00ff' }],
    })
    assert.equal(hudTest.ok, true)
    assert.equal(hudTest.excludeFromCapture, true)
    await new Promise((r) => setTimeout(r, 25))
    const probeHud = await bridge.overlayProbe({ x: 500, y: 500, radiusPx: 32, color: '#ff00ff', tolerance: 25 })
    assert.equal(probeHud.matchedPixels, 0, `HUD must be invisible to BitBlt capture, leaked ${probeHud.matchedPixels}px`)

    // 3. 速度与性能压测（局部紧致位图 HUD vs 多图形 vs 120点手绘折线 vs 异步热路径 vs 采屏影响）
    const rippleRender = []
    const rippleTotal = []
    let rippleBmpArea = ''
    for (let i = 0; i < 30; i++) {
      const r = await bridge.overlayDraw({
        layer: 'hud',
        replace: true,
        sync: true,
        shapes: [{ type: 'ripple', x: 200 + (i * 20) % 600, y: 200 + (i * 17) % 600, radius: 22, color: '#10b981', label: '点击', ttlMs: 600 }],
      })
      rippleRender.push(r.renderMs)
      rippleTotal.push(r.totalMs)
      rippleBmpArea = `${r.bitmapWidth}x${r.bitmapHeight}`
    }

    // 5 图形批量（框 + 箭头 + 涟漪 + 圆 + 文字）
    const batchRender = []
    for (let i = 0; i < 15; i++) {
      const r = await bridge.overlayDraw({
        layer: 'hud',
        replace: true,
        sync: true,
        shapes: [
          { type: 'box', x1: 200, y1: 200, x2: 450, y2: 360, color: '#38bdf8', label: '目标区域' },
          { type: 'drag', x1: 220, y1: 240, x2: 680, y2: 520, color: '#10b981', label: '拖拽路径' },
          { type: 'ripple', x: 680, y: 520, radius: 24, color: '#f59e0b' },
          { type: 'circle', x: 400, y: 450, rx: 40, ry: 25, color: '#ef4444' },
          { type: 'text', x: 500, y: 180, text: 'AI 正在定位按钮', color: '#38bdf8' },
        ],
      })
      batchRender.push(r.renderMs)
    }

    // 120 点密集自由手绘折线（模拟画一个完整大圈）
    const densePts = []
    for (let i = 0; i <= 120; i++) {
      const ang = (i / 120) * Math.PI * 2
      densePts.push({
        x: Math.round(500 + Math.cos(ang) * 160),
        y: Math.round(500 + Math.sin(ang) * 140),
      })
    }
    const polyRender = []
    for (let i = 0; i < 15; i++) {
      const r = await bridge.overlayDraw({
        layer: 'hud',
        replace: true,
        sync: true,
        shapes: [{ type: 'polyline', points: densePts, strokeWidth: 4, color: '#ef4444', label: '手绘圈选' }],
      })
      polyRender.push(r.renderMs)
    }

    // 异步热路径（sync: false）开销
    const asyncTotals = []
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now()
      await bridge.overlayDraw({
        layer: 'hud',
        replace: true,
        sync: false,
        shapes: [{ type: 'ripple', x: 500, y: 500, radius: 22, color: '#10b981', ttlMs: 500 }],
      })
      asyncTotals.push(+(performance.now() - t0).toFixed(2))
    }

    // 对比 HUD 关闭 vs HUD 动画开启时的采屏耗时
    await bridge.overlayClear('all')
    await new Promise((r) => setTimeout(r, 30))
    const capOff = []
    for (let i = 0; i < 8; i++) {
      const c = await bridge.capture({ maxWidth: 1024, quality: 65, includeUia: false })
      capOff.push(c.timingMs.total)
    }
    await bridge.overlayDraw({
      layer: 'hud',
      replace: true,
      sync: true,
      shapes: [{ type: 'ripple', x: 500, y: 500, radius: 28, color: '#38bdf8', label: 'HUD Active', ttlMs: 2500 }],
    })
    const capOn = []
    for (let i = 0; i < 8; i++) {
      const c = await bridge.capture({ maxWidth: 1024, quality: 65, includeUia: false })
      capOn.push(c.timingMs.total)
    }
    await bridge.overlayClear('all')

    assert.ok(percentile(rippleRender, 95) < 20, `Tight-bounds ripple P95 render should be <20ms, got ${percentile(rippleRender, 95)}ms`)
    assert.ok(percentile(asyncTotals, 95) < 10, `Async hot-path P95 should be <10ms, got ${percentile(asyncTotals, 95)}ms`)

    console.log('\n[OVERLAY BENCHMARK SUMMARY]')
    console.log(JSON.stringify({
      monitor: status0.monitor,
      dpiScale: status0.dpiScale,
      accuracy: {
        points: accuracyRows,
        maxErrorPx: Math.max(...accuracyRows.map((r) => r.errorPx)),
        avgErrorPx: avg(accuracyRows.map((r) => r.errorPx)),
      },
      captureIsolation: {
        hudMatchedPixelsInBitBlt: probeHud.matchedPixels,
        isolated: probeHud.matchedPixels === 0,
      },
      speedMs: {
        singleRippleTightBounds: {
          bitmapSize: rippleBmpArea,
          renderP50: percentile(rippleRender, 50),
          renderP95: percentile(rippleRender, 95),
          ipcTotalP50: percentile(rippleTotal, 50),
          ipcTotalP95: percentile(rippleTotal, 95),
        },
        fiveShapeBatch: { renderP50: percentile(batchRender, 50), renderP95: percentile(batchRender, 95) },
        dense120PtPolyline: { renderP50: percentile(polyRender, 50), renderP95: percentile(polyRender, 95) },
        asyncHotPathDispatch: { p50: percentile(asyncTotals, 50), p95: percentile(asyncTotals, 95) },
        captureImpact: {
          hudOffAvgMs: avg(capOff.slice(1)),
          hudOnAvgMs: avg(capOn.slice(1)),
        },
      },
    }, null, 2))
  } finally {
    try { await bridge.overlayClear('all') } catch { /* ignore */ }
    await bridge.dispose()
  }
})
