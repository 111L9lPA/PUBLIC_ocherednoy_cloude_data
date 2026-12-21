# ⚡ dsh-skydive

[简体中文](README.md) | [English](README.en.md)

面向 **DeepSeek Harness (`dsh >= 0.2.0-rc.1`)** 的全双工实时 Skydive 桌面智能体与系统级语音桌宠原生插件。

全程 **纯 DeepSeek 驱动（零本地 GPU 定位模型）**、**零外部 npm 依赖**，采用**双速架构**（执行期强制关闭思考 `Thinking OFF` 压低首字延迟，多步完工按需 `Low-Think` 视觉自审防漏步），结合 **Set-of-Mark + 实时 UIA 控件状态 + 分辨率自适应两段式 Crop-Zoom**、**跨应用电脑记忆（Computer Memory）**、**零 Token 静态盯屏监听（Watch Mode）**、**Soft Barge-in 零关键字自然语音指挥**、硬件合成透明鲸鱼娘桌宠、双层亚像素屏幕画圈标注，以及 `<1ms` 本地高危自动刹车。

> **跨平台支持（Windows + macOS）**：核心状态机、流式微指令 DSL、双速自审、电脑记忆、语音语义路由与安全门禁均与操作系统解耦；原生桌面桥接层采用统一 NDJSON 协议，**已内置 Windows 10/11（C# / .NET）与 macOS（Swift / ScreenCaptureKit / AXUIElement / CGEvent）双平台原生实现**。

<p align="center">
  <img src="assets/demo/dsh-skydive-preview.gif" width="760" alt="dsh-skydive 介绍演示" />
  <br />
  <sub><a href="assets/demo/dsh-skydive-intro.mp4">🎬 点击下载 / 播放 720p 30fps 高清介绍视频 (MP4)</a></sub>
</p>

<p align="center">
  <img src="assets/pet/pet-inspect.png" width="96" alt="盯屏操控 / 聆听中" />
  <img src="assets/pet/pet-happy.png" width="96" alt="待命 / 已完成" />
  <img src="assets/pet/pet-ask.png" width="96" alt="高危确认 / 已暂停" />
  <img src="assets/pet/pet-dizzy.png" width="96" alt="已急停 / 异常" />
</p>

## 📊 实测基准表现（纯 DeepSeek，零本地 GPU 模型）

| 评估维度 | 实测结果 | 关键机制 |
| --- | --- | --- |
| **单步端到端延迟** | **0.6 – 1.2s / 步**（较传统截屏思考 JSON CUA 快 **~15–20×**） | 强制 `Thinking OFF` + 紧凑单行流式 DSL 边吐边执行 |
| **Blind OSWorld-G（纯 DS 定位）** | **83.3%**（Near50 **90.0%**） | Set-of-Mark `#id` + 默认 `1280px` 清晰截屏 + 渐进式 Crop-Zoom |
| **ScreenSpot-Pro（4K / 小图标）** | 较单步直点提升 **5.7×** | `z x y <目标>` 分辨率自适应两段式局部 1:1 放大 + 可选 `1920px` 高清采屏 |
| **复杂多标签 HTML 表单长程套件** | **6 / 6（100%）**，均值 `12.7` 步 / `21.4s` | 实时 UIA 控件值/开关状态注入 + 原子下拉原语 `sel #id <选项>` + 里程碑交接验证 |
| **8 题跨应用长程复杂基准（OSWorld/WAA/OfficeBench 范式）** | **6 / 8（75.0%，含未见盲测 2/3）**，均值 `15.3` 步 | 多窗口列表 `OPEN_WINDOWS` + `sw W#` 原子切窗 + `Spinner` 数字框 UIA + 语义动作历史 + 双次自审 |
| **屏幕手绘画圈映射精度** | 均值误差 **0.15px**（2560×1600 @ 150% DPI） | 双层原生硬件合成画布 + `WDA_EXCLUDEFROMCAPTURE` 零截屏污染 |
| **自动化回归测试** | **58 项跨平台用例**（Windows + macOS 双平台 CI） | 覆盖 DSL、安全刹车、定位缩放、多窗口切换、电脑记忆、双速自审、Watch 与原生守护进程 |

