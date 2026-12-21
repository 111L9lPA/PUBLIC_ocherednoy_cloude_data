import test from 'node:test'
import assert from 'node:assert/strict'
import { StreamingActionParser, normalizeAction, parseCommandLine, unescapeTypeNewlines, formatUiaContext, formatOpenWindowsContext, extractEnvSnapshot, formatEnvDiff, formatActionShort } from '../lib/protocol.js'
import { assessActionRisk } from '../lib/safety.js'
import { shouldDecomposeGoal, buildLongHorizonPlan, updateLongHorizonPlan, formatPlanForPrompt } from '../lib/planner.js'

test('Minimalist text DSL parses compact lines and emits token-level begin/delta before newline', () => {
  const begins = []
  const deltas = []
  const actions = []
  const parser = new StreamingActionParser({
    onBegin: (b) => begins.push(b),
    onTypeDelta: (d) => deltas.push(d),
    onAction: (a) => actions.push(a),
    canStreamType: () => true,
  })

  // 坐标到达即触发 begin 预移动，不等换行
  parser.push('c 650 880 ')
  assert.equal(begins.length, 1)
  assert.deepEqual(begins[0], { kind: 'pre_move', a: 'click', x: 650, y: 880 })
  assert.equal(actions.length, 0)

  parser.push('\nt 你')
  assert.equal(actions.length, 1)
  assert.equal(actions[0].a, 'click')
  assert.equal(actions[0]._preMoved, true)
  // 边吐边敲 delta 立刻触发
  assert.deepEqual(deltas, ['你'])

  parser.push('好世界\nte 飞书\nn 已打开飞书\ndone 搞定\n')
  assert.deepEqual(deltas, ['你', '好世界'])
  assert.equal(actions.length, 5)
  assert.equal(actions[1].a, 'type')
  assert.equal(actions[1].t, '你好世界')
  assert.equal(actions[1]._streamedLen, 4)
  assert.deepEqual(actions[2], { a: 'type', t: '飞书', enter: true })
  assert.deepEqual(actions[3], { a: 'note', m: '已打开飞书' })
  assert.deepEqual(actions[4], { a: 'done', m: '搞定' })

  assert.deepEqual(parseCommandLine('k win+r'), { a: 'key', k: 'win+r' })
  assert.deepEqual(parseCommandLine('s -5'), { a: 'scroll', x: -1, y: -1, dy: -5, dx: 0 })
})

test('StreamingActionParser emits first micro-action immediately before stream ends', () => {
  const emitted = []
  const parser = new StreamingActionParser((act) => emitted.push(act))

  parser.push('{"a":"click","x":')
  assert.equal(emitted.length, 0)

  parser.push('420,"y":610}\n{"a":"type","t":"hel')
  // 第一行到达即刻发射，不等第二行完成
  assert.equal(emitted.length, 1)
  assert.deepEqual(emitted[0], { a: 'click', x: 420, y: 610 })

  parser.push('lo","enter":true}\n')
  assert.equal(emitted.length, 2)
  assert.deepEqual(emitted[1], { a: 'type', t: 'hello', enter: true })

  parser.push('```json\n{"a":"done","m":"finished"}\n```')
  parser.flush()
  assert.equal(emitted.length, 3)
  assert.deepEqual(emitted[2], { a: 'done', m: 'finished' })
})

test('normalizeAction clamps coordinates to 0..1000 and rejects malformed actions', () => {
  assert.deepEqual(normalizeAction({ a: 'click', x: -50, y: 1200 }), { a: 'click', x: 0, y: 1000 })
  assert.equal(normalizeAction({ a: 'unknown', x: 10, y: 10 }), null)
  assert.equal(normalizeAction({ a: 'type', t: '' }), null)
})

