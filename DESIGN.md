# orca-maestro 设计方案

> 状态：定稿 v2（2026-12-07）
> 已定：master 用**真 bot**、worktree **嵌套**、一个群**只允许一个 master**
> 本文只写设计，不含实现细节；实现进度见 README。

---

## 1. 要解决的问题

同时推进**多个项目**，且同一项目里同时推进**多个话题**，每个话题要拆线、派活、验收、打回。

clawd 那类产品的做法是「一个 master 管所有事」，在本场景下会串行：一个 master 一次只能处理一轮。
所以第一设计原则是：

> **并行的单位是「话题」**，不是项目、不是群。一个话题 = 一个独立的 master 会话 + 独立 token + 独立 worktree 命名空间。

---

## 2. Orca 的实际结构（已核实）

Orca 的项目结构是四层，且**存在两套 id 命名空间**：

```
① repo（注册项）        Orca 里"添加项目"时写入的东西
   id: uuid             path: 磁盘路径        kind: git | folder
        ↓ sourceRepoIds
② project（durable）    用户视角的"项目"
   id: repo:<uuid>  或  github:owner/repo
        ↓ 派生
③ workspace / worktree  真正干活的地方
   id: <repoId>::<path>     kind: git | folder-workspace
   isMainWorktree / parentWorktreeId（可嵌套）
```

第 ④ 层是 **bot**：它不在这条链上，但**每个 bot 也占一个 workspace**——挂在一个内部虚拟仓库
`Bots`（`folder-workspace:<uuid>`）下，路径 `~/.orca/bots/<slug>`。

### 2.1 两套 id，绝不能混用

| 来源 | `orca-maestro-mono` 的 id |
|---|---|
| CLI `orca project list` | `github:goodfun-studio/orca-maestro` |
| host API `project.list`（插件用） | `ccbd682c-77d5-4a9a-888c-c4b46056ab7a`（= repo id） |

`workspace.create` / `orca worktree create --project` 要的是**后者**。
本项目所有持久化只存 host API 的 projectId，显示名单独存。

### 2.2 群组与项目完全正交

群组（bot group）是 bot 的聊天房间，**不挂任何 repo**。所以群组无法提供 worktree，
「组织需要仓库」这件事必须由我们这层补。

---

## 3. 概念模型：项目 × 群组

「组织」这个词把两个正交维度混成了一个，废弃。改成：

| 概念 | 是什么 | 提供什么 | 谁决定 |
|---|---|---|---|
| **项目** | Orca 的 git 项目（repo id） | worktree 根、base branch、代码 | 你在 Orca 添加的仓库 |
| **群组** | Orca 的 bot 群聊 | 你的指令入口 + bot 池 | 你在 Orca 建的群 |
| **话题** | 一个工作单元（目标/边界/验收） | 并行度的单位 | 你在面板/会话里开的 |

```
项目 orca-maestro-mono ─┐
项目 report-app        ─┼─ × ─ 群组 maestro ─→  话题 A(项目1,群1)
                                          话题 B(项目1,群1)
                                          话题 C(项目2,群1)
```

推论：

- **master 不是群级单例**，是「每话题一个实例」，共用同一个 bot 的身份
- **群组只提供默认值**（默认项目、默认 master、agent、播报开关），不是前置配置
- **话题自带 `projectId`**，缺省取群组默认值

---

## 4. 已验证的事实（决定架构）

| 事实 | 结论 | 怎么验的 |
|---|---|---|
| 插件贡献的 MCP server **只注入插件自己创建的终端** | worker 可用 MCP；**bot 会话拿不到** | 问 `maestro-master` bot：可用工具只有 `clawd_rpc`，无 `maestro_*` |
| bot 的 cwd = `~/.orca/bots/<slug>` | marker 文件放这里，MCP/CLI 靠 cwd 向上找 | 同上，bot 自报 pwd |
| `workspace.create` **没有 parent 参数** | 嵌套 worktree 必须走 CLI | host API 类型定义 |
| `orca worktree create --parent-worktree` 存在 | 嵌套可行 | CLI `--help` |
| agent 的 `workspace.create` / `agent.launch` 不可用（仅插件进程有） | **master 只能申报，插件才是建设者** | host API 面 |
| `orca bot create --offer` 只能从 bot 的 chat 里跑 | 插件无法创建 bot，只能生成可粘贴载荷 | 实测报 `Run this from a bot's chat.` |
| 群组没有独立 id，只有每个成员各自的成员聊天 id | 只能靠**群标题**认群 | 扫 `orca bot chats --bot X` |

