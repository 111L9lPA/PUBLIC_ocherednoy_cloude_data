/**
 * tools.js —— 注册到 DSH 宿主的 4 个 Skydive 极速桌面操控原生工具
 *
 *   1. skydive_run     —— 启动高速桌面操控任务（强制关闭思考，边吐边执行，高危自动刹车）
 *   2. skydive_stop    —— 立即急停当前运行的 Skydive 任务
 *   3. skydive_status  —— 查看运行状态、单步毫秒级延迟遥测与待审批高危动作
 *   4. skydive_observe —— 极速抓取当前活动屏幕与前台窗口精简 UIA 控件表
 */

const OUT = {
  schema: {
    type: 'object',
    properties: { ok: { type: 'boolean' }, note: { type: 'string' } },
    required: ['ok', 'note'],
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.note ?? '') }],
}

const say = (note, ok = true) => ({ ok, note })

export function registerTools(ctx, { engine, log }) {
  const tools = ctx?.get?.('tools') ?? ctx?.tools
  if (!tools?.register) return () => {}

  const disposers = []
  const reg = (spec) => {
    try {
      const d = tools.register(spec)
      if (typeof d === 'function') disposers.push(d)
      else if (d && typeof d.dispose === 'function') disposers.push(() => d.dispose())
    } catch (err) {
      log?.(`注册工具失败 ${spec.name}: ${String(err?.message ?? err).slice(0, 160)}`)
    }
  }

  reg({
    name: 'skydive_run',
    description: '启动 dsh-skydive 极速桌面操控（强制禁止思考 reasoningEffort=off，流式微指令边吐边执行、原生键鼠注入、物理鼠标/Esc 瞬时急停、高危操作自动刹车等待人工确认）。',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '要完成的桌面操作目标，例如「打开 Edge 搜索今天天气」' },
        maxStuckSteps: { type: 'number', description: '连续无进展/重复停滞熔断步数（默认 6；画面只要推进即归零，总步数不限）' },
        maxSteps: { type: 'number', description: '可选总步数硬上限（默认 0=不限）' },
        safetyBrake: { type: 'boolean', description: '是否开启高危自动刹车（默认 true）' },
        asyncMode: { type: 'boolean', description: 'true=后台立即返回 runId；false=等待本次任务跑完或触发审批后返回（默认 false）' },
      },
      required: ['goal'],
    },
    output: OUT,
    async execute(args = {}) {
      const overrides = {}
      if (args.maxStuckSteps !== undefined) overrides.maxStuckSteps = Number(args.maxStuckSteps)
      if (args.maxSteps !== undefined) overrides.maxSteps = Number(args.maxSteps)
      if (args.safetyBrake !== undefined) overrides.safetyBrake = Boolean(args.safetyBrake)

      if (args.asyncMode) {
        const started = await engine.start(args.goal, overrides)
        return say(`⚡ Skydive 已启动后台极速任务 (${started.runId})，目标：${args.goal}。按 Esc / Ctrl+Shift+Space 或移动鼠标可瞬时急停。`)
      }

      const snap = await engine.runToCompletion(args.goal, overrides)
      const m = snap.lastMetrics
      const perf = m
        ? ` | 最近一拍：采屏 ${m.captureMs}ms / 首字 TTFT ${m.ttftMs}ms / 执行 ${m.execMs}ms / 总计 ${m.stepTotalMs}ms (思考字符=${m.reasoningChars})`
        : ''
      return say(
        `⚡ Skydive 任务结束 [${snap.status}]（共 ${snap.step} 步，${snap.totalActions} 个动作，耗时 ${snap.elapsedMs}ms）\n结论：${snap.summary || '无'}${perf}`,
        snap.status === 'completed'
      )
    },
  })

  reg({
    name: 'skydive_stop',
    description: '立即急停正在运行的 dsh-skydive 桌面任务并释放所有挂起操作。',
    parameters: { type: 'object', properties: {} },
    output: OUT,
    async execute() {
      const res = await engine.stop('tool_stop')
      return say(`🛑 Skydive 已停止（当前状态：${res.status}）。`)
    },
  })

  reg({
    name: 'skydive_status',
    description: '查看 dsh-skydive 当前运行状态、关闭思考状态、路由模型、实时毫秒级延迟遥测与待审批高危动作。',
    parameters: { type: 'object', properties: {} },
    output: OUT,
    async execute() {
      const s = engine.getSnapshot()
      const m = s.lastMetrics
      const lines = [
        `状态：${s.status} | 目标：${s.goal || '无'} | 步数：${s.step} | 累计动作：${s.totalActions}`,
        `配置：thinking=OFF (强制禁思考) | 高危刹车=${s.config.safetyBrake ? 'ON' : 'OFF'} | 分辨率宽=${s.config.maxWidth}px`,
      ]
      if (s.route) {
        lines.push(`路由：${s.route.provider} / ${s.route.model} (thinking=${s.route.thinking})`)
      }
      if (m) {
        lines.push(`最近一拍延迟：采屏 ${m.captureMs}ms | 首字 TTFT ${m.ttftMs}ms | LLM ${m.llmMs}ms | 执行 ${m.execMs}ms | 单步合计 ${m.stepTotalMs}ms`)
      }
      if (s.pendingApproval) {
        lines.push(`⚠️ 等待人工审批：${s.pendingApproval.label} — ${s.pendingApproval.reason}`)
      }
      return say(lines.join('\n'))
    },
  })

  reg({
    name: 'skydive_observe',
    description: '极速抓取当前活动桌面窗口信息与精简 UIA 交互控件坐标表（不执行任何鼠标/键盘操作）。',
    parameters: { type: 'object', properties: {} },
    output: OUT,
    async execute() {
      const cap = await engine.observe()
      const fg = cap.foreground || {}
      const els = (cap.elements || [])
        .slice(0, 25)
        .map((e) => `- ${e.r} "${e.n}" @${e.x},${e.y}${e.pw ? ' [PASSWORD]' : ''}`)
        .join('\n')
      return say([
        `🖥️ 前台窗口：${fg.process || '?'} — 「${fg.title || ''}」`,
        `📸 帧规格：${cap.width}x${cap.height} (${(cap.bytes / 1024).toFixed(1)} KB) | 采屏 ${cap.timingMs?.captureEncode}ms | UIA ${cap.timingMs?.uia}ms | 焦点密码框=${Boolean(fg.focusIsPassword)}`,
        `🎯 可交互控件（前 25 项，0..1000 归一化坐标）：\n${els || '（无）'}`,
      ].join('\n'))
    },
  })

  return () => {
    for (const d of disposers.splice(0)) {
      try { d?.() } catch { /* ignore */ }
    }
  }
}
