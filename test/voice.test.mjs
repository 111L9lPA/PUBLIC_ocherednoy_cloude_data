import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../lib/index.js'
import { SkydiveEngine } from '../lib/engine.js'
import { streamViaExternalHttp } from '../lib/llm-fast.js'
import { cleanTranscript, interpretVoiceCommand, getVoiceStatus, transcribeWav, buildScreenContextForVoice } from '../lib/voice.js'

class FakeNative extends EventEmitter {
  constructor(captures = [{}]) {
    super()
    this.captures = captures
    this.capIdx = 0
    this.actions = []
    this.releaseCount = 0
    this.armedHistory = []
  }

  async armGuard() {
    this.armedHistory.push('arm')
    return { ok: true, armed: true }
  }

  async disarmGuard() {
    this.armedHistory.push('disarm')
    return { ok: true, armed: false }
  }

  async releaseInputs() {
    this.releaseCount++
    return { ok: true }
  }

  async capture() {
    const c = this.captures[Math.min(this.capIdx, this.captures.length - 1)]
    this.capIdx++
    return {
      ok: true,
      frameGen: this.capIdx,
      hash: `h-${this.capIdx}`,
      hammingDiff: 20,
      changedPixels: 15000,
      width: 1024,
      height: 640,
      bytes: 128,
      jpegBase64: Buffer.from('fake-jpeg').toString('base64'),
      cursor: { x: 100, y: 100 },
      foreground: { process: 'msedge', title: 'Browser', focusName: '', focusRole: '', focusIsPassword: false },
      elements: [],
      timingMs: { captureEncode: 12, uia: 8, total: 20 },
      captureTs: Date.now(),
      ...c,
    }
  }

  async fastHash() {
    return { ok: true, hash: `fh-${Date.now()}`, hammingDiff: 12, frameGen: 1, ms: 3 }
  }

  async act(payload) {
    this.actions.push(payload)
    return { ok: true, action: payload.action, ms: 2 }
  }

  async dispose() {}
}

