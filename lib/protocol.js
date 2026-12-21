/**
 * protocol.js —— 逐行极简纯文本微指令协议（Skydive 风格 DSL）+ Token 级 begin/delta 抢跑解析器
 *
 * 相比 JSON Tool Call / NDJSON：
 *   - 单条点击从 ~14 tokens 压到 4~5 tokens（`c 650 880`）
 *   - 支持 `begin` 坐标预移动（收到完整坐标即飞鼠标，不等换行）
 *   - 支持 `delta` 边吐边敲（`t 你好` 在 token 到达瞬间流式敲入输入框）
 *   - 支持 `n <简短笔记>` 更新 320 字 VFS 工作记忆槽，支撑几十步长任务不失忆
 *   - 仍向后兼容标准 JSON 行（`{"a":...}`），保证零容错退化
 */

export const SYSTEM_PROMPT = `You are Skydive, an ultra-fast Windows desktop control engine.
Output ONLY minimalist plain-text commands, ONE per line. No prose, no markdown fences, no JSON.

Coordinates: normalized integers x y in 0..1000 relative to the captured monitor (0,0 = top-left, 1000,1000 = bottom-right).
Visual grounding aids drawn on the screenshot (NOT on the real desktop):
- Numbered Set-of-Mark badges [1], [2], ... (orange for modal/popup controls, yellow for window controls) match the UIA list below.

Commands (one per line):
c #id               # PREFERRED: click UIA element #id with 0px precision (e.g. "c #1" for [1] Button "确定")
dc #id              # double click UIA element #id
rc #id              # right click UIA element #id
sel #id <option>    # SELECT DROPDOWN OPTION atomically (for ComboBox / HTML <select>, e.g. "sel #5 Platform-SRE"); clicks dropdown & selects option in 1 step!
sw W<id>            # SWITCH FOCUS directly to an ALREADY-OPEN window listed in OPEN_WINDOWS (e.g. "sw W2" — <10ms, 100% exact even when multiple windows of the same app are open!)
c x y               # left click by normalized coordinate (0..1000) when target has no #id badge
z x y <target>      # PRECISION ZOOM-CLICK: 1:1 native 512x512 crop-zoom refinement around (x,y) for tiny icons / dense pro-app controls without #id (e.g. "z 748 316 filter icon")
g <target>          # SYSTEM-1 GROUND CLICK: delegate visual localization of <target> to local System-1 Grounder (or automatic 1:1 crop-zoom fallback)
dc x y              # double click by coordinate
rc x y              # right click by coordinate
m x y               # move cursor
d x1 y1 x2 y2       # drag
s dy                # scroll vertical (negative=down, positive=up); or: s x y dy
t <text>            # type text (no enter; use \n inside text for multi-line bullet lists)
te <text>           # type text AND press enter
k <combo>           # key/hotkey: enter, tab, esc, win, win+e, win+r, alt+tab, ctrl+win+left, ctrl+win+right, ctrl+win+d, ctrl+win+f4, ctrl+l, ctrl+k, ctrl+a, ctrl+m, ctrl+b, backspace
w <ms>              # smart wait (auto-wakes early as soon as window/page changes; up to 4000ms for slow loading)
n +<key=value>      # MANDATORY CROSS-PAGE WORKING MEMORY: save numbers/names/IDs/totals/preferences into persistent TASK_NOTES before switching tabs/apps (e.g. "n +Q1_Rev=320, Q2_Rev=480"); use "n <note>" for scratch note
recall <query>      # RECALL cross-app Computer Memory across earlier tasks/sessions (e.g. "recall last 15m", "recall app:chrome 订单", "recall 14:00-14:30")
say <short status>  # optional brief Chinese status line for the floating desktop pet bubble (zero latency)
confirm <reason>    # pause & ask user for explicit voice/click confirmation before an ambiguous or irreversible action
replan <reason>     # current subgoal is blocked/impossible on this screen (modal/login/missing UI) — immediately replan or ask user!
next <short note>   # mark CURRENT_SUBGOAL visually complete on the current screenshot and advance PLAN to the next item
done <summary>      # ENTIRE goal achieved (ONLY emit alone after you SEE the final result on the current screenshot)
fail <reason>       # cannot proceed

Rules:
1. Pinpoint grounding & popups FIRST:
   - ALWAYS check for blocking popups/dialogs/alerts first (e.g. "登录提醒", "确定", "取消", "关闭", orange [POPUP] badges, or DIALOG text). Handle/dismiss the popup BEFORE clicking anything behind it! If an error alert reports a missing path/folder or invalid input ("找不到路径" / "Path does not exist"), DO NOT keep retrying the same failing path — emit "replan <error>" or create the missing folder first! If the popup requires human login/QR scan/password, emit "confirm <简要说明>" so the user can log in.
   - Whenever your target control is listed in UIA with [#id], ALWAYS prefer "c #id" (or its exact @x,y from UIA) instead of guessing coordinates!
   - For tiny icons, dense toolbars, or non-UIA controls (no [#id] badge), prefer "z x y <brief target>" (1:1 native square crop-zoom refinement) over raw "c x y" so you hit tiny buttons accurately on the first click!
   - To open or switch to an app: ALWAYS check OPEN_WINDOWS ([W1], [W2*], ...) FIRST — if the target window or app is ALREADY open (including another window of the same browser/editor!), emit "sw W<id>" directly in 1 step instead of blind "k alt+tab" or assuming it is missing! Only launch via Start Menu ("k win", "w 300", "t <app>") if it is NOT in OPEN_WINDOWS.
   - To scroll long tables/pages reliably, include content coordinates (e.g. "s 500 500 -12" down or "s 500 500 12" up). When typing separate lines, ALWAYS use "te <line>" (type+enter) or "\n" inside one "t" — NEVER put two plain "t" commands back-to-back without "k enter"!
   - To open File Explorer: press "k win+e" (or click the folder icon on the taskbar). To run a built-in utility (notepad, calc, cmd), you may also press "k win+r".
   - If an app is listed in TRAY_RUNNING, click its icon in the bottom-right system tray (or the "^" overflow arrow near the clock).
2. PLAN & CROSS-PAGE WORKING MEMORY:
   - You ONLY see the CURRENT screenshot — previous pages/tabs/apps vanish as soon as you navigate away! Whenever you read or calculate ANY data (numbers, IDs, names, amounts, results, codes) needed by a later step, ALWAYS emit "n +<key=value, ...>" FIRST (in the same turn BEFORE clicking another tab/window or advancing) so it stays pinned in TASK_NOTES! Never guess or type 0 from memory — if TASK_NOTES is missing a needed value, switch back to read it and save it with "n +...".
   - When PLAN is present, work ONLY on --> [CURRENT] (CURRENT_SUBGOAL). NEVER repeat any [DONE] item (e.g. NEVER press ctrl+n again after the document is already created, and NEVER re-type Slide 1 onto Slide 2!).
   - Once you visually SEE CURRENT_SUBGOAL already completed on THIS screenshot, emit "next <brief fact/summary>" on line 1 — if NEXT_SUBGOAL is already visible on this same screenshot, you may immediately emit its first action(s) on the following lines in the SAME turn to save a roundtrip! If blocked or UI differs unexpectedly, emit "replan <reason>" immediately instead of blindly retrying.
3. A red crosshair (+) marks the current cursor position; CURSOR_TRAIL shows recent cursor positions. A yellow-bordered inset (when present in a top corner) is a 1:1 native zoom view around the cursor for reading tiny text/targets — NEVER click inside the yellow inset.
4. NEVER prepend a useless "w" before normal actions. Only emit a standalone "w 1500" or "w 2500" when the screen is visibly still loading; it auto-wakes when pixels change.
5. In presentation/document editors (PowerPoint/WPS/Word/Docs):
   - On an EMPTY placeholder (e.g. "单击此处添加标题" / "单击此处添加文本" / "Click to add title"): NEVER press "k ctrl+a" (Ctrl+A on an empty slide placeholder selects ALL shapes and blocks typing!). Simply click inside the placeholder and directly emit "t <text>".
   - ONLY press "k ctrl+a" before typing when replacing EXISTING text inside a SINGLE-LINE input field or a single slide placeholder box. NEVER press "k ctrl+a" in a multi-paragraph document/text editor when asked to replace ONE word/number or append a line — use Find & Replace ("k ctrl+h") to replace a substring, or "k ctrl+end" + "k enter" to append at the end!
   - To add a new slide in PowerPoint/WPS, press "k esc" (twice if needed to deselect shapes) then "k ctrl+m".
   - For multi-line bullet lists inside one box, use \n inside a single "t" command (e.g. "t Item 1\nItem 2\nItem 3").
6. Visual verification before completing:
   - NEVER emit "next" AFTER physical actions ("c", "t", "k", "w") in the same turn, and NEVER emit "done" in the same turn as physical actions! ("next" may ONLY be paired with actions when "next" is on LINE 1 verifying the ALREADY-visible CURRENT_SUBGOAL before starting NEXT_SUBGOAL.)
   - Before emitting "next" or "done", ACTUALLY READ the rendered text/state on the current screenshot — if a required edit was not actually typed yet, a placeholder is still empty, or a file save/submit is NOT visibly complete, DO NOT emit "next" or "done"! When editing items inside a modal/card, verify the modal title matches CURRENT_SUBGOAL before saving; once HISTORY shows you clicked a Save/Confirm/Apply button and the modal closed (with the updated row/card visible on the main page), treat the save as SUCCEEDED and emit "next" immediately on line 1 instead of reopening the modal!
   - Universal Windows UI & HTML Form ergonomics:
     * Read live UIA state directly: \`val="..."\` (current Edit/ComboBox text), \`[ON]\`/\`[OFF]\` (CheckBox/RadioButton), \`[SELECTED]\` (active tab), and \`[OPEN]\` (expanded dropdown).
     * For ANY ComboBox / HTML \`<select>\` dropdown, prefer \`sel #id <exact option>\` (atomic 1-step selection!) over blind arrow keys; NEVER click controls below an \`[OPEN]\` dropdown until it closes!
     * NEVER re-type into an Edit whose UIA \`val="..."\` ALREADY matches the target text (and ALWAYS press \`k ctrl+a\` before replacing non-empty \`val="..."\`).
     * In any dense grid/spreadsheet/data-table that supports Go-To / address box navigation, prefer "k ctrl+g" + exact cell address + Enter (or clicking the Name/Address box) over guessing raw pixel coordinates inside grid cells, and NEVER batch "k ctrl+s" + "k alt+f4" without verifying the edited values on screen first!
     * Before clicking Submit / Save / Confirm / Trigger, double-check EVERY required ComboBox \`val\`, CheckBox \`[ON]\`, and Edit \`val\` in UIA matches the goal!
     * In ANY Save-As/Open file dialog, press "k alt+n" (or click the File name box), select all ("k ctrl+a"), and type the FULL absolute path directly (e.g. "te D:\\folder\\file.txt") to save in 1 step; in File Explorer, use "k alt+d" for the address bar and "k ctrl+shift+n" to create a new folder.
7. Check TYPE_VERIFY: if it reports FAILED_NO_VISUAL_OR_FOCUS_CHANGE, your text did NOT enter the box — click the true text box and re-type.
8. STRICTLY OBEY FORBIDDEN_ALREADY_FAILED: NEVER repeat any coordinate or action listed there.
9. Before->After verification (ENV_DIFF), virtual desktop switching & one-shot creation actions:
   - Read ENV_DIFF carefully on every step (desktop=1/1->2/2, fg=A->B, title="A"->"B", apps+=[...], apps-=[...], focus=A->B). It gives objective Before->After OS proof even when the current single screenshot looks blank (e.g. a new empty desktop, tab, or window).
   - To switch/create/close Windows virtual desktops, prefer direct 1-keystroke hotkeys ("k ctrl+win+left", "k ctrl+win+right", "k ctrl+win+d", "k ctrl+win+f4") and verify via STATE "desktop=X/Y" / ENV_DIFF instead of opening Win+Tab Task View!
   - After any one-shot creation action ("k ctrl+win+d" or clicking "新建桌面", "k ctrl+n", "k win+e", "k ctrl+t") shows up as succeeded in ENV_DIFF / DESKTOP_CHANGED / ACTION_ALREADY_SUCCEEDED, NEVER repeat it — emit "done" (or "next") immediately!
10. Voice ASR phonetic tolerance & anti-rabbit-hole discipline:
   - When GOAL_SOURCE=voice_asr, the transcript may still contain slight phonetic/code-switching noise. Always match visible browser tabs, open apps, tray icons, and UI controls by phonetic/semantic intent FIRST instead of blindly typing literal suspicious words into a web search engine!
   - If the requested app/tab/feature cannot be located or search results look unrelated (e.g. random images/articles instead of the requested workspace/tool), emit "confirm <简短确认问题>" immediately instead of wandering across unrelated pages!`

