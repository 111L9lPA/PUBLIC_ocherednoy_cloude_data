import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ComputerMemoryStore, parseRecallQuery, sanitizeCaptureForMemory } from '../lib/memory-store.js'
import { parseCommandLine } from '../lib/protocol.js'
import { SkydiveEngine } from '../lib/engine.js'
import { registerHttp } from '../lib/http.js'

class MiniFakeNative extends EventEmitter {
  constructor(captures, hashes = []) {
    super()
    this.captures = captures
    this.hashes = hashes
    this.capIdx = 0
    this.hashIdx = 0
    this.actions = []
  }
  async armGuard() { return { ok: true } }
  async disarmGuard() { return { ok: true } }
  async fastHash() {
    const h = this.hashes[Math.min(this.hashIdx, this.hashes.length - 1)] || { ok: true, hash: '0000', hammingDiff: 0 }
    this.hashIdx++
    return h
  }
  async capture() {
    const c = this.captures[Math.min(this.capIdx, this.captures.length - 1)]
    this.capIdx++
    return {
      ok: true,
      frameGen: this.capIdx,
      width: 1280,
      height: 720,
      bytes: 128,
      hash: `h${this.capIdx}`,
      hammingDiff: this.capIdx === 1 ? 64 : 18,
      changedPixels: 8000,
      jpegBase64: Buffer.from('fake-jpg').toString('base64'),
      cursor: { x: 500, y: 500 },
      foreground: { process: 'notepad', title: 'notes.txt', focusIsPassword: false },
      elements: [],
      ...c,
    }
  }
  async act(p) {
    this.actions.push(p)
    return { ok: true }
  }
  async dispose() {}
}

function makeFakeCtx(chunksByCall) {
  const calls = []
  let idx = 0
  return {
    calls,
    ctx: {
      llm: {
        async listProviders() { return [{ id: 'deepseek-account' }] },
        async listModels() { return [{ id: 'deepseek-flash' }] },
        async *stream(req) {
          calls.push(req)
          const chunks = chunksByCall[Math.min(idx, chunksByCall.length - 1)]
          idx++
          for (const ch of chunks) yield ch
        },
      },
      attachments: {
        async saveImage() { return { id: 'att-1' } },
      },
    },
  }
}