function makeFakeWav(bytesLen = 3200) {
  const buf = Buffer.alloc(44 + bytesLen)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + bytesLen, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(16000, 24)
  buf.writeUInt32LE(32000, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(bytesLen, 40)
  return buf
}

function createFakeHost({ llmChunksByCall = [], sttTranscripts = [] } = {}) {
  const routes = []
  const llmCalls = []
  const sttCalls = []
  let callIdx = 0
  let sttIdx = 0

  const speechToText = {
    snapshot() {
      return {
        providers: [
          { id: 'sensevoice-local', preparation: { phase: 'ready' } },
          { id: 'deepseek-asr', preparation: { phase: 'ready' } },
        ],
      }
    },
    listProviders() {
      return [
        { id: 'sensevoice-local', name: 'SenseVoiceSmall (INT8)', languages: ['zh', 'en', 'auto'] },
        { id: 'deepseek-asr', name: 'DeepSeek', languages: ['auto'] },
      ]
    },
    prepare(id) {
      return { ok: true, id }
    },
    resolve(opts) {
      return { ...opts, provider: { info: { id: opts.providerId || 'sensevoice-local' } } }
    },
    async transcribe(spec) {
      sttCalls.push({ bytes: spec.audio?.byteLength, providerId: spec.providerId, language: spec.language })
      const text = sttTranscripts[Math.min(sttIdx, sttTranscripts.length - 1)] ?? ''
      sttIdx++
      return { text, audioSeconds: 1.2, inferenceSeconds: 0.045 }
    },
  }

  const ctx = {
    logger: { info() {} },
    effect(fn) { return fn() },
    tools: { register() { return () => {} } },
    webServer: {
      register(spec) {
        routes.push(spec)
        return () => {}
      },
    },
    attachments: {
      async saveImage() {
        return { attachmentId: 'att-1', mediaType: 'image/jpeg' }
      },
    },
    speechToText,
    llm: {
      listProviders() { return [{ id: 'deepseek-account' }] },
      async listModels() { return [{ id: 'deepseek-flash' }] },
      async *stream(options) {
        llmCalls.push(options)
        const chunks = llmChunksByCall[Math.min(callIdx, llmChunksByCall.length - 1)] || []
        callIdx++
        for (const ch of chunks) {
          if (options.signal?.aborted) {
            yield { type: 'finish', reason: { kind: 'aborted' } }
            return
          }
          if (ch.delayMs) await new Promise((r) => setTimeout(r, ch.delayMs))
          if (options.signal?.aborted) {
            yield { type: 'finish', reason: { kind: 'aborted' } }
            return
          }
          yield ch
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get(svc) { return this[svc] ?? null },
  }

  return { ctx, routes, llmCalls, sttCalls }
}

test('cleanTranscript strips SenseVoice tags and normalizes whitespace', () => {
  assert.equal(cleanTranscript('<|zh|><|NEUTRAL|><|Speech|><|woitn|>  帮我打开记事本写一段总结  '), '帮我打开记事本写一段总结')
  assert.equal(cleanTranscript('<|en|><|HAPPY|> check the weather '), 'check the weather')
  assert.equal(cleanTranscript('   '), '')
})

test('transcribeWav supports DSH sensevoice-local and custom HTTP ASR (raw WAV & OpenAI multipart)', async () => {
  const host = createFakeHost({ sttTranscripts: ['<|zh|><|NEUTRAL|>打开计算器算一下结果'] })
  const status = getVoiceStatus(host.ctx, {})
  assert.equal(status.dshSpeechMounted, true)
  assert.equal(status.senseVoiceReady, true)
  assert.equal(status.preferredProvider, 'sensevoice-local')

  const wav = makeFakeWav(1600)
  const r1 = await transcribeWav({ ctx: host.ctx, wavBytes: wav, language: 'zh', config: {} })
  assert.equal(r1.text, '打开计算器算一下结果')
  assert.equal(r1.provider, 'sensevoice-local')
  assert.equal(host.sttCalls.length, 1)

  let seenCt = ''
  const r2 = await transcribeWav({
    ctx: {},
    wavBytes: wav,
    config: { voiceAsrUrl: 'http://127.0.0.1:9999/asr' },
    fetchImpl: async (_url, init) => {
      seenCt = init.headers['content-type']
      return { ok: true, async json() { return { text: '<|zh|>点左边第一个' } } }
    },
  })
  assert.equal(seenCt, 'audio/wav')
  assert.equal(r2.text, '点左边第一个')
  assert.equal(r2.provider, 'custom-http')

  let sawFormData = false
  const r3 = await transcribeWav({
    ctx: {},
    wavBytes: wav,
    config: { voiceAsrUrl: 'http://127.0.0.1:9999/v1/audio/transcriptions', voiceAsrModel: 'qwen3-asr' },
    fetchImpl: async (_url, init) => {
      sawFormData = init.body instanceof FormData
      return { ok: true, async json() { return { text: '打开计算器' } } }
    },
  })
  assert.equal(sawFormData, true)
  assert.equal(r3.text, '打开计算器')
})

test('Voice E2E over HTTP: pet assets + barge-in + SenseVoice WAV + semantic retarget with reasoningEffort=off', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-skydive-voice-'))
  const fakeNative = new FakeNative([{}, {}])
  const host = createFakeHost({
    sttTranscripts: ['<|zh|><|NEUTRAL|><|Speech|>先别找旧页面了，帮我去看看今天的新闻头条'],
    llmChunksByCall: [
      // 1. 初始任务的视觉执行（会被 barge-in 掐断）
      [
        { type: 'text-delta', text: 'm 200 200\n', delayMs: 25 },
        { type: 'text-delta', text: 'c 770 172\n', delayMs: 300 },
        { type: 'text-delta', text: 'done old\n', delayMs: 300 },
      ],
      // 2. 语义理解器返回自然语言 retarget JSON
      [
        { type: 'text-delta', text: '{"intent":"retarget","newGoal":"去看看今天的新闻头条","steer":"直接切去查看今天的新闻头条","reply":"好哒，马上去看今天的新闻头条～"}' },
      ],
      // 3. 新目标的视觉执行
      [
        { type: 'text-delta', text: 't 今日新闻\n' },
        { type: 'text-delta', text: 'done 已切换查看今日新闻\n' },
      ],
    ],
  })

  const plugin = apply(host.ctx, { root, native: fakeNative })
  await plugin.ready

  const server = http.createServer((req, res) => host.routes[0].handler(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}/skydive`

  try {
    // 0. 校验 4 态鲸鱼娘透明立绘静态路由与路径穿越防护
    for (const f of ['pet-inspect.png', 'pet-happy.png', 'pet-ask.png', 'pet-dizzy.png']) {
      const aRes = await fetch(`${base}/assets/${f}`)
      assert.equal(aRes.status, 200)
      assert.equal(aRes.headers.get('content-type'), 'image/png')
      const buf = Buffer.from(await aRes.arrayBuffer())
      assert.ok(buf.length > 5000 && buf.length < 150000, `expected compact 256x256 PNG for ${f}, got ${buf.length}`)
    }
    const badAsset = await fetch(`${base}/assets/../../package.json`)
    assert.equal(badAsset.status, 404)

    const vst = await fetch(`${base}/voice/status`).then((r) => r.json())
    assert.equal(vst.ok, true)
    assert.equal(vst.voice.dshSpeechMounted, true)
    assert.equal(vst.voice.senseVoiceReady, true)

    // 1. 启动旧目标
    const runRes = await fetch(`${base}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: '打开旧网页查资料' }),
    }).then((r) => r.json())
    assert.equal(runRes.ok, true)

    await new Promise((r) => setTimeout(r, 60))

    // 2. 开口 160ms 触发 barge-in
    const bi = await fetch(`${base}/voice/barge-in`, { method: 'POST' }).then((r) => r.json())
    assert.equal(bi.ok, true)
    assert.equal(bi.bargedIn, true)
    assert.equal(bi.snapshot.status, 'paused_takeover')
    assert.equal(bi.snapshot.preemptReason, 'voice_barge_in')
    assert.equal(host.llmCalls[0].signal.aborted, true)
    assert.ok(fakeNative.releaseCount >= 1)

    // 3. 上传 16kHz WAV -> SenseVoiceSmall 转写 -> 语义理解器改目标续跑
    const utt = await fetch(`${base}/voice/utterance?language=zh`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: makeFakeWav(3200),
    }).then((r) => r.json())
    assert.equal(utt.ok, true)
    assert.equal(utt.intent, 'retarget')
    assert.equal(utt.routeMode, 'llm_semantic')
    assert.equal(utt.goal, '去看看今天的新闻头条')
    assert.equal(utt.reply, '好哒，马上去看今天的新闻头条～')
    assert.equal(utt.stt.provider, 'sensevoice-local')

    const finalSnap = await plugin.engine._runPromise
    assert.equal(finalSnap.status, 'completed')
    assert.equal(finalSnap.goal, '去看看今天的新闻头条')
    assert.equal(finalSnap.summary, '已切换查看今日新闻')

    // 所有 LLM 调用（含语义理解器与视觉操控器）必须严格锁死 reasoningEffort=off
    assert.equal(host.llmCalls.length, 3)
    for (const c of host.llmCalls) {
      assert.equal(c.reasoningEffort, 'off')
    }
    const prompt3 = host.llmCalls[2].messages[0].content.at(-1).text
    assert.match(prompt3, /GOAL: 去看看今天的新闻头条/)
    assert.match(prompt3, /HUMAN_TAKEOVER_NACK/)
  } finally {
    server.close()
    await plugin.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('Full natural voice instructions with zero keywords: idle start, approval+followup, approval-reject+edit, natural stop, and fail-closed offline approval', async () => {
  // 1. 空闲态完整长句：无需任何关键字，0ms 直接作为完整任务起飞
  const idleRes = await interpretVoiceCommand({
    ctx: {},
    text: '帮我打开飞书，找一下产品群，输入明天上午十点开会，先别发送等我看一下',
    engineStatus: 'idle',
  })
  assert.equal(idleRes.intent, 'start')
  assert.equal(idleRes.routeMode, 'direct_full_goal')
  assert.equal(idleRes.newGoal, '帮我打开飞书，找一下产品群，输入明天上午十点开会，先别发送等我看一下')

  // 2. 高危审批态离线 Fail-Closed：模型不可用时绝不靠关键字猜批准！
  const failClosed = await interpretVoiceCommand({
    ctx: {},
    text: '批准确认发吧',
    engineStatus: 'awaiting_approval',
    pendingApproval: { label: '支付确认', reason: '支付订单', actionText: 'c 500 500' },
  })
  assert.equal(failClosed.intent, 'unresolved')
  assert.equal(failClosed.routeMode, 'fail_closed_approval')

  // 3. 高危确认态自然语言「先别发，把内容改成两点半」-> skip + 更新目标且拦截 enter
  const fakeNative = new FakeNative([
    { foreground: { process: 'Feishu', title: '飞书 - 产品群', focusIsPassword: false } },
    { foreground: { process: 'Feishu', title: '飞书 - 产品群', focusIsPassword: false } },
  ])
  const host = createFakeHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 'k enter\n' }],
      [{ type: 'text-delta', text: 't 明天下午两点半开会\ndone 已按语音修改为两点半且未发送\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, {
    native: fakeNative,
    voiceInterpretImpl: async ({ prompt }) => {
      assert.match(prompt, /STATUS: awaiting_approval/)
      return JSON.stringify({
        intent: 'skip',
        newGoal: '把消息内容改为「明天下午两点半开会」，先不要发送',
        steer: '跳过回车发送，把输入框内容改成「明天下午两点半开会」',
        reply: '收到，先不发，马上帮你改成两点半～',
      })
    },
  })

  let voiceRes = null
  engine.on('event', (ev) => {
    if (ev.type === 'approval') {
      setTimeout(async () => {
        voiceRes = await engine.handleVoiceText('先别发这个，帮我把内容改成明天下午两点半开会')
      }, 15)
    }
  })

  const snap = await engine.runToCompletion('发送明天上午十点开会')
  assert.equal(voiceRes?.intent, 'skip')
  assert.equal(snap.status, 'completed')
  assert.equal(fakeNative.actions.some((a) => a.action === 'key' && a.combo === 'enter'), false)
  assert.equal(fakeNative.actions.some((a) => a.action === 'type' || a.action === 'type_delta'), true)

  // 4. 高危确认态自然语言「行发吧，发完把窗口关掉」-> approve + 追加后续目标
  const fakeNative2 = new FakeNative([
    { elements: [{ r: 'Button', n: '确认支付', x: 500, y: 500, pw: false }] },
    {},
  ])
  const host2 = createFakeHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 'c 500 500\n' }],
      [{ type: 'text-delta', text: 'done 已支付并关闭窗口\n' }],
    ],
  })
  const engine2 = new SkydiveEngine(host2.ctx, {
    native: fakeNative2,
    voiceInterpretImpl: async () => JSON.stringify({
      intent: 'approve',
      newGoal: '完成支付并把窗口关掉',
      steer: '支付完成后顺便把窗口关掉',
      reply: '好哒，马上确认支付并关窗～',
    }),
  })
  engine2.on('event', (ev) => {
    if (ev.type === 'approval') {
      setTimeout(() => { engine2.handleVoiceText('嗯没问题发吧，弄完顺便把窗口关掉') }, 15)
    }
  })
  const snap2 = await engine2.runToCompletion('点击确认支付')
  assert.equal(snap2.status, 'completed')
  assert.equal(snap2.goal, '完成支付并把窗口关掉')
  assert.equal(fakeNative2.actions.length, 1)

  // 5. 运行中自然口语停手（无关键字）
  const host3 = createFakeHost({
    llmChunksByCall: [[{ type: 'text-delta', text: 'm 100 100\n', delayMs: 250 }]],
  })
  const engine3 = new SkydiveEngine(host3.ctx, {
    native: new FakeNative([{}]),
    voiceInterpretImpl: async () => JSON.stringify({
      intent: 'stop',
      newGoal: '',
      steer: '',
      reply: '好哒，已经停手啦～',
    }),
  })
  const started = await engine3.start('长任务测试')
  await new Promise((r) => setTimeout(r, 40))
  const stopRes = await engine3.handleVoiceText('算了别弄了，我自己来吧')
  assert.equal(stopRes.intent, 'stop')
  const ended = await started.promise
  assert.equal(ended.status, 'stopped')

  await engine.dispose()
  await engine2.dispose()
  await engine3.dispose()
})