## ✨ 核心特性

1. **双速执行架构：日常 `Thinking OFF` 极速 + 完工按需 `Low-Think` 视觉自审**
   - **极速执行核**：直接复用 DSH 宿主 `ctx.llm.stream({ reasoningEffort: 'off' })`，底层映射 `thinking: { type: 'disabled' }`——免另配 API Key、跳过冗长思维链直降 TTFT 首字延迟，且**绝不影响**你正常 DSH 对话的思考深度配置。
   - **完工视觉自审（`lib/reflector.js`）**：多步长程任务发出 `done` 时，自动触发最多 1 次按需 `Low-Think`（`reasoningEffort: 'low'`）终态审计，结合当前最新截图与目标清单拦截“偷跑完成 / 漏关窗口 / 漏填最后一项”，注入精确修复指引继续闭环。
2. **纯 DS 高精度定位 + 实时 UIA 状态 + 原子交互原语**
   - **超紧凑单行流式微指令**：`c #id`（SoM 控件直点）、`c x y`、`z x y <目标>`（两段式局部 1:1 放大精点）、`sel #id <选项>`（跨弹窗/下拉框原子选择）、`sw W<id>`（多窗口精准 `<10ms` 原子切换，严格仅切已存在句柄绝不启动外部程序）、`t <文本>`、`k win+e`、`d x1 y1 x2 y2`、`say <播报>`、`confirm <高危确认>`、`replan <重规划>`、`next <事实交接>`、`n +<key=val>`（持久工作记忆）、`recall <查询>`。
   - **零额外 IPC 实时控件状态**：在 UIA 采集中同步回传输入框当前值 `val="..."`（严格跳过 `IsPassword` 密码框）、复选/开关 `[ON]`/`[OFF]`、选中 `[SELECTED]`、展开 `[OPEN]`，并输出 `ENV_DIFF` `ui=[...]` 变化摘要。
   - **严格批次挂起与长程规划**：借鉴 `Steelman-Labs/dexter` 的 `BatchStatus.HELD` 失败即刻截断机制（防错位连敲）、`CURSOR_TRAIL` 光标轨迹、增量长程工作记忆与里程碑规划器（`lib/planner.js`），多步复杂任务（如多页表单、跨应用读写、做 PPT）支持执行中途语音插改。
3. **跨应用电脑记忆（Computer Memory，`lib/memory-store.js`）**
   - 自动记录本机跨应用操作时间线（本地循环日志 `~/.dsh-skydive/computer-memory.jsonl`，最多保留 500 条，严格脱敏密码框内容，**数据完全留存本地**）。
   - 执行任务时模型可通过 `recall <查询>` 按时间范围或应用/关键词实时回溯（如 `last 15m`、`最近10分钟`、`14:00-14:30`、`app:chrome 订单`）；外部也可通过 `GET /skydive/memory` 查询或 `POST /skydive/memory/clear` 一键清空。
4. **主动盯屏监听模式（Proactive Visual Watch Mode）**
   - 通过 `POST /skydive/watch` 开启后台盯屏规则（如“构建报错时提醒我”“审批弹窗出现时通知我”）。
   - 画面静止期间仅做 `~4ms` 本地 `fastHash` 像素比对，**LLM Token 消耗为 0**；仅在检测到真实画面变化时唤醒轻量视觉判定，自动通过桌宠/事件提醒或衔接执行后续任务。