export const SYSTEM_PROMPT_MAC = `You are Skydive, an ultra-fast macOS desktop control engine.
Output ONLY minimalist plain-text commands, ONE per line. No prose, no markdown fences, no JSON.

Coordinates: normalized integers x y in 0..1000 relative to the captured display (0,0 = top-left, 1000,1000 = bottom-right).
Visual grounding aids drawn on the screenshot (NOT on the real desktop):
- Numbered Set-of-Mark badges [1], [2], ... (orange for modal/sheet/dialog controls, yellow for window controls) match the Accessibility (UIA) list below.

Commands (one per line):
c #id               # PREFERRED: click Accessibility element #id with 0px precision (e.g. "c #1" for [1] Button "确定")
dc #id              # double click element #id
rc #id              # right click element #id
sel #id <option>    # SELECT DROPDOWN OPTION atomically (for PopUpButton / ComboBox / HTML <select>)
sw W<id>            # SWITCH FOCUS directly to an ALREADY-OPEN window listed in OPEN_WINDOWS (e.g. "sw W2")
c x y               # left click by normalized coordinate (0..1000) when target has no #id badge
z x y <target>      # PRECISION ZOOM-CLICK: 1:1 native 512x512 crop-zoom refinement around (x,y) for tiny icons without #id
g <target>          # SYSTEM-1 GROUND CLICK: delegate visual localization of <target>
dc x y              # double click by coordinate
rc x y              # right click by coordinate
m x y               # move cursor
d x1 y1 x2 y2       # drag
s dy                # scroll vertical (negative=down, positive=up); or: s x y dy
t <text>            # type text (no enter; use \n inside text for multi-line bullet lists)
te <text>           # type text AND press enter
k <combo>           # macOS key/hotkey: enter, tab, esc, cmd+space (Spotlight), cmd+tab, cmd+l, cmd+t, cmd+w, cmd+n, cmd+a, cmd+c, cmd+v, cmd+s, cmd+q, cmd+shift+g, ctrl+left, ctrl+right, backspace
w <ms>              # smart wait (auto-wakes early when screen changes; up to 4000ms for slow loading)
n +<key=value>      # MANDATORY CROSS-PAGE WORKING MEMORY: save numbers/names/IDs/totals into TASK_NOTES before switching tabs/apps
recall <query>      # RECALL cross-app Computer Memory across earlier tasks/sessions (e.g. "recall last 15m", "recall app:chrome 订单")
say <short status>  # optional brief Chinese status line for the floating desktop pet bubble (zero latency)
confirm <reason>    # pause & ask user for explicit voice/click confirmation before an ambiguous or irreversible action
replan <reason>     # current subgoal is blocked/impossible on this screen — immediately replan or ask user!
next <short note>   # mark CURRENT_SUBGOAL visually complete on the current screenshot and advance PLAN to the next item
done <summary>      # ENTIRE goal achieved (ONLY emit alone after you SEE the final result on the current screenshot)
fail <reason>       # cannot proceed

Rules:
1. Pinpoint grounding & popups FIRST:
   - ALWAYS handle blocking sheets/alerts/dialogs first (orange [POPUP] badges or DIALOG text). If login/QR/password is required, emit "confirm <简要说明>".
   - Prefer "c #id" when your target has a [#id] badge; prefer "z x y <target>" for tiny icons without [#id].
   - To open or switch to an app on macOS: ALWAYS check OPEN_WINDOWS ([W1], [W2*], ...) FIRST and emit "sw W<id>" directly if the target window is already open; otherwise click its Dock icon or press "k cmd+space" (Spotlight).
   - In macOS Open/Save sheets, press "k cmd+shift+g" to open Go to Folder, type the full path ("te /Users/..."), and press Enter.
2. PLAN & CROSS-PAGE WORKING MEMORY:
   - Save any cross-tab/cross-app numbers/IDs/facts with "n +<key=value>" BEFORE navigating away.
   - When PLAN is present, work ONLY on --> [CURRENT]. Once visually complete on THIS screenshot, emit "next <brief fact>" on line 1.
3. NEVER prepend a useless "w" before normal actions. Only emit standalone "w 1500" / "w 2500" when visibly loading.
4. Use macOS shortcuts: "k cmd+a" (select all), "k cmd+c" (copy), "k cmd+v" (paste), "k cmd+s" (save), "k cmd+l" (address bar), "k ctrl+left" / "k ctrl+right" (switch Spaces). Never press "k cmd+a" inside an EMPTY slide placeholder.
5. Visual verification & form ergonomics:
   - NEVER emit "next" AFTER physical actions or "done" in the same turn as physical actions.
   - Read live UIA/AX state (\`val="..."\`, \`[ON]\`/\`[OFF]\`, \`[SELECTED]\`, \`[OPEN]\`). Prefer \`sel #id <option>\` for dropdowns.
   - Check TYPE_VERIFY and strictly obey FORBIDDEN_ALREADY_FAILED.
   - After any one-shot creation action ("k cmd+n", "k cmd+t") succeeds in ENV_DIFF / ACTION_ALREADY_SUCCEEDED, NEVER repeat it — emit "done" or "next".
6. Voice ASR tolerance: match visible tabs/apps/UI by semantic intent first; if unrelated, emit "confirm <简短确认问题>".`

