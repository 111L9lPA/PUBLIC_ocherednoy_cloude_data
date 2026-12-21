/**
 * index.js —— dsh-skydive DSH 原生插件主入口（Cordis 架构）
 *
 * 核心特性：
 *   - 注入 `['llm', 'attachments', 'tools', 'webServer']`，直接复用 DSH 已登录模型且强制关闭思考（reasoningEffort: 'off'）
 *   - 内置 `/skydive/*` 实时 SSE 控制接口与 4 个原生工具
 *   - 严格实现 `dispose` 清理，停用后零常驻进程与残留路由
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SkydiveEngine, DEFAULT_CONFIG } from './engine.js'
import { registerTools } from './tools.js'
import { registerHttp } from './http.js'
import { startRussianWhisper, stopRussianWhisper } from './russian-whisper.js'

export const name = 'dsh-skydive'
export const VERSION = '0.1.0'

export const inject = ['llm', 'attachments', 'tools', 'webServer']

function defaultDataRoot() {
  return process.env.DSH_SKYDIVE_HOME || join(homedir(), '.dsh-skydive')
}

async function loadSavedConfig(root) {
  try {
    const raw = await readFile(join(root, 'config.json'), 'utf8')
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

async function persistConfig(root, cfg) {
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8')
}

export function apply(ctx, baseConfig = {}) {
  const root = baseConfig.root || defaultDataRoot()
  const log = (...args) => {
    const line = `[dsh-skydive] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`
    try { ctx.logger?.info?.(line) } catch { /* ignore */ }
  }

  const engine = new SkydiveEngine(ctx, {
    config: { ...DEFAULT_CONFIG, ...baseConfig },
    native: baseConfig.native,
    streamImpl: baseConfig.streamImpl,
    voiceInterpretImpl: baseConfig.voiceInterpretImpl,
    memoryFilePath: join(root, 'computer-memory.jsonl'),
    log,
  })

  const disposers = []
  let stopped = false

  async function boot() {
    const saved = await loadSavedConfig(root)
    if (saved && Object.keys(saved).length) {
      engine.updateConfig({ ...saved, ...baseConfig })
    }
    if (stopped) return
    if (engine.config.voiceProvider === 'whisper-ru') {
      try { startRussianWhisper() } catch (err) { log(`Whisper: ${err.message}`) }
    }

    const offTools = registerTools(ctx, { engine, log })
    disposers.push(offTools)

    const http = registerHttp(ctx, {
      engine,
      saveConfig: (cfg) => persistConfig(root, cfg),
      log,
    })
    disposers.push(http.dispose)

    log(`v${VERSION} 已就绪（thinking=${engine.config.disableThinking ? 'OFF' : 'ON'}，safetyBrake=${engine.config.safetyBrake ? 'ON' : 'OFF'}）`)
  }

  const ready = boot().catch((err) => {
    log(`启动失败: ${String(err?.message ?? err)}`)
  })

  const cleanup = () => {
    if (stopped) return
    stopped = true
    stopRussianWhisper()
    for (const d of disposers.splice(0)) {
      try { d?.() } catch { /* ignore */ }
    }
    engine.dispose().catch(() => {})
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup)
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', cleanup)
  }

  return {
    name,
    version: VERSION,
    engine,
    ready,
    dispose: cleanup,
  }
}
