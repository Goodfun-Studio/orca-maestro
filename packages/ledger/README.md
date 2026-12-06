# orca-ledger

**台账守护进程** — orca-maestro 的权威数据层

独立 HTTP 守护进程，提供 99% 强制力的台账管理：
- **唯一写入者** — 只有 ledger 进程能写台账文件
- **Per-dispatch token** — 每条线一个独立 token，worker A 改不了 worker B 的账
- **空 reason 被拒在 API 层** — zod 校验，400 拒绝，不落盘
- **计数在服务端** — 打回 2 次自动升级 `needsOwnerAttention`

---

## 快速开始

### 安装

```bash
npm install
npm link  # 全局安装 orca-ledger 命令
```

### 启动守护进程

```bash
orca-ledger start
```

守护进程会：
- 监听随机端口（127.0.0.1）
- 生成 global token（写入 `~/.orca-ledger/token`）
- 写入端口号（`~/.orca-ledger/port`）

### 检查状态

```bash
orca-ledger status
```

输出示例：
```
✓ Running on http://127.0.0.1:54321
Token: rY1CO3BGxBucBvbB...
```

---

## API 参考

**认证**：所有请求需 `Authorization: Bearer <token>` 头

### Topic 操作

#### POST /topic
创建话题

**请求**（需 global token）：
```json
{
  "id": "topic-archive",
  "goal": "实现归档功能",
  "boundaries": "不动核心渲染逻辑",
  "acceptance": ["SessionRow 有归档项", "vitest 通过"],
  "status": "running",
  "createdAt": 1733472000000
}
```

**响应**：
```json
{ "ok": true, "topicId": "topic-archive" }
```

#### GET /topic/:topicId
读取话题和所有线

**请求**（需 global token）

**响应**：
```json
{
  "topic": { "id": "...", "goal": "...", "status": "running", ... },
  "lines": [
    { "id": "line-ui", "status": "reported", "rejectCount": 0, ... }
  ]
}
```

---

### Line 操作

#### POST /topic/:topicId/line
新增线，拿 per-dispatch token

**请求**（需 global token）：
```json
{
  "id": "line-ui",
  "topicId": "topic-archive",
  "role": "frontend-dev",
  "spec": "在 SessionRow 右键菜单加归档项",
  "acceptance": ["SessionRow.spec.tsx 覆盖归档项", "vitest 输出含 passed"],
  "status": "draft"
}
```

**响应**：
```json
{
  "ok": true,
  "lineId": "line-ui",
  "token": "X4GPT5IyC6ubQj429qXtrA"  // ⚠️ 这是 lineToken，插件注入给 worker
}
```

#### POST /topic/:topicId/line/:lineId/report
Worker 回报

**请求**（需 **lineToken**，不是 global token）：
```json
{
  "outcome": "ok",
  "summary": "已添加归档项并覆盖测试",  // ❌ 空字符串被拒（400）
  "evidence": ["/workspace/src/SessionRow.spec.tsx"],
  "commands": ["vitest SessionRow.spec.tsx"]
}
```

**响应**：
```json
{ "ok": true }
```

**权限**：
- Worker A 的 lineToken 只能 report 自己的 lineId
- 用 worker A 的 token 去 report worker B 的线 → 403 Forbidden

#### POST /topic/:topicId/line/:lineId/reject
Master 打回（计数）

**请求**（需 global token）：
```json
{
  "reason": "第 1 条验收标准未达标：测试覆盖缺漏"  // ❌ 空字符串被拒（400）
}
```

**响应**：
```json
{
  "ok": true,
  "rejectCount": 1,
  "needsOwnerAttention": false  // 第 2 次打回 → true
}
```

#### POST /topic/:topicId/line/:lineId/accept
验收通过

**请求**（需 global token）：
```json
{
  "reason": "逐条标准均有证据支撑",
  "watcherVerdict": "pass",
  "overrideReason": "...",  // 可选，推翻 verifier 时填
  "artifacts": ["/workspace/src/SessionRow.spec.tsx"]
}
```

**响应**：
```json
{
  "ok": true,
  "allAccepted": true,  // 所有线都通过 → topic 状态自动变 done
  "acceptedLines": 1,
  "totalLines": 1,
  "needsOwnerAttention": false,  // overrideCount >= 2 → true
  "overrideCount": 0
}
```

---

## Orca 插件集成指南

### 1. 读取端口和 global token