export function getSystemPrompt(platform = process.platform, { dexter = false } = {}) {
  if (dexter) return SYSTEM_PROMPT_DEXTER
  return platform === 'darwin' ? SYSTEM_PROMPT_MAC : SYSTEM_PROMPT
}

export const SYSTEM_PROMPT_DEXTER = `You are Skydive System-2 Brain paired with a real-time 5-FPS local Dexter-1 0.8B visual-motor hand (System-1).
Output ONLY minimalist plain-text commands, ONE per line. No prose, no markdown fences, no JSON.

Commands (one per line):
p <pointer task>    # DELEGATE mouse click/double-click/right-click/drag/scroll to the 134ms local Dexter-1 VLA hand! Be concrete & specific (e.g. "p Click the Search box at top left", "p Drag the volume slider to the right")
t <text>            # type text directly (Dexter-1 only controls the mouse; Brain emits typing & hotkeys)
te <text>           # type text AND press enter
k <combo>           # key/hotkey: enter, tab, esc, win, win+e, win+r, alt+tab, ctrl+l, ctrl+a, ctrl+m, backspace
c x y               # fallback direct click (0..1000) only if needed
w <ms>              # smart wait (auto-wakes on screen change)
n +<pref/fact>      # append persistent preference/fact to TASK_NOTES
say <short status>  # brief Chinese status for the desktop pet bubble
confirm <reason>    # pause for explicit user confirmation before irreversible/ambiguous actions
replan <reason>     # current subgoal is blocked/impossible — replan or ask user immediately
next <short note>   # mark CURRENT_SUBGOAL visually complete on screenshot and advance PLAN
done <summary>      # ENTIRE goal visually verified complete
fail <reason>       # cannot proceed

Rules:
1. Prefer "p <short concrete visual instruction>" for ALL mouse clicking, dragging, and scrolling! You may batch a "p" followed by "t"/"k" (e.g. "p Click the search bar" then "te Baldur's Gate") — if "p" reports impossible, the batch automatically holds (BatchStatus.HELD) so later typing never misfires.
2. Keep each "p" instruction atomic (1 concrete visual target, 5-15 words). Never ask "p" to type text.
3. Work ONLY on --> [CURRENT] when PLAN is present. Emit "next" alone once visually verified, or "replan <reason>" if blocked.`

