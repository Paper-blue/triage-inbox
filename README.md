# Triage (`triage-inbox`)

A keyboard-first approval and follow-up inbox plugin for [Orca](https://github.com/stablyai/orca), designed with a restrained Linear / Raycast / native Orca aesthetic in both dark and light themes.

![Triage Inbox Cover](assets/cover.png)

## Highlights

- **Needs-you Approvals Pinned First (Local Host)**: Aggregates `needs_you` decisions across all Bots on your **local Orca instance** (filtering out remote/paired hosts so bot names never collide), alongside blocked workspace chat sessions. Supports one-click single-choice decisions, native **multi-select (`multi: true`)** checkboxes, **multi-question** per-question radio/checkbox submission, `1`–`9` keyboard selection/approval, inline custom replies, snoozing, and jumping straight to the original thread.
- **Safety-First Strict Binding & Live Re-Verification**: Every Bot approval request requires `{ id, itemUid/itemNumber, botName, expectedEventId, expectedVersion }` plus exact option indices and labels (including per-question `{ questionIndex, selectedChoiceIndices, selectedChoiceLabels }` for multi-select and multi-question items) and is re-verified live against `orca bot item show` (`status`, `uid`, `number`, `owner`, `chat.id`, `version`, `lastEventId`, `multi`, and every option index/label) before dispatching, backed by a synchronous `beforeSpawn` semaphore guard.
- **Active-Worker Aware Classification**: Tracks active background workers (`orca bot item list --status=needs_you,in_progress` dispatch links and `orca bot work list`) so idle coordinator chats with running child workers stay in **Running** with a concise worker summary instead of prematurely appearing in **To Review** — and naturally surface in **To Review** once all child workers settle.
- **Real-Titled To Review Stream**: Resolves real conversation titles via `orca bot chats` (never collapsing multiple threads into bare Bot names), strips Markdown / mail envelope / long-path noise into a clean 2-line summary, decouples *Seen* from *Done*, supports on-demand version-checked full reply reading, inline follow-up replies, and one-click `✓ Done` with a 5-second Undo toast and Archived recovery.
- **Persistent Time Range Filter**: Expand the filter panel to scope **To Review** (`updatedAt`) and **Archived** (`archivedAt`/`updatedAt`) items to `All` / `24h` / `3d` / `7d` / `30d` (persisted via `defaultTimeWindow`). **Needs-you approvals are never hidden** by time filtering so stalled decisions are never missed; empty filtered views offer a one-click reset back to All.
- **Unobtrusive Running Bar**: Collapses active background tasks into a minimal bottom bar on the Inbox view (or inspect them in the dedicated Running tab).
- **Dark & Light Native Themes**: Automatically follows Orca's theme tokens (`--orca-*`) with optional manual dark/light pinning in settings.

## Keyboard Shortcuts

All triage shortcuts are strictly scoped to the **Inbox (待处理)** tab and an actively visible selected card bound by `${kind}:${id}:${versionKey}`. Both click actions and shortcuts for approvals and inline sends are automatically disabled on Running/Archived tabs, during key-repeat, when typing in an input, when an action or manual refresh is in-flight, or whenever a stale/degraded cached snapshot is shown.

| Key | Scope | Action |
| --- | --- | --- |
| `Mod+Alt+T` | Global | Toggle the Triage sidebar panel |
| `j` / `k` or `↑` / `↓` | Inbox | Move selection across visible cards |
| `1` – `9` | Inbox (Approval) | Submit a single-choice option immediately, or toggle checkboxes/radios on multi-select & multi-question approvals |
| `r` | Inbox (Chat) | Open inline reply composer |
| `e` | Inbox (To Review) | Mark review done & archive (with 5s Undo) |
| `Enter` | Inbox | Jump to original chat or focus terminal |
| `Esc` | Panel | Close composer, snooze row, filter bar, or shortcut popover |

## Installation

```sh
orca plugin install Paper-blue/triage-inbox
```

Requires Orca `>= 1.4.287`.

## Permissions & Local Execution Boundary

Triage runs locally as an Orca `trusted-worker` plugin with zero third-party telemetry, analytics, or direct external network requests. It aggregates **only your local Orca instance** via the local `orca` CLI (`bot list`, `bot item list/show`, `bot chats`, `bot work list`, `agent list/read/send`, `terminal list/switch`) and only dispatches replies to chat sessions when you explicitly approve or reply. Transport interruptions or unknown outcomes (`runtime_unavailable`, `operation_unknown`, `runtime_timeout`) never auto-retry.

| Capability | Purpose |
| --- | --- |
| `storage:own` | Persist seen/archived/snoozed state and bounded summary cache strictly `< 220 KiB` per key (`< 800 KiB` RPC, surfacing `truncatedCount` if trimmed) |
| `settings:own` | Read and update Triage settings (scope, time range filter, import window, notifications, theme mode) |
| `agent:read` | Listen to `agent.status.changed` events to refresh the inbox |
| `workspace:read` | Read workspace metadata and focused workspace context for scoping |
| `workspace:write` | Jump to workspaces and focus terminals when clicking **Open / 聚焦终端** |
| `notifications:show` | Optional privacy-safe count-only desktop alerts (e.g. `2 items need your approval`, never leaking titles or bot names) |

> Triage intentionally does **not** request `terminal:send` and never types text or presses Enter into terminal sessions. Terminal items only offer safe jump-and-focus.

## 中文简介

**Triage** 是面向本机 Orca 实例的键盘流审批与跟进收件箱插件，原生适配暗色与亮色双主题：

- **待审批置顶 + 原生多选/多题直交与实时核验**：聚合本机 Orca 全部 Bot 的 `needs_you` 决策与阻塞对话（自动过滤远端配对 Bot，避免同名串台）；支持单选一键直交、单题多选复选框勾选提交与多题逐题选择统一提交；审批请求强制绑定完整版本与每题选项索引/文案，发送前实时调用 `orca bot item show` 核对并受信号量槽内 `beforeSpawn` 保护；降级/刷新态同时禁用按钮与快捷键。
- **活跃 Worker 感知**：自动识别仍在执行子 Worker 的主控对话，将其留在「进行中」并展示运行中 Worker 摘要，绝不提前误标为「待验收」；所有 Worker 结束后自然浮出待验收。
- **待验收真实标题与时间范围筛选**：自动关联真实对话标题，清理 Markdown/路径噪音，区分「已看」与「完成」，支持按需版本校验展开全文、内联续聊与 5 秒撤销归档；筛选栏内置 `全部 / 24h / 3天 / 7天 / 30天` 时间胶囊（持久化记忆选择），仅收拢「待验收」与「已归档」，**「待审批」始终完整保留、永不被隐藏**，空态支持一键切回全部。
- **最小权限与纯本地运行**：不申请 `terminal:send`（绝不向终端自动输入），无任何第三方遥测；仅读取本机 Orca 实例并在用户显式操作时单次发送，连接中断或结果未知绝不自动重发。

## Development & Testing

```sh
# Validate manifest, assets, and limits
orca plugin validate .

# Run full unit & integration test suite
orca plugin test .

# Run static & manifest checks
orca plugin check .

# Check panel script syntax
node --check panel/app.js

# Load locally for development
orca plugin dev load .
```

## License

[MIT](LICENSE) © 2026 Paper-blue
