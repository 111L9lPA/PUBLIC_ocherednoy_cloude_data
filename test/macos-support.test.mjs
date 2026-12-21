import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'

import {
  NATIVE_SRC_MAC,
  NATIVE_SRC_WIN,
  NativeBridge,
  ensureNativeBinary,
  resolveNativePlatformSpec,
  sourceSha256,
} from '../lib/native-bridge.js'
import { getSystemPrompt, SYSTEM_PROMPT, SYSTEM_PROMPT_MAC } from '../lib/protocol.js'
import { assessActionRisk } from '../lib/safety.js'
import { SkydiveEngine } from '../lib/engine.js'

test('Cross-platform native platform spec resolves win32 and darwin cleanly and rejects unsupported OS', () => {
  assert.equal(existsSync(NATIVE_SRC_WIN), true)
  assert.equal(existsSync(NATIVE_SRC_MAC), true)
  assert.match(sourceSha256(NATIVE_SRC_MAC), /^[a-f0-9]{64}$/)

  const win = resolveNativePlatformSpec('win32')
  assert.equal(win.platform, 'win32')
  assert.equal(win.ext, '.exe')
  assert.equal(win.supportsNativePet, true)

  const mac = resolveNativePlatformSpec('darwin')
  assert.equal(mac.platform, 'darwin')
  assert.equal(mac.prefix, 'SkydiveNativeMac')
  assert.equal(mac.ext, '')
  assert.equal(mac.supportsNativePet, false)
  assert.equal(mac.srcPath, NATIVE_SRC_MAC)

  assert.throws(() => resolveNativePlatformSpec('linux'), /Windows 与 macOS/)
})

test('macOS prompt, safety rules, nativePet fallback, and Screen Recording permission guidance work cleanly', async () => {
  assert.equal(getSystemPrompt('darwin'), SYSTEM_PROMPT_MAC)
  assert.equal(getSystemPrompt('win32'), SYSTEM_PROMPT)
  assert.match(SYSTEM_PROMPT_MAC, /cmd\+space/i)
  assert.match(SYSTEM_PROMPT_MAC, /cmd\+shift\+g/i)

  const trashRisk = assessActionRisk({ a: 'key', k: 'cmd+shift+backspace' }, { foreground: { process: 'Finder', title: 'Desktop' } })
  assert.equal(trashRisk.safe, false)
  assert.equal(trashRisk.category, 'destructive')

  const imsgRisk = assessActionRisk(
    { a: 'key', k: 'enter' },
    { foreground: { process: 'Messages', title: 'Alice', focusRole: 'Edit', focusText: 'hello' } },
  )
  assert.equal(imsgRisk.safe, false)
  assert.equal(imsgRisk.category, 'outbound_send')

  class FakeMacNative extends EventEmitter {
    constructor() {
      super()
      this.platform = 'darwin'
      this.supportsNativePet = false
      this.readyInfo = { event: 'ready', platform: 'darwin', nativePet: false }
    }
    async armGuard() { return { ok: true, armed: false, needsAccessibility: true } }
    async disarmGuard() { return { ok: true, armed: false } }
    async capture() {
      return {
        ok: false,
        error: 'screen_recording_denied',
        message: '请先在 macOS「系统设置 → 隐私与安全性 → 屏幕录制」中勾选 DeepSeek Harness（或终端），重启后再试。',
      }
    }
    async petUpdate() { return { ok: true, nativePet: false } }
    async dispose() {}
  }

  const fakeNative = new FakeMacNative()
  const engine = new SkydiveEngine({}, { native: fakeNative, platform: 'darwin' })
  assert.equal(engine.hasNativePet(), false)

  const snap = await engine.runToCompletion('打开 Safari', { maxSteps: 2 })
  assert.equal(snap.status, 'failed')
  assert.match(snap.summary, /屏幕录制/)
  await engine.dispose()
})

test('Live macOS native Swift daemon smoke test (compile + ready + ping + guard + overlay + shutdown)', { skip: process.platform !== 'darwin' }, async () => {
  const built = ensureNativeBinary({ force: true, platform: 'darwin' })
  assert.equal(built.platform, 'darwin')
  assert.match(built.exePath, /SkydiveNativeMac-[a-f0-9]{12}$/)
  assert.equal(existsSync(built.exePath), true)

  const bridge = new NativeBridge({ platform: 'darwin', exePath: built.exePath })
  try {
    const ready = await bridge.ensureStarted()
    assert.equal(ready.platform, 'darwin')
    assert.equal(ready.nativePet, false)
    assert.ok(ready.pid > 0)
    assert.ok(ready.monitors >= 1)
    assert.ok(ready.virtualScreen && ready.virtualScreen.width > 0 && ready.virtualScreen.height > 0)
    assert.equal(typeof ready.permissions?.accessibility, 'boolean')
    assert.equal(typeof ready.permissions?.screenRecording, 'boolean')
    assert.equal(bridge.supportsNativePet, false)

    const p = await bridge.ping()
    assert.equal(p.ok, true)
    assert.equal(p.platform, 'darwin')

    const armed = await bridge.armGuard()
    assert.equal(armed.ok, true)
    const disarmed = await bridge.disarmGuard()
    assert.equal(disarmed.ok, true)

    const ov = await bridge.overlayStatus()
    assert.equal(ov.ok, true)
    assert.equal(ov.platform, 'darwin')

    const cap = await bridge.capture({ maxWidth: 1024, quality: 65, includeUia: true })
    if (ready.permissions.screenRecording) {
      assert.equal(cap.ok, true)
      assert.ok(cap.bytes > 1000)
    } else {
      assert.equal(cap.ok, false)
      assert.equal(cap.error, 'screen_recording_denied')
      assert.match(cap.message, /屏幕录制/)
    }
  } finally {
    await bridge.dispose()
  }
})