---

## 5. 架构

```
┌─────────────────────────────────────────────────────────┐
│ master = 真 bot（任意 agent：pi / claude / codex）        │
│   在自己的话题 chat 里，用 shell 调 maestro CLI           │
│   maestro bots / dispatch / queue                       │
└───────────────┬─────────────────────────────────────────┘
                │ CLI 读 .orca-maestro/master.json（多话题映射）
                │ 用 masterToken 调台账
┌───────────────▼─────────────────────────────────────────┐
│ orca-ledger（独立守护进程，唯一写入者）                    │
│   · 话题 / 线 / 派活队列 / 计数 / 版本                    │
│   · 三档认证：line token / master token / global token    │
└───────────────▲─────────────────────────────────────────┘
                │ HTTP
┌───────────────┴─────────────────────────────────────────┐
│ orca-maestro 插件（trusted-worker，唯一能建 worktree 的人）│
│   · 开题：建 topic + 在 master bot 上开专属 chat +        │
│           原子写 master.json + handoff 投递              │
│   · 领派活队列：orca worktree create --parent-worktree    │
│   · 注入 worker 的 MCP（幂等）+ 收证据 + 判决              │
│   · 群播报（可关）                                        │
└─────────────────────────────────────────────────────────┘
```

### 5.0 worker 的两种派活模式

Orca 没有「把已有 bot 派到某个 worktree」的能力（`orca bot` 无此命令），所以 worker 有两种形态：

| 模式 | 派出去的是什么 | 隔离 | 并行 | bot 的 SOUL/MEMORY/工具 |
|---|---|---|---|---|
| **`bot`（默认）** | handoff 给 worker bot 的 chat，让它 `cd` 进 worktree 干活 | 中（靠 cd） | 一个 bot 同时一条线 | ✅ 用得到 |
| `agent` | 新 agent + 把 bot 的 SOUL 贴进 prompt | 强（独立 worktree） | 不受 bot 数限制 | ❌ 只借了人格 |

- 两种模式**都由插件建 worktree**（agent 拿不到 `workspace.create`）
- `bot` 模式下 worktree 不带 `--agent`；身份由 worktree 里的 `.orca-maestro/line.json` 提供，
  bot 在 worktree 里跑 `maestro report --summary ...` 就会自动认领（token 不进对话）
- `bot` 模式的容量约束交给**队列**：同一 bot 有 `dispatched/running` 的线时，
  新申报的线留在 `pending`，等它空下来再执行——**不拒绝、不改派**
  （分配依据是角色/能力，忙闲只是容量；为了疏通而改派给不对口的 bot 是错的）
- `maestro bots` 会显示每个 bot 空闲/忙（忙时给出 lineId）与擅长什么（来自它的 purpose）
- 插件进程没有会话身份，发 orchestration 消息要 `--from <终端 handle>`
  并剥掉 `ORCA_AGENT_SESSION_ID` 等变量（否则报 `no_active_sender_terminal` 或 `consumer_fenced`）

### 5.0.1 线的 target：工作对象不同，派活方式不同

无条件给一条 worktree 只适合「改代码」。所以线有 `target`：

| target | 建 worktree | handoff 内容 | 适用 |
|---|---|---|---|
| `worktree`（默认） | 是，从 base 分支 | worktree 路径，cd 进去改代码，不 push | dev / tester |
| `pr` | 是，`--pr <n>` | 仓库 + PR 号 + worktree 路径；用 `gh pr diff/view` 评；要读文件再 `gh pr checkout` | reviewer |
| `none` | 否 | 只有 spec + 验收；用它自己的工具，回报时用显式 `--token` | triage / 汇总 / 播报 |

**实测注意**：Orca 的 `worktree create --pr <n>` 只把 PR **关联**到工作区
（`worktree ps` 里 `linkedPR`），分支仍从 main 起，**不会 checkout PR 分支**。
所以 `pr` 模式的 handoff 必须明确「要看代码自己 `gh pr checkout <n>`」，
不能写成"已 checkout"（第一版就这么写错了，bot 靠 `gh pr diff` 绕过去了）。