test('ComputerMemoryStore persists cross-app timeline, recalls by time/app/keyword, and redacts passwords', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skydive-mem-'))
  try {
    const filePath = join(dir, 'memory.jsonl')
    const now = Date.now()
    const store = new ComputerMemoryStore({ filePath, maxEntries: 50 })

    // 密码场景必须严格脱敏
    const redacted = sanitizeCaptureForMemory({
      foreground: { process: 'chrome', title: 'Login', focusIsPassword: true },
      elements: [{ r: 'Edit', n: 'Password', val: 'TOP_SECRET_123', pw: true }],
    })
    assert.equal(redacted.redacted, true)
    assert.doesNotMatch(redacted.uiSummary, /TOP_SECRET_123/)

    store.record({
      ts: now - 25 * 60_000,
      app: 'chrome',
      title: 'Orders Portal',
      summary: '订单 #8421 金额 4280',
      notes: ['Customer=Alice Chen'],
    })
    store.record({
      ts: now - 5 * 60_000,
      app: 'notepad',
      title: 'report.txt',
      summary: '写入预算总额 10346',
      notes: ['budget=10346'],
    })
    await store._writeChain

    // 重新从磁盘加载验证持久化
    const reloaded = new ComputerMemoryStore({ filePath, maxEntries: 50 })
    await reloaded.load()
    assert.equal(reloaded.entries.length, 2)

    const recent = reloaded.recall({ raw: '最近10分钟', nowMs: now })
    assert.equal(recent.items.length, 1)
    assert.equal(recent.items[0].app, 'notepad')

    const byAppAndKw = reloaded.recall({ raw: 'app:chrome 8421', nowMs: now })
    assert.equal(byAppAndKw.items.length, 1)
    assert.match(byAppAndKw.items[0].summary, /4280/)

    const qClock = parseRecallQuery('14:10-14:30 订单', now)
    assert.ok(qClock.sinceMs && qClock.untilMs && qClock.keyword === '订单')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Dual-speed low-think reflector catches premature done on multi-step plan and recall DSL injects cross-app memory', async () => {
  assert.deepEqual(parseCommandLine('recall last 15m 订单'), { a: 'recall', m: 'last 15m 订单' })

  const mem = new ComputerMemoryStore()
  mem.record({ app: 'chrome', title: 'Orders Portal', summary: '最高订单 #8421 金额 4280', notes: ['OrderID=8421'] })

  const native = new MiniFakeNative([
    { foreground: { process: 'notepad', title: 'new_report.txt' } },
    { foreground: { process: 'notepad', title: 'new_report.txt' } },
    { foreground: { process: 'notepad', title: 'new_report.txt' } },
    { foreground: { process: 'notepad', title: 'new_report.txt' } },
  ])
  const { ctx, calls } = makeFakeCtx([
    // Step 1: 跨应用回溯刚才的订单号
    [{ type: 'text-delta', text: 'recall app:chrome 订单\n' }],
    // Step 2: 写完第1、2行后偷跑发 done（故意漏第3行）
    [{ type: 'text-delta', text: 'next 已写前两行\nt 订单8421\n' }],
    [{ type: 'text-delta', text: 'done 全部写完\n' }],
    // Step 4: 被 low-think reflector 拦截后补写第3行并真正 done
    [{ type: 'text-delta', text: 't 状态：已复核\n' }],
    [{ type: 'text-delta', text: 'done 三行已全部补全并核对\n' }],
  ])

  const reflectCalls = []
  const engine = new SkydiveEngine(ctx, {
    native,
    memory: mem,
    planLlmImpl: async () => '["读取历史订单号并写入记事本", "补全状态行并核对完成"]',
    reflectLlmImpl: async (req) => {
      reflectCalls.push(req)
      if (reflectCalls.length === 1) {
        return JSON.stringify({
          completed: false,
          reason: '第三行「状态：已复核」尚未出现在截图中',
          nextFix: '输入第三行「状态：已复核」后再宣告完成',
        })
      }
      return JSON.stringify({
        completed: true,
        reason: '第三行「状态：已复核」已补全并核对无误',
        nextFix: '',
      })
    },
  })

  const snap = await engine.runToCompletion('回溯刚才浏览器里的订单号并写入记事本，最后加上状态：已复核', { maxSteps: 6, verifyBeforeDone: true })
  assert.equal(snap.status, 'completed')
  // Step 2 的 Prompt 必须包含 recall 注入的跨应用历史记忆！
  const step2Prompt = calls[1]?.messages?.[0]?.content?.find((b) => b.type === 'text')?.text || ''
  assert.match(step2Prompt, /RECALLED_MEMORY\(1 cross-app records/)
  assert.match(step2Prompt, /8421/)
  // Reflector 第 1 次（low-think）拦截并注入 REFLECT_REJECTED_DONE，修复后第 2 次终审放行！
  assert.equal(reflectCalls.length, 2)
  assert.equal(reflectCalls[0].reasoningEffort, 'low')
  const step4Prompt = calls[3]?.messages?.[0]?.content?.find((b) => b.type === 'text')?.text || ''
  assert.match(step4Prompt, /REFLECT_REJECTED_DONE/)
  assert.match(step4Prompt, /状态：已复核/)
  assert.ok(native.actions.some((a) => a.action === 'type' && a.text === '状态：已复核'))
  await engine.dispose()
})

test('Proactive Visual Watch mode consumes 0 LLM calls on static screen and wakes on real pixel change', async () => {
  const native = new MiniFakeNative(
    [{ foreground: { process: 'code', title: 'Terminal - Build Failed' } }],
    [
      { ok: true, hash: 'aaaa', hammingDiff: 0 }, // initial baseline
      { ok: true, hash: 'aaaa', hammingDiff: 0 }, // static -> 0 LLM calls!
      { ok: true, hash: 'bbbb', hammingDiff: 12 }, // changed -> wake up!
    ],
  )
  const { ctx } = makeFakeCtx([])
  const watchCalls = []
  const triggeredEvents = []

  const engine = new SkydiveEngine(ctx, {
    native,
    watchLlmImpl: async (req) => {
      watchCalls.push(req)
      return JSON.stringify({
        triggered: true,
        mode: 'notify',
        message: '检测到终端编译报错，请及时查看！',
        goal: '',
      })
    },
  })
  engine.on('watch_triggered', (ev) => triggeredEvents.push(ev))

  const started = engine.startWatch('如果终端出现编译报错就提醒我', { intervalMs: 300, once: true })
  assert.equal(started.ok, true)

  // Wait up to 2s for the 3 fastHash ticks (300ms * 3 = ~950ms)
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 1800)
    engine.once('watch_triggered', () => { clearTimeout(t); resolve() })
  })

  assert.equal(watchCalls.length, 1)
  assert.equal(triggeredEvents.length, 1)
  assert.match(triggeredEvents[0].message, /编译报错/)
  assert.equal(engine.getWatchStatus().active, false)
  await engine.dispose()
})

test('HTTP /skydive/memory and /skydive/watch routes handle queries and lifecycle cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skydive-http-mem-'))
  try {
    const mem = new ComputerMemoryStore({ filePath: join(dir, 'computer-memory.jsonl') })
    await mem.record({ app: 'chrome', title: 'Invoice #9921', actionSummary: 'copy invoice', ts: Date.now() - 20_000 })

    const native = new MiniFakeNative([{ foreground: { process: 'chrome', title: 'Invoice #9921' } }])
    const { ctx } = makeFakeCtx([])
    const engine = new SkydiveEngine(ctx, { native, memory: mem })
    const http = registerHttp({ webServer: { register: () => () => {} } }, { engine })

    async function callRoute(method, reqUrl, body) {
      let statusCode = 0
      let raw = ''
      const req = {
        method,
        url: reqUrl,
        async *[Symbol.asyncIterator]() {
          if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8')
        },
      }
      const res = {
        writeHead(code) { statusCode = code },
        end(chunk) { if (chunk) raw += String(chunk) },
      }
      await http.handle(req, res)
      return { statusCode, json: raw ? JSON.parse(raw) : null }
    }

    const memRes = await callRoute('GET', '/skydive/memory?q=9921&app=chrome&lastMinutes=10&limit=5')
    assert.equal(memRes.statusCode, 200)
    assert.equal(memRes.json.ok, true)
    assert.equal(memRes.json.items.length, 1)
    assert.match(memRes.json.items[0].title, /9921/)

    const startWatchRes = await callRoute('POST', '/skydive/watch', { rule: '页面报错时提醒我', intervalMs: 5000 })
    assert.equal(startWatchRes.statusCode, 200)
    assert.equal(startWatchRes.json.ok, true)
    const getWatchRes = await callRoute('GET', '/skydive/watch')
    assert.equal(getWatchRes.statusCode, 200)
    assert.equal(getWatchRes.json.watch.active, true)
    const stopWatchRes = await callRoute('POST', '/skydive/watch/stop', {})
    assert.equal(stopWatchRes.statusCode, 200)
    assert.equal(engine.getWatchStatus().active, false)

    http.dispose()
    await engine.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
