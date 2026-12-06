# orca-maestro 插件（Maestro）

Orca 插件：把"派活 → 干完 → 验收 → 打回"这套治理流程做进侧边栏面板。

执行靠 Orca 自己的 worktree + agent，台账靠 [orca-ledger](../ledger)，本插件只负责**注入身份、派活、收证据、下判决**。

---

## 已实测通过的流程

在真机（Orca 1.4.291 / macOS / agent = pi）上端到端跑通过：

```
普通会话聊出话题 → 组织里唯一 master 执行 → worker 干活 → 面板验收
```

历史上手工派活（`line.dispatch`）仍保留，用于补派单条；正常路径是 master 申报。
  → 建独立 worktree（分支 IvyWooo/topic-demo/line-xxx）
  → 写 .orca-maestro/{line.json, mcp-server.js}
  → 拉起 agent，prompt 里带任务 + 验收标准 + 回报纪律
  → agent 改文件，调用 MCP 工具 maestro_report
  → 台账 line 变 reported，证据入账
  → 面板点"通过" → accepted；全部通过后 topic 自动 done
```

同时验证了三条护栏：别的线的 token 打不进来（403）、空 summary/理由被拒（400）、打回两次自动置
`needsOwnerAttention`。

---

## 安装

```bash
# 1. 装依赖
cd orca-maestro-mono && npm install

# 2. 把台账装成全局命令（面板的「启动」按钮依赖它）
#    插件装在 ~/Library/... 的快照里，够不到源码目录，所以必须走全局 bin
npm link -w packages/ledger      # 或 npm i -g ./packages/ledger
which orca-ledger                # 确认在 PATH 上
orca-ledger start && orca-ledger status

# 2. 装插件（会要求授权，--approve 用报错里给的指纹）
orca plugin install packages/plugin --json
orca plugin install packages/plugin --json --approve <指纹>

# 3. 打开面板
orca plugin open local.maestro --panel board
```

面板左上角就能启停 ledger，不必再回命令行。

---

## 面板用法

从上到下四块：

### 1. Ledger
绿点=运行中（显示端口），红点=未运行。「启动/停止」直接控制守护进程，5 秒轮询。

### 2. 组织（项目 = 组织）

Orca 里的一个 git 项目就是一个**组织**。组织只有两种成员：

- **1 个 master**（唯一，只能有一个；重设即替换）
- **N 个 worker**（除 master 外，全是 worker）

面板上每个组织一行：

- `master` 下拉：从 Orca 的真实 bot 里选（`orca bot list` 的来源），旁边选 agent
- 没有 master 的组织会标红 `无 master`，这种组织开出来的话题拉不起 master
- `worker` 列表：每个 worker 一行，显示绑定角色，可「移除」
- 加 worker：选 bot + 选角色 → 「加入」

### 3. 建 bot：模板 + 可粘贴载荷

Orca 有一条硬限制：**`orca bot create` 只能从「某个 bot 的 chat」里运行**。
插件（哪怕是 trusted-worker）调它会被拒：`Run this from a bot's chat.`
所以面板不做"一键创建"，做的是**生成创建载荷**：

选模板（Master / 开发者 / 评审员 / 验证员 / 空白）→ 选 agent → 填名字 → 「生成创建载荷」，
得到两份可直接用的东西：

1. **字段版**：名字 / 职责 / 它盯什么 / 它做什么 / 它回报什么 / agent / 绑进组织该选哪个角色
   —— 粘到 Orca 的「创建 bot」对话框
2. **对话版**：一段话，发给任一已有 bot，让它替你说 `orca bot create --offer ...`

建好后回到面板，把它绑进组织（当 master 或 worker）。

> 模板里的 `purpose` 会成为该 bot 的 SOUL.md 首行，所以模板写的是"它是谁 + 干什么"的一句话；
> 纪律要点（如"你不能建 worktree"）会被拼进 purpose 的尾部。

内置角色（`roles/*.md`，放新文件面板自动识别）：

| role | 用途 |
|---|---|
| `master` | 拆线、申报、验收；不改代码 |
| `frontend-dev` | 前端实现，强调测试覆盖与可验证证据 |
| `backend-dev` | 接口/数据/迁移，强调错误可分辨与回滚 |
| `code-reviewer` | 只评不改，意见落到 file:line |
| `tester` | 产出证据而非结论，跳过/超时的用例不算通过 |

### 3. 新建话题
- **目标**：一句话
- **边界**：不要动什么（可空）
- **验收标准**：每行一条，**必须能被命令验证**