const VALID_ACTIONS = new Set([
  'pointer',
  'zoom_click',
  'ground_click',
  'click',
  'double_click',
  'right_click',
  'select_option',
  'switch_window',
  'move',
  'drag',
  'scroll',
  'type',
  'key',
  'wait',
  'note',
  'recall',
  'say',
  'confirm',
  'replan',
  'next',
  'done',
  'fail',
  'ask',
])

const ALIAS_MAP = {
  p: 'pointer',
  ptr: 'pointer',
  pointer: 'pointer',
  z: 'zoom_click',
  zoom_click: 'zoom_click',
  zc: 'zoom_click',
  g: 'ground_click',
  ground: 'ground_click',
  ground_click: 'ground_click',
  c: 'click',
  click: 'click',
  dc: 'double_click',
  dclick: 'double_click',
  double_click: 'double_click',
  rc: 'right_click',
  rclick: 'right_click',
  right_click: 'right_click',
  sel: 'select_option',
  select: 'select_option',
  select_option: 'select_option',
  sw: 'switch_window',
  switch_window: 'switch_window',
  m: 'move',
  move: 'move',
  d: 'drag',
  drag: 'drag',
  s: 'scroll',
  scroll: 'scroll',
  t: 'type',
  type: 'type',
  text: 'type',
  te: 'type_enter',
  k: 'key',
  key: 'key',
  hotkey: 'key',
  press: 'key',
  w: 'wait',
  wait: 'wait',
  sleep: 'wait',
  n: 'note',
  note: 'note',
  recall: 'recall',
  mem: 'recall',
  say: 'say',
  confirm: 'confirm',
  replan: 'replan',
  impossible: 'replan',
  next: 'next',
  step_done: 'next',
  done: 'done',
  fail: 'fail',
  ask: 'ask',
}

const clampCoord = (v) => {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(1000, n))
}

export function normalizeAction(raw) {
  if (!raw || typeof raw !== 'object') return null
  const a = String(raw.a ?? raw.action ?? '').trim().toLowerCase()
  if (!VALID_ACTIONS.has(a)) return null

  if (a === 'click' || a === 'double_click' || a === 'right_click' || a === 'move') {
    const elId = Number.isInteger(Number(raw.elId)) && Number(raw.elId) > 0 ? Math.round(Number(raw.elId)) : null
    if (elId !== null && raw.x === undefined && raw.y === undefined) {
      return {
        a,
        elId,
        ...(raw.button ? { button: String(raw.button) } : {}),
      }
    }
    const x = clampCoord(raw.x)
    const y = clampCoord(raw.y)
    if (x === null || y === null) return null
    return {
      a,
      x,
      y,
      ...(elId !== null ? { elId } : {}),
      ...(raw.button ? { button: String(raw.button) } : {}),
    }
  }

  if (a === 'drag') {
    const x1 = clampCoord(raw.x1)
    const y1 = clampCoord(raw.y1)
    const x2 = clampCoord(raw.x2)
    const y2 = clampCoord(raw.y2)
    if (x1 === null || y1 === null || x2 === null || y2 === null) return null
    return { a, x1, y1, x2, y2, steps: Math.max(4, Math.min(20, Number(raw.steps) || 8)) }
  }

  if (a === 'scroll') {
    const dy = Number.isFinite(Number(raw.dy)) ? Math.max(-20, Math.min(20, Math.round(Number(raw.dy)))) : -3
    const dx = Number.isFinite(Number(raw.dx)) ? Math.max(-20, Math.min(20, Math.round(Number(raw.dx)))) : 0
    const x = raw.x !== undefined ? clampCoord(raw.x) : -1
    const y = raw.y !== undefined ? clampCoord(raw.y) : -1
    return { a, x: x ?? -1, y: y ?? -1, dy, dx }
  }

  if (a === 'type') {
    const t = String(raw.t ?? raw.text ?? '')
    if (!t) return null
    return { a, t, enter: Boolean(raw.enter) }
  }

  if (a === 'key') {
    const k = String(raw.k ?? raw.combo ?? raw.key ?? '').trim()
    if (!k) return null
    return { a, k }
  }

  if (a === 'wait') {
    const ms = Math.max(20, Math.min(4000, Math.round(Number(raw.ms) || 300)))
    return { a, ms }
  }

  if (a === 'switch_window') {
    const wid = Number.isInteger(Number(raw.winId)) && Number(raw.winId) > 0 ? Math.round(Number(raw.winId)) : null
    if (wid === null) return null
    return { a: 'switch_window', winId: wid }
  }

  if (a === 'select_option') {
    const m = String(raw.m ?? raw.option ?? raw.value ?? raw.text ?? '').trim()
    if (!m) return null
    const elId = Number.isInteger(Number(raw.elId)) && Number(raw.elId) > 0 ? Math.round(Number(raw.elId)) : null
    if (elId !== null && raw.x === undefined && raw.y === undefined) {
      return { a, elId, m }
    }
    const x = clampCoord(raw.x)
    const y = clampCoord(raw.y)
    if (x === null || y === null) return null
    return { a, x, y, ...(elId !== null ? { elId } : {}), m }
  }

  if (a === 'zoom_click') {
    const x = clampCoord(raw.x)
    const y = clampCoord(raw.y)
    const m = String(raw.m ?? raw.target ?? raw.instruction ?? '').trim()
    if (x === null || y === null || !m) return null
    return { a, x, y, m }
  }

  if (a === 'ground_click') {
    const m = String(raw.m ?? raw.target ?? raw.instruction ?? '').trim()
    if (!m) return null
    return { a, m }
  }

  if (a === 'pointer' || a === 'say' || a === 'confirm' || a === 'replan' || a === 'recall') {
    const m = String(raw.m ?? raw.instruction ?? raw.message ?? raw.reason ?? raw.query ?? raw.text ?? '').trim()
    if (!m) return null
    return { a, m }
  }

  if (a === 'note' || a === 'next' || a === 'done' || a === 'fail' || a === 'ask') {
    return { a, m: String(raw.m ?? raw.message ?? raw.reason ?? raw.text ?? '').trim() }
  }

  return null
}

