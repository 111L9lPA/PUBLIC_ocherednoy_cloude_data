import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const python = join(root, '.venv-asr', 'Scripts', 'python.exe')
const script = join(root, 'bin', 'whisper-worker.py')
let child = null
let nextId = 0
const pending = new Map()

export function startRussianWhisper() {
  if (child) return
  if (!existsSync(python)) throw new Error('Локальная модель Whisper не установлена')
  const proc = spawn(python, ['-u', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  child = proc
  let errors = ''
  proc.stderr.on('data', data => { errors = (errors + data.toString()).slice(-1500) })
  createInterface({ input: proc.stdout }).on('line', line => {
    let data
    try { data = JSON.parse(line) } catch { return }
    const task = pending.get(data.id)
    if (!task) return
    pending.delete(data.id)
    clearTimeout(task.timer)
    if (data.error) task.reject(new Error(data.error))
    else task.resolve(data)
  })
  const failed = error => {
    if (child === proc) child = null
    for (const [id, task] of pending) {
      if (task.proc !== proc) continue
      clearTimeout(task.timer)
      pending.delete(id)
      task.reject(error)
    }
  }
  proc.on('error', failed)
  proc.on('exit', (code) => failed(new Error(`Не удалось запустить Whisper (${code}): ${errors.slice(-400)}`)))
}

export function transcribeRussianWhisper(bytes) {
  startRussianWhisper()
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Распознавание речи заняло слишком много времени')) }, 120000)
    pending.set(id, { resolve, reject, timer, proc: child })
    child.stdin.write(JSON.stringify({ id, audio: Buffer.from(bytes).toString('base64') }) + '\n', error => {
      if (error && pending.has(id)) { clearTimeout(timer); pending.delete(id); reject(error) }
    })
  })
}

export function stopRussianWhisper() {
  if (child) { child.kill(); child = null }
}