> 验收标准写不成就别开工。`归档入口在右键菜单里可见` 无法验证；
> `SessionRow.spec.tsx 覆盖该项、vitest 通过` 可以。

### 4. 派活
选话题 → 填线 ID（如 `line-ui`）→ 选 bot（只列 worker）→ 选项目 → 选 agent → 写任务 → 写本线验收标准 → 派活。

派活后：

- 新 worktree 建在 Orca 的 workspace 目录下
- `.orca-maestro/line.json` 存本线的 `lineToken`、角色、验收标准
- `.orca-maestro/mcp-server.js` 是 agent 用的 MCP server（随 worktree 落地，无需全局安装）
- agent 被拉起，第一句就是这个任务 + 回报纪律

### 5. 话题看板
每条线显示 worker、状态、打回次数、证据数，带「通过 / 打回」两个按钮。

---

## Worker 侧看到什么

agent 拿到 4 个 MCP 工具（服务名 `maestro`）：

| 工具 | 作用 |
|---|---|
| `maestro_context` | 读本线 lineId / 角色 / 验收标准 |
| `maestro_report` | 回报结果（**summary 必填**，evidence 用绝对路径，commands 写实际跑过的命令） |
| `maestro_ask` | 提问，然后把线挂起等 Master |
| `maestro_delegate` | 把子任务登记到同话题下，等 Master 决定派给谁 |

身份来自 cwd 向上的 `.orca-maestro/line.json`，所以 agent 不需要环境变量。
也可以用 `LEDGER_LINE_TOKEN` / `LEDGER_LINE_ID` 覆盖，方便手工测试。

**agent 不调 `maestro_report`，这条线就一直停在 `running`** —— 这是故意的：不回报等于没交付。

---

## 命令（命令面板）

| 命令 | 作用 |
|---|---|
| `Maestro: 启动 Ledger` | 后台起守护进程并等到就绪 |
| `Maestro: 停止 Ledger` | 优雅关闭 |
| `Maestro: Ledger 状态` | 打印端口/是否运行 |

业务操作都在面板里（命令没有输入框，不适合填多行验收标准）。

---

## 踩过的坑（都已修）

| 现象 | 原因 | 结果 |
|---|---|---|
| worker 一启动就崩 | `homedir` 从 `node:path` 导入（应从 `node:os`） | 已修 |
| agent 拿到的 MCP server 起不来 | Orca 对 `mcpServers.command/args` **不做变量展开**，`${pluginDir}` 和 `$HOME` 都会被原样写进 launch 文件 | 改成派活时把 server 拷进 worktree，manifest 用相对路径 `.orca-maestro/mcp-server.js`（agent 的 cwd 就是 worktree） |
| 面板 worker 列表报错/为空 | `GET /workers` 在文件不存在时返回 `null` 而不是 `[]` | 已修 |
| 面板数据不刷新 | 只在 ledger 状态翻转时刷新 | 改成 5s/8s 定时自愈 |

另外：`agent.launch` / `workspace.create` **不支持注入环境变量**，所以 lineToken 只能走
worktree 里的标记文件，这也是上面改用相对路径 MCP 的另一个原因。

---

## 已知限制

- **Claude Code 在本机跑不起来**：`claude` CLI 与 Node v26 不兼容（`Cannot read properties of
  undefined (reading 'prototype')`），与本插件无关。面板里 agent 默认选 `pi`。
- 插件系统仍是 Alpha，Host API 会随版本演进；manifest 里钉了 `engines.orca >= 1.4.291`。
- 面板不能往终端里打字，只有插件 worker 有 `terminal:send`；所以面板只做「派活 + 判决」，不介入对话。
- bot 的创建必须经 Orca 的确认卡片，面板只能"提议"。
- 台账是文件，理论上同 UID 的进程能绕过 API 直接改。per-dispatch token 只保证**跨线**不可写；
  真要封死得靠容器隔离。

---

## 文件

```
src/
  worker.js      # 插件主进程：面板 handler + 命令 + 事件 + 派活逻辑
  mcp-server.js  # 派活时拷进 worktree，给 agent 用的 4 个工具
  panel.html     # 侧边栏面板（html 面板，直连台账 HTTP）
```

---

## 开发

```bash
# 边改边看：会热重载并截图
orca plugin dev watch . --check --shot .orca/shots

# 直接调 handler 测试（不需要开面板）
orca plugin dev request local.maestro line.dispatch --data '{...}' --json

# 校验 + 看它要什么权限
orca plugin validate . --json
orca plugin inspect . --json
```
