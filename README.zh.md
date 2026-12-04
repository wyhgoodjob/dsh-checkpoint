# dsh-checkpoint

[English](README.md) | 中文

面向 [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/)（`dsh`）的 git 快照 **checkpoint/回退**能力。

把会话回退到上一个**用户 turn**：还原该 turn 之后被改动的文件，会话在 turn 边界 fork 出的新会话中继续，浏览器端会自动切到该 fork——被丢弃的后续内容不再出现在 transcript 里，即 dsh 原生的 opencode 式 restore。非 git 工作树只回退会话，工具结果会明示。

> **状态：** Host 半已在 DSH 0.2.2-rc.5 上验证（捕获、工具、命令、浏览器路由、fork、undo）；
> 浏览器半已改为 `__ModuleLoader__` 经典脚本模块，渲染"回到这条消息"分隔线，但**尚未在真实浏览器里跑过**。
> 下文把浏览器端描述成"监听 `tool/result.meta` 的 ESM bundle"的部分属于旧设计，仅作历史保留。

## 设计

- **捕获粒度：每 turn**，而非每模型 step。一个 turn = 一次用户交互及其 agent 工作，所以回退点恰好落在用户发起的节点上。`turn/start` 捕获 pre-tree；`turn/end` 存 post-tree、变更路径、用户消息短标签，以及该 `turn/end` 事件 seq。每-step 捕获明确不在范围内。
- **存储：每会话一个独立 git object DB**，位于 `<dataDir>/checkpoint/<sessionId>/git/`（`git init` 配 `GIT_DIR`/`GIT_WORK_TREE`），**只存 tree hash**——不在用户仓库里建任何 commit、branch 或 ref。当工作区本身是 git 仓库时，通过 `objects/info/alternates` + 复制 index 播种，复用已哈希的 blob（大仓库近乎零成本）。忽略 ignored 文件；超过体积上限（默认 2 MiB）的 untracked 文件跳过。
- **快照索引是插件自有文件**：`<dataDir>/checkpoint/<sessionId>/index.json`（version 2：`points` 每 turn 一条 + 独立的 `undos` 列表）。为什么索引不进会话日志，见 §Task 0。
- **git 检测 + 优雅降级**：每会话解析一次 git 工作树（`git rev-parse --is-inside-work-tree`）。是 git 仓库 → 文件+会话都回退；不是（或没有 `git` 可执行文件）→ 只回退会话；`checkpoint_list` 报告 `isGitRepo: false`，`checkpoint_restore` 完全不碰文件。
- **回退 = fork + reseed**，保住 append-only 会话日志不变式。会话在目标 turn 的含端点 `turn/end` seq 上 fork；git 层把文件还原到同一边界。没有 in-place 截断，所以人类 transcript 保持完整，而模型在干净的子会话里继续。
- **优先走 Session Controller**（`ctx.sessionController.fork`）：子会话会按源 preset 组合 agent、沿用模型选择、持久化并 attach 到同一 workspace，打开即可继续对话、UI 可见。最小组合（单测/冒烟）下退回裸 `ctx.sessions.fork`。
- **回退点在重复回退后依然可用**：每次 fork 都会在子会话状态目录写 `lineage.json`（`{ parentSessionId, forkedTurn }`）。`checkpoint_list` / `checkpoint_restore` 会把继承的 point（turn ≤ forkedTurn）与子会话自己的合并；子会话的 git store 通过 alternates 读祖先的 object DB，因此从子会话继续往前回退也能工作。
- **staged revert**：还原前先把当前 tree 存成 `undos` 记录（负 id）。undo id 与 turn 号空间分离，因此 restore 所在 turn 的捕获永远不会覆盖它。

## Task 0 — spike 结论（方案 B）

问题：**本插件的 live 事件能否带上 `ignorable: true`？** 答案：**不能**。

- `Session.append`（`packages/core/session/src/index.ts`）的信封只由 `{ type, seq, time, data, surfaceOp?, sourceEventSeqs? }` 构成；`SurfaceIntent` 没有其他字段。live 路径没有任何通道设置该标记。
- 持久化读取路径（`session-persistence/src/coordinator.ts` 的未知类型守卫）对 `KNOWN_SESSION_EVENT_TYPES` 之外的事件类型**硬拒绝**，除非持久化信封带 `ignorable: true`。
- harness 内没有任何 `ignorable: true` 的生产者；seed/restore 信封校验接受该键，但 live 生产不可达。

