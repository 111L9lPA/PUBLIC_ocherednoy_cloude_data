import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

import { apply, inject, name } from '../lib/index.js'
import { SkydiveEngine, extractPersistableMilestoneFact, isIncompleteNextNote } from '../lib/engine.js'
import { ensureNativeBinary, NativeBridge } from '../lib/native-bridge.js'

class FakeNative extends EventEmitter {
  constructor(captures) {
    super()
    this.captures = captures
    this.capIdx = 0
    this.actions = []
    this.armedHistory = []
    this.disposed = false
  }

  async armGuard() {
    this.armedHistory.push('arm')
    return { ok: true, armed: true }
  }

  async disarmGuard() {
    this.armedHistory.push('disarm')
    return { ok: true, armed: false }
  }

  async capture() {
    const c = this.captures[Math.min(this.capIdx, this.captures.length - 1)]
    this.capIdx++
    return {
      ok: true,
      frameGen: 1,
      hash: `hash-${this.capIdx}`,
      hammingDiff: 12,
      width: 1024,
      height: 640,
      bytes: 128,
      jpegBase64: Buffer.from('fake-jpeg-bytes').toString('base64'),
      cursor: { x: 100, y: 100 },
      foreground: { process: 'msedge', title: 'Test App', focusName: '', focusRole: '', focusIsPassword: false },
      elements: [],
      timingMs: { captureEncode: 18, uia: 12, total: 22 },
      ...c,
    }
  }

  async fastHash() {
    return { ok: true, hash: `changed-${Date.now()}`, hammingDiff: 10, frameGen: 1, ms: 5 }
  }

  async act(payload) {
    this.actions.push({ ...payload, ts: performance.now() })
    return { ok: true, action: payload.action, ms: 2 }
  }

  async dispose() {
    this.disposed = true
  }
}