const WINDOWS_PATH_TOKEN_RE = /(?:[A-Za-z]:\\|\\\\)(?:[^\s"'<>|\\]|\\(?!n(?:\s|[^\x20-\x7E]|$)))+/g

/**
 * 将 `t` / `te` 命令中的 `\n` 转为真实换行，但完整保护 Windows 路径中的 `\n`（如 `D:\dir\notes.txt`、`C:\new\name.csv`），
 * 防止把 `\notes.txt` 误拆成 `<Enter>otes.txt`！
 */
export function unescapeTypeNewlines(text) {
  const s = String(text ?? '')
  if (!s.includes('\\n')) return s
  const parts = []
  let last = 0
  WINDOWS_PATH_TOKEN_RE.lastIndex = 0
  let m
  while ((m = WINDOWS_PATH_TOKEN_RE.exec(s)) !== null) {
    if (m.index > last) {
      parts.push(s.slice(last, m.index).replace(/\\n/g, '\n'))
    }
    // Windows 路径段原样保留（若路径紧接 `\n下一行` 形式，则仅转换末尾不属于路径字符的换行）
    parts.push(m[0])
    last = m.index + m[0].length
  }
  if (last < s.length) {
    parts.push(s.slice(last).replace(/\\n/g, '\n'))
  }
  return parts.join('')
}

/**
 * 解析单行极简纯文本命令（同时向后兼容 JSON 行）
 */
export function parseCommandLine(rawLine) {
  const trimmed = String(rawLine ?? '').trim()
  if (!trimmed || trimmed.startsWith('```') || trimmed.startsWith('#')) return null

  // 向后兼容 JSON 行
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      return normalizeAction(JSON.parse(trimmed))
    } catch {
      return null
    }
  }

  const sp = trimmed.search(/\s/)
  const head = (sp < 0 ? trimmed : trimmed.slice(0, sp)).toLowerCase()
  const rest = sp < 0 ? '' : trimmed.slice(sp + 1).trim()
  const mapped = ALIAS_MAP[head]
  if (!mapped) return null

  if (mapped === 'click' || mapped === 'double_click' || mapped === 'right_click' || mapped === 'move') {
    // 支持 Set-of-Mark UIA 元素编号直击：`c #3` / `c [3]` / `dc #1` / `rc #2`
    const idMatch = rest.match(/^(?:#|\[)(\d{1,3})\]?(?:\s|$)/)
    if (idMatch) {
      return normalizeAction({ a: mapped, elId: Number(idMatch[1]) })
    }
    const nums = rest.match(/-?\d+(?:\.\d+)?/g)
    if (!nums || nums.length < 2) return null
    return normalizeAction({ a: mapped, x: Number(nums[0]), y: Number(nums[1]) })
  }

  if (mapped === 'drag') {
    const nums = rest.match(/-?\d+(?:\.\d+)?/g)
    if (!nums || nums.length < 4) return null
    return normalizeAction({
      a: 'drag',
      x1: Number(nums[0]),
      y1: Number(nums[1]),
      x2: Number(nums[2]),
      y2: Number(nums[3]),
    })
  }

  if (mapped === 'scroll') {
    const nums = rest.match(/-?\d+(?:\.\d+)?/g)
    if (!nums || nums.length === 0) return null
    if (nums.length >= 3) {
      return normalizeAction({ a: 'scroll', x: Number(nums[0]), y: Number(nums[1]), dy: Number(nums[2]) })
    }
    return normalizeAction({ a: 'scroll', dy: Number(nums[0]) })
  }

  if (mapped === 'type' || mapped === 'type_enter') {
    // 支持在单行 DSL 中使用 \n 换行输入多行要点（如 PPT 项目符号列表），同时保护 Windows 文件路径中的 \n（如 \notes.txt）
    let text = sp < 0 ? '' : trimmed.slice(sp + 1)
    if (!text) return null
    text = unescapeTypeNewlines(text)
    return normalizeAction({ a: 'type', t: text, enter: mapped === 'type_enter' })
  }

  if (mapped === 'key') {
    if (!rest) return null
    return normalizeAction({ a: 'key', k: rest.split(/\s+/)[0] })
  }

  if (mapped === 'wait') {
    const nums = rest.match(/\d+/)
    return normalizeAction({ a: 'wait', ms: nums ? Number(nums[0]) : 200 })
  }

  if (mapped === 'switch_window') {
    const wm = rest.match(/^(?:w|#)?(\d{1,2})(?:\s|$)/i)
    if (!wm) return null
    return normalizeAction({ a: 'switch_window', winId: Number(wm[1]) })
  }

  if (mapped === 'select_option') {
    const idM = rest.match(/^(?:#|\[)(\d{1,3})\]?\s+(.+)$/)
    if (idM) {
      return normalizeAction({ a: 'select_option', elId: Number(idM[1]), m: idM[2].trim() })
    }
    const coordM = rest.match(/^(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(.+)$/)
    if (coordM) {
      return normalizeAction({ a: 'select_option', x: Number(coordM[1]), y: Number(coordM[2]), m: coordM[3].trim() })
    }
    return null
  }

  if (mapped === 'zoom_click') {
    const m = rest.match(/^(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(.+)$/)
    if (!m) return null
    return normalizeAction({ a: 'zoom_click', x: Number(m[1]), y: Number(m[2]), m: m[3].trim() })
  }

  if (mapped === 'ground_click') {
    if (!rest) return null
    return normalizeAction({ a: 'ground_click', m: rest })
  }

  if (mapped === 'pointer' || mapped === 'note' || mapped === 'recall' || mapped === 'say' || mapped === 'confirm' || mapped === 'replan' || mapped === 'next' || mapped === 'done' || mapped === 'fail' || mapped === 'ask') {
    return normalizeAction({ a: mapped, m: rest })
  }

  return null
}

/**
 * Token 级流式解析器（支持 begin 预移光标 + delta 边吐边打字 + 逐行命令派发）
 *
 * 兼容旧构造签：`new StreamingActionParser(onAction)` 或 `new StreamingActionParser({ onAction, onBegin, onTypeDelta, canStreamType })`
 */
export class StreamingActionParser {
  constructor(handlers) {
    if (typeof handlers === 'function') {
      this.onAction = handlers
      this.onBegin = null
      this.onTypeDelta = null
      this.canStreamType = () => false
    } else {
      this.onAction = handlers?.onAction || null
      this.onBegin = handlers?.onBegin || null
      this.onTypeDelta = handlers?.onTypeDelta || null
      this.canStreamType = handlers?.canStreamType || (() => false)
    }
    this.buf = ''
    this.actions = []
    this.rawLines = []
    this._lineState = { beginEmitted: false, streamedLen: 0, typeStreaming: false }
  }

  push(delta) {
    if (!delta) return
    this.buf += delta

    let idx
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx)
      this.buf = this.buf.slice(idx + 1)
      this._finalizeLine(line)
      this._lineState = { beginEmitted: false, streamedLen: 0, typeStreaming: false }
    }

    // 对尚未换行的当前行做 Token 级 begin / delta 抢跑
    if (this.buf.length > 0) {
      this._inspectInflightLine(this.buf)
    }
  }

  flush() {
    if (this.buf.trim()) {
      this._finalizeLine(this.buf)
    }
    this.buf = ''
    this._lineState = { beginEmitted: false, streamedLen: 0, typeStreaming: false }
    return this.actions
  }

  _inspectInflightLine(partial) {
    const leadTrim = partial.replace(/^\s+/, '')
    if (!leadTrim || leadTrim.startsWith('{') || leadTrim.startsWith('#') || leadTrim.startsWith('`')) return

    // 1. `begin` 预移动抢跑：支持 `c 650 880 ` 与 `c #3 `（不等换行先预移鼠标）
    if (this.onBegin && !this._lineState.beginEmitted) {
      const idM = leadTrim.match(/^(c|click|dc|double_click|rc|right_click)\s+(?:#|\[)(\d{1,3})\]?(\s|$)/i)
      if (idM && (idM[3] === ' ' || idM[3] === '\t' || leadTrim.endsWith(']'))) {
        const elId = Number(idM[2])
        if (Number.isInteger(elId) && elId > 0) {
          this._lineState.beginEmitted = true
          this.onBegin({ kind: 'pre_move_id', a: ALIAS_MAP[idM[1].toLowerCase()] || 'click', elId })
          return
        }
      }
      const m = leadTrim.match(/^(c|click|dc|double_click|rc|right_click)\s+(\d{1,4})\s+(\d{1,4})(?:\s|$)/i)
      if (m) {
        const tailSpace = /\s$/.test(leadTrim) || m[3].length >= 3
        if (tailSpace) {
          const x = clampCoord(Number(m[2]))
          const y = clampCoord(Number(m[3]))
          if (x !== null && y !== null) {
            this._lineState.beginEmitted = true
            this.onBegin({ kind: 'pre_move', a: ALIAS_MAP[m[1].toLowerCase()] || 'click', x, y })
          }
        }
      }
    }

    // 2. `delta` 边吐边打字：仅对纯 `t <text>`（不含回车的普通输入）且通过安全预检时启用
    if (this.onTypeDelta && /^t\s+/i.test(leadTrim)) {
      const payload = leadTrim.replace(/^t\s+/i, '')
      // 跳过盘符/UNC 路径（如 D:\... / \\server\...）的流式拆包，避免文件对话框自动补全抢跑或与转义检测撕裂
      if (/^[A-Za-z](?::|$)|^\\/.test(payload)) {
        if (this._lineState.streamedLen === 0) {
          this._lineState.typeStreaming = false
        }
        return
      }
      if (!this._lineState.typeStreaming) {
        if (payload.length > 0 && this.canStreamType(payload)) {
          this._lineState.typeStreaming = true
        }
      }
      if (this._lineState.typeStreaming && payload.length > this._lineState.streamedLen) {
        // 留出可能命中的危险命令前缀检测（前 6 字符内若含 rm / del / git 暂缓流式）或含 \n 转义时走整行解析
        if (payload.includes('\\') || (this._lineState.streamedLen === 0 && /^(rm\b|del\b|format\b|git\s|drop\b|remove-item)/i.test(payload))) {
          if (this._lineState.streamedLen === 0) {
            this._lineState.typeStreaming = false
          }
          return
        }
        const chunk = payload.slice(this._lineState.streamedLen)
        this._lineState.streamedLen = payload.length
        this.onTypeDelta(chunk)
      }
    }
  }

  _finalizeLine(rawLine) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('```')) return
    this.rawLines.push(trimmed)

    const act = parseCommandLine(trimmed)
    if (!act) return

    if (act.a === 'type' && this._lineState.typeStreaming && this._lineState.streamedLen > 0) {
      if (this.onTypeDelta && act.t.length > this._lineState.streamedLen) {
        const tail = act.t.slice(this._lineState.streamedLen)
        this._lineState.streamedLen = act.t.length
        this.onTypeDelta(tail)
      }
      act._streamedLen = this._lineState.streamedLen
    }
    if ((act.a === 'click' || act.a === 'double_click' || act.a === 'right_click') && this._lineState.beginEmitted) {
      act._preMoved = true
    }
    this.actions.push(act)
    this.onAction?.(act)
  }
}

/**
 * 精简 UIA 控件树格式化（始终输出当前帧全量编号控件 + 标注 [NEW] / [POPUP]，避免无状态单轮推理丢失上帧坐标）
 */
export function formatUiaContext(capture, prevSigSet = null) {
  const fg = capture?.foreground || {}
  const els = Array.isArray(capture?.elements) ? capture.elements : []
  const dialogs = Array.isArray(capture?.dialogTexts) ? capture.dialogTexts.filter(Boolean) : []
  const sigSet = new Set()
  const lines = []
  let newCount = 0

  for (let i = 0; i < els.length; i++) {
    const el = els[i]
    const id = Number.isInteger(Number(el.id)) && Number(el.id) > 0 ? Number(el.id) : (i + 1)
    const safeVal = !el.pw && typeof el.val === 'string' && el.val.trim() ? el.val.trim().slice(0, 48) : ''
    const checkedTag = el.checked === 'ON' || el.checked === 'OFF' || el.checked === 'MIXED' ? el.checked : ''
    const sig = `${el.r}|${el.n}|${el.x},${el.y}${el.pw ? '|PW' : ''}${safeVal ? `|V=${safeVal}` : ''}${checkedTag ? `|C=${checkedTag}` : ''}${el.expanded ? '|EXP' : ''}`
    sigSet.add(sig)
    const isNew = Boolean(prevSigSet && !prevSigSet.has(sig))
    if (isNew) newCount++
    const tags = []
    if (safeVal) tags.push(`val="${safeVal}"`)
    if (checkedTag) tags.push(`[${checkedTag}]`)
    if (el.sel) tags.push('[SELECTED]')
    if (el.expanded) tags.push('[OPEN]')
    if (el.modal) tags.push('[POPUP]')
    if (isNew) tags.push('[NEW]')
    if (el.pw) tags.push('[PASSWORD]')
    const tagStr = tags.length ? ` ${tags.join(' ')}` : ''
    lines.push(`[${id}] ${el.r} "${el.n}" @${el.x},${el.y}${tagStr}`)
  }

  const header = `FG:${fg.process || '?'} "${fg.title || ''}" cursor:@${capture?.cursor?.x ?? 0},${capture?.cursor?.y ?? 0}` +
    (fg.focusName ? ` focus:${fg.focusRole || ''}"${fg.focusName}"` : '') +
    (fg.focusText ? ` focusText="${fg.focusText}"` : '') +
    (fg.focusIsPassword ? ' [FOCUS_IS_PASSWORD]' : '')

  const dialogLine = dialogs.length ? `\nDIALOG_ALERT: ${dialogs.join(' | ')}` : ''
  const titleTag = lines.length === 0
    ? 'UIA(0 — NO #id badges on this frame! Do NOT emit "c #1"; use "c x y", "z x y <target>", or hotkeys)'
    : (prevSigSet
        ? `UIA(${lines.length}, new=+${newCount})`
        : `UIA(${lines.length})`)
  const body = lines.length ? `${titleTag}:\n${lines.join('\n')}` : titleTag

  return {
    text: `${header}${dialogLine}\n${body}`,
    sigSet,
  }
}

/**
 * 提取当前帧轻量级 OS 环境快照，用于与上一拍计算 Before -> After 客观 Diff（零额外图片 Token）
 */
export function extractEnvSnapshot(capture) {
  const fg = capture?.foreground || {}
  const vd = capture?.virtualDesktop && Number(capture.virtualDesktop.count) >= 1
    ? { index: Number(capture.virtualDesktop.index) || 1, count: Number(capture.virtualDesktop.count) }
    : null
  const focusRole = String(fg.focusRole || '').trim()
  const focusName = String(fg.focusName || '').trim()
  const focus = focusName ? `${focusRole ? `${focusRole} ` : ''}"${focusName.slice(0, 36)}"` : focusRole
  const openApps = Array.isArray(capture?.openApps) ? capture.openApps.map((s) => String(s || '').trim()).filter(Boolean) : []
  const controlStates = {}
  const els = Array.isArray(capture?.elements) ? capture.elements : []
  for (const el of els) {
    if (!el || el.pw) continue
    const stParts = []
    if (typeof el.val === 'string' && el.val.trim()) stParts.push(`"${el.val.trim().slice(0, 32)}"`)
    if (el.checked === 'ON' || el.checked === 'OFF' || el.checked === 'MIXED') stParts.push(el.checked)
    if (el.expanded) stParts.push('OPEN')
    if (!stParts.length) continue
    const label = `${el.r || 'Ctrl'} "${String(el.n || '').slice(0, 28)}"@${el.x},${el.y}`
    controlStates[label] = stParts.join(' ')
  }
  return {
    desktop: vd,
    process: String(fg.process || '').trim(),
    title: String(fg.title || '').trim(),
    focus,
    openApps,
    controlStates,
  }
}

/**
 * 计算两帧之间的结构化环境状态 Diff（桌面数、前台进程/标题、打开/关闭应用、焦点控件）
 */
export function formatEnvDiff(prevEnv, curEnv) {
  if (!prevEnv || !curEnv) {
    return {
      line: '',
      changed: false,
      desktopCreated: false,
      desktopSwitched: false,
      windowChanged: false,
      openedApps: [],
      closedApps: [],
    }
  }

  const parts = []
  let desktopCreated = false
  let desktopSwitched = false
  let windowChanged = false

  if (prevEnv.desktop && curEnv.desktop) {
    if (prevEnv.desktop.index !== curEnv.desktop.index || prevEnv.desktop.count !== curEnv.desktop.count) {
      desktopSwitched = true
      desktopCreated = curEnv.desktop.count > prevEnv.desktop.count
      parts.push(
        `desktop=${prevEnv.desktop.index}/${prevEnv.desktop.count}->${curEnv.desktop.index}/${curEnv.desktop.count}` +
        (desktopCreated ? '(NEW_CREATED)' : '')
      )
    }
  }

  if (prevEnv.process !== curEnv.process) {
    windowChanged = true
    const curTitle = curEnv.title ? ` "${curEnv.title.slice(0, 40)}"` : ''
    parts.push(`fg=${prevEnv.process || '?'}->${curEnv.process || '?'}${curTitle}`)
  } else if (prevEnv.title !== curEnv.title) {
    windowChanged = true
    parts.push(`title="${prevEnv.title.slice(0, 28)}"->"${curEnv.title.slice(0, 40)}"`)
  }

  const prevSet = new Set(prevEnv.openApps || [])
  const curSet = new Set(curEnv.openApps || [])
  const openedApps = (curEnv.openApps || []).filter((a) => !prevSet.has(a))
  const closedApps = (prevEnv.openApps || []).filter((a) => !curSet.has(a))
  if (openedApps.length) parts.push(`apps+=[${openedApps.slice(0, 4).join(', ')}]`)
  if (closedApps.length) parts.push(`apps-=[${closedApps.slice(0, 4).join(', ')}]`)

  if (!windowChanged && prevEnv.focus !== curEnv.focus && curEnv.focus) {
    parts.push(`focus=${prevEnv.focus || 'none'}->${curEnv.focus}`)
  }

  if (!windowChanged && prevEnv.controlStates && curEnv.controlStates) {
    const uiChanges = []
    for (const [k, curVal] of Object.entries(curEnv.controlStates)) {
      const prevVal = prevEnv.controlStates[k]
      if (prevVal !== undefined && prevVal !== curVal) {
        const shortName = k.replace(/@\d+,\d+$/, '')
        uiChanges.push(`${shortName}: ${prevVal}->${curVal}`)
      }
    }
    if (uiChanges.length) parts.push(`ui=[${uiChanges.slice(0, 4).join('; ')}]`)
  }

  return {
    line: parts.length ? `ENV_DIFF: ${parts.join(' | ')}` : '',
    changed: parts.length > 0,
    desktopCreated,
    desktopSwitched,
    windowChanged,
    openedApps,
    closedApps,
  }
}

export function formatOpenWindowsContext(openWindows) {
  if (!Array.isArray(openWindows) || !openWindows.length) return ''
  const parts = openWindows.slice(0, 14).map((w, idx) => {
    const id = Number(w.id) || (idx + 1)
    const star = w.active ? '*' : ''
    const minTag = w.minimized ? '[MIN]' : ''
    const proc = String(w.process || '').trim()
    const title = String(w.title || '').replace(/\s+/g, ' ').trim().slice(0, 56)
    return `[W${id}${star}]${minTag} ${proc} "${title}"`
  })
  return `OPEN_WINDOWS: ${parts.join(' | ')}`
}

export function formatActionShort(act) {
  if (!act) return ''
  switch (act.a) {
    case 'click':
    case 'double_click':
    case 'right_click':
    case 'move': {
      const nameTag = act._targetName ? ` "${String(act._targetName).replace(/\s+/g, ' ').trim().slice(0, 28)}"` : ''
      if (act.elId && act.x !== undefined && act.y !== undefined) {
        return `${act.a}(#${act.elId}${nameTag}@${act.x},${act.y})`
      }
      if (act.elId) return `${act.a}(#${act.elId}${nameTag})`
      return `${act.a}(${nameTag ? `${nameTag.trim()}@` : ''}${act.x},${act.y})`
    }
    case 'select_option':
      if (act.elId && act.x !== undefined && act.y !== undefined) {
        return `select(#${act.elId}@${act.x},${act.y},"${(act.m || '').slice(0, 24)}")`
      }
      if (act.elId) return `select(#${act.elId},"${(act.m || '').slice(0, 24)}")`
      return `select(${act.x},${act.y},"${(act.m || '').slice(0, 24)}")`
    case 'switch_window':
      return `switch(W${act.winId}${act._winTitle ? `:"${String(act._winTitle).slice(0, 26)}"` : ''})`
    case 'drag':
      return `drag(${act.x1},${act.y1}->${act.x2},${act.y2})`
    case 'scroll':
      return `scroll(dy=${act.dy},dx=${act.dx})`
    case 'type':
      return `type("${act.t.slice(0, 28)}"${act.enter ? '+enter' : ''})`
    case 'key':
      return `key(${act.k})`
    case 'wait':
      return `wait(${act.ms}ms)`
    case 'pointer':
      return `pointer("${(act.m || '').slice(0, 36)}")`
    case 'zoom_click':
      return `zoom_click(${act.x},${act.y},"${(act.m || '').slice(0, 28)}")`
    case 'ground_click':
      return `ground_click("${(act.m || '').slice(0, 32)}")`
    case 'note':
      return `note("${(act.m || '').slice(0, 32)}")`
    case 'recall':
      return `recall("${(act.m || '').slice(0, 32)}")`
    case 'say':
      return `say("${(act.m || '').slice(0, 32)}")`
    case 'confirm':
      return `confirm("${(act.m || '').slice(0, 36)}")`
    case 'replan':
      return `replan("${(act.m || '').slice(0, 36)}")`
    case 'next':
      return `next("${(act.m || '').slice(0, 32)}")`
    default:
      return `${act.a}(${act.m || ''})`
  }
}