5. **Soft Barge-in 零关键字自然语音 + 透明桌面桌宠 + 屏幕手绘画圈**
   - **20ms 本地 VAD + Soft Barge-in**：录音与语义判定在后台并行，随口“嗯”/环境杂音判定为 `ignore` 时对运行中任务 **0ms 打断、零卡顿**；仅在确认有效指令（`stop / retarget / steer`）时精准接管。
   - **本地 SenseVoiceSmall 优先 + 自动回退 + 外部 Omni 直通**：直连 DSH `ctx.speechToText`（优先 ~50ms 本地 INT8 ONNX `sensevoice-local`，未下载前自动回退云端 ASR）；也支持外接 Qwen3-Omni / vLLM-Omni 原始 16kHz WAV `input_audio` 直通。
   - **硬件合成透明桌宠 + 自由画圈标注**：可自由拖拽到桌面任意位置，`WS_EX_NOACTIVATE` 点击气泡绝不抢焦点，`WDA_EXCLUDEFROMCAPTURE` 对 AI 截屏完全隐形；点击 **`✏️ 屏幕画圈`** 可直接在任意应用上画红圈/箭头，将「视觉红圈 + 归一化坐标框」双重注入下一拍 Prompt。
6. **`<1ms` 高危自动刹车、硬件指纹抢占与提权感知**
   - 静态规则 + 模型主动 `confirm` 双重硬确认门禁：自动拦截密码框、不可逆删除、支付转账与聊天软件外发消息，高危审批离线严格 Fail-Closed。
   - 合成键鼠事件写入专属 `SKYD`（`0x534B5944`）指纹，低级钩子仅放行自身合成事件，即便通过 RDP / Parsec / 触控板操作，动鼠标接管与 `Esc` 急停也 100% 灵敏生效，并 `<0.1ms` 识别管理员提权窗口（UIPI）。

## 📦 安装方式

### 方式一：在 DeepSeek Harness 中直接从 GitHub 安装（推荐）

```bash
dsh plugin add github:anfreshman/dsh-skydive
```

或在 **DeepSeek Harness 桌面端**：进入 **插件 → 添加插件**，输入 `github:anfreshman/dsh-skydive` 安装后重启即可。

> **本地语音提示**：如需启用 ~50ms 离线本地 SenseVoiceSmall ONNX 语音识别，请在 DSH profile 的 `bundles` 中启用 `@deepseek-ai/dsh-experimental-voice-input-bundle`（使用下方 `npm run install:dsh` 会自动挂载），并在桌宠上点一次 **`⬇ 本地语音`** 预热模型。

### 方式二：本地开发挂载

```bash
git clone https://github.com/anfreshman/dsh-skydive.git
cd dsh-skydive

# 1. 运行完整测试套件（54 项单测 + 集成 + 记忆/自审/Watch/亚像素覆盖层测试）
npm test

# 2. 实测本机采屏 + 并行 UIA 耗时
npm run bench

# 3. 检查 Node / 原生桥接 / DSH 环境状态
npm run doctor

# 4. 自动备份并挂载到 ~/.dsh/profiles/{desktop,web}
npm run install:dsh
```

本地挂载后在对应 profile 目录执行一次 `pnpm install` 并重启 DeepSeek Harness。

## 🚀 使用方式

- **唤醒语音桌宠**：点击左下角 **`⚡ Skydive`**（如本机同时装了 `dsh-soul-fish`，也可直接点右下角鲸鱼娘悬停条的 **`🎤语音操控`**，两者自动避让无缝交接、绝不重叠）。
- **直接自然说话**：无需记忆任何关键字，像聊天一样说出完整任务即可；执行途中随时开口纠偏/改目标、动鼠标接管，或按 **`Esc` / `Ctrl+Shift+Space`** 急停。
- **桌宠快捷交互**：
  - **点 `✏️ 屏幕画圈`**：直接在当前桌面自由画红圈/箭头，松手即让 AI 看见并恢复鼠标穿透（右键撤销、`Esc` 清空）。
  - **左键拖拽鲸鱼娘或气泡**：自由拖到桌面任意位置（支持多屏自动防越界）。
  - **左键单击鲸鱼娘**：一键开/关麦克风监听。
  - **右键鲸鱼娘（或点 `—`）**：折叠成迷你桌宠挂件（说话/跑任务/高危确认时自动展开气泡）。
  - **点 `⚙`（或右键左下角 `⚡ Skydive`）**：按需打开详细遥测、分辨率档位（`1024px / 1280px / 1920px`）、测速与高级参数面板。