因此：**插件不向会话日志写任何自定义事件**。快照索引是插件自有文件；模型可见性由两个工具承担（`tool/call`/`tool/result` 都是已知事件类型，重载安全）。浏览器端同样寄生在已知事件上：host 把一份持久 `meta` 投影到 `tool/result` 上（见下）。若未来 harness 为 live append 开放 ignorable 通道，插件可迁回「日志 `checkpoint/captured` 事件 + 投影」的方案 A——在此之前不要重新加事件。

## 接口契约

### 侧存索引（`<dataDir>/checkpoint/<sessionId>/index.json`）

```ts
interface CheckpointRecord {
  turn: number
  treeHash: string | null   // 工作区不是 git 仓库时为 null
  changed: string[]         // 本 turn 变更的路径
  capturedAt: number        // epoch 毫秒
  endSeq: number | null     // 含端点的 turn/end 事件 seq（旧记录为 null）
  label?: string            // 本 turn 用户消息的首段文本
}

interface UndoRecord {
  id: number                // 负数，不会与 turn 号冲突
  forTurn: number | null    // 来源 point（从 turn 回退时）
  treeHash: string          // 还原前的 tree
  changed: string[]
  capturedAt: number
}

interface IndexFile {
  version: 2
  points: CheckpointRecord[]
  undos: UndoRecord[]
}
```

旧 v1 文件（裸 `CheckpointRecord[]`）可透明读取；需要时从会话日志恢复 `endSeq`。

`lineage.json`（`{ parentSessionId, forkedTurn }`）标记 fork 出的子会话，并界定它继承哪些父 point。

### 工具

- `checkpoint_list` —— 参数 `{}`；结果 `{ isGitRepo, points: { turn, changedCount, capturedAt, label? }[], undoPoint? }`。继承自父会话的 point 会出现在同一列表里。
- `checkpoint_restore` —— 参数 `{ turn: number }`；`turn > 0` 回退该 turn，`turn < 0` 回退某个 undo id。执行文件还原 + fork + 还原前自快照；结果 `{ restored: string[], childSessionId?, contextOnly: boolean, undoPoint? }`。输出还带 `presentationMeta` `{ checkpoint: { childSessionId, undoPoint } }`——浏览器端读取的持久通道。非 git 工作树时 `restored` 为空、`contextOnly: true`。

### 命令

- `/checkpoint <turn>` —— 在 harness commands 服务存在时注册（用户从命令面板发起，**不经过模型 turn**）。与 `checkpoint_restore` 一样回退，结果直接渲染在 UI 里。负数代表 undo。不带数字时回复用法与可用 turn 列表。

### Config

```ts
interface Config {
  dataDir?: string               // 默认：<dsh home>/checkpoint
  untrackedFileMaxBytes?: number // 默认 2 MiB
}
```

Host 插件形态：函数插件，named export `name` / `inject` / `Config` / `apply`，无 default export（harness 惯例）。注入 `subprocess`、`sessions`、`tools`；`sessionController` 与 `commands` 是可选服务（`ctx.get`）。不向会话日志写任何事件。

### 浏览器端（`src/client.ts` → `lib/client.js`）

按 client-modules 惯例打包：`"dsh": { "client": { "platform": "web" } }` 与 `exports["./client"]`。bundle **无任何运行时 import**（只通过 Cordis Context 访问客户端服务），因此 `tsc` 直接产出单文件、零依赖的 ESM，web boot graph 可直接下发。

行为：为每个被物化的 session binding 注册 `uiSession.provide` 贡献；监听该 binding 的 `eventSource`；当出现新 `append` 的 `tool/result` 且其 `meta.checkpoint.childSessionId` 有值时，刷新客户端会话目录并 `ctx.uiWorkspace.openSession(childId)`（目录尚未收录时短暂重试）。子会话 transcript 只含 seed 前缀，被丢弃的后续内容不再显示，下一轮 prompt 在干净上下文继续。历史加载（`change.kind !== 'append'`）永不触发跳转。

## 已标注的 harness 扩展点（已核实）

