/**
 * memory-store.js —— 跨应用本地 Computer Memory 时间线与按时间/关键词回溯引擎（零外部依赖）
 *
 * 打破单软件与单次会话边界：
 *   - 自动记录跨浏览器、聊天软件、Office、资源管理器、IDE 的操作摘要、窗口标题、UIA 控件状态与 TASK_NOTES；
 *   - 严格隐私保护：检测到密码焦点（focusIsPassword）或密码控件（el.pw）时自动脱敏跳过，绝不落盘密码；
 *   - 支持按时间范围（`last 10m` / `最近30分钟` / `HH:MM-HH:MM`）、应用名（`app:chrome`）或关键词即时回溯；
 *   - 内置环形缓冲上限（默认 500 条）与可选本地 JSONL 持久化，零膨胀。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

function formatClock(ts) {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function parseClockTodayMs(clockStr, nowMs) {
  const m = String(clockStr || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (!m) return null
  const d = new Date(nowMs)
  d.setHours(Number(m[1]), Number(m[2]), Number(m[3] || 0), 0)
  return d.getTime()
}

export function parseRecallQuery(rawQuery, nowMs = Date.now()) {
  const s = String(rawQuery || '').trim()
  const out = { raw: s, sinceMs: null, untilMs: null, app: '', keyword: '' }
  if (!s) {
    out.sinceMs = nowMs - 30 * 60 * 1000
    return out
  }

  let rest = s
  // 1. 相对时间：last 10m / last 2h / 最近 15 分钟 / 最近1小时
  const relEn = rest.match(/\b(?:last|past)\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)\b/i)
  if (relEn) {
    const val = Number(relEn[1])
    const unit = relEn[2].toLowerCase()
    const mult = unit.startsWith('s') ? 1000 : unit.startsWith('m') ? 60_000 : unit.startsWith('h') ? 3_600_000 : 86_400_000
    out.sinceMs = nowMs - Math.round(val * mult)
    rest = rest.replace(relEn[0], ' ').trim()
  } else {
    const relZh = rest.match(/最近\s*(\d+(?:\.\d+)?)\s*(秒|分钟|分|小时|天)/)
    if (relZh) {
      const val = Number(relZh[1])
      const unit = relZh[2]
      const mult = unit === '秒' ? 1000 : (unit === '分钟' || unit === '分') ? 60_000 : unit === '小时' ? 3_600_000 : 86_400_000
      out.sinceMs = nowMs - Math.round(val * mult)
      rest = rest.replace(relZh[0], ' ').trim()
    }
  }

  // 2. 时段范围：14:10-14:30 / 14:10..14:30 / 14:10:00 14:30:00
  const rangeM = rest.match(/(\d{1,2}:\d{2}(?::\d{2})?)\s*(?:-|~|\.\.|to)\s*(\d{1,2}:\d{2}(?::\d{2})?)/i)
  if (rangeM) {
    const a = parseClockTodayMs(rangeM[1], nowMs)
    const b = parseClockTodayMs(rangeM[2], nowMs)
    if (a !== null && b !== null) {
      out.sinceMs = Math.min(a, b)
      out.untilMs = Math.max(a, b) + 59_999
      rest = rest.replace(rangeM[0], ' ').trim()
    }
  }

  // 3. 应用过滤：app:chrome / app=notepad
  const appM = rest.match(/\bapp[:=]([A-Za-z0-9_.-]+)/i)
  if (appM) {
    out.app = appM[1].toLowerCase()
    rest = rest.replace(appM[0], ' ').trim()
  }

  out.keyword = rest.replace(/\s+/g, ' ').trim()
  return out
}

export function sanitizeCaptureForMemory(cap) {
  const fg = cap?.foreground || {}
  if (fg.focusIsPassword) {
    return {
      app: String(fg.process || '').trim(),
      title: String(fg.title || '').slice(0, 80),
      redacted: true,
      uiSummary: '[PASSWORD_FIELD_REDACTED]',
    }
  }
  const els = Array.isArray(cap?.elements) ? cap.elements : []
  const states = []
  for (const el of els) {
    if (!el || el.pw) continue
    if (typeof el.val === 'string' && el.val.trim()) {
      states.push(`${el.n || el.r}=${el.val.trim().slice(0, 32)}`)
    } else if (el.checked === 'ON') {
      states.push(`${el.n || el.r}=[ON]`)
    }
    if (states.length >= 6) break
  }
  return {
    app: String(fg.process || '').trim(),
    title: String(fg.title || '').slice(0, 96),
    redacted: false,
    uiSummary: states.join('; '),
  }
}

export class ComputerMemoryStore {
  constructor(options = {}) {
    this.filePath = options.filePath || ''
    this.maxEntries = Math.max(50, Number(options.maxEntries) || 500)
    this.entries = []
    this._loaded = false
    this._writeChain = Promise.resolve()
  }

  async load() {
    if (this._loaded || !this.filePath) {
      this._loaded = true
      return this.entries
    }
    this._loaded = true
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const lines = raw.split(/\r?\n/).filter(Boolean)
      const parsed = []
      for (const ln of lines.slice(-this.maxEntries)) {
        try {
          const obj = JSON.parse(ln)
          if (obj && typeof obj.ts === 'number') parsed.push(obj)
        } catch { /* skip corrupt line */ }
      }
      this.entries = parsed
    } catch {
      // 文件尚未创建时静默初始化空内存
    }
    return this.entries
  }

  record(entry = {}) {
    const ts = Number(entry.ts) || Date.now()
    const item = {
      ts,
      clock: formatClock(ts),
      kind: String(entry.kind || 'step'),
      app: String(entry.app || '').trim(),
      title: String(entry.title || '').trim().slice(0, 100),
      goal: String(entry.goal || '').trim().slice(0, 140),
      actions: Array.isArray(entry.actions) ? entry.actions.slice(0, 6).map((a) => String(a).slice(0, 60)) : [],
      notes: Array.isArray(entry.notes) ? entry.notes.slice(-6).map((n) => String(n).slice(0, 100)) : [],
      summary: String(entry.summary || '').trim().slice(0, 180),
      uiSummary: String(entry.uiSummary || '').trim().slice(0, 180),
      redacted: Boolean(entry.redacted),
    }

    // 合并相邻完全重复的同应用静态快照，避免长循环刷爆时间线
    const prev = this.entries[this.entries.length - 1]
    if (
      prev &&
      prev.kind === item.kind &&
      prev.app === item.app &&
      prev.title === item.title &&
      prev.summary === item.summary &&
      prev.uiSummary === item.uiSummary &&
      item.actions.join(',') === prev.actions.join(',') &&
      (ts - prev.ts) < 4000
    ) {
      prev.ts = ts
      prev.clock = item.clock
      return prev
    }

    this.entries.push(item)
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
    if (this.filePath) {
      this._scheduleFlush()
    }
    return item
  }

  recall(options = {}) {
    const nowMs = Number(options.nowMs) || Date.now()
    const parsedBase = typeof options === 'string'
      ? parseRecallQuery(options, nowMs)
      : (options.raw ? parseRecallQuery(options.raw, nowMs) : {
          sinceMs: null,
          untilMs: null,
          app: '',
          keyword: String(options.query || options.keyword || '').trim(),
        })
    const parsed = {
      sinceMs: options.lastMinutes ? nowMs - Number(options.lastMinutes) * 60_000 : (options.sinceMs ?? parsedBase.sinceMs),
      untilMs: options.untilMs ?? parsedBase.untilMs,
      app: String(options.app || parsedBase.app || '').toLowerCase(),
      keyword: String(parsedBase.keyword || options.keyword || '').trim(),
    }
    const limit = Math.max(1, Math.min(30, Number(options.limit) || 10))
    const kwTokens = parsed.keyword
      ? parsed.keyword.toLowerCase().split(/\s+/).filter((t) => t.length >= 1)
      : []

    const matched = []
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]
      if (parsed.sinceMs !== null && e.ts < parsed.sinceMs) continue
      if (parsed.untilMs !== null && e.ts > parsed.untilMs) continue
      if (parsed.app && !e.app.toLowerCase().includes(parsed.app) && !e.title.toLowerCase().includes(parsed.app)) continue
      if (kwTokens.length > 0) {
        const hay = `${e.app} ${e.title} ${e.goal} ${e.summary} ${e.uiSummary} ${e.notes.join(' ')} ${e.actions.join(' ')}`.toLowerCase()
        if (!kwTokens.every((t) => hay.includes(t))) continue
      }
      matched.push(e)
      if (matched.length >= limit) break
    }
    matched.reverse()
    return { query: parsed, totalStored: this.entries.length, items: matched }
  }

  formatRecallForPrompt(result) {
    const items = result?.items || []
    if (!items.length) {
      return `RECALLED_MEMORY(0 matches out of ${result?.totalStored ?? this.entries.length} stored cross-app events): no matching prior records found.`
    }
    const lines = [`RECALLED_MEMORY(${items.length} cross-app records, oldest->newest):`]
    for (const e of items) {
      const parts = [`[${e.clock}] ${e.app || '?'}`]
      if (e.title) parts.push(`"${e.title.slice(0, 48)}"`)
      if (e.summary) parts.push(`summary="${e.summary.slice(0, 90)}"`)
      else if (e.actions?.length) parts.push(`acts=[${e.actions.join(', ')}]`)
      if (e.notes?.length) parts.push(`notes=[${e.notes.slice(-3).join(' | ')}]`)
      if (e.uiSummary && !e.redacted) parts.push(`ui=(${e.uiSummary.slice(0, 90)})`)
      lines.push(`- ${parts.join(' | ')}`)
    }
    return lines.join('\n')
  }

  async clear() {
    this.entries = []
    if (this.filePath) {
      await this._scheduleFlush()
    }
  }

  _scheduleFlush() {
    const snap = this.entries.map((e) => JSON.stringify(e)).join('\n') + (this.entries.length ? '\n' : '')
    this._writeChain = this._writeChain.then(async () => {
      try {
        await mkdir(dirname(this.filePath), { recursive: true })
        await writeFile(this.filePath, snap, 'utf8')
      } catch { /* ignore disk errors so fast loop never blocks */ }
    })
    return this._writeChain
  }
}