test('Inline say narration, model-initiated confirm hard gate (approve & skip), and STATE wall-clock header', async () => {
  // 1. say 边做边报 + confirm 用户同意后继续执行后续动作
  const fakeNative1 = new FakeNative([{}, {}])
  const host1 = createFakeHost({
    llmChunksByCall: [
      [
        { type: 'text-delta', text: 'say 正在准备写入文件\n' },
        { type: 'text-delta', text: 'confirm 即将覆盖 report.txt，确认继续吗\n' },
        { type: 'text-delta', text: 'k ctrl+s\n' },
        { type: 'text-delta', text: 'done 已保存\n' },
      ],
    ],
  })
  const engine1 = new SkydiveEngine(host1.ctx, { native: fakeNative1 })
  const seenSay = []
  const seenApprovals = []
  engine1.on('event', (ev) => {
    if (ev.type === 'say') seenSay.push(ev.data?.text)
    if (ev.type === 'approval') {
      seenApprovals.push(ev.data)
      setTimeout(() => engine1.resolveApproval('approve'), 10)
    }
  })

  const snap1 = await engine1.runToCompletion('保存覆盖 report.txt')
  assert.equal(snap1.status, 'completed')
  assert.deepEqual(seenSay, ['正在准备写入文件'])
  assert.equal(snap1.lastPetReply, '正在准备写入文件')
  assert.equal(seenApprovals.length, 1)
  assert.equal(seenApprovals[0].category, 'model_confirm')
  assert.match(seenApprovals[0].reason, /report\.txt/)
  assert.equal(fakeNative1.actions.some((a) => a.action === 'key' && a.combo === 'ctrl+s'), true)

  // 验证 STATE 帧头包含 HH:MM:SS 墙钟时间
  const promptText = host1.llmCalls[0].messages[0].content.at(-1).text
  assert.match(promptText, /STATE:.*time=\d{2}:\d{2}:\d{2}/)

  // 2. confirm 被用户跳过 (skip) -> 同一轮后续动作必须被丢弃 (dropRemainingTurn)
  const fakeNative2 = new FakeNative([{}, {}])
  const host2 = createFakeHost({
    llmChunksByCall: [
      [
        { type: 'text-delta', text: 'confirm 确认执行高风险覆盖吗\n' },
        { type: 'text-delta', text: 'k ctrl+s\n' },
      ],
      [
        { type: 'text-delta', text: 'done 已跳过覆盖\n' },
      ],
    ],
  })
  const engine2 = new SkydiveEngine(host2.ctx, { native: fakeNative2 })
  engine2.on('event', (ev) => {
    if (ev.type === 'approval') {
      setTimeout(() => engine2.resolveApproval('skip'), 10)
    }
  })
  const snap2 = await engine2.runToCompletion('确认后保存')
  assert.equal(snap2.status, 'completed')
  assert.equal(fakeNative2.actions.some((a) => a.action === 'key' && a.combo === 'ctrl+s'), false)

  await engine1.dispose()
  await engine2.dispose()
})

