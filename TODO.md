# dsh-checkpoint 实施 TODO

## 2026-12-04 续：面向 0.2.2-rc.5 的重做（"回到这条消息"交互）

- [x] 按当前安装的 0.2.2-rc.5 类型编译；`ctx.sessions.fork` 的 `SessionSeq` 品牌用注释说明的 cast 兼容两代
- [x] 浏览器半改为 `__ModuleLoader__.load({ id, factory })` 经典脚本（旧 ESM 产物从未注册成功）
- [x] `conversation.chat.turnTail` 渲染虚线 + 剪刀；`conversation.input.overlay` 回填输入框
- [x] Host 侧浏览器路由 `/api/dsh-checkpoint`（`ctx.inject(['connection'])`，headless 组合自动跳过）
- [x] 每回合持久化 `preTreeHash` / `startSeq` / `promptText`；新增 `rewindToPrompt`（还原 pre-tree + 在上一回合 `endSeq` fork）
- [x] 跨回合串扰修复：per-turn `PendingTurn` 对象，替代共享的 pending 字段（上一回合的异步任务不再清掉下一回合的 startSeq/label）
- [x] 打包：`dsh.bundle` + `cordis.patch.yml` + `scripts/build-client.mjs`
- [x] 单测 11 个（含新的 client 半契约、点击→路由→跳转→回填）+ harness 组合 smoke 6 个
- [ ] 真实 web profile 里跑一次（安装、重启、点剪刀）
- [ ] 线的位置：目前只能落在回合尾部（官方唯一的带 turn+seq 的锚点），不是 prompt 正下方
- [ ] 首条消息的剪刀目前只报错（没有更早状态可 fork）

---

## B 方案（2026-09，历史）

本分支实现「opencode 式 restore」：回退到用户 turn 边界，文件还原 + conversation fork，浏览器端自动打开干净的子会话（被丢弃的后续内容不再显示，模型下一轮也不再携带）。

## 已完成

### Host 半（`src/index.ts`）

- [x] per-turn 捕获：`turn/start` 记 pre-tree；`turn/end` 记 post-tree、changed 路径、`endSeq`、用户消息 label
- [x] index v2：`{ version: 2, points, undos }`，兼容 v1 裸 `CheckpointRecord[]`
- [x] undo 与 turn 号空间分离（负 id），修复了「restore 所在 turn 的 capture 覆盖 undo 记录」的真实 bug
- [x] fork 优先 `ctx.sessionController.fork`（先 `ctx.sessions.flush`，子会话带 preset/model/workspace attach，可直接继续对话），裸 `ctx.sessions.fork` 兜底
- [x] fork 时写 `lineage.json`；`checkpoint_list` / `checkpoint_restore` 合并继承 point（`turn <= forkedTurn`）
- [x] 还原继承 point 时给子 store 追加祖先 `objects/info/alternates`，支持从子会话继续往前回退
- [x] `presentationMeta` 把 `{ checkpoint: { childSessionId, undoPoint } }` 投影到 `tool/result.meta`
- [x] `/checkpoint` 命令支持负数 undo
- [x] `session.events` → `snapshotEvents()` 兼容 shim（旧 harness 用 `events`），修复 API 漂移导致的 restore 全挂

### Client 半（`src/client.ts`）

- [x] `dsh.client = { platform: 'web' }` + `exports["./client"]` → `lib/client.js`
- [x] 零运行时 import（tsc 单文件产物），`uiSession.provide` 监听每个 binding 的事件流
- [x] 遇到新 append 的 `tool/result.meta.checkpoint.childSessionId` → `sessions.refresh()` + `uiWorkspace.openSession(child)`，目录未收录时重试
- [x] 历史加载 / 无关事件 / 无 meta 的结果不触发导航

### 测试与文档

- [x] repo 单测 8/8：`tests/git-snapshot.spec.ts`（含 alternates）、`tests/client.spec.ts`（fake Context）
- [x] harness 真实组合 smoke 6/6：capture + restore + fork、undo 存活、lineage 继承回退、非 git 降级、命令注册、命令 handler
- [x] `vitest.config.ts` 把 `tests/harness-checkpoint.spec.ts` 排除出 `pnpm test`（需要 harness 检出）
- [x] `README.md` / `README.zh.md` / `TESTING.md` 按新设计更新

## 待办 / 待验证（按优先级）

### P0 — 真实 profile 手测

- [ ] restore 后 UI 是否自动跳到子会话（步骤见 `TESTING.md` §4）
- [ ] 子会话直接发消息能否继续（验证 `sessionController.fork` 的 agent 组合与 workspace attach 在真实 web profile 生效）
- [ ] fork 后首个请求的 KV cache 命中：DeepSeek `systemPromptUpdate: 'in-history'` + 自动前缀缓存应命中 checkpoint 之前的前缀；Anthropic 风格显式 cache breakpoint 需单独实测

### P1 — 捕获竞态

- [ ] turn/start 的 pre-tree 与 turn/end 的 post-tree 都是异步 git 快照，相邻 turn 的编辑可能越过 turn 边界（影响 `changed` 元数据；特殊情况下影响 post-tree）
- [ ] 根治方案需要 harness 在 turn 边界提供「等待快照 flush」的钩子（参考 `session-checkpoint-policy` 的 `session/flush` 用法）；短期已在 README/TESTING 记录

### P1 — 集成测试补强

- [ ] 用 `packages/test-support/client-runtime` 在 harness 里补一个真实 client 导航测试（目前 client 半只有 fake Context 单测）
- [ ] `dsh.client.inject` 图边：当前靠 Cordis `inject` 等服务；若真实加载顺序出问题，在 `package.json` 补 `dsh.client.inject` 指向 `@deepseek-ai/dsh-client-ui-session` / `@deepseek-ai/dsh-client-ui-workspace`

### P2 — 版本漂移防线 / 打包

- [ ] 用新鲜构建的 harness `lib/types` 重跑 `tsc`（当前本地 harness 检出的 `lib` 偏旧，会掩盖 API 删除类问题）
- [ ] 考虑加一个脚本/CI：在 harness 检出内 build 后自动跑 smoke（`tests/harness-checkpoint.spec.ts`）
- [ ] `lib/` 被 `.gitignore`，包在 publish 前必须先构建；考虑加 `prepack` 或发布脚本
- [ ] 清理 harness 检出里的 scratch：`.scratch-checkpoint/`、`packages/preset/agent-presets/tests/{harness-checkpoint,review-experiments,debug-checkpoint}.spec.ts`

### P2 — 可选增强

- [ ] undo 记录的 `changed` 目前只报告删除路径，未报告回加的文件（`GitSnapshotStore.restore` 的返回值语义可扩展）
- [ ] 可选配置：restore 后归档父会话（`uiWorkspace.archiveSession`），更接近 opencode 的「旧内容消失」
- [ ] `checkpoint_list` 标记哪些 point 继承自父会话，便于 UI/模型区分
- [ ] per-step 捕获（明确非目标，暂不做）
