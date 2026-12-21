# ⚡ dsh-skydive

[简体中文](README.md) | [English](README.en.md)

A full-duplex, real-time Skydive-style desktop agent and OS-level voice desktop-pet plugin for **DeepSeek Harness (`dsh >= 0.2.0-rc.1`)**.

Built with **pure DeepSeek (`deepseek-flash`, zero local GPU grounding model required)** and **zero external npm dependencies**, featuring a **dual-speed architecture** (`Thinking OFF` for sub-second streaming execution + on-demand `Low-Think` visual completion reflection), **Set-of-Mark + live UIA control state + resolution-adaptive 2-stage Crop-Zoom**, cross-app **Computer Memory**, **zero-token static Proactive Watch Mode**, Soft Barge-in natural-language voice steering, a hardware-composited transparent desktop pet, a dual-layer sub-pixel freehand screen overlay, and `<1ms` local high-risk safety braking.

> **Cross-Platform Native Support (Windows + macOS)**: The core execution loop, streaming micro-action DSL, dual-speed reflector, Computer Memory, voice semantic router, and safety gate are OS-agnostic. OS interaction is decoupled behind a clean NDJSON native bridge with **built-in native daemons for both Windows 10/11 (C# / .NET) and macOS (Swift / ScreenCaptureKit / AXUIElement / CGEvent)**.

<p align="center">
  <img src="assets/demo/dsh-skydive-preview.gif" width="760" alt="dsh-skydive Intro Demo" />
  <br />
  <sub><a href="assets/demo/dsh-skydive-intro.mp4">🎬 Watch / Download 720p 30fps HD Intro Video (MP4)</a></sub>
</p>

<p align="center">
  <img src="assets/pet/pet-inspect.png" width="96" alt="Inspecting / Running" />
  <img src="assets/pet/pet-happy.png" width="96" alt="Standby / Completed" />
  <img src="assets/pet/pet-ask.png" width="96" alt="Awaiting Confirmation / Paused" />
  <img src="assets/pet/pet-dizzy.png" width="96" alt="Stopped / Failed" />
</p>

## 📊 Measured Benchmarks (Pure DeepSeek, Zero Local GPU)

| Dimension | Measured Result | Key Mechanism |
| --- | --- | --- |
| **End-to-End Step Latency** | **0.6 – 1.2s / step** (**~15–20×** faster than classic screenshot → CoT → JSON CUA) | Hardcoded `Thinking OFF` + compact single-line streaming DSL |
| **Blind OSWorld-G (Pure DS)** | **83.3%** overall (**90.0%** Near50) | Set-of-Mark `#id` + crisp `1280px` default capture + progressive Crop-Zoom |
| **ScreenSpot-Pro (4K / Tiny Icons)** | **5.7×** accuracy gain over single-shot click | `z x y <target>` resolution-adaptive 2-stage 1:1 Crop-Zoom + optional `1920px` HD |
| **Complex Multi-Tab HTML Form Suite** | **6 / 6 (100%)**, avg `12.7` steps / `21.4s` | Live UIA control state + atomic `sel #id <option>` + verified milestone handoff |
| **8-Task Cross-App Long-Horizon Suite (OSWorld/WAA/OfficeBench style)** | **6 / 8 (75.0%, incl. 2/3 unseen blind)**, avg `15.3` steps | Multi-window `OPEN_WINDOWS` + atomic `sw W#` switch + `Spinner` UIA + semantic click history + 2-pass reflector |
| **Freehand Screen-Circle Mapping** | **0.15px** mean error (2560×1600 @ 150% DPI) | Dual-layer hardware-composited overlay + `WDA_EXCLUDEFROMCAPTURE` zero capture leak |
| **Automated Test Suite** | **58 cross-platform tests** (Windows + macOS CI) | DSL, safety brake, grounding/zoom, window switch, Computer Memory, reflector, Watch & native daemons |

## ✨ Highlights

1. **Dual-Speed Architecture: `Thinking OFF` Fast Loop + On-Demand `Low-Think` Completion Reflector**
   - **Fast Execution Path**: Calls DSH's native `ctx.llm.stream({ reasoningEffort: 'off' })` (`thinking: { type: 'disabled' }`) — zero extra API keys, minimal TTFT, and **zero impact** on your normal DSH chat reasoning configuration.
   - **Visual Completion Audit (`lib/reflector.js`)**: When a multi-step task emits `done`, an on-demand `Low-Think` (`reasoningEffort: 'low'`) visual reflector runs at most once against the latest screenshot and goal checklist — catching premature completion (e.g., forgotten fields or unclosed windows) and injecting an exact fix instruction to finish cleanly.
2. **Pure-DS Precision Grounding + Live UIA Control State + Atomic Primitives**
   - **Minimalist Single-Line Streaming DSL**: `c #id` (Set-of-Mark direct click), `c x y`, `z x y <target>` (resolution-adaptive 2-stage 1:1 Crop-Zoom), `sel #id <option>` (atomic native dropdown selection), `sw W<id>` (atomic `<10ms` live-window switch from `OPEN_WINDOWS`, never launches external executables), `t <text>`, `k win+e`, `d x1 y1 x2 y2`, `say <status>`, `confirm <gate>`, `replan <reason>`, `next <milestone facts>`, `n +<key=val>` (persistent working memory), and `recall <query>`.
   - **Zero-Extra-IPC Live UIA State**: Streams live input values `val="..."` (strictly skipping `IsPassword` fields), toggle states `[ON]`/`[OFF]`, `[SELECTED]`, and `[OPEN]`, plus compact `ENV_DIFF` `ui=[...]` transitions.
   - **Strict Batch Cut-Off & Long-Horizon Planning**: Combines `BatchStatus.HELD` failure cut-off (inspired by `Steelman-Labs/dexter`), rolling `CURSOR_TRAIL`, persistent `TASK_NOTES`, and a long-horizon milestone planner (`lib/planner.js`) with live mid-flight voice revision.
3. **Cross-App Computer Memory (`lib/memory-store.js`)**
   - Maintains a password-redacted, 100%-local JSONL ring buffer (`~/.dsh-skydive/computer-memory.jsonl`, max 500 entries) tracking cross-app activity.
   - Recall anytime inside a task via `recall <query>` (supports `last 15m`, `HH:MM-HH:MM`, `app:chrome`, and keywords) or externally via `GET /skydive/memory` and `POST /skydive/memory/clear`.
4. **Proactive Visual Watch Mode (`POST /skydive/watch`)**
   - Watch the screen continuously for user-defined rules (e.g., *"Alert me if the terminal build fails"* or *"Notify me when the approval modal appears"*).
   - Consumes **0 LLM tokens while the screen is static** using `~4ms` native `fastHash` pixel polling; wakes automatically only on real visual changes to evaluate your rule and notify or launch a follow-up task.
5. **Soft Barge-in Natural Voice Control + Transparent Desktop Pet + Freehand Screen Circling**
   - **20ms Local VAD + Soft Barge-in**: Runs speech capture and semantic intent routing asynchronously in the background so ambient noise or filler words (`ignore`) cause **0ms interruption**; only verified instructions (`stop / retarget / steer`) pause and redirect.
   - **Local SenseVoiceSmall + Auto Fallback + Optional External Omni Audio-In**: Integrates directly with DSH's `ctx.speechToText` (`~50ms` local INT8 ONNX `sensevoice-local` with automatic fallback) and optionally passes raw 16kHz WAV `input_audio` directly to external Qwen3-Omni / vLLM-Omni endpoints.
   - **Transparent OS Desktop Pet + Screen Circling (`✏️ 屏幕画圈`)**: Hardware-composited, draggable anywhere across your desktop (`WS_EX_NOACTIVATE` never steals focus; `WDA_EXCLUDEFROMCAPTURE` stays invisible to AI screenshots). Circle any region on screen with your mouse to inject both the visual red ink and normalized bounding box straight into the next turn.
6. **`<1ms` High-Risk Auto-Brake, `SKYD` Input Fingerprinting & Privilege Awareness**
   - Dual static + model-initiated `confirm` hard confirmation gate for password fields, destructive operations, payments, and outbound chat sends (strictly fail-closed when offline).
   - Tags every synthetic input event with `0x534B5944 ("SKYD")` so low-level hooks ignore only our own inputs — human mouse takeover and `Esc` abort remain 100% responsive even over RDP, Parsec, or trackpads, alongside `<0.1ms` elevated-window (UIPI) detection.

## 📦 Installation

### Option 1: Install from GitHub in DeepSeek Harness (Recommended)

```bash
dsh plugin add github:anfreshman/dsh-skydive
```

Or in **DeepSeek Harness Desktop**: open **Plugins → Add Plugin**, paste `github:anfreshman/dsh-skydive`, and restart DSH.

> **Optional local voice pack**: to enable `~50ms` offline local SenseVoiceSmall ONNX transcription, make sure `@deepseek-ai/dsh-experimental-voice-input-bundle` is enabled in your DSH profile bundles (automatically added when using `npm run install:dsh`), then click **`⬇ 本地语音`** once on the pet to warm up local weights.

### Option 2: Local Development Mount

```bash
git clone https://github.com/anfreshman/dsh-skydive.git
cd dsh-skydive

# 1. Run full test suite (54 unit + integration + memory/reflector/watch/overlay tests)
npm test

# 2. Benchmark local screen capture + parallel UIA latency
npm run bench

# 3. Check Node / native bridge / DSH environment
npm run doctor

# 4. Auto-backup and link into ~/.dsh/profiles/{desktop,web}
npm run install:dsh
```

After linking locally, run `pnpm install` once inside your DSH profile directory and restart DeepSeek Harness.

## 🚀 Usage

- **Wake the Voice Desktop Pet**: click **`⚡ Skydive`** in the bottom-left sidebar footer (or click **`🎤语音操控`** on the `dsh-soul-fish` corner pet if installed — both share coordinates and hand off automatically without overlapping).
- **Talk Naturally**: speak your full task directly — no trigger words required. Interrupt at any moment by speaking a real instruction, moving the mouse, or pressing **`Esc` / `Ctrl+Shift+Space`**.
- **Desktop Pet Controls**:
  - **Click `✏️ 屏幕画圈`**: freehand-circle any region directly on your desktop; releases automatically into click-through mode so AI sees your mark immediately (right-click undo, `Esc` clear).
  - **Left-drag** the whale-girl or bubble: move anywhere across your desktop (multi-monitor safe).
  - **Left-click** the whale-girl: toggle microphone listening.
  - **Right-click** the whale-girl (or click `—`): collapse to a compact floating pet widget (auto-expands when speaking, running, or requesting confirmation).
  - **Click `⚙`** (or right-click sidebar `⚡ Skydive`): open the detailed telemetry, resolution selector (`1024px / 1280px / 1920px`), benchmark, and settings console.
- **Native DSH Tools** (available in any chat):
  - `skydive_run` — run a desktop automation task (Thinking OFF fast loop, safety brake & completion reflector ON by default)
  - `skydive_stop` — immediately abort the active run
  - `skydive_status` — inspect live state, per-step millisecond latency breakdown, and pending approvals
  - `skydive_observe` — capture current foreground window and compact interactive UIA tree (with live control values & states) without acting
- **Memory & Watch REST Endpoints** (mounted under `/skydive/*`):
  - `GET /skydive/memory?q=...&app=...&lastMinutes=15` — query local cross-app Computer Memory
  - `POST /skydive/memory/clear` — wipe local Computer Memory history
  - `POST /skydive/watch` / `GET /skydive/watch` / `POST /skydive/watch/stop` — start, inspect, or stop zero-token static Proactive Watch Mode

## 🗂️ Architecture

```text
DSH Client (20ms Soft-VAD + Voice UI) ──POST /skydive/*──▶ DSH Host Plugin (Cordis)
                                                             ├── lib/engine.js       (1-turn loop + BatchStatus.HELD + 2-stage Crop-Zoom + Watch + HUD)
                                                             ├── lib/planner.js      (long-horizon checklist + replan + live voice revision)
                                                             ├── lib/reflector.js    (on-demand Low-Think completion audit + Watch trigger judge)
                                                             ├── lib/memory-store.js (local cross-app Computer Memory JSONL ring buffer + redaction)
                                                             ├── lib/llm-fast.js     (ctx.llm.stream Thinking OFF fast path + Low-Think + Omni audio)
                                                             ├── lib/voice.js        (SenseVoiceSmall STT + zero-keyword semantic router)
                                                             ├── lib/protocol.js     (compact DSL: c/z/sel/t/k/d/say/confirm/next/recall parser)
                                                             ├── lib/safety.js       (<1ms local high-risk safety brake + fail-closed gate)
                                                             ├── lib/http.js         (/skydive/* REST + SSE + memory/watch + pet assets)
                                                             ├── lib/tools.js        (4 native DSH tools)
                                                             └── lib/native-bridge.js ◀──NDJSON──▶ OS Native Bridge (Windows: SkydiveNative.cs / macOS: SkydiveNativeMac.swift)
                                                                                                     ├── Parallel capture + diff/fastHash + live accessibility tree (UIA / AXUIElement)
                                                                                                     ├── Atomic dropdown + SKYD-tagged input injection (SendInput / CGEvent) + preempt tap
                                                                                                     ├── Floating Desktop Pet (Windows layered / macOS built-in DSH overlay)
                                                                                                     └── Dual-layer Sub-Pixel HUD & Freehand Overlay (Windows)
```

## 📋 Requirements & Platform Support

- **Windows 10 / 11 (x64)**: uses built-in `.NET Framework 4.x` (`csc.exe`, zero extra native toolchain required).
- **macOS 13+ (Apple Silicon & Intel)**:
  - Requires Xcode Command Line Tools (`xcode-select --install`, provides built-in `swiftc`, zero external dependencies).
  - Grant **Screen Recording** and **Accessibility** permissions to DeepSeek Harness (or your terminal) in **System Settings → Privacy & Security**, then restart DSH. Run `npm run doctor` to verify both permissions in one command.
  - Uses the built-in DSH floating whale-girl pet UI automatically on macOS, with full voice control, safety brake, Computer Memory, dual-speed reflection, Crop-Zoom, and Watch Mode.
- **Runtime**: Node.js `>= 22`
- **Host**: DeepSeek Harness (`dsh >= 0.2.0-rc.1`)

## 📄 License

[MIT](LICENSE) © 2026 anfreshman
