# pi-maestro - Pi 技能

**适配 Pi coding agent 的 Maestro 治理层**

## 安装

复制到你的 Pi 技能目录：

```bash
# 假设你的 Pi 技能目录是 ~/.pi/agent/skills/
cp -r packages/pi-skill ~/.pi/agent/skills/pi-maestro
```

## 依赖

1. **orca-ledger 守护进程**（必须先启动）
   ```bash
   npm run ledger:start
   npm run ledger:status  # 确认运行
   ```

2. **角色人格文件** — 复用 `packages/plugin/roles/*.md`
   ```bash
   mkdir -p ~/.pi/agent/skills/pi-maestro/roles
   cp packages/plugin/roles/*.md ~/.pi/agent/skills/pi-maestro/roles/
   ```

3. **MCP server** — 复用 `packages/plugin/src/mcp-server.js`
   ```bash
   cp packages/plugin/src/mcp-server.js ~/.pi/agent/skills/pi-maestro/
   ```

## 使用方式

### 1. 新建话题

```
用户：建个 topic，目标是实现归档功能

[Pi 自动调用 pi-maestro 创建话题]
```

### 2. 派活

```
用户：派活给 frontend-dev 做 UI 部分

[Pi 获取话题 ID、任务说明、验收标准]
[调用 pi-maestro startLine()]
[拿到 lineToken 和环境变量]
[启动 worker subagent，注入环境变量]
```

### 3. Worker 通过 MCP 工具回报

Worker 会话自动挂载 MCP server，提供 4 个工具：
- `maestro_get_context`
- `maestro_evidence`
- `maestro_report`（必须调）
- `maestro_ask`

### 4. 验收判决

```
用户：验收 line-ui，通过

[Pi 调用 pi-maestro accept()]
```

## API

详见 [SKILL.md](./SKILL.md)

## 与 orca-maestro 的区别

| | orca-maestro | pi-maestro |
|---|---|---|
| 执行 | Orca dispatch | Pi subagent |
| 看板 | React 面板 | 命令行查询 |
| 体感 | 有 UI | 全在聊天里 |

**共享部分**：
- orca-ledger（台账层）
- 角色人格（`roles/*.md`）
- MCP server（4 个工具）
- 验收标准、状态机、计数规则

## License

MIT