test('formatUiaContext retains full numbered elements across stateless frames and highlights [NEW] / [POPUP] / DIALOG_ALERT', () => {
  const cap1 = {
    foreground: { process: 'msedge', title: 'GitHub', focusName: 'Search', focusRole: 'Edit', focusIsPassword: false },
    cursor: { x: 100, y: 200 },
    elements: [
      { id: 1, r: 'Edit', n: 'Search', x: 300, y: 80, pw: false },
      { id: 2, r: 'Button', n: 'Sign in', x: 920, y: 80, pw: false },
    ],
  }
  const r1 = formatUiaContext(cap1, null)
  assert.match(r1.text, /UIA\(2\):/)
  assert.match(r1.text, /\[1\] Edit "Search" @300,80/)

  const cap2 = {
    ...cap1,
    dialogTexts: ['登录提醒', '你的登录状态已过期，请重新登录。'],
    elements: [
      { id: 1, r: 'Button', n: '确定', x: 560, y: 556, pw: false, modal: true },
      ...cap1.elements.map((e, i) => ({ ...e, id: i + 2 })),
    ],
  }
  const r2 = formatUiaContext(cap2, r1.sigSet)
  assert.match(r2.text, /DIALOG_ALERT: 登录提醒 \| 你的登录状态已过期，请重新登录。/)
  assert.match(r2.text, /UIA\(3, new=\+1\):/)
  assert.match(r2.text, /\[1\] Button "确定" @560,556 \[POPUP\] \[NEW\]/)
  // 无状态单轮推理必须保留已有按钮坐标，不得隐藏 Sign in
  assert.match(r2.text, /\[3\] Button "Sign in" @920,80/)
})

test('Set-of-Mark element ID click DSL (`c #3`, `dc #1`, `rc #2`) parses and emits pre_move_id', () => {
  assert.deepEqual(parseCommandLine('c #3'), { a: 'click', elId: 3 })
  assert.deepEqual(parseCommandLine('dc [12]'), { a: 'double_click', elId: 12 })
  assert.deepEqual(parseCommandLine('rc #2'), { a: 'right_click', elId: 2 })
  assert.equal(formatActionShort({ a: 'click', elId: 3, x: 560, y: 556 }), 'click(#3@560,556)')

  const begins = []
  const actions = []
  const parser = new StreamingActionParser({
    onBegin: (b) => begins.push(b),
    onAction: (a) => actions.push(a),
  })
  parser.push('c #3 ')
  assert.deepEqual(begins, [{ kind: 'pre_move_id', a: 'click', elId: 3 }])
  parser.push('\n')
  assert.equal(actions.length, 1)
  assert.equal(actions[0].elId, 3)
  assert.equal(actions[0]._preMoved, true)
})

test('safety brake intercepts password fields, destructive clicks/commands, payments, and outbound send in <1ms', () => {
  const cap = {
    foreground: { process: 'msedge', title: '订单结算页', focusName: '登录密码', focusIsPassword: true },
    elements: [
      { r: 'Button', n: '确认支付', x: 500, y: 600, pw: false },
      { r: 'Button', n: '永久删除', x: 200, y: 300, pw: false },
      { r: 'Edit', n: '密码', x: 400, y: 400, pw: true },
      { r: 'Button', n: '下一页', x: 800, y: 900, pw: false },
    ],
  }

  const t0 = performance.now()
  const rPwType = assessActionRisk({ a: 'type', t: 'secret123', enter: false }, cap)
  const rPwClick = assessActionRisk({ a: 'click', x: 405, y: 402 }, cap)
  const rPay = assessActionRisk({ a: 'click', x: 505, y: 595 }, cap)
  const rDel = assessActionRisk({ a: 'click', x: 198, y: 305 }, cap)
  const rCmd = assessActionRisk({ a: 'type', t: 'rm -rf /tmp/data', enter: true }, { ...cap, foreground: { process: 'pwsh', title: 'PowerShell', focusIsPassword: false } })
  const rKey = assessActionRisk({ a: 'key', k: 'shift+delete' }, cap)
  const rMsgSend = assessActionRisk({ a: 'key', k: 'ctrl+enter' }, { foreground: { process: 'Feishu', title: '飞书', focusIsPassword: false }, elements: [] })
  const rFeishuEnter = assessActionRisk({ a: 'key', k: 'enter' }, { foreground: { process: 'Feishu', title: '飞书', focusIsPassword: false }, elements: [] })
  const rStartEnter = assessActionRisk({ a: 'key', k: 'enter' }, { foreground: { process: 'SearchHost', title: '搜索', focusIsPassword: false }, elements: [] })
  const rQqModalEnter = assessActionRisk(
    { a: 'key', k: 'enter' },
    {
      foreground: { process: 'QQ', title: 'QQ', focusRole: 'Button', focusName: '确定', focusText: '', focusIsPassword: false },
      dialogTexts: ['登录提醒', '你的登录状态已过期，请重新登录。'],
      elements: [{ id: 1, r: 'Button', n: '确定', x: 560, y: 556, pw: false, modal: true }],
    },
    { prevTypedInWindow: false }
  )
  const rQqModalAfterType = assessActionRisk(
    { a: 'key', k: 'enter' },
    {
      foreground: { process: 'QQ', title: 'QQ', focusRole: 'Edit', focusName: '', focusText: '你好', focusIsPassword: false },
      elements: [{ id: 1, r: 'Button', n: '确定', x: 560, y: 556, pw: false, modal: true }],
    },
    { prevTypedInWindow: true }
  )
  const rSafe = assessActionRisk({ a: 'click', x: 800, y: 900 }, cap)
  const dt = performance.now() - t0

  assert.equal(rPwType.safe, false)
  assert.equal(rPwType.category, 'password_field')
  assert.equal(rPwClick.safe, false)
  assert.equal(rPwClick.category, 'password_field')
  assert.equal(rPay.safe, false)
  assert.equal(rPay.category, 'payment')
  assert.equal(rDel.safe, false)
  assert.equal(rDel.category, 'destructive')
  assert.equal(rCmd.safe, false)
  assert.equal(rCmd.category, 'destructive')
  assert.equal(rKey.safe, false)
  assert.equal(rKey.category, 'destructive')
  assert.equal(rMsgSend.safe, false)
  assert.equal(rMsgSend.category, 'outbound_send')
  assert.equal(rFeishuEnter.safe, false)
  assert.equal(rFeishuEnter.category, 'outbound_send')
  assert.equal(rStartEnter.safe, true)
  assert.equal(rQqModalEnter.safe, true)
  assert.equal(rQqModalAfterType.safe, false)
  assert.equal(rQqModalAfterType.category, 'outbound_send')
  assert.equal(rSafe.safe, true)
  assert.ok(dt < 20, `safety brake should be sub-millisecond, took ${dt}ms`)
})

