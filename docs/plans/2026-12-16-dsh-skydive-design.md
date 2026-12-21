# dsh-skydive 架构设计（极简极速版 + 高危自动刹车）

## 1. 目标与核心约束
- **目标**：在 DeepSeek Harness (`dsh >= 0.2.0-rc.1`) 中提供接近 Skydive 手感的超低延迟 Windows 桌面自动化插件。
- **核心提速策略**：
  1. **硬关闭思考（Thinking OFF）**：调用 DSH 内置 `ctx.llm.stream()` 时强制 `reasoningEffort: 'off'`（经实测由 `dsh-llm-deepseek` 映射为 `thinking: { type: 'disabled' }`），同时设置 `temperature: 0`、紧缩 `maxTokens`（默认 260），杜绝思维链拖慢首字延迟（TTFT）。
  2. **流式微指令边吐边执行（Streaming NDJSON Micro-Actions）**：要求模型以紧凑单行 JSON 输出动作，流式解析器每收到完整一行立即推送至本地执行器，将 Token 解码与鼠标/键盘执行时间完全重叠，并支持单轮 1~5 步微连招（Action Chunking）。
  3. **常驻原生 Windows 守护进程（`SkydiveNative.exe`）**：零外部 npm 依赖，使用 Windows 内置 `.NET 4.x csc.exe` 编译为常驻 NDJSON 守护进程，避免每步冷启动 PowerShell/Python：
     - 内存 `BitBlt` 采屏 + 高速缩放 JPEG 编码（默认宽 1024px、Q=65，贴合视觉 Token 预算）；
     - 64-bit 感知哈希帧差分 + 轻量 UI Automation（UIA）精简控件树与增量 Diff；
     - 原生 `SendInput`（支持物理 DPI 映射、Unicode 直输中文、组合键、拖拽与滚轮）；
     - 底层钩子 `WH_KEYBOARD_LL` + `WH_MOUSE_LL`（检查 `LLMHF_INJECTED` 忽略自身注入事件），一旦检测到用户按 `Esc`、全局急停热键 `Ctrl+Shift+Space` 或物理移动鼠标，毫秒级上报 `preempt` 事件并触发 `AbortController.abort()` 立即掐断模型流与未执行队列。
  4. **帧代际栅栏（`frameGen`）与上下文滑动裁剪**：仅保留最近 2 帧截图，历史轮次自动剥离图片仅留紧凑动作摘要，确保长任务第 20 步与第 1 步延迟一致。
  5. **零延迟高危刹车（Safety Brake）**：本地 `<1ms` 规则检查 `IsPassword` 焦点与高危语义/快捷键（删除、支付、转账、发送、发布、格式化等），命中时挂起队列并通过 SSE 推送到 DSH 面板等待用户一键批准、跳过或终止。

## 2. 模块划分
- `native/SkydiveNative.cs`：原生 Windows 守护进程源码（自动编译至 `native/bin/SkydiveNative.exe`）。
- `lib/native-bridge.js`：编译检查、常驻进程托管、NDJSON RPC、帧代际栅栏与物理抢占事件分发。
- `lib/protocol.js`：超紧凑系统提示词、流式 NDJSON 行解析器与动作归一化校验。
- `lib/safety.js`：`<1ms` 本地高危动作与密码框检测引擎。
- `lib/llm-fast.js`：DSH 原生 `ctx.llm`（`reasoningEffort: 'off'`）与可选外部 OpenAI-compatible 极速流式适配器。
- `lib/engine.js`：全速控制闭环（采屏 → UIA Diff → 流式推理 → 边吐边审边执 → 帧变等待 → 遥测统计）。
- `lib/tools.js` / `lib/http.js` / `lib/index.js`：DSH Cordis 插件主入口、4 个原生工具与 `/skydive/*` REST + SSE 服务。
- `lib/client.js`：DSH 内置控制面板（`settings.section`）与运行期极简状态胶囊（支持高危一键审批与毫秒级遥测条）。
- `bin/dsh-skydive.js`：CLI（`build-native` / `bench` / `doctor` / `install-dsh`）。
