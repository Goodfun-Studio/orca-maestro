# orca-maestro

**Orca 插件** — Master/Worker 编排治理层

把 clawd 的 persona-master 工作循环搬到 Orca：接活、拆线、派活、收结果、验收、收敛、上报，不合格打回。

**强制力来源**：[orca-ledger](https://github.com/Goodfun-Studio/orca-ledger)（独立守护进程，99% 强制力）

---

## 功能

- **角色注入** — `agent.prompt.before` 自动注入角色人格 + 验收标准
- **MCP 工具** — worker 通过 4 个 MCP 工具回报、提问、交证据
- **看板** — 只读面板，显示所有 topic 和 lines 的状态
- **打回计数** — 2 次打回自动升级 `needsOwnerAttention`
- **升级通知** — statusBar 显示需要你决定的线数量

---

## 安装

### 1. 先启动 orca-ledger 守护进程

```bash
# 安装 orca-ledger
git clone https://github.com/Goodfun-Studio/orca-ledger.git
cd orca-ledger
npm install
npm link

# 启动守护进程
orca-ledger start
orca-ledger status  # 确认运行
```

### 2. 安装插件

```bash
cd orca-maestro
npm install
```

在 Orca 中：
- 打开插件管理
- 加载本地插件目录 `orca-maestro`

---

## 工作流

### Master 端（你）

1. **新建话题**
   ```
   打开 Maestro 面板 → 新建话题
   填写：目标、边界、验收标准
   ```

2. **派活**
   ```
   命令：maestro.startLine
   填写：lineId、角色、spec、验收标准
   ```
   
   插件会：
   - 调 ledger API 新建 line，拿到 lineToken
   - 注册 `workspace:${workspaceId}` → `lineId` 映射
   - 调 `orca orchestration worker-start`，注入 `LEDGER_LINE_TOKEN`

3. **验收**
   - Worker 完成后调 `maestro_report`，line 状态变 `reported`
   - 你在面板上看到证据列表
   - 命令：`maestro.verdict`，下判决（pass/fail）

4. **打回**
   - 判决 fail → ledger 记 `rejectCount`
   - 第 2 次打回 → `needsOwnerAttention: true` + 桌面通知

### Worker 端（AI agent）

Worker 拿到的环境变量：
```bash
LEDGER_LINE_TOKEN=<lineToken>
LEDGER_TOPIC_ID=<topicId>
LEDGER_LINE_ID=<lineId>
LEDGER_ROLE=frontend-dev
LEDGER_ACCEPTANCE='["SessionRow.spec.tsx 覆盖归档项","vitest 输出含 passed"]'
```

Worker 会话自动挂载 MCP server `maestro`，提供 4 个工具：

#### 1. `maestro_get_context`
```json
{} 
// 返回：lineId, topicId, role, acceptance
```

#### 2. `maestro_evidence`
```json
{
  "lineId": "line-ui",
  "kind": "test",
  "path": "/workspace/src/SessionRow.spec.tsx"
}
```

#### 3. `maestro_report`（必须调，否则线停在 running）
```json
{
  "lineId": "line-ui",
  "outcome": "ok",
  "summary": "已添加归档项并覆盖测试",  // ❌ 空字符串被拒（400）
  "evidence": ["/workspace/src/SessionRow.spec.tsx"],
  "commands": ["vitest SessionRow.spec.tsx"]
}
```

#### 4. `maestro_ask`
```json
{
  "lineId": "line-ui",
  "question": "验收标准说'SessionRow 有归档项'，是指右键菜单还是工具栏按钮？",
  "options": ["右键菜单", "工具栏按钮"],
  "recommendation": "右键菜单"
}
```

---

## 角色人格

放在 `roles/<role>.md`，格式：

```markdown
# frontend-dev - 前端开发者

你是一名前端开发者，专注于 React / TypeScript / Tailwind CSS。

## 工作原则
1. 代码先行 — 先写代码，后解释
2. 测试覆盖 — 每个功能必须有对应的 vitest 测试
...

## 验收标准格式要求
你收到的验收标准都是**可证伪的命题**...

## 回报格式
完成工作后，必须调用 `maestro_report` 工具回报...
```

插件会在 `agent.prompt.before` 时注入：
```
${soul}

## 本线验收标准
${acceptance.join('\n')}

${原始 prompt}
```

---

## 架构

```
Master 会话（你，带 maestro skill）
    │ 只认三件事：start_line / verdict / escalate
    ▼
orca-maestro 插件（trusted-worker，独立 Node 进程）
    │ · hook 注入角色
    │ · MCP server 给 worker 4 个工具
    │ · 面板渲染线表
    ▼
orca-ledger 守护进程（HTTP server，唯一写入者）
    │ · 台账文件唯一写入者
    │ · Per-dispatch token 隔离
    │ · 计数、状态机、验收判决
    ▼
Orca 内置编排（run / task / dispatch / worker-start）
```

---

## 与纯 clawd 对比

| | clawd persona-master | orca-maestro |
|---|---|---|
| 执行 | a2aAsync + 各 persona 会话 | Orca dispatch（worktree 隔离） |
| 体感 | 全在聊天里 | 有看板、有 workspace、能看 diff |
| 代码现场 | 弱（worker 自己找目录） | 强（worktree + editor + browser） |
| 台账 | daemon 托管（不可绕） | orca-ledger 守护进程（99% 强制力） |
| 核验 | daemon + line-watcher | verifier agent（独立 worktree） |
| 成熟度 | 生产在用 | Alpha 插件 |

**结论**：治理强度 clawd 稍强（daemon 强制 100%），现场体验 orca-maestro 强（worktree + diff + 看板）。

---

## 下一步

- [ ] 补全命令实现（`maestro.topic`、`maestro.startLine`、`maestro.verdict`）
- [ ] 写 verifier 自动核验逻辑
- [ ] 补 `maestro_ask` 的 Master 通知
- [ ] launchd 托管 orca-ledger
- [ ] 更多角色人格（backend-dev、reviewer、tester）

---

## License

MIT