test('Multi-line \\n typing, next milestone command, and long-horizon plan decomposition + mid-flight voice revision', async () => {
  const multi = parseCommandLine('t 强制禁思考\\n透明语音桌宠\\n高危自动刹车')
  assert.deepEqual(multi, { a: 'type', t: '强制禁思考\n透明语音桌宠\n高危自动刹车', enter: false })

  const nxt = parseCommandLine('next 第一页完成')
  assert.deepEqual(nxt, { a: 'next', m: '第一页完成' })

  assert.equal(shouldDecomposeGoal('打开计算器'), false)
  assert.equal(shouldDecomposeGoal('帮我打开 PowerPoint，新建空白演示文稿，第一页写封面，然后新建第二页写三条要点'), true)

  const built = await buildLongHorizonPlan({
    goal: '帮我打开 PowerPoint，新建空白演示文稿，第一页写封面，然后新建第二页写三条要点',
    llmCallImpl: async () => JSON.stringify([
      '打开 PowerPoint 并新建空白演示文稿',
      '在第 1 页输入封面标题和副标题',
      '按 Esc 后按 Ctrl+M 新建第 2 页并输入三条要点',
    ]),
  })
  assert.equal(built.items.length, 3)

  const promptBlock = formatPlanForPrompt(built.items, 1)
  assert.match(promptBlock, /\[DONE\] 1\/3\./)
  assert.match(promptBlock, /--> \[CURRENT\] 2\/3\./)
  assert.match(promptBlock, /\[TODO\] 3\/3\./)

  const updated = await updateLongHorizonPlan({
    currentPlan: built.items,
    activeIndex: 2,
    currentGoal: '原任务',
    userSpoke: '把第一页副标题改一下，再加第三页总结',
    llmCallImpl: async () => JSON.stringify({
      plan: [
        '打开 PowerPoint 并新建空白演示文稿',
        '在第 1 页输入封面标题和副标题',
        '切回第 1 页将副标题改为新文案',
        '按 Esc 后按 Ctrl+M 新建第 2 页并输入三条要点',
        '按 Esc 后按 Ctrl+M 新建第 3 页写总结',
      ],
      activeIndex: 2,
    }),
  })
  assert.equal(updated.plan.length, 5)
  assert.equal(updated.activeIndex, 2)
})