test('External Omni native input_audio WAV pass-through formats DashScope vs vLLM-Omni and bypasses serial STT', async () => {
  const seenBodies = []
  const fakeFetch = async (url, init) => {
    seenBodies.push({ url, body: JSON.parse(init.body) })
    const sse = 'data: {"choices":[{"delta":{"content":"say 收到你的语音啦\\ndone 已通过 Omni 音频直通完成\\n"}}]}\n\ndata: [DONE]\n\n'
    const enc = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode(sse))
        controller.close()
      },
    })
    return { ok: true, status: 200, body: stream }
  }

  const wavB64 = makeFakeWav(640).toString('base64')

  // 1. DashScope 端点 -> data:audio/wav;base64,... + modalities:['text'] + 禁思考
  const rDash = await streamViaExternalHttp({
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: 'sk-test',
    model: 'qwen3-omni-flash',
    system: 'sys',
    turns: [{
      role: 'user',
      text: 'STATE: step=1',
      jpegBase64: Buffer.from('jpg').toString('base64'),
      wavBase64: wavB64,
    }],
    fetchImpl: fakeFetch,
  })
  assert.match(rDash.text, /done 已通过 Omni/)
  const dashBody = seenBodies[0].body
  assert.deepEqual(dashBody.modalities, ['text'])
  assert.equal(dashBody.enable_thinking, false)
  assert.deepEqual(dashBody.thinking, { type: 'disabled' })
  const dashAudio = dashBody.messages[1].content.find((p) => p.type === 'input_audio')
  assert.ok(dashAudio, 'DashScope payload should include input_audio block')
  assert.equal(dashAudio.input_audio.format, 'wav')
  assert.ok(dashAudio.input_audio.data.startsWith('data:audio/wav;base64,'))

  // 2. 自托管 vLLM-Omni 端点 -> 裸 base64 + modalities:['text']
  await streamViaExternalHttp({
    baseUrl: 'http://127.0.0.1:8000/v1',
    apiKey: '',
    model: 'Qwen3-Omni-30B-A3B-Instruct',
    system: 'sys',
    turns: [{
      role: 'user',
      text: 'STATE: step=1',
      jpegBase64: Buffer.from('jpg').toString('base64'),
      wavBase64: wavB64,
    }],
    fetchImpl: fakeFetch,
  })
  const vllmAudio = seenBodies[1].body.messages[1].content.find((p) => p.type === 'input_audio')
  assert.equal(vllmAudio.input_audio.data, wavB64)

  // 3. HTTP /skydive/voice/utterance 在 external + externalOmniAudio=true 时跳过串行 STT，直通 Omni 音频帧
  const root = await mkdtemp(join(tmpdir(), 'dsh-skydive-omni-'))
  const fakeNative = new FakeNative([{}])
  const host = createFakeHost({ sttTranscripts: ['SHOULD_NOT_BE_CALLED'] })
  const omniServer = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      seenBodies.push({ url: req.url, body: JSON.parse(raw) })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: {"choices":[{"delta":{"content":"say 听见你说的话啦\\ndone Omni 直通完成\\n"}}]}\n\ndata: [DONE]\n\n')
    })
  })
  await new Promise((r) => omniServer.listen(0, '127.0.0.1', r))
  const omniPort = omniServer.address().port

  const plugin = apply(host.ctx, {
    root,
    native: fakeNative,
    mode: 'external',
    externalBaseUrl: `http://127.0.0.1:${omniPort}/v1`,
    externalModel: 'qwen3-omni-flash',
    externalOmniAudio: true,
  })
  await plugin.ready

  const apiServer = http.createServer((req, res) => host.routes[0].handler(req, res))
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r))
  const apiPort = apiServer.address().port

  try {
    const utt = await fetch(`http://127.0.0.1:${apiPort}/skydive/voice/utterance`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: makeFakeWav(1600),
    }).then((r) => r.json())

    assert.equal(utt.ok, true)
    assert.equal(utt.intent, 'omni_audio_start')
    assert.equal(utt.stt.provider, 'omni-direct')
    assert.equal(utt.stt.sttMs, 0)
    assert.equal(host.sttCalls.length, 0)

    const finalSnap = await plugin.engine._runPromise
    assert.equal(finalSnap.status, 'completed')
    assert.equal(finalSnap.lastPetReply, '听见你说的话啦')

    const lastPayload = seenBodies.at(-1).body
    const audioPart = lastPayload.messages[1].content.find((p) => p.type === 'input_audio')
    const textPart = lastPayload.messages[1].content.find((p) => p.type === 'text')
    assert.ok(audioPart, 'Omni HTTP request should carry input_audio WAV')
    assert.match(textPart.text, /audio=ATTACHED_LISTEN_NOW/)
  } finally {
    apiServer.close()
    omniServer.close()
    await plugin.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('Regression: abort_approval never deadlocks in awaiting_approval, retarget skips pending risk cleanly, and ignore does not approve or derail', async () => {
  // 1. 复现真实日志故障链：Feishu enter 触发 awaiting_approval -> 语音 abort_approval -> 必须退出到 failed（绝不僵尸死锁在 awaiting_approval）-> 下一句新任务立即起飞！
  const fakeNative1 = new FakeNative([
    { foreground: { process: 'Feishu', title: '飞书', focusIsPassword: false } },
    { foreground: { process: 'explorer', title: '桌面', focusIsPassword: false } },
  ])
  const host1 = createFakeHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 'k enter\n' }],
      [{ type: 'text-delta', text: 'done 已打开桌面简历\n' }],
    ],
  })
  const engine1 = new SkydiveEngine(host1.ctx, {
    native: fakeNative1,
    voiceInterpretImpl: async ({ prompt }) => {
      assert.match(prompt, /STATUS: awaiting_approval/)
      if (prompt.includes('什么')) {
        return JSON.stringify({ intent: 'ignore', newGoal: '', steer: '', reply: '' })
      }
      return JSON.stringify({ intent: 'abort_approval', newGoal: '', steer: '', reply: '好，那先停下来。' })
    },
  })

  let approvalFired = false
  let ignoreRes = null
  let abortPromise = null
  engine1.on('event', (ev) => {
    if (ev.type === 'approval' && !approvalFired) {
      approvalFired = true
      setTimeout(async () => {
        // 先说一句杂音/反问 -> 必须 ignore，绝不批准执行
        ignoreRes = await engine1.handleVoiceText('什么？嗯。')
        assert.equal(ignoreRes.intent, 'ignore')
        assert.equal(engine1.state.status, 'awaiting_approval')
        // 再说终止 -> 必须彻底脱离 awaiting_approval
        abortPromise = engine1.handleVoiceText('这太慢了，先停吧')
      }, 15)
    }
  })

  const ended1 = await engine1.runToCompletion('在飞书发消息')
  const abortRes = await abortPromise
  assert.equal(ended1.status, 'stopped')
  assert.equal(engine1.state.status, 'stopped')
  assert.match(ended1.summary, /用户拒绝高危动作/)
  assert.equal(abortRes?.intent, 'abort_approval')
  assert.equal(fakeNative1.actions.some((a) => a.action === 'key' && a.combo === 'enter'), false)

  // 紧接着直接说全新任务 -> 必须以 direct_full_goal 立刻起飞（不再被僵尸 awaiting_approval 拦截！）
  const nextTask = await engine1.handleVoiceText('帮我打开桌面上的简历文件')
  assert.equal(nextTask.ok, true)
  assert.equal(nextTask.intent, 'start')
  assert.equal(nextTask.routeMode, 'direct_full_goal')
  const ended2 = await engine1._runPromise
  assert.equal(ended2.status, 'completed')
  assert.equal(ended2.summary, '已打开桌面简历')

  // 2. 审批中直接口头切换全新任务（retarget）-> 跳过未批准动作并直接切去执行新目标
  const fakeNative2 = new FakeNative([
    { foreground: { process: 'Feishu', title: '飞书', focusIsPassword: false } },
    { foreground: { process: 'explorer', title: '桌面', focusIsPassword: false } },
  ])
  const host2 = createFakeHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 'k enter\n' }],
      [{ type: 'text-delta', text: 'done 已切换去打开简历\n' }],
    ],
  })
  const engine2 = new SkydiveEngine(host2.ctx, {
    native: fakeNative2,
    voiceInterpretImpl: async () => JSON.stringify({
      intent: 'retarget',
      newGoal: '打开桌面上的简历文件',
      steer: '别发飞书消息了，直接去桌面找简历文件打开',
      reply: '好呀，这就去桌面打开简历～',
    }),
  })
  engine2.on('event', (ev) => {
    if (ev.type === 'approval') {
      setTimeout(() => { engine2.handleVoiceText('桌面是不是有一个简历文件？帮我打开。') }, 15)
    }
  })
  const ended3 = await engine2.runToCompletion('在飞书发消息')
  assert.equal(ended3.status, 'completed')
  assert.equal(ended3.goal, '打开桌面上的简历文件')
  assert.equal(fakeNative2.actions.some((a) => a.action === 'key' && a.combo === 'enter'), false)

  await engine1.dispose()
  await engine2.dispose()
})