- **`session/event` 流**是捕获触发器——插件只**读**。监听 `turn/start`、`user/message`（标签）、`turn/end`（post-tree + 变更路径 + `endSeq`）。会话工作区是 `session.header.cwd`（持久数据）。日志扫描仅作兼容兜底：新构建有 `session.snapshotEvents()`，旧构建有 `session.events`。
- **`ctx.sessions.flush(session)`**：controller fork 之前调用，保证 `turn/end` 边界在 controller 读取时已持久化。
- **`ctx.sessionController.fork({ sessionId, atSeq })`**——官方 server 端 fork：读取持久化会话、按源 preset 组合 agent、带 seed 创建、并把子会话 attach 到源 workspace。`ctx.sessions.fork(session, boundary)` 仍是低层兜底（live 子会话，无 agent 组合）。
- **`ToolOutputDefinition.presentationMeta(args, value)`**——把持久 `tool/result.meta` 载荷投影到结果上（无需自定义事件即可让客户端导航）。
- **Client modules**（`docs/subsystems/client-modules.md`）：包声明 `dsh.client` 并导出 `exports["./client"]` 即可加入浏览器 boot graph。
- **子进程**——git 一律经 `ctx.subprocess.spawn({ argv, cwd, ... })` 执行；可执行文件用 `ctx.subprocess.resolveExecutable('git')` 解析，解析为空即优雅降级。任何地方都不得写 `process.platform` 分支。

## 实现顺序

1. ✅ Spike（§Task 0）—— 结论 B 已记录。
2. ✅ `src/git-snapshot.ts` —— 独立 git object DB（init/track/patch/restore）、播种、alternates（工作区 seed + fork lineage）、untracked 体积上限。用真实 `git` 二进制在 tmpdir 中单测。
3. ✅ `src/index.ts` —— 捕获钩子、带 `endSeq`/label 的 index v2、负 id undo 列表、Session Controller fork（含 SessionStore 兜底）、lineage 合并 + alternates、两个工具、命令。
4. ✅ `src/client.ts` —— 打开 restore fork 的浏览器端；用 fake Context 单测。
5. ✅ 测试 —— 仓库内 harness-free 单测（`pnpm test`）+ 真实组合冒烟（`tests/harness-checkpoint.spec.ts`，在 harness 检出内运行）。
6. ✅ README（即本文件）+ 打包。

## 验收标准

- git 工作树：跑一个改了文件的 turn，`checkpoint_restore` 到上一 turn —— 文件还原、会话在那一 turn fork、浏览器端切到子会话、回退本身可撤销（undo id 不被后续 turn 捕获覆盖）。
- 非 git 工作树：`checkpoint_list` 报告 `isGitRepo: false`；`checkpoint_restore` fork 会话并报告 `contextOnly: true`；文件不动。
- 重复回退：切到子会话后，回退到继承自父会话的 turn 依然可用（point 合并，tree 对象经 alternates 解析）。
- 带 checkpoint 活动的会话在 first-party build 中重载干净（日志内无自定义事件）。
- 无 `bin` 入口；ESM-only；host 与浏览器两半同包发布。

## 针对 harness 检出的开发方式

harness 包尚未进入稳定的公共 registry 节奏，因此基于本地检出开发：

1. 把 `deepseek-harness` clone 到本仓库旁，`pnpm install && pnpm run build`（构建生成 `lib/typert.*` 与插件编译所依赖的新 `lib/types`）。
2. 本仓库 `pnpm test` 跑 harness-free 单测（git-snapshot + 浏览器端）。
3. 真实组合冒烟：把 `src/index.ts`、`src/git-snapshot.ts`、`src/client.ts` 复制到 `<harness>/.scratch-checkpoint/`，把 `tests/harness-checkpoint.spec.ts` 复制到 `<harness>/packages/preset/agent-presets/tests/`，运行
   `pnpm exec vitest run packages/preset/agent-presets/tests/harness-checkpoint.spec.ts --disableConsoleIntercept`。
4. 浏览器端手测：把构建好的包装进 profile（见 TESTING.md），确认 restore 后 UI 跳到新会话（侧边栏条目沿用父标题；父会话作为 branch 保留）。

## 边界与非目标

- 仅每 turn（无每-step 捕获）。
- 仅本地 git 工作树；非 git 工作区或远程后端（e2b/subprocess）不做 filesystem-copy 兜底。
- 会话回退始终可用；文件回退明确是 best-effort，范围仅限已快照的文件（ignored 文件、超限 untracked 文件与 shell 副作用永不还原）。
- 浏览器端需要客户端 UI（`uiSession` + `uiWorkspace`）；headless/CLI 从工具结果拿到 fork 出的子会话 id，自行去那边继续。
- 父会话作为 branch 保留，不归档、不修改。

## 许可证

MIT