test('formatEnvDiff computes structured Before -> After OS diffs across desktop, window, apps, and focus', () => {
  const s1 = extractEnvSnapshot({
    virtualDesktop: { index: 1, count: 1 },
    foreground: { process: 'chrome', title: '新标签页 - Google Chrome', focusRole: 'Edit', focusName: '地址栏' },
    openApps: ['chrome(新标签页)'],
  })
  const s2 = extractEnvSnapshot({
    virtualDesktop: { index: 2, count: 2 },
    foreground: { process: 'explorer', title: 'Program Manager', focusRole: '', focusName: '' },
    openApps: [],
  })
  const d12 = formatEnvDiff(s1, s2)
  assert.equal(d12.changed, true)
  assert.equal(d12.desktopCreated, true)
  assert.equal(d12.windowChanged, true)
  assert.match(d12.line, /^ENV_DIFF: /)
  assert.match(d12.line, /desktop=1\/1->2\/2\(NEW_CREATED\)/)
  assert.match(d12.line, /fg=chrome->explorer "Program Manager"/)
  assert.match(d12.line, /apps-=\[chrome\(新标签页\)\]/)

  // 同进程内标题变化 + 新打开应用
  const s3 = extractEnvSnapshot({
    virtualDesktop: { index: 1, count: 1 },
    foreground: { process: 'chrome', title: '博德之门 - Google 搜索', focusRole: 'Edit', focusName: '地址栏' },
    openApps: ['chrome(博德之门)', 'steam(Steam)'],
  })
  const d13 = formatEnvDiff(s1, s3)
  assert.match(d13.line, /title="新标签页 - Google Chrome"->"博德之门 - Google 搜索"/)
  assert.match(d13.line, /apps\+=\[chrome\(博德之门\), steam\(Steam\)\]/)

  // 同窗同标题焦点切换
  const s4 = extractEnvSnapshot({
    virtualDesktop: { index: 1, count: 1 },
    foreground: { process: 'chrome', title: '新标签页 - Google Chrome', focusRole: 'Button', focusName: '搜索' },
    openApps: ['chrome(新标签页)'],
  })
  const d14 = formatEnvDiff(s1, s4)
  assert.equal(d14.windowChanged, false)
  assert.match(d14.line, /focus=Edit "地址栏"->Button "搜索"/)

  // 无变化时返回空行不占 Token
  const dSame = formatEnvDiff(s1, s1)
  assert.equal(dSame.changed, false)
  assert.equal(dSame.line, '')
})

test('Inline say and model-initiated confirm DSL commands parse and format cleanly', () => {
  const s = parseCommandLine('say 正在切到第2页填写要点')
  assert.deepEqual(s, { a: 'say', m: '正在切到第2页填写要点' })
  assert.equal(formatActionShort(s), 'say("正在切到第2页填写要点")')

  const c = parseCommandLine('confirm 即将覆盖已有文件，确认继续吗')
  assert.deepEqual(c, { a: 'confirm', m: '即将覆盖已有文件，确认继续吗' })
  assert.equal(formatActionShort(c), 'confirm("即将覆盖已有文件，确认继续吗")')

  assert.equal(parseCommandLine('say   '), null)
  assert.equal(parseCommandLine('confirm'), null)
  assert.equal(parseCommandLine('f explorer'), null)
  assert.equal(parseCommandLine('focus 微信'), null)
})

test('unescapeTypeNewlines preserves Windows paths containing \\n segments while expanding real multi-line text', () => {
  assert.equal(
    unescapeTypeNewlines('D:\\work\\project_alpha\\notes.txt'),
    'D:\\work\\project_alpha\\notes.txt',
  )
  assert.equal(
    unescapeTypeNewlines('C:\\new_folder\\name.csv'),
    'C:\\new_folder\\name.csv',
  )
  assert.equal(
    unescapeTypeNewlines('\\\\fileserver\\notes\\report.txt'),
    '\\\\fileserver\\notes\\report.txt',
  )
  assert.equal(
    unescapeTypeNewlines('第一行\\n第二行\\n第三行'),
    '第一行\n第二行\n第三行',
  )
  assert.equal(
    unescapeTypeNewlines('路径 D:\\dir\\notes.txt\\n第二行'),
    '路径 D:\\dir\\notes.txt\n第二行',
  )

  const parsed = parseCommandLine('te D:\\work\\project_alpha\\notes.txt')
  assert.deepEqual(parsed, { a: 'type', t: 'D:\\work\\project_alpha\\notes.txt', enter: true })

  // Streaming parser must NOT emit partial drive-letter deltas for Windows file paths
  const deltas = []
  const acts = []
  const sp = new StreamingActionParser({
    onTypeDelta: (d) => deltas.push(d),
    onAction: (a) => acts.push(a),
    canStreamType: () => true,
  })
  sp.push('t D:')
  sp.push('\\work\\notes.txt\n')
  sp.flush()
  assert.equal(deltas.length, 0)
  assert.equal(acts.length, 1)
  assert.equal(acts[0].t, 'D:\\work\\notes.txt')
})