test('Soft Barge-in ignores ambient filler speech with ZERO interruption while running, and injects TRAY_RUNNING context', async () => {
  const fakeNative = new FakeNative([
    { openApps: ['msedge(Browser)'], trayApps: ['Weixin(微信)'] },
    { openApps: ['msedge(Browser)'], trayApps: ['Weixin(微信)'] },
  ])

  const host = createFakeHost({
    llmChunksByCall: [
      [
        { type: 'text-delta', text: 'c 920 980\n', delayMs: 60 },
      ],
      [
        { type: 'text-delta', text: 'done 已点击托盘微信图标\n' },
      ],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, {
    native: fakeNative,
    voiceInterpretImpl: async () => JSON.stringify({ intent: 'ignore', newGoal: '', steer: '', reply: '' }),
  })

  const started = await engine.start('打开微信')
  await new Promise((r) => setTimeout(r, 15))
  // 运行中说一句口头禅 -> Soft Barge-in 必须不打断、不 abort 正在进行的 LLM 流！
  const soft = await engine.handleVoiceText('嗯。')
  assert.equal(soft.ok, true)
  assert.equal(soft.intent, 'soft_ignored')
  assert.equal(host.llmCalls[0].signal.aborted, false)

  const snap = await started.promise
  assert.equal(snap.status, 'completed')

  // 验证 TRAY_RUNNING 真实注入给模型（供纯视觉+点击决策）
  const prompt1 = host.llmCalls[0].messages[0].content.at(-1).text
  assert.match(prompt1, /TRAY_RUNNING: Weixin\(微信\)/)

  await engine.dispose()
})

test('Streaming clause pipeline: speculative warmup (0 extra capture), non-blocking planner, zero-abort hot-inject steer, and rolling RECENT_CONTEXT', async () => {
  // 1. Speculative Warmup + 非阻塞异步 Planner（Planner 延迟 350ms，但 Step 1 必须在 <150ms 内抢跑动手！）
  const fakeNative = new FakeNative([
    { foreground: { process: 'explorer', title: 'Desktop', focusIsPassword: false } },
    { foreground: { process: 'Feishu', title: '飞书', focusIsPassword: false } },
    { foreground: { process: 'Feishu', title: '飞书 - 产品群', focusIsPassword: false } },
  ])
  let step1ActionTs = 0
  let plannerDoneTs = 0
  const host = createFakeHost({
    llmChunksByCall: [
      // Step 1: 立即点击飞书并附带 90ms 尾段流，让热注入子句在中途到达
      [
        { type: 'text-delta', text: 'c 200 980\n', delayMs: 5 },
        { type: 'text-delta', text: 'done 已打开飞书\n', delayMs: 80 },
      ],
      // Step 2: 吸收热注入的后续子句完成点第一个群
      [
        { type: 'text-delta', text: 'c 180 220\ndone 已打开飞书并点开第一个群\n' },
      ],
      // Clause #2（独立续句）: 收到 RECENT_CONTEXT 继续输入
      [
        { type: 'text-delta', text: 't 你好\ndone 已输入你好\n' },
      ],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, {
    native: fakeNative,
    planLlmImpl: async () => {
      await new Promise((r) => setTimeout(r, 350))
      plannerDoneTs = performance.now()
      return JSON.stringify(['打开飞书', '选第一个群聊', '输入你好'])
    },
    voiceInterpretImpl: async () => JSON.stringify({
      intent: 'steer',
      newGoal: '',
      steer: '接着点一下左边的第一个群聊',
      reply: '收到，打开后顺手点第一个群～',
    }),
  })
  engine.on('event', (ev) => {
    if (ev.type === 'log' && ev.data?.kind === 'act' && !step1ActionTs) {
      step1ActionTs = performance.now()
    }
  })

  // 开口 140ms 触发预采屏
  const warm = await engine.warmupSpeculativeFrame()
  assert.equal(warm.ok, true)
  assert.equal(warm.warmed, true)
  assert.equal(fakeNative.capIdx, 1)

  const tStart = performance.now()
  const run1 = await engine.start('帮我打开飞书，然后准备看消息并处理后续几步任务')
  // Step 1 复用预采帧，启动瞬间不重复采屏
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(step1ActionTs > 0, 'Step 1 should have already executed first action without waiting 350ms for planner')
  assert.ok((step1ActionTs - tStart) < 200, `Step 1 should not be blocked by slow planner, took ${step1ActionTs - tStart}ms`)

  // 运行中热注入子句 steer：绝不 abort 正在进行的 Step 1 流！
  const hot = await engine.handleVoiceText('顺便帮我点一下左边的第一个群聊')
  assert.equal(hot.ok, true)
  assert.equal(hot.intent, 'steer')
  assert.equal(hot.hotInjected, true)
  assert.equal(host.llmCalls[0].signal.aborted, false)

  const snap1 = await run1.promise
  assert.equal(snap1.status, 'completed')
  assert.ok(plannerDoneTs === 0 || step1ActionTs < plannerDoneTs, 'Step 1 action must fire BEFORE slow planner resolves')
  // Step 2 必须收到 LIVE_USER_VOICE 且 Step 1 的 done 被推迟以承接热注入子句
  const prompt2 = host.llmCalls[1].messages[0].content.at(-1).text
  assert.match(prompt2, /LIVE_USER_VOICE.*接着点一下左边的第一个群聊/)
  assert.ok(snap1.history.some((h) => h.kind === 'voice_hot_inject'))
  assert.ok(snap1.history.some((h) => h.kind === 'defer_done_for_voice'))

  // 2. 上一段完成后，紧接着说下一句（Clause #2）：必须自动带上 RECENT_CONTEXT 连贯上下文！
  const run2 = await engine.handleVoiceText('输入你好')
  assert.equal(run2.ok, true)
  assert.equal(run2.intent, 'start')
  const snap2 = await engine._runPromise
  assert.equal(snap2.status, 'completed')
  const prompt3 = host.llmCalls[2].messages[0].content.at(-1).text
  assert.match(prompt3, /RECENT_CONTEXT: Just finished "帮我打开飞书/)

  await engine.dispose()
})

test('General context-grounded ASR repair, idle noise ignore, and clarify -> confirm flow (zero hardcoded apps)', async () => {
  const sampleCap = {
    foreground: { process: 'chrome', title: 'Workspace Hub - Chrome', focusIsPassword: false },
    openApps: ['chrome(Workspace Hub)', 'code(Editor)'],
    trayApps: ['chat(Messenger)'],
    elements: [
      { id: 1, r: 'TabItem', n: 'Alpha Studio', x: 180, y: 20 },
      { id: 2, r: 'Button', n: 'Build Mode', x: 420, y: 120 },
      { id: 3, r: 'Button', n: 'Build Mode', x: 425, y: 120 }, // duplicate should be deduped
    ],
  }
  const sc = buildScreenContextForVoice(sampleCap)
  assert.match(sc, /fg=chrome "Workspace Hub - Chrome"/)
  assert.match(sc, /open_apps=\[chrome\(Workspace Hub\), code\(Editor\)\]/)
  assert.match(sc, /visible_labels=\[Alpha Studio \| Build Mode\]/)

  const seenPrompts = []
  const fakeNative = new FakeNative([sampleCap, sampleCap, sampleCap])
  const host = createFakeHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 'c #1\ndone 已切到 Alpha Studio 并打开 Build Mode\n' }],
      [{ type: 'text-delta', text: 'c #2\ndone 已按确认结果打开目标\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, {
    native: fakeNative,
    voiceInterpretImpl: async ({ prompt }) => {
      seenPrompts.push(prompt)
      if (prompt.includes('来你就这样方向了嗯')) {
        return JSON.stringify({ intent: 'ignore', newGoal: '', steer: '', reply: '' })
      }
      if (prompt.includes('打开阿尔法必得')) {
        assert.match(prompt, /SCREEN_CONTEXT:.*Alpha Studio \| Build Mode/)
        return JSON.stringify({
          intent: 'start',
          newGoal: '切换到 Alpha Studio 标签页并打开 Build Mode',
          steer: '',
          reply: '收到，帮你切到 Alpha Studio 打开 Build Mode～',
        })
      }
      if (prompt.includes('STATUS: awaiting_clarification')) {
        assert.match(prompt, /PENDING_CLARIFICATION:.*suggestedGoal="打开 Build Mode"/)
        return JSON.stringify({
          intent: 'start',
          newGoal: '打开 Build Mode',
          steer: '',
          reply: '好哒，这就打开 Build Mode～',
        })
      }
      if (prompt.includes('打开那个模糊糊的东西')) {
        return JSON.stringify({
          intent: 'clarify',
          newGoal: '打开 Build Mode',
          steer: '',
          reply: '没太听清，你是想打开 Build Mode 吗？',
        })
      }
      return JSON.stringify({ intent: 'ignore', newGoal: '', steer: '', reply: '' })
    },
  })

  // 预热帧提供实时屏幕上下文
  await engine.warmupSpeculativeFrame()

  // 1. 空闲态环境杂音 -> ignore，零误起飞、零动作
  const rNoise = await engine.handleVoiceText('来你就这样方向了嗯。')
  assert.equal(rNoise.intent, 'ignore')
  assert.equal(engine.state.status, 'idle')
  assert.equal(fakeNative.actions.length, 0)

  // 2. 音近错字结合实时 SCREEN_CONTEXT 通用纠错后直接执行，且注入 GOAL_SOURCE=voice_asr
  const rRepair = await engine.handleVoiceText('打开阿尔法必得')
  assert.equal(rRepair.intent, 'start')
  assert.equal(rRepair.goal, '切换到 Alpha Studio 标签页并打开 Build Mode')
  const snap1 = await engine._runPromise
  assert.equal(snap1.status, 'completed')
  const visualPrompt1 = host.llmCalls[0].messages[0].content.at(-1).text
  assert.match(visualPrompt1, /GOAL_SOURCE: voice_asr \(repaired from raw_asr="打开阿尔法必得"\)/)

  // 3. 低置信度模糊语音 -> clarify 反问确认（绝不盲跑乱点），确认后再起飞！
  const rClarify = await engine.handleVoiceText('打开那个模糊糊的东西')
  assert.equal(rClarify.intent, 'clarify')
  assert.equal(rClarify.suggestedGoal, '打开 Build Mode')
  assert.equal(engine.state.lastPetReply, '没太听清，你是想打开 Build Mode 吗？')
  assert.equal(host.llmCalls.length, 1) // 绝没有盲目触发视觉执行！

  const rConfirm = await engine.handleVoiceText('对，就是那个')
  assert.equal(rConfirm.intent, 'start')
  assert.equal(rConfirm.goal, '打开 Build Mode')
  const snap2 = await engine._runPromise
  assert.equal(snap2.status, 'completed')

  await engine.dispose()
})
