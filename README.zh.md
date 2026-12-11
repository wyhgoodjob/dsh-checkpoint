# dsh-checkpoint

给 [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/)（DSH）Web 会话加一条「回到这条消息」的分隔线。

每轮对话结束后，回合底部有一条虚线和小剪刀。点它，这一轮就会被撤回：

- **文件** — 工作树回到那条消息发出前的状态（快照存在你自己的仓库之外）；
- **对话** — 从那一轮之前 fork 出新会话继续，后续内容不再进上下文（原会话日志一条都不删）；
- **原文** — 那条 prompt 被放回输入框，改完直接再发；
- **名字** — 新会话命名为 `原标题 - V2`，两条分支一眼能分辨（从 V2 再回退就是 `- V3`）。

## 你能得到什么

| | |
|---|---|
| 网页端 | 每个已完成回合底部的虚线 + 剪刀，悬停显示「回到这条消息」 |
| 模型工具 | `checkpoint_list`、`checkpoint_restore` |
| 人类命令 | `/checkpoint <turn>`（`-1` 撤销上一次文件还原） |
| 存储 | 每个会话一个独立 git object 库；你的仓库不会有任何 commit、branch、ref |

## 环境要求

- DSH `>= 0.2.2-rc.5 < 0.3.0`（带标准 session/chat 包的 Web GUI）。
- `PATH` 里有 `git`，用于文件还原。不在 git 工作区时只回退对话，结果会明确说明。

## 安装

这个包是 bundle，一条命令既完成链接又激活它的配置行：

```sh
dsh plugin --profile web add /path/to/dsh-checkpoint
```

然后重启 `dsh web`。（重新构建之后：Host 半需要重启，浏览器半刷新页面即可。）

卸载：

```sh
dsh plugin --profile web remove dsh-checkpoint
```

## 用法

1. 连发两条 prompt，各改一个文件。
2. 把鼠标移到最后一个回合下方的虚线上——剪刀和「回到这条消息」浮现。
3. 点击。第二次改动消失、第一次保留，界面切到从该点分叉的新会话，输入框里是那条 prompt 的原文，原会话从侧栏消失（被归档，可在侧栏「全部对话（显示已归档）」里找回来），输入框上方会显示一条回执：还原了几个文件、撤销命令是什么。
   新会话在侧栏里还会带一个 `↩` 标记，悬停能看到它是从哪个对话、第几轮回退出来的。
   回退会把工作区里**所有被跟踪文件**重写成那个快照，包括你在那一轮之后提交过的内容。如果你正在开发的仓库里回退，先提交；回退后想找回已提交的内容用 `git checkout HEAD -- .`。被忽略的文件（`node_modules`、构建产物）不参与，不会被改动。
4. 改一改再发，新一轮就从这个被撤回的对话继续。

会话的第一条消息没有更早的状态，它的分隔线会直接说明并什么都不做。

### 新会话跑到侧栏最下面？

这是 DSH 的两个行为决定的，都不太直观：

- **拖动任意一个会话，侧栏就会切成「手动排序」，而且不会自己切回来。** 手动排序是浏览器本地的顺序表，表里没有的新会话一律追加到末尾——所以不只是回退出来的会话，任何新会话都会在最后。
- 「分组方式 → 按工作区」用的是工作区自己的账户顺序，插件回退时会**把新会话放到该工作区第一位**，剪刀的悬停提示里也写明了这一点。

扁平列表 + 手动排序的顺序存在于浏览器本地，插件改不到。想让新会话在上方，把**视图选项 → 排序方式**切回「最近更新」即可。

第一次回退时，输入框上方会显示一条一次性提示说明这件事；点 × 关闭后不再出现。

### 给模型用的接口

同一批快照也暴露给 agent：

- `checkpoint_list` — 本会话已捕获的回合。
- `checkpoint_restore(turn)` — 把文件还原到该回合**结束时**并在该处 fork（还原前会先存一份快照，所以 `checkpoint_restore(-1)` 可以撤销）。
- `/checkpoint <turn>` — 同上，由人手动触发。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `dataDir` | `<home>/.dsh/checkpoint` | 快照状态根目录 |
| `untrackedFileMaxBytes` | `2097152`（2 MiB） | 达到或超过该大小的 untracked 文件不参与快照 |
| `archiveParentAfterRewind` | `true` | 子会话打开后，把被回退的原会话归档 |
| `renameForkedSession` | `true` | 给新会话加版本后缀：`原标题 - V2`，再回退一次是 `- V3` |

```yaml
- insert:
    - id: dsh-checkpoint
      name: dsh-checkpoint
      config:
        untrackedFileMaxBytes: 8388608
```

## 简单原理

- 捕获粒度是**每回合**：`turn/start` 拍工作树，`turn/end` 记录回合后的树、变更路径、事件 seq 和完整 prompt 文本。
- 快照是私有 git object 库里的**tree hash**，位于 `<dataDir>/checkpoint/<sessionId>/git/`，并从你的仓库播种以复用已有 blob。
- 回退 = **还原 pre-turn 树** + 在上一回合末尾 **fork 会话**；浏览器半随后打开子会话并回填输入框。
- 会话日志是 append-only，所以不重写任何历史——原会话作为一个分支保留。

## 限制

- 只有**装插件之后**完成的回合才有快照。
- 分隔线落在**回合末尾**（唯一能拿到回合号的官方插槽），不是紧贴 prompt 气泡下方。
- 归档被回退的原会话只是"隐藏"：日志仍在磁盘上，可在侧栏的已归档筛选里取消归档。想保留它在侧栏可见，把 `archiveParentAfterRewind` 设为 `false`。
- ignored 文件、超过体积上限的 untracked 文件、shell 副作用都不会被还原。
- 不做每 step 回退；只支持本地 git 工作树。

## 文档

- [TESTING.md](TESTING.md) — 单测、构建、以及在 profile 里实跑。
- [docs/DESIGN.md](docs/DESIGN.md) — 捕获生命周期、索引格式、路由契约、锁定的 DSH 扩展点、版本变迁。
- [TODO.md](TODO.md) — 待办与开放问题。

## 许可

MIT