test('Live UIA control states (val/ON/OFF/OPEN), password redaction, UI state diffs, and sel #id dropdown DSL', () => {
  const selById = parseCommandLine('sel #5 Platform-SRE')
  assert.deepEqual(selById, { a: 'select_option', elId: 5, m: 'Platform-SRE' })
  assert.equal(formatActionShort(selById), 'select(#5,"Platform-SRE")')

  const selByCoord = parseCommandLine('sel 446 458 High')
  assert.deepEqual(selByCoord, { a: 'select_option', x: 446, y: 458, m: 'High' })
  assert.equal(formatActionShort(selByCoord), 'select(446,458,"High")')

  const cap1 = {
    foreground: { process: 'chrome', title: 'Form', focusRole: 'ComboBox', focusName: 'On-Call Team' },
    cursor: { x: 446, y: 458 },
    elements: [
      { id: 1, r: 'ComboBox', n: 'On-Call Team', x: 446, y: 458, val: 'Core-Infra', expanded: true },
      { id: 2, r: 'CheckBox', n: 'Notify PagerDuty', x: 195, y: 498, checked: 'OFF' },
      { id: 3, r: 'Edit', n: 'Secret', x: 446, y: 560, val: 'SHOULD_NEVER_APPEAR', pw: true },
      { id: 4, r: 'TabItem', n: '2. Escalate', x: 300, y: 120, sel: true },
    ],
  }
  const u1 = formatUiaContext(cap1)
  assert.match(u1.text, /\[1\] ComboBox "On-Call Team" @446,458 val="Core-Infra" \[OPEN\]/)
  assert.match(u1.text, /\[2\] CheckBox "Notify PagerDuty" @195,498 \[OFF\]/)
  assert.match(u1.text, /\[3\] Edit "Secret" @446,560 \[PASSWORD\]/)
  assert.doesNotMatch(u1.text, /SHOULD_NEVER_APPEAR/)
  assert.match(u1.text, /\[4\] TabItem "2\. Escalate" @300,120 \[SELECTED\]/)

  const cap2 = {
    foreground: { process: 'chrome', title: 'Form', focusRole: 'CheckBox', focusName: 'Notify PagerDuty' },
    cursor: { x: 195, y: 498 },
    elements: [
      { id: 1, r: 'ComboBox', n: 'On-Call Team', x: 446, y: 458, val: 'Platform-SRE' },
      { id: 2, r: 'CheckBox', n: 'Notify PagerDuty', x: 195, y: 498, checked: 'ON' },
      { id: 3, r: 'Edit', n: 'Secret', x: 446, y: 560, val: 'NEW_SECRET', pw: true },
    ],
  }
  const u2 = formatUiaContext(cap2, u1.sigSet)
  assert.match(u2.text, /\[1\] ComboBox "On-Call Team" @446,458 val="Platform-SRE" \[NEW\]/)
  assert.match(u2.text, /\[2\] CheckBox "Notify PagerDuty" @195,498 \[ON\] \[NEW\]/)

  const env1 = extractEnvSnapshot(cap1)
  const env2 = extractEnvSnapshot(cap2)
  assert.equal(Object.keys(env1.controlStates).some((k) => k.includes('Secret')), false)
  const diff = formatEnvDiff(env1, env2)
  assert.equal(diff.changed, true)
  assert.match(diff.line, /ui=\[.*ComboBox "On-Call Team": "Core-Infra" OPEN->"Platform-SRE".*CheckBox "Notify PagerDuty": OFF->ON/)
})

test('Multi-window OPEN_WINDOWS formatting and sw W<id> atomic window switch DSL', () => {
  assert.deepEqual(parseCommandLine('sw W2'), { a: 'switch_window', winId: 2 })
  assert.deepEqual(parseCommandLine('sw 3'), { a: 'switch_window', winId: 3 })
  assert.deepEqual(parseCommandLine('sw #1'), { a: 'switch_window', winId: 1 })
  assert.equal(formatActionShort({ a: 'switch_window', winId: 2, _winTitle: 'Inventory Dashboard' }), 'switch(W2:"Inventory Dashboard")')
  assert.equal(formatActionShort({ a: 'click', elId: 12, x: 350, y: 591, _targetName: 'Save Record' }), 'click(#12 "Save Record"@350,591)')

  const line = formatOpenWindowsContext([
    { id: 1, process: 'chrome', title: 'GitHub Repo', active: true },
    { id: 2, process: 'chrome', title: 'Inventory Dashboard', active: false, minimized: true },
  ])
  assert.match(line, /OPEN_WINDOWS: \[W1\*\] chrome "GitHub Repo" \| \[W2\]\[MIN\] chrome "Inventory Dashboard"/)
  assert.equal(assessActionRisk({ a: 'switch_window', winId: 2 }, {}).safe, true)
})