- **4 个原生 DSH 工具**（任意对话可直接调用）：
  - `skydive_run` —— 启动桌面操控任务（执行期强制禁思考，默认开启高危自动刹车与完工自审）
  - `skydive_stop` —— 立即急停当前任务
  - `skydive_status` —— 查看状态、单步毫秒级延迟拆解与待审批高危动作
  - `skydive_observe` —— 极速抓取前台窗口与精简 UIA 控件树（含实时值与状态，不执行键鼠操作）
- **新增 REST 控制端点**（挂载在 DSH 宿主 `/skydive/*`）：
  - `GET /skydive/memory?q=...&app=...&lastMinutes=15` —— 检索跨应用电脑记忆
  - `POST /skydive/memory/clear` —— 清空本地电脑记忆日志
  - `POST /skydive/watch` / `GET /skydive/watch` / `POST /skydive/watch/stop` —— 启动、查询或停止零 Token 静态盯屏监听

## 🗂️ 架构总览

```text
DSH 前端 (20ms Soft-VAD + 语音控制) ──POST /skydive/*──▶ DSH 插件宿主 (Cordis)
                                                          ├── lib/engine.js        (单轮状态机 + BatchStatus.HELD + 两段 Crop-Zoom + Watch + HUD 联动)
                                                          ├── lib/planner.js       (长程里程碑拆解 + replan 重规划 + 中途语音改计划)
                                                          ├── lib/reflector.js     (完工按需 Low-Think 视觉自审 + Watch 变化判定)
                                                          ├── lib/memory-store.js  (跨应用本地 Computer Memory 循环时间线 + 脱敏召回)
                                                          ├── lib/llm-fast.js      (ctx.llm.stream 禁思考主路径 + 按需 Low-Think + 外部 Omni 直通)
                                                          ├── lib/voice.js         (SenseVoiceSmall 转写 + 零关键字语义理解器)
                                                          ├── lib/protocol.js      (紧凑文本 DSL: c/z/sel/t/k/d/say/confirm/next/recall 解析)
                                                          ├── lib/safety.js        (<1ms 本地高危自动刹车 + Fail-Closed 门禁)
                                                          ├── lib/http.js          (/skydive/* REST + SSE + memory/watch + 桌宠静态资源)
                                                          ├── lib/tools.js         (4 个原生 DSH 工具)
                                                          └── lib/native-bridge.js ◀──NDJSON──▶ OS 原生桥接层 (Windows: SkydiveNative.cs / macOS: SkydiveNativeMac.swift)
                                                                                                  ├── 并行采屏 + 差分/fastHash + 实时控件树 (UIA / AXUIElement)
                                                                                                  ├── 原子下拉选择 + 带 SKYD 指纹的键鼠注入 (SendInput / CGEvent) + 抢占钩子
                                                                                                  ├── 透明桌宠 (Windows 硬件合成 / macOS DSH 内嵌浮窗)
                                                                                                  └── 双层亚像素屏幕 HUD & 手绘画圈画布 (Windows)
```

## 📋 运行环境与平台支持

- **Windows 10 / 11 (x64)**：使用系统内置 `.NET Framework 4.x`（`csc.exe`），免装额外编译工具链。
- **macOS 13+（Apple Silicon / Intel）**：
  - 首次编译需安装 Apple 命令行工具：`xcode-select --install`（内置 `swiftc`，零第三方依赖）。
  - 首次运行请在 **系统设置 → 隐私与安全性** 中为 DeepSeek Harness（或终端）勾选 **「屏幕录制」** 与 **「辅助功能」** 权限后重启 DSH，可用 `npm run doctor` 一键检查权限状态。
  - macOS 端桌宠自动启用 DSH 内置悬浮鲸鱼娘气泡，支持语音指令、高危确认、跨应用 Computer Memory、双速自审、Crop-Zoom 精点与 Watch 监听。
- **运行时**：Node.js `>= 22`
- **宿主**：DeepSeek Harness（`dsh >= 0.2.0-rc.1`）

## 📄 开源协议

[MIT](LICENSE) © 2026 anfreshman