### 5.1 为什么 master 走 CLI 而不是 MCP

- 插件 MCP 对 bot 不可达（已实测）
- pi 支持 MCP（`~/.pi/agent/mcp.json` / `.pi/mcp.json`），但 claude / codex 各自配置不同
- CLI 对**任意 agent** 都一样，而且可手工复现，便于排查

worker 保留 MCP（已验证可用，且比 shell 更结构化）。

---

## 6. 数据模型

```
~/.orca-ledger/
  groups.json              { groupId:"group:maestro", title, defaultProjectId,
                             defaultMasterBotId, agent, announce:true }
  bots.json                { botId, botName, groupId }        ← 去 role/kind
  group-members/<g>.json   [ {botId,botName} ]                ← 插件从 Orca 群刷新，给 CLI 读
  <topicId>/
    topic.json             { id, groupId, projectId, masterBotId, masterChatId,
                             goal, boundaries, acceptance[], status, createdAt }
    lines/<lineId>.json    { id, botId, spec, acceptance[], worktreeId, parentWorktreeId,
                             status, rejectCount, overrideCount, evidence[], verdict }
    dispatch-queue.json    [ { id, lineId, botId, spec, acceptance[], projectId,
                               status: pending|claimed|done|failed, error? } ]
    master.token           master 的申报权（只限本话题）
```

```
~/.orca/bots/<master-slug>/
  SOUL.md                  master 的人格（Orca 建的，我们不改）
  .orca-maestro/master.json   ← 我们写的多话题映射
```

### 6.1 master.json（多话题映射）

一个 bot 承载多个话题，所以身份文件是**映射**而不是单条：

```json
{
  "topics": {
    "topic-abc": {
      "token": "<masterToken>",
      "projectId": "ccbd682c-77d5-4a9a-888c-c4b46056ab7a",
      "groupId": "group:maestro",
      "chatId": "<该话题在 bot 上的 chat id>"
    }
  },
  "default": "topic-abc"
}
```

写入必须 **tmp + rename 原子**，并加文件锁——两个话题同时开题会互相覆盖。

### 6.2 三条铁律

1. **topic 快照** `projectId` / `masterBotId` / `masterChatId`，之后改群组配置不影响历史话题
2. **只存 host API 的 projectId**（repo id）
3. **bots.json 不存角色**，人格只来自各自 `SOUL.md`

---

## 7. 主流程

```
① 新建话题（一个对话框：项目 + 群组 + 目标/边界/验收）
     → 建 topic（快照 projectId / masterBotId）
     → 在 master bot 上开专属 chat：
         orca orchestration send --to bot:<master> --chat new
              --type handoff --subject "<话题标题>" --body "<topicId + 三要素 + worker 清单>"
     → 原子写 master.json（追加 topics[topicId]，更新 default）
     → 群里播报一条（可关）

② master 拆线
     maestro bots <topicId>          → 本群 worker（不含自己）
     maestro dispatch <topicId> ...  → 只排队，不建 worktree

③ 插件执行
     领队列 → orca worktree create --project <projectId>
                --name <topic>-<line>
                --parent-worktree <项目 main worktree>
                --agent <workerAgent> --prompt-file <生成的 prompt>
     台账记 worktreeId / parentWorktreeId

④ worker 回报
     用 MCP：maestro_report / ask / delegate
     人格 = 该 bot 的 SOUL.md（读 ~/.orca/bots/<slug>/SOUL.md）

⑤ 人验收/打回 → 全部通过则话题 done → 群播报
```

权限边界：**master 只能申报，插件才是建 worktree 的那个人**（agent 拿不到 `workspace.create`）。

---

## 8. worktree 结构

```
项目 main worktree
  ├ <topic>-line-ui      parent = main
  ├ <topic>-line-api     parent = main
  └ <topic>-line-docs    parent = main
```

- master **不占 worktree**（bot 有自己的目录）
- 话题这一层在 worktree 树里不体现，靠命名前缀 `<topic>-*` + 台账归组
- 删话题：按台账记录的 worktreeId 逆序删除，不留残留

---

## 9. 面板形态：看板优先

