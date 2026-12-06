# pi-maestro - Master/Worker 编排治理层（Pi 技能）

**适配 Pi coding agent 的 Maestro 治理层**

把 clawd persona-master 的工作循环搬到 Pi：接活、拆线、派活、收结果、验收、收敛、上报，不合格打回。

## 何时使用

当用户提到以下场景时使用此技能：

- **新建话题** — "建个 topic"、"新建话题"、"开始一个新任务"
- **派活** — "派活"、"分配任务"、"启动 worker"、"开始这条线"
- **验收判决** — "验收"、"下判决"、"这个通过"、"打回重做"
- **查询状态** — "话题状态"、"看看进度"、"有哪些线在跑"

触发词：话题、topic、派活、分配任务、worker、验收、判决、打回、master、maestro、编排、治理

## 依赖

- **orca-ledger 守护进程** — 必须先启动（`orca-ledger start`）
- **角色人格文件** — 放在 `roles/<role>.md`（可复用 orca-maestro 的 roles/）
- **MCP server** — worker 通过 MCP 工具回报（复用 `packages/plugin/src/mcp-server.js`）

## 使用示例

### 1. 新建话题

```
用户：建个 topic，目标是实现归档功能
你：好的，我来创建话题。

请提供：
- 边界（不能动什么）
- 验收标准（每行一条）

用户：
边界：不动核心渲染逻辑
验收标准：
SessionRow 有归档项
vitest 通过

[调用 pi-maestro 创建话题]
```

### 2. 派活

```
用户：派活，让 frontend-dev 做 UI 部分
你：好的，我来派活。

请提供：
- 话题 ID
- 线 ID（如 line-ui）
- 任务说明
- 验收标准

用户：
话题 ID: topic-1733472000000
线 ID: line-ui
任务：在 SessionRow 右键菜单加归档项
验收标准：
SessionRow.spec.tsx 覆盖归档项
vitest 输出含 passed

[调用 pi-maestro 派活，拿到 lineToken 和环境变量]
[启动 worker subagent，注入环境变量]
```

### 3. 验收判决

```
用户：验收 line-ui，通过
你：好的，我来下判决。

需要：
- Verifier 判定（pass/fail）
- 理由

用户：pass，所有标准都达标

[调用 pi-maestro 验收通过]
```

## 技能工作流

```
Master（你，在 Pi 里）
    │
    ▼
1. createTopic()           # 新建话题
    │
    ▼
2. startLine()             # 派活，拿 lineToken
    │
    ▼
3. subagent({             # 启动 worker
     env: {
       LEDGER_LINE_TOKEN,
       LEDGER_ROLE,
       LEDGER_ACCEPTANCE,
     }
   })
    │
    ▼
4. Worker 通过 MCP 工具回报
    │
    ▼
5. accept() / reject()    # 验收判决
```

## 核心函数

### createTopic({ goal, boundaries, acceptance })

创建话题，返回 `{ topicId }`

### startLine({ topicId, lineId, role, spec, acceptance })

派活，返回：
```js
{
  lineId,
  lineToken,  // per-dispatch token
  env: {      // 注入给 worker 的环境变量
    LEDGER_LINE_TOKEN,
    LEDGER_TOPIC_ID,
    LEDGER_LINE_ID,
    LEDGER_ROLE,
    LEDGER_ACCEPTANCE: JSON.stringify([...])
  }
}
```

**使用方式**：
```js
const { lineToken, env } = await startLine({ ... })

await subagent({
  agent: 'pi-worker',
  task: spec,
  env,  // 注入环境变量
})
```

### reject({ topicId, lineId, reason })

打回，返回 `{ rejectCount, needsOwnerAttention }`

### accept({ topicId, lineId, reason, watcherVerdict })

验收通过，返回 `{ allAccepted, acceptedLines, totalLines }`

### getTopicStatus({ topicId })

查询话题状态，返回 `{ topic, lines }`

## Worker MCP 工具

Worker 拿到环境变量后，自动挂载 MCP server（4 个工具）：

1. **maestro_get_context** — 获取 lineId、role、acceptance
2. **maestro_evidence** — 登记证据文件
3. **maestro_report** — 回报结果（必须调）
4. **maestro_ask** — 向 Master 提问

**MCP server 路径**：复用 `packages/plugin/src/mcp-server.js`

## 角色人格

放在 `roles/<role>.md`，格式同 orca-maestro。

示例：`roles/frontend-dev.md`

## 与 orca-maestro 的区别

| | orca-maestro (Orca 插件) | pi-maestro (Pi 技能) |
|---|---|---|
| 执行 | Orca dispatch (worktree) | Pi subagent |
| 派活 | `orca.agent.launch()` | `subagent({ env })` |
| 注入角色 | `agent.prompt.before` hook | 环境变量 + MCP server |
| 看板 | React 面板 | 命令行查询 |
| 体感 | 有 UI，能看 diff | 全在聊天里 |

**共享部分**：
- orca-ledger 守护进程（通用台账层）
- 角色人格文件（`roles/*.md`）
- MCP server（4 个工具）
- 验收标准格式、状态机、计数规则

## 安装

1. 复制到 `~/.pi/agent/skills/pi-maestro/`
2. 启动 orca-ledger 守护进程（`orca-ledger start`）
3. 准备角色人格文件（`roles/frontend-dev.md` 等）

## 注意事项

- Worker 必须调用 `maestro_report` 回报，否则线停在 `running`
- 打回 2 次自动升级 `needsOwnerAttention`
- 空 `summary` 或 `reason` 被 ledger 拒绝（400）
- Per-dispatch token 隔离：worker A 改不了 worker B 的账

## 下一步

- [ ] 写 worker-skill（挂载 MCP server）
- [ ] 补角色人格（backend-dev、reviewer、tester）
- [ ] 写 verifier 自动核验逻辑