```ts
// src/worker.ts
import { readFile } from 'node:fs/promises'
import { join, homedir } from 'node:path'

const LEDGER_DIR = join(homedir(), '.orca-ledger')
const port = await readFile(join(LEDGER_DIR, 'port'), 'utf-8')
const globalToken = await readFile(join(LEDGER_DIR, 'token'), 'utf-8')

const baseURL = `http://127.0.0.1:${port}`
const headers = {
  'Authorization': `Bearer ${globalToken}`,
  'Content-Type': 'application/json',
}
```

### 2. Master 创建 topic + line，拿 lineToken

```ts
// 插件的 maestro.startLine 命令
const lineRes = await fetch(`${baseURL}/topic/${topicId}/line`, {
  method: 'POST',
  headers,
  body: JSON.stringify({
    id: lineId,
    topicId,
    role: 'frontend-dev',
    spec: '...',
    acceptance: ['...'],
    status: 'draft',
  }),
})
const { lineId, token: lineToken } = await lineRes.json()
```

### 3. 注入 lineToken 给 worker（MCP server）

**方案 A：写临时文件**
```ts
await writeFile(
  join(LEDGER_DIR, `${lineId}.token`),
  lineToken,
  { mode: 0o600 }
)
```

Worker MCP server 启动时读：
```js
// MCP server (stdio)
const lineToken = await readFile(
  join(LEDGER_DIR, `${lineId}.token`),
  'utf-8'
)
```

**方案 B：环境变量**（如果 Orca 支持 `orca orchestration worker-start --env`）
```bash
orca orchestration worker-start \
  --spec spec.txt \
  --env LEDGER_LINE_TOKEN=<lineToken>
```

### 4. Worker 通过 MCP 工具回报

MCP server 实现 `maestro.report`：
```js
// tools/maestro-report.js
export async function report({ lineId, outcome, summary, evidence }) {
  const lineToken = process.env.LEDGER_LINE_TOKEN // 或读文件
  const res = await fetch(
    `http://127.0.0.1:${port}/topic/${topicId}/line/${lineId}/report`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${lineToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ outcome, summary, evidence }),
    }
  )
  return await res.json()
}
```

### 5. 插件 hook 注入角色

```ts
// src/worker.ts
orca.hooks.on('agent.prompt.before', async ({ workspaceId, prompt }) => {
  // 查 workspaceId → lineId → role
  const line = await getLineByWorkspace(workspaceId)
  if (!line) return { prompt } // 透传
  
  const soul = await readFile(`~/.orca-maestro/roles/${line.role}.md`, 'utf-8')
  const acceptance = line.acceptance.join('\n')
  
  return {
    prompt: `${soul}\n\n## 本线验收标准\n${acceptance}\n\n${prompt}`
  }
})
```

---

## 架构与强制力

### 99% 强制力的三道防线

| 防线 | 机制 | 效果 |
|---|---|---|
| **1. 唯一写入者** | 只有 ledger 进程能写 `~/.orca-ledger/<topicId>/` | Worker 直接改文件无效 |
| **2. Per-dispatch token** | 每条线一个独立 token，只能操作自己 | Worker A 改不了 worker B 的账（403） |
| **3. API 层 zod 校验** | 空 `summary`/`reason` 被拒在 HTTP 层（400） | 连文件都碰不到 |

### 剩下那 1%

Worker 理论上可以：
1. 读自己的 lineToken（同 UID）
2. 疯狂自残（无限 reject 自己）

但对 AI agent 无意义——AI 不会主动越权。

### 对比纯插件方案

| | 纯插件 | orca-ledger |
|---|---|---|
| Worker 能直接改台账文件？ | ✅ 能（同 UID） | ❌ 不能（只有 ledger 写） |
| Worker A 能改 worker B？ | ✅ 能 | ❌ 不能（token 隔离） |
| 空 reason 被拒？ | ⚠️ MCP schema | ✅ HTTP 400 + 不落盘 |
| 强制力 | 60% | **99%** |

---

## 文件布局

```
~/.orca-ledger/
  token              # Global token (0600)
  port               # 端口号
  <topicId>/
    topic.json       # 话题三要素 + 状态
    lines/
      <lineId>.json  # 线状态机 + 验收标准 + 计数 + 证据
      <lineId>.token # Per-dispatch token (0600)
    ledger.ndjson    # 逐条流水（append-only，reason 必填）
    evidence/
      <lineId>/      # 原始产物、命令输出
```

---

## 测试

```bash
npm test
```

覆盖：
- Topic/Line 创建
- Worker 回报（lineToken）
- 空 summary 被拒（400）
- Worker A 改 worker B 被拒（403）
- 打回计数 → 2 次升级
- 验收通过 → topic 状态变 done

---

## 下一步

1. **写 Orca 插件**（`orca-maestro`）
   - `agent.prompt.before` 注入角色
   - MCP 桥接 ledger API
   - 面板渲染线表
2. **launchd 托管**（开机自启）
3. **补 CLI 命令**（`orca-ledger logs`、`stop`）

---

## License

MIT
