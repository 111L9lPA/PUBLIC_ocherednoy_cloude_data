import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'

import { encodeMsgpack, decodeMsgpack } from '../lib/msgpack-lite.js'
import { DexterMotorClient, DEXTER_PROTOCOL_VERSION } from '../lib/dexter-motor.js'
import { parseCommandLine, SYSTEM_PROMPT_DEXTER } from '../lib/protocol.js'
import { SkydiveEngine } from '../lib/engine.js'

/**
 * 极简 RFC-6455 二进制 WebSocket 测试服务器（零外部依赖，完整支持 MessagePack 帧）
 */
function createMockDexterServer(onMessage) {
  function encodeWsFrame(payload, opcode = 0x02) {
    const len = payload.byteLength
    let header
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len])
    } else if (len <= 0xffff) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    return Buffer.concat([header, payload])
  }

  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    )

    const sendObj = (obj) => {
      const bin = Buffer.from(encodeMsgpack(obj))
      socket.write(encodeWsFrame(bin, 0x02))
    }

    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let payloadLen = buf[1] & 0x7f
        let off = 2
        if (payloadLen === 126) {
          if (buf.length < 4) return
          payloadLen = buf.readUInt16BE(2)
          off = 4
        } else if (payloadLen === 127) {
          if (buf.length < 10) return
          payloadLen = Number(buf.readBigUInt64BE(2))
          off = 10
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < off + maskLen + payloadLen) return
        const mask = masked ? buf.subarray(off, off + 4) : null
        off += maskLen
        const payload = Buffer.from(buf.subarray(off, off + payloadLen))
        buf = buf.subarray(off + payloadLen)
        if (masked) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
        }
        if (opcode === 0x08) {
          socket.end()
          return
        }
        if (opcode === 0x02) {
          const msg = decodeMsgpack(payload)
          onMessage(msg, sendObj)
        }
      }
    })
  })
  return server
}

class FakeNative extends EventEmitter {
  constructor(captures = [{}]) {
    super()
    this.captures = captures
    this.idx = 0
    this.actions = []
    this.hudCalls = []
  }
  async armGuard() { return { ok: true } }
  async disarmGuard() { return { ok: true } }
  async releaseInputs() { return { ok: true } }
  async capture() {
    const c = this.captures[Math.min(this.idx, this.captures.length - 1)]
    this.idx++
    return {
      ok: true, frameGen: this.idx, hash: `h-${this.idx}`, hammingDiff: 18, changedPixels: 8000,
      width: 1024, height: 640, bytes: 128, jpegBase64: Buffer.from('fake-jpeg-bytes').toString('base64'),
      monitor: { left: 0, top: 0, width: 1920, height: 1080 },
      cursor: { x: 100, y: 100 }, foreground: { process: 'app', title: 'App' }, elements: [],
      timingMs: { captureEncode: 10, uia: 5, total: 15 }, captureTs: Date.now(),
      ...c,
    }
  }
  async fastHash() { return { ok: true, hash: `fh-${Date.now()}`, hammingDiff: 10, frameGen: 1, ms: 2 } }
  async act(p) { this.actions.push(p); return { ok: true, action: p.action, ms: 1 } }
  async overlayDraw(p) { this.hudCalls.push(p); return { ok: true } }
  async overlayClear() { return { ok: true } }
  async dispose() {}
}

test('msgpack-lite accurately round-trips all vla_protocol v106 types including binary JPEG frames', () => {
  const bigJpeg = new Uint8Array(12345)
  for (let i = 0; i < bigJpeg.length; i++) bigJpeg[i] = (i * 31) & 0xff

  const sample = {
    type: 'obs',
    session_id: 'skyd_test_01',
    frame: bigJpeg,
    state: [0.412, 0.096, 1.0, 0.0, -0.25],
    frame_id: 70000,
    t: 1.2345,
    request: true,
    empty: null,
    neg: -42,
    nested: { zh: '点击搜索框', flags: [false, true, -1000] },
  }

  const encoded = encodeMsgpack(sample)
  const decoded = decodeMsgpack(encoded)

  assert.equal(decoded.type, 'obs')
  assert.equal(decoded.session_id, 'skyd_test_01')
  assert.equal(decoded.frame instanceof Uint8Array, true)
  assert.equal(decoded.frame.byteLength, 12345)
  assert.equal(decoded.frame[999], bigJpeg[999])
  assert.equal(decoded.frame_id, 70000)
  assert.equal(decoded.request, true)
  assert.equal(decoded.empty, null)
  assert.equal(decoded.neg, -42)
  assert.equal(decoded.nested.zh, '点击搜索框')
  assert.deepEqual(decoded.nested.flags, [false, true, -1000])
  assert.ok(Math.abs(decoded.state[0] - 0.412) < 1e-9)
  assert.ok(Math.abs(decoded.state[4] - (-0.25)) < 1e-9)
})

