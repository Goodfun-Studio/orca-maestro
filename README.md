# orca-maestro

**Master/Worker 编排治理层** — 99% 强制力台账管理 + 多平台适配

把 clawd 的 persona-master 工作循环搬到各个 Agent IDE：接活、拆线、派活、收结果、验收、收敛、上报，不合格打回。

---

## 架构

```
                    ┌─────────────────────────┐
                    │  orca-ledger            │
                    │  (HTTP 守护进程)          │
                    │  · 台账唯一写入者          │
                    │  · Per-dispatch token   │
                    │  · 99% 强制力            │
                    └────────┬────────────────┘
                             │ HTTP API
         ┌───────────────────┼───────────────────┐
         │                   │                   │
    orca-maestro       pi-maestro         claude-maestro
    (Orca 插件)        (Pi 技能)          (Chrome 插件)
         │                   │                   │
         └───────────────────┴───────────────────┘
              共享角色人格、验收标准、状态机
```

**核心优势**：
- **治理层统一** — 所有平台共享同一套台账、计数、状态机
- **角色复用** — `roles/frontend-dev.md` 在所有 IDE 里都能用
- **跨平台协作** — Master 在 Orca，worker 可以在 Pi 或 Claude.ai

---

## Monorepo 结构

```
packages/
  ledger/           # 独立守护进程（通用台账层）
    src/
      server.js     # HTTP server + Per-dispatch token
      cli.js        # orca-ledger start/status/stop
    test/
      server.test.js
    README.md       # API 参考 + 集成指南
  
  plugin/           # Orca 插件（首个适配）
    src/
      worker.js     # 插件主文件（hook 注入角色）
      mcp-server.js # MCP server（4 个工具给 worker）
      panel.jsx     # 只读看板
    roles/
      frontend-dev.md
    orca-plugin.json
    README.md       # 插件使用文档
```

---

## 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 启动 ledger 守护进程

```bash
npm run ledger:start
npm run ledger:status  # 确认运行
```

输出示例：
```
✓ Running on http://127.0.0.1:54321
Token: rY1CO3BGxBucBvbB...
```

### 3. 安装 Orca 插件

在 Orca 中：
- 打开插件管理
- 加载本地插件目录 `packages/plugin`

### 4. 安装 Pi 技能（可选）

```bash
npm run pi:install
```

或手动复制：
```bash
cp -r packages/pi-skill ~/.pi/agent/skills/pi-maestro
```

---

## 包说明

### packages/ledger

**独立守护进程** — 通用台账管理层，可被任何 Agent IDE 使用

**核心功能**：
- 唯一写入者（只有 ledger 进程写台账文件）
- Per-dispatch token（每条线独立 token，worker A 改不了 worker B）
- API 层 zod 校验（空 `reason` 被拒在 HTTP 层，400 返回）
- 打回计数（2 次自动升级 `needsOwnerAttention`）

**测试**：
```bash
npm run ledger:test
```

**详细文档**：[packages/ledger/README.md](./packages/ledger/README.md)

### packages/plugin

**Orca 插件** — 首个平台适配

**核心功能**：
- Hook 注入角色人格（`agent.prompt.before`）
- MCP server（4 个工具：`get_context` / `evidence` / `report` / `ask`）
- 只读看板（显示所有 topic 和 lines）
- 打回升级通知（statusBar + 桌面通知）

**详细文档**：[packages/plugin/README.md](./packages/plugin/README.md)

### packages/pi-skill

**Pi 技能** — 第二个平台适配

**核心功能**：
- 调 ledger HTTP API（createTopic / startLine / reject / accept）
- 返回环境变量给 Pi subagent
- 复用 MCP server（同一套 4 个工具）
- 复用角色人格文件

**使用方式**：
```bash
# 安装到 Pi
npm run pi:install

# 或手动复制
cp -r packages/pi-skill ~/.pi/agent/skills/pi-maestro
cp packages/plugin/roles/*.md ~/.pi/agent/skills/pi-maestro/roles/
cp packages/plugin/src/mcp-server.js ~/.pi/agent/skills/pi-maestro/
```

**详细文档**：[packages/pi-skill/README.md](./packages/pi-skill/README.md)

---

## 工作流

### Master 端（你）

1. **新建话题** — 目标、边界、验收标准
2. **派活** — 拆线、指定角色、写 spec
3. **验收** — 看证据、下判决（pass/fail）
4. **打回** — 2 次打回 → 自动升级 + 通知

### Worker 端（AI agent）

Worker 拿到：
- 环境变量（`LEDGER_LINE_TOKEN`, `LEDGER_ROLE`, `LEDGER_ACCEPTANCE`）
- MCP 工具（4 个）

必须调用 `maestro_report` 回报，否则线停在 `running`。

---

## 下一步适配

| 平台 | 集成方式 | 工作量 |
|---|---|---|
| **Pi** | pi 技能调 ledger HTTP API | 1–2 天 |
| **Claude.ai** | Chrome 插件拦截 submit，注入 role | 2–3 天 |
| **Cursor** | Composer Rules + 自定义命令 | 1 天 |
| **Windsurf** | Cascade Rules + 自定义命令 | 1 天 |
| **Aider** | .aider.conf.yml + Python 脚本 | 半天 |

---

## 与纯 clawd 对比

| | clawd persona-master | orca-maestro |
|---|---|---|
| 执行 | a2aAsync + 各 persona 会话 | Orca dispatch（worktree 隔离） |
| 体感 | 全在聊天里 | 有看板、有 workspace、能看 diff |
| 代码现场 | 弱（worker 自己找目录） | 强（worktree + editor + browser） |
| 台账 | daemon 托管（100% 强制力） | ledger 守护进程（99% 强制力） |
| 核验 | daemon + line-watcher | verifier agent（独立 worktree） |
| 跨平台 | 只在 clawd | **可适配所有 Agent IDE** |

**结论**：治理强度 clawd 稍强（daemon 强制 100%），现场体验 orca-maestro 强，**跨平台能力 orca-maestro 独有**。

---

## 开发

### 运行测试

```bash
npm test  # 所有包
npm run ledger:test  # 仅 ledger
```

### 本地开发

```bash
npm run plugin:dev  # watch 模式
```

---

## License

MIT