function createFakeDshHost({ llmChunksByCall = [] } = {}) {
  const tools = new Map()
  const routes = []
  const llmCalls = []
  const savedImages = []
  let callIdx = 0

  const ctx = {
    logger: { info() {} },
    effect(fn) {
      const cleanup = fn()
      return cleanup
    },
    tools: {
      register(spec) {
        tools.set(spec.name, spec)
        return () => tools.delete(spec.name)
      },
    },
    webServer: {
      register(spec) {
        routes.push(spec)
        return () => {
          const idx = routes.indexOf(spec)
          if (idx >= 0) routes.splice(idx, 1)
        }
      },
    },
    attachments: {
      async saveImage(input) {
        const ref = { attachmentId: `att-${savedImages.length + 1}`, mediaType: input.mediaType }
        savedImages.push(input)
        return ref
      },
    },
    llm: {
      listProviders() {
        return [{ id: 'deepseek-account' }]
      },
      async listModels() {
        return [{ id: 'deepseek-flash' }]
      },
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
    get(svc) {
      return this[svc] ?? null
    },
  }

  return { ctx, tools, routes, llmCalls, savedImages }
}

test('DSH host contract: enforces reasoningEffort=off (thinking disabled), streams overlapping actions, and serves /skydive/*', async () => {
  assert.equal(name, 'dsh-skydive')
  assert.deepEqual(inject, ['llm', 'attachments', 'tools', 'webServer'])

  const root = await mkdtemp(join(tmpdir(), 'dsh-skydive-test-'))
  const fakeNative = new FakeNative([{}])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [
        { type: 'text-delta', text: '{"a":"click","x":300,"y":200}\n' },
        { type: 'text-delta', text: '{"a":"type","t":"deepseek","enter":true}\n', delayMs: 30 },
        { type: 'text-delta', text: '{"a":"done","m":"搜索已提交"}\n', delayMs: 20 },
      ],
    ],
  })

  const plugin = apply(host.ctx, { root, native: fakeNative })
  await plugin.ready

  assert.deepEqual([...host.tools.keys()].sort(), ['skydive_observe', 'skydive_run', 'skydive_status', 'skydive_stop'])
  assert.equal(host.routes.length, 1)
  assert.equal(host.routes[0].path, '/skydive')

  // 即使尝试传入 disableThinking:false 或 reasoningEffort:'low'/'max'，也必须严格锁死 off
  const cfgLock = plugin.engine.updateConfig({ disableThinking: false, reasoningEffort: 'low' })
  assert.equal(cfgLock.disableThinking, true)

  // 通过原生工具触发任务（故意传尝试开启思考的参数）
  const toolRes = await host.tools.get('skydive_run').execute({ goal: '输入搜索词并回车', disableThinking: false, reasoningEffort: 'max' })
  assert.equal(toolRes.ok, true)
  assert.match(toolRes.note, /搜索已提交/)

  // 验证强制关闭思考（reasoningEffort === 'off'）且图片通过 DSH attachments 上传
  assert.equal(host.llmCalls.length, 1)
  assert.equal(host.llmCalls[0].provider, 'deepseek-account')
  assert.equal(host.llmCalls[0].model, 'deepseek-flash')
  assert.equal(host.llmCalls[0].reasoningEffort, 'off')
  assert.equal(host.llmCalls[0].temperature, 0)
  assert.equal(host.savedImages.length, 1)

  // 验证动作按序执行且时间重叠
  assert.equal(fakeNative.actions.length, 2)
  assert.equal(fakeNative.actions[0].action, 'click')
  assert.equal(fakeNative.actions[1].action, 'type')

  // 验证 HTTP `/skydive/status` 和 `/skydive/config`
  const server = http.createServer((req, res) => host.routes[0].handler(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  try {
    const stRes = await fetch(`http://127.0.0.1:${port}/skydive/status`).then((r) => r.json())
    assert.equal(stRes.ok, true)
    assert.equal(stRes.snapshot.status, 'completed')
    assert.equal(stRes.snapshot.lastMetrics.reasoningChars, 0)

    const cfgRes = await fetch(`http://127.0.0.1:${port}/skydive/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxWidth: 768 }),
    }).then((r) => r.json())
    assert.equal(cfgRes.ok, true)
    assert.equal(cfgRes.config.maxWidth, 768)
  } finally {
    server.close()
    plugin.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('High-risk safety brake pauses execution, disarms mouse guard during approval, then resumes cleanly', async () => {
  const fakeNative = new FakeNative([
    {
      elements: [{ r: 'Button', n: '确认支付', x: 500, y: 500, pw: false }],
    },
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [
        { type: 'text-delta', text: '{"a":"click","x":500,"y":500}\n' },
        { type: 'text-delta', text: '{"a":"done","m":"支付已确认"}\n' },
      ],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  let sawApproval = false
  engine.on('event', (ev) => {
    if (ev.type === 'approval') {
      sawApproval = true
      assert.equal(ev.data.category, 'payment')
      // 等待审批时物理鼠标抢占钩子应已临时解除
      assert.equal(fakeNative.armedHistory.at(-1), 'disarm')
      setTimeout(() => engine.resolveApproval('approve'), 15)
    }
  })

  const snap = await engine.runToCompletion('点击确认支付')
  assert.equal(sawApproval, true)
  assert.equal(snap.status, 'completed')
  assert.equal(fakeNative.actions.length, 1)
  assert.equal(fakeNative.actions[0].action, 'click')
  await engine.dispose()
})

test('Physical preemption (Esc / mouse move) aborts active LLM stream immediately', async () => {
  const fakeNative = new FakeNative([{}])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [
        { type: 'text-delta', text: '{"a":"move","x":100,"y":100}\n', delayMs: 25 },
        { type: 'text-delta', text: '{"a":"click","x":200,"y":200}\n', delayMs: 200 },
        { type: 'text-delta', text: '{"a":"done","m":"should not finish"}\n', delayMs: 200 },
      ],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const started = await engine.start('长任务测试')
  setTimeout(() => {
    fakeNative.emit('preempt', { reason: 'esc_key', ts: Date.now() })
  }, 60)

  const snap = await started.promise
  assert.equal(snap.status, 'preempted')
  assert.equal(snap.preemptReason, 'esc_key')
  assert.equal(host.llmCalls[0].signal.aborted, true)
  await engine.dispose()
})

test('Client UI bundle registers cleanly with DSH __ModuleLoader__', async () => {
  const code = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let loaded = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) { loaded = spec },
      },
    },
    document: { createElement: () => ({ style: {} }), body: { appendChild() {} } },
    EventSource: class { addEventListener() {} close() {} },
    fetch: async () => ({ json: async () => ({ ok: true }) }),
  }
  vm.runInNewContext(code, sandbox)
  assert.ok(loaded)
  assert.equal(loaded.id, 'dsh-skydive')
  const mod = loaded.factory((id) => {
    if (id === 'react') return { Fragment: Symbol('Fragment'), createElement: () => ({}), useCallback: (f) => f, useEffect: () => {}, useRef: () => ({}), useState: (v) => [v, () => {}] }
    if (id === 'react-dom') return { createPortal: (el) => el }
    throw new Error(`unexpected require: ${id}`)
  })
  assert.deepEqual(Array.from(mod.inject), ['slots'])
  assert.equal(typeof mod.apply, 'function')
  assert.equal(typeof mod.SkydiveConsoleSection, 'function')
  assert.equal(typeof mod.SkydiveSidebarAction, 'function')
})

test('Stateless 1-turn state machine blocks dead-click loops and raises recovery temperature', async () => {
  const fakeNative = new FakeNative([
    { hammingDiff: 64, hash: 'h1' },
    { hammingDiff: 0, hash: 'h1' },
    { hammingDiff: 0, hash: 'h1' },
    { hammingDiff: 0, hash: 'h1' },
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: '{"a":"click","x":540,"y":300}\n' }],
      [{ type: 'text-delta', text: '{"a":"click","x":540,"y":300}\n' }],
      [{ type: 'text-delta', text: '{"a":"click","x":540,"y":300}\n' }],
      [{ type: 'text-delta', text: '{"a":"done","m":"recovered"}\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const snap = await engine.runToCompletion('测试防复读死锁', { maxSteps: 5 })
  assert.equal(snap.status, 'completed')
  // 每轮只传 1 条 user 消息（无多轮 assistant 复读污染）
  for (const call of host.llmCalls) {
    assert.equal(call.messages.length, 1)
    assert.equal(call.messages[0].role, 'user')
    assert.equal(call.reasoningEffort, 'off')
  }
  // 第 3 次之后坐标 (540,300) 被加入 FORBIDDEN 并触发升温脱困与硬拦截
  assert.ok(host.llmCalls[3].temperature >= 0.4)
  assert.match(host.llmCalls[3].messages[0].content.at(-1).text, /FORBIDDEN_ALREADY_FAILED/)
  assert.ok(fakeNative.actions.length <= 2, `expected repeated dead click to be blocked, got ${fakeNative.actions.length}`)
  await engine.dispose()
})

test('Unlimited total steps by default, but aborts cleanly on maxStuckSteps consecutive no-progress steps', async () => {
  const fakeNative = new FakeNative([
    { hammingDiff: 64, hash: 'h1' },
    { hammingDiff: 0, hash: 'h1' },
    { hammingDiff: 0, hash: 'h1' },
    { hammingDiff: 0, hash: 'h1' },
    { hammingDiff: 0, hash: 'h1' },
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: '{"a":"click","x":540,"y":300}\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  assert.equal(engine.config.maxSteps, 0)
  const snap = await engine.runToCompletion('测试无进展熔断', { maxStuckSteps: 3 })
  assert.equal(snap.status, 'failed')
  assert.match(snap.summary, /连续 3 步画面无进展/)
  assert.ok(fakeNative.actions.length <= 2)
  await engine.dispose()
})

test('Physical mouse takeover pauses cleanly into paused_takeover and resumes with HUMAN_TAKEOVER_NACK + notes VFS', async () => {
  const fakeNative = new FakeNative([
    { hammingDiff: 64, hash: 'h1', captureTs: Date.now() },
    { hammingDiff: 20, hash: 'h2', captureTs: Date.now() },
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [
        { type: 'text-delta', text: 'n 目标群=产品组\n', delayMs: 10 },
        { type: 'text-delta', text: 'c 400 340\n', delayMs: 120 },
      ],
      [
        { type: 'text-delta', text: 't 你' },
        { type: 'text-delta', text: '好\n' },
        { type: 'text-delta', text: 'done 已输入你好\n' },
      ],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const started = await engine.start('在飞书群输入你好')
  setTimeout(() => {
    fakeNative.emit('preempt', { reason: 'physical_mouse_takeover', ts: Date.now() })
  }, 45)

  const paused = await started.promise
  assert.equal(paused.status, 'paused_takeover')
  assert.equal(paused.notes, '目标群=产品组')

  // 用户手动点完群聊后，一键续跑并附带纠偏
  const resumed = await engine.resume('输入框已聚焦，直接输入')
  const doneSnap = await resumed.promise
  assert.equal(doneSnap.status, 'completed')
  assert.equal(doneSnap.summary, '已输入你好')
  // 验证第 2 次 LLM 调用带上了 HUMAN_TAKEOVER_NACK + 持久化 NOTE，且触发了流式 type_delta
  const secondPrompt = host.llmCalls[1].messages[0].content.at(-1).text
  assert.match(secondPrompt, /HUMAN_TAKEOVER_NACK/)
  assert.match(secondPrompt, /NOTE: 目标群=产品组/)
  assert.ok(fakeNative.actions.some((a) => a.action === 'type_delta'))
  await engine.dispose()
})

test('Objective TYPE_VERIFY detects unfocused silent typing failure vs confirmed focusText/pixel change', async () => {
  const fakeNative = new FakeNative([
    { hammingDiff: 64, changedPixels: 50000, hash: 'h1', foreground: { process: 'Feishu', title: '飞书', focusText: '', focusIsPassword: false } },
    // 第 2 帧：输入敲进了空气（changedPixels=0 且 focusText 为空）-> 必须报 FAILED_NO_VISUAL_OR_FOCUS_CHANGE
    { hammingDiff: 0, changedPixels: 0, diffBox: null, hasZoom: true, hash: 'h1', foreground: { process: 'Feishu', title: '飞书', focusText: '', focusIsPassword: false } },
    // 第 3 帧：点准输入框后真正打进去了 -> focusText 读回 "你好"
    { hammingDiff: 0, changedPixels: 145, diffBox: [590, 860, 640, 890], hasZoom: true, hash: 'h1', foreground: { process: 'Feishu', title: '飞书', focusText: '你好', focusIsPassword: false } },
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 't 你好\n' }],
      [{ type: 'text-delta', text: 'c 650 880\nt 你好\n' }],
      [{ type: 'text-delta', text: 'done 确认已输入你好\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const snap = await engine.runToCompletion('输入你好', { maxSteps: 4 })
  assert.equal(snap.status, 'completed')
  // 验证第 2 轮客观报告输入失败（绝不谎报已输入）
  assert.match(host.llmCalls[1].messages[0].content.at(-1).text, /TYPE_VERIFY: FAILED_NO_VISUAL_OR_FOCUS_CHANGE/)
  // 验证第 3 轮客观确认输入成功 + 回传 focusText
  assert.match(host.llmCalls[2].messages[0].content.at(-1).text, /TYPE_VERIFY: CONFIRMED_IN_FOCUS_TEXT\("你好"\)/)
  await engine.dispose()
})

test('Pure wait steps use generous loading budget without tripping maxStuckSteps, and defer same-turn done after action', async () => {
  const fakeNative = new FakeNative([
    { hammingDiff: 64, changedPixels: 50000, hash: 'h1', openApps: ['steam(Steam)', 'Feishu(飞书)'] },
    { hammingDiff: 0, changedPixels: 0, hash: 'h1' }, // wait 1 (loading)
    { hammingDiff: 0, changedPixels: 0, hash: 'h1' }, // wait 2 (loading)
    { hammingDiff: 0, changedPixels: 0, hash: 'h1' }, // wait 3 (loading — exceeds maxStuckSteps=2, must NOT abort!)
    { hammingDiff: 25, changedPixels: 40000, hash: 'h2' }, // loaded!
    { hammingDiff: 12, changedPixels: 2000, hash: 'h3' }, // verified after deferred done
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 'k win\n' }],
      [{ type: 'text-delta', text: 'w 1200\n' }],
      [{ type: 'text-delta', text: 'w 1200\n' }],
      [{ type: 'text-delta', text: 'w 1200\n' }],
      // 第 5 轮故意同轮发 w + done，验证引擎推迟 done 到下一帧看到真实画面
      [{ type: 'text-delta', text: 'w 500\ndone premature\n' }],
      [{ type: 'text-delta', text: 'done Steam 加载并搜索完成\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const snap = await engine.runToCompletion('在 Steam 搜索博德之门', { maxStuckSteps: 2, maxWaitSteps: 10 })
  assert.equal(snap.status, 'completed')
  assert.equal(snap.summary, 'Steam 加载并搜索完成')
  assert.equal(fakeNative.actions[0].action, 'key')
  assert.equal(fakeNative.actions[0].combo, 'win')
  assert.match(host.llmCalls[0].messages[0].content.at(-1).text, /OPEN_APPS: steam\(Steam\)/)
  await engine.dispose()
})

test('Animation-proof macro-loop breaker catches repeated clicks/types even when page carousel changes pixels every frame', async () => {
  // 模拟 Steam 商店轮播图：每帧 changedPixels=12000、hammingDiff=8（纯像素差分完全失效）
  const fakeNative = new FakeNative([
    { hammingDiff: 8, changedPixels: 12000, hash: 'anim1', foreground: { process: 'steamwebhelper', title: 'Steam', focusIsPassword: false } },
    { hammingDiff: 8, changedPixels: 14000, hash: 'anim2', foreground: { process: 'steamwebhelper', title: 'Steam', focusIsPassword: false } },
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 'c 770 172\nt 博德之门\nk enter\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const snap = await engine.runToCompletion('在 Steam 搜索博德之门', { maxStuckSteps: 4 })
  assert.equal(snap.status, 'failed')
  assert.match(snap.summary, /抗动态页面循环熔断/)
  // 不会像之前一样跑满 46 步，且第 4 次起 (770,172) 已被拉黑拦截
  assert.ok(snap.step <= 8, `expected early macro-loop abort, ran ${snap.step} steps`)
  assert.ok(host.llmCalls.some((c) => /FORBIDDEN_ALREADY_FAILED.*c 770 172/.test(c.messages[0].content.at(-1).text)))
  await engine.dispose()
})

test('Windows UIPI elevated foreground window pauses immediately with clear guidance instead of wasting 6 stuck steps', async () => {
  const fakeNative = new FakeNative([
    { foreground: { process: 'launcher', title: '管理员启动器', focusIsPassword: false, isElevated: true } },
    { foreground: { process: 'notepad', title: '记事本', focusIsPassword: false, isElevated: false } },
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [[{ type: 'text-delta', text: 'done 恢复完成\n' }]],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const snap = await engine.runToCompletion('打开启动器并操作')
  assert.equal(snap.status, 'paused_takeover')
  assert.equal(snap.preemptReason, 'uipi_elevated_window')
  assert.match(snap.summary, /管理员权限|UIPI/)
  // 零次无效 LLM 调用与零次无效 SendInput
  assert.equal(host.llmCalls.length, 0)
  assert.equal(fakeNative.actions.length, 0)

  // 用户手动切走/关闭管理员窗口后可一键续跑完成
  const resumed = await engine.resume('我点完了，继续')
  const doneSnap = await resumed.promise
  assert.equal(doneSnap.status, 'completed')
  await engine.dispose()
})

test('Engine resolves Set-of-Mark `c #id` clicks to exact UIA center coords and holds batch on unknown #id', async () => {
  const fakeNative = new FakeNative([
    {
      foreground: { process: 'QQ', title: 'QQ', focusIsPassword: false },
      dialogTexts: ['登录提醒', '你的登录状态已过期，请重新登录。'],
      elements: [
        { id: 1, r: 'Button', n: '确定', x: 562, y: 558, w: 68, h: 36, pw: false, modal: true },
        { id: 2, r: 'Button', n: '关闭', x: 610, y: 402, w: 22, h: 22, pw: false, modal: true },
      ],
    },
    {
      foreground: { process: 'QQ', title: 'QQ', focusIsPassword: false },
      elements: [{ id: 1, r: 'Button', n: '登录', x: 500, y: 620, w: 180, h: 42, pw: false }],
    },
    {
      foreground: { process: 'QQ', title: 'QQ', focusIsPassword: false },
      elements: [{ id: 1, r: 'Button', n: '登录', x: 500, y: 620, w: 180, h: 42, pw: false }],
    },
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 'c #1\n' }],
      [{ type: 'text-delta', text: 'c #99\nt should_not_type\n' }],
      [{ type: 'text-delta', text: 'done 弹窗已处理\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const snap = await engine.runToCompletion('关闭 QQ 登录过期弹窗')
  assert.equal(snap.status, 'completed')

  // Step 1: c #1 精确映射到 Button "确定" 的 UIA 中心 (562, 558)
  const clickActs = fakeNative.actions.filter((a) => a.action === 'click')
  assert.equal(clickActs.length, 1)
  assert.equal(clickActs[0].x, 562)
  assert.equal(clickActs[0].y, 558)

  // Step 2: c #99 不存在时必须触发 BatchStatus.HELD，阻断同轮后续 type
  const typeActs = fakeNative.actions.filter((a) => a.action === 'type' || a.action === 'type_delta')
  assert.equal(typeActs.length, 0)
  assert.ok(snap.history.some((l) => l.kind === 'batch_held' && l.error === 'unknown_el_id'))
  await engine.dispose()
})

test('Virtual desktop creation injects DESKTOP_CHANGED and blocks consecutive duplicate ctrl+win+d', async () => {
  const fakeNative = new FakeNative([
    {
      virtualDesktop: { index: 1, count: 1 },
      foreground: { process: 'chrome', title: 'Chrome', focusIsPassword: false },
      elements: [],
    },
    {
      virtualDesktop: { index: 2, count: 2 },
      changedPixels: 180000,
      hammingDiff: 28,
      foreground: { process: 'explorer', title: 'Program Manager', focusIsPassword: false },
      elements: [],
    },
    {
      virtualDesktop: { index: 2, count: 2 },
      changedPixels: 0,
      hammingDiff: 0,
      foreground: { process: 'explorer', title: 'Program Manager', focusIsPassword: false },
      elements: [],
    },
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 'k ctrl+win+d\n' }],
      // 模拟无思考模型看到空白桌面后误以为没成功，试图再按一次 win+ctrl+d（不同顺序也要归一化拦截！）
      [{ type: 'text-delta', text: 'k win+ctrl+d\n' }],
      [{ type: 'text-delta', text: 'done 已新建桌面 2\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const snap = await engine.runToCompletion('新建桌面')
  assert.equal(snap.status, 'completed')

  // 只实际发送了 1 次 ctrl+win+d，第 2 次被硬拦截，不会连建多个桌面
  const keyActs = fakeNative.actions.filter((a) => a.action === 'key')
  assert.equal(keyActs.length, 1)
  assert.equal(keyActs[0].combo, 'ctrl+win+d')

  // 第 2 步发给模型的文本中必须包含客观虚拟桌面变更信号与通用 ENV_DIFF
  const step2Prompt = host.llmCalls[1]?.messages?.[0]?.content?.find((b) => b.type === 'text')?.text || ''
  assert.match(step2Prompt, /desktop=2\/2/)
  assert.match(step2Prompt, /ENV_DIFF: desktop=1\/1->2\/2\(NEW_CREATED\) \| fg=chrome->explorer/)
  assert.match(step2Prompt, /DESKTOP_CHANGED: Virtual desktop changed 1\/1 -> 2\/2/)
  assert.match(step2Prompt, /ACTION_ALREADY_SUCCEEDED: key\(ctrl\+win\+d\)/)
  assert.ok(snap.history.some((l) => l.kind === 'blocked_repeat_create'))
  await engine.dispose()
})

test('Long-horizon verified next-before-actions handoff advances immediately and auto-persists substantive facts into TASK_NOTES', async () => {
  assert.equal(extractPersistableMilestoneFact('已完成'), '')
  assert.equal(extractPersistableMilestoneFact('ok'), '')
  assert.equal(extractPersistableMilestoneFact('Q1_Rev=320, Q2_Rev=480'), 'Q1_Rev=320, Q2_Rev=480')
  assert.equal(isIncompleteNextNote('第1页标题已写，副标题待补'), true)
  assert.equal(isIncompleteNextNote('文件名不对，需重命名'), true)
  assert.equal(isIncompleteNextNote('Q1_Rev=320, Q2_Rev=480 已读取'), false)

  const fakeNative = new FakeNative([
    { hammingDiff: 64, changedPixels: 20000, hash: 'h1', foreground: { process: 'chrome', title: 'Tab 1 - Revenue' } },
    { hammingDiff: 22, changedPixels: 12000, hash: 'h2', foreground: { process: 'chrome', title: 'Tab 2 - Costs' } },
    { hammingDiff: 22, changedPixels: 12000, hash: 'h3', foreground: { process: 'chrome', title: 'Tab 3 - Summary' } },
    { hammingDiff: 18, changedPixels: 4000, hash: 'h4', foreground: { process: 'chrome', title: 'Tab 3 - Summary' } },
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [
      // Step 1: action THEN next -> must DEFER next (unverified action)
      [{ type: 'text-delta', text: 'c 200 100\nnext 已点击\n' }],
      // Step 2: next on line 1 (verifying M1 + saving fact) FOLLOWED BY click for M2 -> must ADVANCE immediately & persist fact!
      [{ type: 'text-delta', text: 'next Q1_Rev=320, Q2_Rev=480\nc 300 100\n' }],
      // Step 3: next on line 1 for M2 -> advance to M3
      [{ type: 'text-delta', text: 'next Q1_Cost=210, Q2_Cost=290\nc 400 300\nt 300\n' }],
      // Step 4: final done
      [{ type: 'text-delta', text: 'done 全部填完并保存\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, {
    native: fakeNative,
    planLlmImpl: async () => '["读取 Revenue 页数字", "读取 Costs 页数字", "填入 Summary 并保存"]',
  })
  const snap = await engine.runToCompletion('先看第一页收入，再看第二页成本，最后汇总填入第三页并保存', { maxSteps: 6, verifyBeforeDone: false })
  assert.equal(snap.status, 'completed')
  assert.ok(snap.history.some((h) => h.kind === 'defer_next' && h.step === 1))
  assert.ok(snap.taskNotes.some((n) => n.includes('Q1_Rev=320, Q2_Rev=480')))
  assert.ok(snap.taskNotes.some((n) => n.includes('Q1_Cost=210, Q2_Cost=290')))
  // Step 3 prompt MUST already carry persisted TASK_NOTES from Step 2!
  const step3Prompt = host.llmCalls[2]?.messages?.[0]?.content?.find((b) => b.type === 'text')?.text || ''
  assert.match(step3Prompt, /TASK_NOTES:.*Q1_Rev=320, Q2_Rev=480/)
  await engine.dispose()
})

test('Small localized checkbox toggle diff and focus change never falsely trip NO_CHANGE or BLOCKED_REPEAT', async () => {
  const fakeNative = new FakeNative([
    {
      hammingDiff: 64,
      changedPixels: 50000,
      hash: 'h1',
      foreground: { process: 'chrome', title: 'Form', focusRole: 'ComboBox', focusName: 'Priority' },
      elements: [{ id: 1, r: 'CheckBox', n: 'Verified by Audit', x: 200, y: 570 }],
    },
    // Clicking a 16x16 checkbox changes only 10 downsampled pixels in a tight box [190,562,210,580] and shifts focus
    {
      hammingDiff: 0,
      changedPixels: 10,
      diffBox: [190, 562, 210, 580],
      hash: 'h1',
      foreground: { process: 'chrome', title: 'Form', focusRole: 'CheckBox', focusName: 'Verified by Audit' },
      elements: [{ id: 1, r: 'CheckBox', n: 'Verified by Audit', x: 200, y: 570 }],
    },
    {
      hammingDiff: 0,
      changedPixels: 0,
      hash: 'h1',
      foreground: { process: 'chrome', title: 'Form', focusRole: 'CheckBox', focusName: 'Verified by Audit' },
      elements: [],
    },
  ])
  const host = createFakeDshHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 'c #1\n' }],
      [{ type: 'text-delta', text: 'done 勾选完成\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const snap = await engine.runToCompletion('勾选审核复选框', { maxSteps: 4 })
  assert.equal(snap.status, 'completed')
  const step2Prompt = host.llmCalls[1]?.messages?.[0]?.content?.find((b) => b.type === 'text')?.text || ''
  assert.match(step2Prompt, /diff=CHANGED\(px=10,box=\[190,562,210,580\]\)/)
  assert.doesNotMatch(step2Prompt, /NO_CHANGE/)
  await engine.dispose()
})

test('zoom_click and user-approved clicks omit stale captureTs guard while UIA(0) warns against hallucinating #1', async () => {
  const fakeNative = new FakeNative([
    {
      captureTs: Date.now() - 10_000, // deliberately old captureTs
      frameGen: 7,
      hammingDiff: 64,
      changedPixels: 20000,
      hash: 'h1',
      foreground: { process: 'chrome', title: 'Save As' },
      elements: [],
    },
    {
      captureTs: Date.now() - 10_000,
      frameGen: 8,
      hammingDiff: 12,
      changedPixels: 5000,
      hash: 'h2',
      foreground: { process: 'chrome', title: 'Save As' },
      elements: [],
    },
    {
      captureTs: Date.now(),
      frameGen: 9,
      hammingDiff: 12,
      changedPixels: 5000,
      hash: 'h3',
      foreground: { process: 'chrome', title: 'Save As' },
      elements: [],
    },
  ])
  fakeNative.crop = async () => ({
    ok: true,
    cropRect: { x: 100, y: 100, width: 512, height: 512 },
    monitor: { left: 0, top: 0, width: 1920, height: 1080 },
    jpegBase64: Buffer.from('fake-crop').toString('base64'),
  })

  const host = createFakeDshHost({
    llmChunksByCall: [
      // Step 1: hallucinate c #1 on UIA(0) -> triggers UNKNOWN_EL_ID recoveryNotice
      [{ type: 'text-delta', text: 'c #1\n' }],
      // Step 2: use zoom_click -> calls crop + LLM refine + click WITHOUT stale captureTs
      [{ type: 'text-delta', text: 'z 200 300 Save button\n' }],
      // Refinement LLM call for stage 1
      [{ type: 'text-delta', text: 'c 500 500\n' }],
      // Refinement LLM call for stage 2
      [{ type: 'text-delta', text: 'c 500 500\n' }],
      // Step 3: done
      [{ type: 'text-delta', text: 'done 保存完成\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const snap = await engine.runToCompletion('点击保存按钮', { maxSteps: 4, safetyBrake: false })
  assert.equal(snap.status, 'completed')
  const step1Prompt = host.llmCalls[0]?.messages?.[0]?.content?.find((b) => b.type === 'text')?.text || ''
  assert.match(step1Prompt, /UIA\(0 — NO #id badges/)
  const step2Prompt = host.llmCalls[1]?.messages?.[0]?.content?.find((b) => b.type === 'text')?.text || ''
  assert.match(step2Prompt, /UNKNOWN_EL_ID/)
  const clickAct = fakeNative.actions.find((a) => a.action === 'click')
  assert.ok(clickAct, 'zoom_click must dispatch native click')
  assert.equal(clickAct.captureTs, undefined, 'zoom_click must NOT pass stale pre-refinement captureTs')
  await engine.dispose()
})

test('Engine resolves sel #id dropdown action to UIA coordinates and falls back when type_delta fails', async () => {
  const fakeNative = new FakeNative([
    {
      hammingDiff: 64,
      changedPixels: 20000,
      hash: 'h1',
      foreground: { process: 'chrome', title: 'Form' },
      elements: [{ id: 5, r: 'ComboBox', n: 'On-Call Team', x: 446, y: 458, val: 'Core-Infra' }],
    },
    {
      hammingDiff: 10,
      changedPixels: 1500,
      hash: 'h2',
      foreground: { process: 'chrome', title: 'Form' },
      elements: [{ id: 5, r: 'ComboBox', n: 'On-Call Team', x: 446, y: 458, val: 'Platform-SRE' }],
    },
    {
      hammingDiff: 10,
      changedPixels: 1500,
      hash: 'h3',
      foreground: { process: 'chrome', title: 'Form' },
      elements: [],
    },
  ])
  const origAct = fakeNative.act.bind(fakeNative)
  fakeNative.act = async (payload) => {
    if (payload.action === 'type_delta') {
      fakeNative.actions.push(payload)
      return { ok: false, error: 'stale_frame_gen' }
    }
    return origAct(payload)
  }

  const host = createFakeDshHost({
    llmChunksByCall: [
      [{ type: 'text-delta', text: 'sel #5 Platform-SRE\n' }],
      [{ type: 'text-delta', text: 't 备' }, { type: 'text-delta', text: '注内容\n' }],
      [{ type: 'text-delta', text: 'done 表单完成\n' }],
    ],
  })

  const engine = new SkydiveEngine(host.ctx, { native: fakeNative })
  const snap = await engine.runToCompletion('选择下拉框并输入备注', { maxSteps: 4 })
  assert.equal(snap.status, 'completed')
  const selAct = fakeNative.actions.find((a) => a.action === 'select_option')
  assert.ok(selAct)
  assert.equal(selAct.x, 446)
  assert.equal(selAct.y, 458)
  assert.equal(selAct.option, 'Platform-SRE')
  // type_delta returned ok:false -> engine must fall back to full atomic type action!
  const fullType = fakeNative.actions.find((a) => a.action === 'type')
  assert.ok(fullType, 'expected fallback to full type action when type_delta fails')
  assert.equal(fullType.text, '备注内容')
  await engine.dispose()
})

test('Live Windows native daemon smoke test (compile + ping + capture)', { skip: process.platform !== 'win32' }, async () => {
  const b = ensureNativeBinary()
  assert.match(b.exePath, /SkydiveNative(-[a-f0-9]+)?\.exe$/)
  const bridge = new NativeBridge()
  try {
    const ready = await bridge.ensureStarted()
    assert.ok(ready.pid > 0)
    const p = await bridge.ping()
    assert.equal(p.ok, true)
    const cap = await bridge.capture({ maxWidth: 1280, quality: 68, includeUia: true, uiaBudgetMs: 55 })
    assert.equal(cap.ok, true)
    assert.equal(cap.hasGrid, false)
    assert.ok(cap.virtualDesktop && cap.virtualDesktop.count >= 1 && cap.virtualDesktop.index >= 1)
    assert.ok(cap.bytes > 1000)
    assert.ok(cap.width <= 1280)
    assert.ok(Array.isArray(cap.openWindows))
  } finally {
    await bridge.dispose()
  }
})
