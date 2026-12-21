#!/usr/bin/env node
/**
 * dsh-skydive CLI —— 跨平台（Windows / macOS）编译原生 Helper、实测延迟、体检与一键挂入 DSH profile
 *
 * 用法：
 *   node ./bin/dsh-skydive.js build-native   编译当前系统原生守护进程（Windows: .exe / macOS: Swift 二进制）
 *   node ./bin/dsh-skydive.js bench [N]      实测本机 N 帧采屏+缩放+JPEG+并行控件树耗时
 *   node ./bin/dsh-skydive.js doctor         检查 Node / 原生编译器 / 权限 / DSH 环境状态
 *   node ./bin/dsh-skydive.js install-dsh    将本插件 link 挂载到 ~/.dsh/profiles/{desktop,web}（自动备份原配置）
 *   node ./bin/dsh-skydive.js uninstall-dsh  从 ~/.dsh/profiles/{desktop,web} 卸载本插件
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ensureNativeBinary, NativeBridge, PKG_ROOT } from '../lib/native-bridge.js'

const cmd = process.argv[2] || 'help'

function profileDir(name = 'desktop') {
  return join(homedir(), '.dsh', 'profiles', name)
}

function desktopProfileDir() {
  return profileDir('desktop')
}

async function runBench(frames = 6) {
  const b = ensureNativeBinary()
  console.log(`[build] platform=${b.platform} exe=${b.exePath} compiled=${b.compiled}`)
  const bridge = new NativeBridge()
  const ready = await bridge.ensureStarted()
  console.log(`[ready] pid=${ready.pid} monitors=${ready.monitors} virtual=${ready.virtualScreen.width}x${ready.virtualScreen.height}`)
  if (ready.permissions) {
    console.log(`[permissions] accessibility=${ready.permissions.accessibility} screenRecording=${ready.permissions.screenRecording}`)
  }

  const rows = []
  for (let i = 0; i < frames; i++) {
    const t0 = performance.now()
    const cap = await bridge.capture({ maxWidth: 1024, quality: 65, includeUia: true, uiaMaxNodes: 36, uiaBudgetMs: 30 })
    const rt = +(performance.now() - t0).toFixed(1)
    if (!cap?.ok) {
      console.error(`[bench] 第 ${i + 1} 帧采屏失败:`, cap?.message || cap?.error)
      break
    }
    rows.push({
      frame: i + 1,
      roundtripMs: rt,
      capEncodeMs: cap.timingMs.captureEncode,
      uiaMs: cap.timingMs.uia,
      kb: +(cap.bytes / 1024).toFixed(1),
      els: cap.elements.length,
      fg: cap.foreground.process,
    })
  }
  if (rows.length) {
    console.table(rows)
    const steady = rows.slice(1)
    const avg = +(steady.reduce((s, r) => s + r.roundtripMs, 0) / Math.max(1, steady.length)).toFixed(1)
    console.log(`稳态平均单帧总往返（含采图 + 缩放 + JPEG + 并行控件树 + IPC）：${avg} ms`)
  }
  await bridge.dispose()
}

async function runDoctor() {
  console.log('Node:', process.version, 'Platform:', process.platform, process.arch)
  console.log('Package root:', PKG_ROOT)
  try {
    const b = ensureNativeBinary()
    console.log('Native helper:', b.exePath, `(OK, platform=${b.platform})`)
    if (process.platform === 'darwin') {
      const bridge = new NativeBridge()
      try {
        const ready = await bridge.ensureStarted()
        const perms = ready?.permissions || {}
        console.log(`macOS Screen Recording: ${perms.screenRecording ? 'GRANTED' : 'DENIED (请在 系统设置 → 隐私与安全性 → 屏幕录制 中勾选 DeepSeek Harness / 终端)'}`)
        console.log(`macOS Accessibility:    ${perms.accessibility ? 'GRANTED' : 'DENIED (请在 系统设置 → 隐私与安全性 → 辅助功能 中勾选 DeepSeek Harness / 终端)'}`)
      } finally {
        await bridge.dispose()
      }
    }
  } catch (err) {
    console.error('Native helper ERROR:', err.message)
  }
  const prof = desktopProfileDir()
  console.log('DSH desktop profile:', prof, existsSync(prof) ? '(FOUND)' : '(NOT FOUND)')
  const pkgFile = join(prof, 'package.json')
  if (existsSync(pkgFile)) {
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
    const linked = Boolean(pkg?.dependencies?.['dsh-skydive'])
    const inBundles = Boolean(pkg?.dsh?.profile?.bundles?.includes('dsh-skydive'))
    console.log(`DSH desktop mounted: dependency=${linked}, bundle=${inBundles}`)
  }
}

function installToProfile(profileName) {
  const prof = profileDir(profileName)
  const pkgFile = join(prof, 'package.json')
  if (!existsSync(pkgFile)) {
    throw new Error(`未找到 DSH ${profileName} profile: ${pkgFile}`)
  }

  ensureNativeBinary()

  const backupDir = join(homedir(), '.dsh', 'backups', `dsh-skydive-${profileName}-${Date.now()}`)
  mkdirSync(backupDir, { recursive: true })
  copyFileSync(pkgFile, join(backupDir, 'package.json.bak'))

  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
  pkg.dependencies = pkg.dependencies || {}
  const linkPath = 'link:' + PKG_ROOT.replace(/\\/g, '/')
  pkg.dependencies['dsh-skydive'] = linkPath

  pkg.dsh = pkg.dsh || {}
  pkg.dsh.profile = pkg.dsh.profile || {}
  pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
  if (!pkg.dsh.profile.bundles.includes('@deepseek-ai/dsh-experimental-voice-input-bundle')) {
    pkg.dsh.profile.bundles.push('@deepseek-ai/dsh-experimental-voice-input-bundle')
  }
  if (!pkg.dsh.profile.bundles.includes('dsh-skydive')) {
    pkg.dsh.profile.bundles.push('dsh-skydive')
  }

  writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  console.log(`✅ 已写入 ${pkgFile}`)
  console.log(`   backup: ${backupDir}`)
  console.log(`   link:   ${linkPath}`)
}

function installToDsh(target = 'desktop') {
  const names = target === 'all' ? ['desktop', 'web'] : [target]
  for (const n of names) {
    if (existsSync(join(profileDir(n), 'package.json'))) {
      installToProfile(n)
    }
  }
  console.log('ℹ️  请在对应 profile 目录执行 pnpm install 后重启 DeepSeek Harness 即可在设置页看到「⚡ Skydive」。')
}

function uninstallFromDsh(target = 'desktop') {
  const names = target === 'all' ? ['desktop', 'web'] : [target]
  for (const n of names) {
    const pkgFile = join(profileDir(n), 'package.json')
    if (!existsSync(pkgFile)) continue
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
    if (pkg.dependencies) delete pkg.dependencies['dsh-skydive']
    if (Array.isArray(pkg?.dsh?.profile?.bundles)) {
      pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== 'dsh-skydive')
    }
    writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    console.log(`✅ 已从 ${pkgFile} 移除 dsh-skydive。`)
  }
}

switch (cmd) {
  case 'build-native': {
    const b = ensureNativeBinary({ force: true })
    console.log('✅ 编译完成:', b)
    break
  }
  case 'bench': {
    const n = Math.max(2, Math.min(20, Number(process.argv[3]) || 6))
    await runBench(n)
    break
  }
  case 'doctor':
    await runDoctor()
    break
  case 'install-dsh':
    installToDsh(process.argv[3] || 'all')
    break
  case 'uninstall-dsh':
    uninstallFromDsh(process.argv[3] || 'all')
    break
  default:
    console.log(`dsh-skydive CLI
用法:
  npm run build:native   编译当前系统原生守护进程（Windows .exe / macOS Swift）
  npm run bench          实测本机采屏 + 并行控件树耗时
  npm run doctor         检查本机环境、系统权限与 DSH 挂载状态
  npm run install:dsh    自动备份并挂载到 ~/.dsh/profiles/{desktop,web}`)
}