test('Dexter-1 vla_protocol v106 E2E: complete 30Hz playback & impossible triggers BatchStatus.HELD', async () => {
  const seenMsgs = []
  let currentInstruction = ''
  const server = createMockDexterServer((msg, send) => {
    seenMsgs.push(msg.type)
    if (msg.type === 'config') {
      assert.equal(msg.protocol_version, DEXTER_PROTOCOL_VERSION)
      send({
        type: 'server_config',
        protocol_version: DEXTER_PROTOCOL_VERSION,
        control_hz: 60,
        image_schedule: { request_stride: 4, images_per_request: 1, image_stride: 4, image_on_every_capture: true },
        play: { button_threshold: 0.5, cursor_deadzone: 0.002, scroll_threshold: 0.5, scroll_gain: 3.0 },
        combine: { name: 'replace', numbers: {} },
        allowed_features: [],
        model: 'Dexter-1-0.8B-Mock',
      })
    } else if (msg.type === 'view') {
      send({ type: 'view_set', capture: msg.display })
    } else if (msg.type === 'session_begin') {
      send({ type: 'session_ready', session_id: msg.session_id })
    } else if (msg.type === 'instruction') {
      currentInstruction = msg.text
    } else if (msg.type === 'obs') {
      assert.equal(msg.frame instanceof Uint8Array, true)
      if (currentInstruction.includes('MissingButton')) {
        send({
          type: 'actions',
          session_id: msg.session_id,
          rows: [[0.5, 0.5, 0.0, 0.0, 0.0]],
          first_frame_id: msg.frame_id + 1,
          read_frame_id: msg.frame_id,
          inference_ms: 128.4,
          step_status: 'impossible',
        })
      } else {
        send({
          type: 'actions',
          session_id: msg.session_id,
          rows: [
            [0.42, 0.31, 0.0, 0.0, 0.0],
            [0.42, 0.31, 0.95, 0.0, 0.0],
            [0.42, 0.31, 0.0, 0.0, 0.0],
          ],
          first_frame_id: msg.frame_id + 1,
          read_frame_id: msg.frame_id,
          inference_ms: 134.2,
          step_status: 'complete',
        })
      }
    } else if (msg.type === 'session_end') {
      send({ type: 'session_ended', session_id: msg.session_id })
    }
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const wsUrl = `ws://127.0.0.1:${port}/ws`

  try {
    // 1. 验证 healthCheck
    const probeClient = new DexterMotorClient({ wsUrl })
    const health = await probeClient.healthCheck()
    assert.equal(health.ok, true)
    assert.equal(health.protocolVersion, 106)
    assert.equal(health.model, 'Dexter-1-0.8B-Mock')
    probeClient.close()

    // 2. 验证双脑模式：Step 1 p Click Search + t 博德之门 成功；Step 2 p MissingButton 报 impossible -> BatchStatus.HELD 截断后续 t SHOULD_NOT_TYPE！
    const llmCalls = []
    let callIdx = 0
    const chunksByCall = [
      [{ type: 'text-delta', text: 'p Click Search box\nt 博德之门\n' }],
      [{ type: 'text-delta', text: 'p Click MissingButton\nt SHOULD_NOT_TYPE\nk enter\n' }],
      [{ type: 'text-delta', text: 'done 已处理完毕\n' }],
    ]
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
          const chunks = chunksByCall[Math.min(callIdx++, chunksByCall.length - 1)]
          for (const ch of chunks) yield ch
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      get(k) { return this[k] ?? null },
    }

    const fakeNative = new FakeNative([{}, {}, {}])
    const engine = new SkydiveEngine(ctx, {
      native: fakeNative,
      config: { dexterEnabled: true, dexterWsUrl: wsUrl },
    })

    const snap = await engine.runToCompletion('用双脑模式搜索博德之门')
    assert.equal(snap.status, 'completed')

    // 确认使用了 SYSTEM_PROMPT_DEXTER
    assert.equal(llmCalls[0].system, SYSTEM_PROMPT_DEXTER)
    // 确认 Step 1 回放了 move + mouse_down + mouse_up + HUD 涟漪 + type("博德之门")
    assert.ok(fakeNative.actions.some((a) => a.action === 'move' && a.x === 420 && a.y === 310))
    assert.ok(fakeNative.actions.some((a) => a.action === 'mouse_down' && a.button === 'left'))
    assert.ok(fakeNative.actions.some((a) => a.action === 'mouse_up' && a.button === 'left'))
    assert.ok(fakeNative.actions.some((a) => a.action === 'type' && a.text === '博德之门'))
    assert.ok(fakeNative.hudCalls.length >= 1)

    // 确认 Step 2 impossible 触发 BatchStatus.HELD：绝对未敲入 SHOULD_NOT_TYPE 或 enter，且 Step 3 收到 DEXTER_IMPOSSIBLE
    assert.equal(fakeNative.actions.some((a) => a.text === 'SHOULD_NOT_TYPE'), false)
    assert.equal(fakeNative.actions.some((a) => a.combo === 'enter'), false)
    assert.match(llmCalls[2].messages[0].content.at(-1).text, /DEXTER_IMPOSSIBLE/)

    await engine.dispose()
  } finally {
    server.close()
  }
})

test('Pure-software VLA upgrades: CURSOR_TRAIL, appendable TASK_NOTES (n +pref / n -1), BatchStatus.HELD, and instant replan', async () => {
  assert.deepEqual(parseCommandLine('p Click Save button'), { a: 'pointer', m: 'Click Save button' })
  assert.deepEqual(parseCommandLine('replan 弹出验证码拦截'), { a: 'replan', m: '弹出验证码拦截' })

  const fakeNative = new FakeNative([
    { cursor: { x: 110, y: 220 } },
    { cursor: { x: 420, y: 310 } },
    { cursor: { x: 430, y: 315 } },
  ])
  let failOnce = true
  const origAct = fakeNative.act.bind(fakeNative)
  fakeNative.act = async (p) => {
    if (p.action === 'click' && p.x === 999 && failOnce) {
      failOnce = false
      return { ok: false, error: 'click_failed' }
    }
    return origAct(p)
  }

  const llmCalls = []
  let callIdx = 0
  const chunksByCall = [
    // Step 1: 追加两条持久化偏好 + 故意让 click 失败验证 BatchStatus.HELD 截断后面的 t BAD_TEXT
    [{ type: 'text-delta', text: 'n +所有标题统一36号字\nn +不要自动发送消息\nc 999 999\nt BAD_TEXT\n' }],
    // Step 2: 触发 replan 立刻改写长程计划 + 删除第1条偏好
    [{ type: 'text-delta', text: 'n -1\nreplan 弹出登录窗挡住了菜单\n' }],
    // Step 3: 完成
    [{ type: 'text-delta', text: 'done 重规划后完成\n' }],
  ]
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
        const chunks = chunksByCall[Math.min(callIdx++, chunksByCall.length - 1)]
        for (const ch of chunks) yield ch
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get(k) { return this[k] ?? null },
  }

  let replanCalls = 0
  const engine = new SkydiveEngine(ctx, {
    native: fakeNative,
    planLlmImpl: async ({ prompt }) => {
      if (prompt.includes('弹出登录窗')) {
        replanCalls++
        return JSON.stringify({ plan: ['关闭登录弹窗', '继续完成演示文稿'], activeIndex: 0 })
      }
      return JSON.stringify(['打开 PowerPoint', '制作第一页封面', '制作第二页总结'])
    },
  })

  const snap = await engine.runToCompletion('帮我打开 PowerPoint 新建演示文稿，第一页写封面，第二页写总结')
  assert.equal(snap.status, 'completed')
  assert.equal(replanCalls, 1)

  // BatchStatus.HELD 拦截了 BAD_TEXT
  assert.equal(fakeNative.actions.some((a) => a.text === 'BAD_TEXT'), false)

  // Step 2 Prompt 应包含 CURSOR_TRAIL 与两条 TASK_NOTES
  const p2 = llmCalls[1].messages[0].content.at(-1).text
  assert.match(p2, /trail=\(110,220\)->\(420,310\)/)
  assert.match(p2, /TASK_NOTES: 1\. 所有标题统一36号字 \| 2\. 不要自动发送消息/)

  // Step 3 Prompt 应包含 REPLAN_APPLIED 且第 1 条偏好已被 `n -1` 删除只剩第 2 条
  const p3 = llmCalls[2].messages[0].content.at(-1).text
  assert.match(p3, /REPLAN_APPLIED:.*弹出登录窗/)
  assert.match(p3, /TASK_NOTES: 1\. 不要自动发送消息/)
  assert.doesNotMatch(p3, /所有标题统一36号字/)

  await engine.dispose()
})