配置优先的向导式面板在真实使用中太慢。改成任务看板：

```
Ledger ● 运行中    队列 1 待执行

orca-maestro-mono
  ● 归档功能      master: maestro-master   2/3 线   ⚠1 打回   [进话题]
  ● 依赖升级      master: maestro-master   3/3 ✅            [进话题]
report-app
  ● 报表页        未启动 master             0/4             [交给 master]

[+ 新建话题]
────────────────────────
▸ 设置（折叠，配一次就不管）
   群组默认值（默认项目 / 默认 master / 播报开关）· bot 模板 · 建 bot
```

- **一屏看到所有在跑的事**，按项目分组
- 新建话题 **一个对话框**搞定
- 「进话题」= `orca bot chats open <chatId>`，直接在 bot chat 里跟 master 对话
- 群组 / 默认项目 / 建 bot 全收进折叠的设置区

---

## 10. 分期与验收

| 期 | 内容 | 验收（可证伪） |
|---|---|---|
| **P1** 0.5d | 数据模型 + 迁移 + `packages/cli` 骨架 | `npm test` 全绿；在 bot 目录跑 `maestro queue` 能读到该话题的线 |
| **P2** 1d | 开题（建 chat + master.json + handoff）+ `maestro dispatch` | 同开 2 话题 → master.json 有 2 个 topicId；`orca bot chats --bot maestro-master` 出现 2 个话题 chat；`maestro queue --topic A` 只返 A 的线 |
| **P3** 1d | 嵌套 worktree（CLI 派活） | 派的线 worktree 的 `parentWorktreeId` = 项目 main；删话题无残留目录 |
| **P4** 1d | 面板改看板 | 一屏按项目分组看到全部话题；新建 ≤3 步；「进话题」打开对应 chat |
| **P5** 0.5d | 播报收敛 + 清理 | 话题完成时群 1 条；线级不播报；删话题连带清理 |

---

## 11. 风险与未验证项

| 风险 | 影响 | 应对 |
|---|---|---|
| **同一 bot 多 chat 是否真并行**（未验证） | 若串行，master 的多个话题排队 | 拆线是一轮短活，影响有限；worker 侧不受影响。P2 用双话题实测 |
| 并发写 `master.json` | 两个话题同时开题互相覆盖 | tmp+rename 原子写 + 文件锁 |
| master 回合消耗 token | 每次 handoff 都花配额 | 只在话题级事件投递，线级不投 |
| 群播报会唤醒 bot | 有成本 | `announce` 可关，缺省只播话题级里程碑 |
| 群标题当 key | 改群名 = 绑定失效 | 改名前提示；ghost 组织在面板标注「Orca 里已不存在」 |
| bot 的 SOUL 被用户改掉 | master 行为漂移 | `roles/master.md` 作为**操作协议**叠加在 SOUL 之后 |
| 插件系统 Alpha | Host API 逐版演进 | `engines.orca` 卡死版本 + `host.has()` 特性探测 |

---

## 12. 从旧模型迁移

| 旧 | 新 |
|---|---|
| `orgs.json`（orgId = `group:<名>` 或项目 uuid） | `groups.json`，只留默认值 |
| bot 绑定带 `role` / `kind` | 只留 `groupId` |
| topic 无 `projectId` / `masterChatId` | 迁移时从当前群组配置快照写入 |
| 平行 worktree（每条线一个父级平铺） | 嵌套（parent = 项目 main） |
| master = 新 worktree 里的 agent | master = bot 的一个 chat |

迁移脚本要求：可重复执行、幂等、迁移后在面板上能直接启动 master。

---

## 13. 术语

| 词 | 含义 |
|---|---|
| 项目 | Orca 的 git 项目，提供 worktree 根 |
| 群组 | Orca 的 bot 群聊，提供指令入口与 bot 池 |
| 话题 | 并行单位，含目标/边界/验收标准，快照项目与 master |
| 线 | 话题下可独立验收的一条工作 |
| master | 拆线、申报、验收的 bot；不建 worktree、不改代码 |
| worker | 群成员里除 master 外的 bot；在 worktree 里干活并交证据 |
| 申报 | master 把一条线写进派活队列（不建 worktree） |
| 派活 | 插件领队列后真正建 worktree 并起 agent |
