import { readFile, writeFile, mkdir, copyFile, rename } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { BOT_TEMPLATES, findTemplate, templateToArgs } from './bot-templates.js'

const LEDGER_DIR = join(homedir(), '.orca-ledger')

// ============================================================
// Ledger 客户端（插件 worker 有完整 Node 权限，HTTP 直连）
// ============================================================

async function ledger() {
  const port = (await readFile(join(LEDGER_DIR, 'port'), 'utf-8')).trim()
  const token = (await readFile(join(LEDGER_DIR, 'token'), 'utf-8')).trim()
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  }
  return {
    port,
    async call(path, options = {}) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        ...options,
        headers: { ...headers, ...(options.headers || {}) },
        signal: AbortSignal.timeout(10000),
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`ledger ${res.status}: ${text.slice(0, 300)}`)
      return text ? JSON.parse(text) : {}
    },
  }
}

// Orca CLI：插件 worker 有完整 Node 权限，用它拿真实 bot 列表 / 提议新 bot
const ORCA_BIN_CANDIDATES = [
  process.env.ORCA_CLI,
  '/Applications/Orca.app/Contents/Resources/bin/orca',
].filter(Boolean)

async function orcaCli(args, timeoutMs = 20000) {
  const { execFile } = await import('node:child_process')
  const bins = [...ORCA_BIN_CANDIDATES, 'orca']
  const errors = []
  for (const bin of bins) {
    try {
      // Orca CLI 有些子命令会内部再 spawn `orca`，所以把它所在目录塞进 PATH
      const dir = bin.includes('/') ? dirname(bin) : ''
      const env = dir
        ? { ...process.env, PATH: `${dir}:${process.env.PATH || ''}` }
        : process.env
      return await new Promise((resolve, reject) => {
        execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env }, (err, stdout) => {
          if (err) return reject(new Error(`${bin}: ${err.message}`))
          try {
            resolve(JSON.parse(stdout))
          } catch {
            resolve({ raw: stdout })
          }
        })
      })
    } catch (err) {
      errors.push(err.message)
    }
  }
  throw new Error(`orca CLI 不可用。尝试过：\n${errors.join('\n')}`)
}

/** Orca 里真实的 bot 列表（形状做防御式映射，不同版本字段可能不同） */
async function listOrcaBots() {
  try {
    const res = await orcaCli(['bot', 'list', '--json'])
    const bots = res?.result?.bots ?? res?.bots ?? []
    return bots.map((b) => ({
      botId: b.id ?? b.botId ?? b.name,
      botName: b.name ?? b.displayName ?? b.id,
      purpose: b.purpose ?? b.specialty ?? b.description ?? '',
      agent: b.agent ?? '',
      exists: true,
    }))
  } catch (err) {
    return []
  }
}

/** 读 roles/*.md 的可用角色 */
async function listRoles() {
  const { readdir } = await import('node:fs/promises')
  try {
    const dir = fileURLToPath(new URL('../roles/', import.meta.url))
    const files = await readdir(dir)
    return files.filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''))
  } catch {
    return []
  }
}

async function ledgerStatus() {
  try {
    const port = (await readFile(join(LEDGER_DIR, 'port'), 'utf-8')).trim()
    const token = (await readFile(join(LEDGER_DIR, 'token'), 'utf-8')).trim()
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    })
    return { running: res.ok, port }
  } catch {
    return { running: false }
  }
}

async function startLedgerProcess() {
  const status = await ledgerStatus()
  if (status.running) return { ...status, alreadyRunning: true }

  // 优先用全局 CLI（插件装在 ~/Library/... 下，源码目录不在快照里）
  const candidates = [
    { bin: process.env.ORCA_LEDGER_BIN || 'orca-ledger', args: ['start'] },
    {
      // 开发时：插件目录旁边就是 ledger 包
      bin: process.execPath,
      args: [fileURLToPath(new URL('../../ledger/src/server.js', import.meta.url))],
    },
  ]

  const tried = []
  for (const { bin, args } of candidates) {
    try {
      const child = spawn(bin, args, {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env },
      })
      child.on('error', () => {})
      child.unref()
    } catch (err) {
      tried.push(`${bin}: ${err.message}`)
      continue
    }

    // CLI 只是转手拉起守护进程，等端口文件 + /health 就绪
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 300))
      const check = await ledgerStatus()
      if (check.running) return check
    }
    tried.push(`${bin}: 12 秒内未就绪`)
  }

  throw new Error(
    `起不来。先装一次：npm i -g <repo>/packages/ledger（或用 npm link），确认 shell 里 \`orca-ledger status\` 可用。\n尝试过：\n${tried.join('\n')}`
  )
}

// ============================================================
// 派活：workspace.create + 写标记文件（agent.launch 不能注入 env）
// ============================================================

async function dispatchLine(orca, { projectId, topicId, lineId, botId, botName, role, spec, acceptance, agent }) {
  const l = await ledger()

  // 1. 台账建线 → 拿 per-dispatch token
  const created = await l.call(`/topic/${topicId}/line`, {
    method: 'POST',
    body: JSON.stringify({
      id: lineId,
      topicId,
      botId,
      botName,
      role,
      spec,
      acceptance,
      status: 'draft',
    }),
  })

  // 2. 读角色人格（roles/<role>.md），随 prompt 一起注入
  let soul = ''
  if (role) {
    try {
      soul = await readFile(fileURLToPath(new URL(`../roles/${role}.md`, import.meta.url)), 'utf-8')
    } catch {
      soul = ''
    }
  }

  // 3. 建 worktree 并拉起 agent（prompt 里告知 lineId）
  const prompt = [
    soul ? `## 你的身份\n\n你以 **${botName || botId}**（角色：${role}）的身份工作。\n\n${soul}` : '',
    `## 任务（line: ${lineId}）`,
    spec,
    '',
    '## 验收标准（逐条必须可验证）',
    ...acceptance.map((a, i) => `${i + 1}. ${a}`),
    '',
    '## 回报纪律',
    `完成或卡住后，必须调用 MCP 工具 \`maestro_report\`（lineId="${lineId}"）。`,
    '不回报即视为未完成，这条线会一直停在 running。',
    'summary 不能为空，evidence 用绝对路径，commands 写你实际跑过的命令。',
  ].filter(Boolean).join('\n')

  const ws = await orca.host.call('workspace.create', {
    projectId,
    name: `${topicId}/${lineId}`,
    agent,
    prompt,
  })

  // 4. 找到 worktree 路径，写入标记文件供 MCP server 认领身份
  const list = await orca.host.call('workspace.list', {})
  const row = list.workspaces.find((w) => w.id === ws.workspaceId)

  if (row?.path) {
    const markerDir = join(row.path, '.orca-maestro')
    await mkdir(markerDir, { recursive: true })
    // MCP server 随 worktree 落地：manifest 里用相对路径 .orca-maestro/mcp-server.js
    // （Orca 对 mcpServers 参数不做变量展开，所以不能引用插件目录）
    const src = fileURLToPath(new URL('./mcp-server.js', import.meta.url))
    await copyFile(src, join(markerDir, 'mcp-server.js'))
    await writeFile(
      join(markerDir, 'line.json'),
      JSON.stringify({ topicId, lineId, lineToken: created.token, role, acceptance }, null, 2),
      { mode: 0o600 }
    )
    await writeFile(join(markerDir, '.gitignore'), '*\n').catch(() => {})
  }

  // 5. 台账补 dispatch 信息
  await l.call(`/topic/${topicId}/line/${lineId}/dispatch`, {
    method: 'POST',
    body: JSON.stringify({
      workspaceId: ws.workspaceId,
      terminalId: ws.terminalId ?? null,
      path: row?.path ?? null,
    }),
  }).catch(() => {}) // 老版本 ledger 无此端点时忽略

  return { workspaceId: ws.workspaceId, terminalId: ws.terminalId, lineId, path: row?.path }
}

// ============================================================
// 派活队列轮询：master 只能申报，插件 worker 才是动手的人
// （agent 拿不到 workspace.create，所以必须由这里代劳）
// ============================================================

const POLL_MS = 3000
let pollTimer = null
let polling = false

async function pollDispatchQueue(orca) {
  if (polling) return
  polling = true
  try {
    const l = await ledger()
    const { pending } = await l.call('/dispatch/pending')
    for (const { topicId, request } of pending) {
      const base = `/dispatch/${topicId}/${request.id}`
      // 先领，避免并发重复执行
      try {
        await l.call(`${base}/claim`, { method: 'POST', body: '{}' })
      } catch {
        continue
      }

      try {
        const res = await dispatchLine(orca, {
          projectId: request.projectId,
          topicId,
          lineId: request.lineId,
          botId: request.botId,
          botName: request.botName,
          role: request.role,
          spec: request.spec,
          acceptance: request.acceptance,
          agent: request.agent,
        })
        await l.call(`${base}/done`, {
          method: 'POST',
          body: JSON.stringify({ workspaceId: res.workspaceId, path: res.path }),
        })
        orca.log(`dispatched ${request.lineId} (master 申报) → ${res.path}`)
        await orca.host.call('notifications.show', {
          title: 'Maestro',
          body: `master 申报的 ${request.lineId} 已派活 → ${request.botName || request.botId}`,
        })
      } catch (err) {
        await l.call(`${base}/fail`, {
          method: 'POST',
          body: JSON.stringify({ error: err.message }),
        }).catch(() => {})
        orca.log(`dispatch failed ${request.lineId}: ${err.message}`)
      }
    }
  } catch (err) {
    // ledger 没起来时静默，别刷日志
  } finally {
    polling = false
  }
}

// ============================================================
// 收件箱：普通会话里聊出话题后，用文件投递（普通会话没有 token）
// 目录：~/.orca-maestro/inbox → 插件校验并执行 → done/ 或 failed/
// ============================================================

const INBOX_ROOT = join(homedir(), '.orca-maestro')
const INBOX_DIR = join(INBOX_ROOT, 'inbox')
const INBOX_RESULT = join(INBOX_ROOT, 'last-result.json')
const DONE_DIR = join(INBOX_DIR, 'done')
const FAILED_DIR = join(INBOX_DIR, 'failed')

async function firstGitProject(orca) {
  const res = await orca.host.call('project.list', {})
  return res.projects.find((p) => p.kind === 'git' && !p.hidden) || null
}

/** 开题 + 起 master：话题属于组织，master 由组织决定（一个组织只能有一个） */
async function openTopic(orca, req) {
  const goal = String(req.goal || '').trim()
  const acceptance = (req.acceptance || []).map((a) => String(a).trim()).filter(Boolean)
  if (!goal) throw new Error('goal 不能为空')
  if (!acceptance.length) throw new Error('验收标准不能为空')
  if (!req.orgId) throw new Error('必须指定组织（orgId）')

  const l = await ledger()
  const { orgs } = await l.call('/orgs')
  const org = orgs.find((o) => o.orgId === req.orgId)
  if (!org) throw new Error(`组织未配置：${req.orgId}（先在面板把它绑上 master）`)
  if (!org.masterBotId) throw new Error(`组织「${org.name || org.orgId}」还没有 master`)

  const master = org.master
  if (!master) throw new Error('组织的 master bot 不在绑定表里，请重新绑定')

  const projectId = master.projectId || org.orgId
  const agent = master.agent || org.agent || 'pi'

  const topicId = `topic-${Date.now().toString(36)}`
  await l.call('/topic', {
    method: 'POST',
    body: JSON.stringify({
      id: topicId,
      orgId: org.orgId,
      goal,
      boundaries: String(req.boundaries || ''),
      acceptance,
      status: 'running',
      createdAt: Date.now(),
    }),
  })

  const { masterToken } = await l.call(`/topic/${topicId}/master-token`, { method: 'POST', body: '{}' })

  let soul = ''
  try {
    soul = await readFile(fileURLToPath(new URL('../roles/master.md', import.meta.url)), 'utf-8')
  } catch {}

  const prompt = [
    soul,
    `## 话题\n\n- topicId: \`${topicId}\`\n- 组织：${org.name || org.orgId}\n- 目标：${goal}`,
    req.boundaries ? `- 边界：${req.boundaries}` : '',
    `- 验收标准：\n${acceptance.map((a, i) => `  ${i + 1}. ${a}`).join('\n')}`,
    '',
    '## 你要做的事',
    '先 `maestro_bots` 看本组织有哪些 worker，然后拆线、逐条 `maestro_dispatch` 申报。',
    '申报只是排队，插件会建 worktree 并拉起 worker。拆完就结束本轮。',
  ].filter(Boolean).join('\n')

  const ws = await orca.host.call('workspace.create', {
    projectId,
    name: `${topicId}/master`,
    agent,
    prompt,
  })

  const list = await orca.host.call('workspace.list', {})
  const row = list.workspaces.find((w) => w.id === ws.workspaceId)
  if (row?.path) {
    const dir = join(row.path, '.orca-maestro')
    await mkdir(dir, { recursive: true })
    await copyFile(fileURLToPath(new URL('./mcp-server.js', import.meta.url)), join(dir, 'mcp-server.js'))
    await writeFile(
      join(dir, 'master.json'),
      JSON.stringify({ topicId, masterToken, agent, projectId, orgId: org.orgId }, null, 2),
      { mode: 0o600 }
    )
    await writeFile(join(dir, '.gitignore'), '*\n').catch(() => {})
  }

  return { topicId, orgId: org.orgId, workspaceId: ws.workspaceId, path: row?.path, master: master.botName || master.botId }
}

async function processInbox(orca) {
  const { readdir } = await import('node:fs/promises')
  let files = []
  try {
    files = await readdir(INBOX_DIR)
  } catch {
    return
  }
  // 只处理 open-*.json；结果文件在收件箱外层，避免被当请求
  for (const f of files.filter((x) => /^open-.*\.json$/.test(x))) {
    const src = join(INBOX_DIR, f)
    let req
    try {
      req = JSON.parse(await readFile(src, 'utf-8'))
    } catch (err) {
      await mkdir(FAILED_DIR, { recursive: true }).catch(() => {})
      await rename(src, join(FAILED_DIR, f)).catch(() => {})
      continue
    }

    try {
      const result = await openTopic(orca, req)
      await mkdir(DONE_DIR, { recursive: true }).catch(() => {})
      await writeFile(
        INBOX_RESULT,
        JSON.stringify({ at: Date.now(), file: f, ok: true, ...result }, null, 2)
      )
      await rename(src, join(DONE_DIR, f)).catch(() => {})
      orca.log(`open-topic ${result.topicId} → master ${result.master} @ ${result.path}`)
      await orca.host.call('notifications.show', {
        title: 'Maestro',
        body: `话题已开：${result.topicId}，master 已启动`,
      })
    } catch (err) {
      await mkdir(FAILED_DIR, { recursive: true }).catch(() => {})
      await writeFile(
        INBOX_RESULT,
        JSON.stringify({ at: Date.now(), file: f, ok: false, error: err.message }, null, 2)
      )
      await rename(src, join(FAILED_DIR, f)).catch(() => {})
      orca.log(`open-topic failed: ${err.message}`)
    }
  }
}

// ============================================================
// activate
// ============================================================

export function deactivate() {
  if (pollTimer) clearInterval(pollTimer)
}

export default async function activate(orca) {
  orca.log('maestro worker activated')

  // 插件 worker 常驻（有 statusBar item），用它当派活队列的执行者
  pollTimer = setInterval(() => {
    pollDispatchQueue(orca).catch(() => {})
    processInbox(orca).catch(() => {})
  }, POLL_MS)
  pollDispatchQueue(orca).catch(() => {})
  processInbox(orca).catch(() => {})

  // ---------- 面板请求入口 ----------

  // Ledger 状态
  orca.panels.handle('ledger.status', async () => ledgerStatus())

  // Ledger 启动
  orca.panels.handle('ledger.start', async () => startLedgerProcess())

  // Ledger 停止
  orca.panels.handle('ledger.stop', async () => {
    const status = await ledgerStatus()
    if (!status.running) return { ok: true, alreadyStopped: true }
    const token = (await readFile(join(LEDGER_DIR, 'token'), 'utf-8')).trim()
    await fetch(`http://127.0.0.1:${status.port}/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    }).catch(() => {})
    return { ok: true }
  })

  // 项目列表（派活要用 projectId）
  orca.panels.handle('projects.list', async () => {
    const res = await orca.host.call('project.list', {})
    return { projects: res.projects.filter((p) => p.kind === 'git' && !p.hidden) }
  })

  // 组织 + bot：真实 bot（orca bot list）与台账绑定合并，kind 由组织推导
  orca.panels.handle('orgs.list', async () => {
    const l = await ledger()
    const [{ bots: bindings, orgs }, realBots, roles, projects] = await Promise.all([
      l.call('/bots'),
      listOrcaBots(),
      listRoles(),
      orca.host.call('project.list', {}),
    ])

    const realById = new Map(realBots.map((b) => [b.botId, b]))
    const allBots = realBots.map((b) => {
      const bind = bindings.find((x) => x.botId === b.botId)
      return {
        ...b,
        orgId: bind?.orgId ?? '',
        role: bind?.role ?? '',
        purpose: bind?.purpose || b.purpose,
        bound: !!bind,
        exists: true,
      }
    })
    for (const bind of bindings) {
      if (!realById.has(bind.botId)) {
        allBots.push({
          botId: bind.botId,
          botName: bind.botName || bind.botId,
          purpose: bind.purpose || '',
          orgId: bind.orgId || '',
          role: bind.role || '',
          bound: true,
          exists: false,
        })
      }
    }

    const gitProjects = projects.projects.filter((p) => p.kind === 'git' && !p.hidden)
    const orgRows = gitProjects.map((p) => {
      const o = orgs.find((x) => x.orgId === p.id)
      const members = allBots.filter((b) => b.orgId === p.id)
      return {
        orgId: p.id,
        name: o?.name || p.name,
        projectName: p.name,
        masterBotId: o?.masterBotId || '',
        agent: o?.agent || 'pi',
        master: members.find((b) => b.botId === o?.masterBotId) || null,
        workers: members.filter((b) => b.botId !== o?.masterBotId),
      }
    })

    return { orgs: orgRows, bots: allBots, roles }
  })

  // 设组织的 master（一个组织一个，重设即替换）
  orca.panels.handle('orgs.setMaster', async ({ orgId, name, masterBotId, agent }) => {
    const l = await ledger()
    const res = await l.call('/org', {
      method: 'POST',
      body: JSON.stringify({ orgId, name: name || '', masterBotId, agent: agent || 'pi' }),
    })
    if (masterBotId) {
      const { bots } = await l.call('/bots')
      const bot = bots.find((b) => b.botId === masterBotId)
      await l.call('/bot', {
        method: 'POST',
        body: JSON.stringify({
          botId: masterBotId,
          botName: bot?.botName || '',
          orgId,
          role: bot?.role || 'master',
          purpose: bot?.purpose || '',
          agent: agent || 'pi',
        }),
      })
    }
    return res
  })

  // 把 bot 加进组织并规定角色（除 master 外都是 worker）
  orca.panels.handle('orgs.addWorker', async ({ orgId, botId, role }) => {
    const l = await ledger()
    const { bots, orgs } = await l.call('/bots')
    const bot = bots.find((b) => b.botId === botId)
    const org = orgs.find((o) => o.orgId === orgId)
    if (org?.masterBotId === botId) throw new Error('它已经是这个组织的 master 了')
    await l.call('/bot', {
      method: 'POST',
      body: JSON.stringify({
        botId,
        botName: bot?.botName || '',
        orgId,
        role,
        purpose: bot?.purpose || '',
        agent: org?.agent || 'pi',
      }),
    })
    return { ok: true }
  })

  orca.panels.handle('orgs.removeWorker', async ({ botId }) => {
    const l = await ledger()
    const { bots } = await l.call('/bots')
    const bot = bots.find((b) => b.botId === botId)
    await l.call('/bot', {
      method: 'POST',
      body: JSON.stringify({
        botId,
        botName: bot?.botName || '',
        orgId: '',
        role: bot?.role || '',
        purpose: bot?.purpose || '',
      }),
    })
    return { ok: true }
  })

  // 话题
  // 打开某个 bot 的 Home 聊天——bot 只能在自己的聊天里发起创建 bot
  orca.panels.handle('bots.openChat', async ({ botName }) => {
    if (!botName) throw Object.assign(new Error('先选一个 bot'), { code: 'invalid_params' })
    const list = await orcaCli(['bot', 'chats', '--bot', botName, '--json'])
    const chats = list?.result?.chats ?? list?.chats ?? []
    const home = chats.find((c) => c.home) || chats[0]
    if (!home) throw Object.assign(new Error(`${botName} 还没有聊天`), { code: 'action_failed' })
    const opened = await orcaCli(['bot', 'chats', 'open', home.id, '--bot', botName, '--focus', '--json'])
    return { bot: botName, chatId: home.id, title: home.title, ...(opened?.result ?? {}) }
  })

  // bot 模板清单（面板预填用）
  orca.panels.handle('bots.templates', async () => ({
    templates: BOT_TEMPLATES.map(({ soulHints, ...rest }) => rest),
  }))

  // 提议新 bot（Orca 只能提议，由你在 Orca 里点“创建”）
  orca.panels.handle('bots.propose', async ({ name, purpose, agent, templateId }) => {
    const n = String(name || '').trim()
    if (!n) throw Object.assign(new Error('bot 名不能为空'), { code: 'invalid_params' })

    const template = findTemplate(templateId || 'blank')
    if (!template) throw Object.assign(new Error(`未知模板：${templateId}`), { code: 'invalid_params' })

    const usePurpose = String(purpose || template.purpose || '').trim()
    if (!usePurpose) throw Object.assign(new Error('职责不能为空'), { code: 'invalid_params' })

    const args = templateToArgs(template, { name: n, purpose: usePurpose, agent })
    const extra = template.soulHints?.length
      ? `\n\n纪律：\n${template.soulHints.map((h, i) => `${i + 1}. ${h}`).join('\n')}`
      : ''
    const fields = {
      name: n,
      purpose: usePurpose,
      watches: template.watches,
      does: template.does,
      reports: template.reports,
      agent: agent || template.agent,
      role: template.role,
    }

    // Orca 只允许「从 bot 的 chat 里」创建 bot，插件造不出来：
    // 先试一次，失败就把可粘贴的载荷还给面板
    try {
      const res = await orcaCli([...args, '--json'])
      return { mode: 'offered', ...(res?.result ?? res), fields }
    } catch (err) {
      const manual = /bot's chat|spawn orca ENOENT/i.test(err.message)
      if (!manual) throw err
      return {
        mode: 'manual',
        fields,
        cliArgs: [...args, '--json'].map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' '),
        botChatMessage:
          `用 orca bot create 帮我建一个 bot，名字用「${n}」。` +
          `\n\n职责（SOUL.md 首行）：${usePurpose}${extra}` +
          (template.watches ? `\n\n它盯什么：${template.watches}` : '') +
          (template.does ? `\n\n它做什么：${template.does}` : '') +
          (template.reports ? `\n\n它回报什么：${template.reports}` : '') +
          `\n\nagent 用 ${fields.agent}。建好后告诉我，我会把它绑进组织。`,
        note: 'Orca 只允许从 bot 的 chat 里创建 bot。把下面两段之一交给 Orca：粘贴字段到创建对话框，或发给任一已有 bot 让它建。',
      }
    }
  })

  orca.panels.handle('topics.list', async () => {
    const l = await ledger()
    const { topicIds } = await l.call('/topics')
    const rows = []
    for (const id of topicIds) {
      try {
        rows.push(await l.call(`/topic/${id}`))
      } catch {}
    }
    return { topics: rows }
  })

  orca.panels.handle('topics.create', async ({ orgId, goal, boundaries, acceptance }) => {
    const l = await ledger()
    const topicId = `topic-${Date.now()}`
    await l.call('/topic', {
      method: 'POST',
      body: JSON.stringify({
        id: topicId,
        orgId: orgId || '',
        goal,
        boundaries: boundaries || '',
        acceptance: acceptance.filter(Boolean),
        status: 'running',
        createdAt: Date.now(),
      }),
    })
    return { topicId }
  })

  // 启动 master：按组织解析 master bot，建 worktree 并注入三要素
  orca.panels.handle('master.launch', async ({ orgId, topicId, agent }) => {
    const l = await ledger()
    const [{ topic }, { orgs }] = await Promise.all([l.call(`/topic/${topicId}`), l.call('/orgs')])
    const org = orgs.find((o) => o.orgId === (orgId || topic.orgId))
    if (!org) throw Object.assign(new Error(`组织未配置：${orgId || topic.orgId}`), { code: 'invalid_params' })
    if (!org.masterBotId || !org.master) {
      throw Object.assign(new Error(`组织「${org.name || org.orgId}」还没有 master`), { code: 'invalid_params' })
    }
    const master = org.master
    const projectId = master.projectId || org.orgId
    const useAgent = master.agent || agent || org.agent || 'pi'

    const { masterToken } = await l.call(`/topic/${topicId}/master-token`, { method: 'POST', body: '{}' })

    let soul = ''
    try {
      soul = await readFile(fileURLToPath(new URL('../roles/master.md', import.meta.url)), 'utf-8')
    } catch {}

    const prompt = [
      soul,
      `## 话题\n\n- topicId: \`${topicId}\`\n- 组织：${org.name || org.orgId}\n- 目标：${topic.goal}`,
      topic.boundaries ? `- 边界：${topic.boundaries}` : '',
      `- 验收标准：\n${topic.acceptance.map((a, i) => `  ${i + 1}. ${a}`).join('\n')}`,
      '',
      '## 你要做的事',
      '先 `maestro_bots` 看本组织有哪些 worker，然后拆线、逐条 `maestro_dispatch` 申报。',
    ].filter(Boolean).join('\n')

    const ws = await orca.host.call('workspace.create', {
      projectId,
      name: `${topicId}/master`,
      agent: useAgent,
      prompt,
    })

    const list = await orca.host.call('workspace.list', {})
    const row = list.workspaces.find((w) => w.id === ws.workspaceId)
    if (row?.path) {
      const dir = join(row.path, '.orca-maestro')
      await mkdir(dir, { recursive: true })
      await copyFile(fileURLToPath(new URL('./mcp-server.js', import.meta.url)), join(dir, 'mcp-server.js'))
      await writeFile(
        join(dir, 'master.json'),
        JSON.stringify({ topicId, masterToken, agent: useAgent, projectId, orgId: org.orgId }, null, 2),
        { mode: 0o600 }
      )
      await writeFile(join(dir, '.gitignore'), '*\n').catch(() => {})
    }

    return { ok: true, workspaceId: ws.workspaceId, path: row?.path, master: master.botName || master.botId }
  })

  // 队列状态（面板展示用）
  orca.panels.handle('queue.list', async () => {
    const l = await ledger()
    const { pending } = await l.call('/dispatch/pending')
    return { pending }
  })

  // 派活
  orca.panels.handle('line.dispatch', async (input) => {
    try {
      const result = await dispatchLine(orca, input)
      await orca.host.call('notifications.show', {
        title: 'Maestro',
        body: `已派活 ${input.lineId} → ${input.botName || input.botId}`,
      })
      return { ok: true, ...result }
    } catch (err) {
      orca.log(`dispatch failed: ${err.message}`)
      throw Object.assign(new Error(err.message), { code: 'action_failed' })
    }
  })

  // 判决
  orca.panels.handle('line.verdict', async ({ topicId, lineId, verdict, reason, watcherVerdict }) => {
    const l = await ledger()
    if (verdict === 'reject') {
      const res = await l.call(`/topic/${topicId}/line/${lineId}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      })
      if (res.needsOwnerAttention) {
        await orca.host.call('notifications.show', {
          title: 'Maestro',
          body: `${lineId} 已打回 ${res.rejectCount} 次，需要你决定`,
        })
      }
      return { ok: true, ...res }
    }
    const res = await l.call(`/topic/${topicId}/line/${lineId}/accept`, {
      method: 'POST',
      body: JSON.stringify({
        reason,
        watcherVerdict: watcherVerdict || 'pass',
      }),
    })
    return { ok: true, ...res }
  })

  // ---------- 事件：needs-owner 提示 ----------

  orca.events.on('agent.status.changed', async (e) => {
    if (e.state !== 'done' && e.state !== 'blocked' && e.state !== 'waiting') return
    try {
      const l = await ledger()
      const { topicIds } = await l.call('/topics')
      let count = 0
      for (const id of topicIds) {
        const { lines } = await l.call(`/topic/${id}`)
        count += lines.filter((x) => x.rejectCount >= 2 || x.overrideCount >= 2).length
      }
      if (count > 0) {
        await orca.host.call('statusBar.update', {
          id: 'needs-you',
          text: `Maestro ${count}`,
          tone: 'warning',
        })
      }
    } catch (err) {
      orca.log(`status check failed: ${err.message}`)
    }
  })

  // ---------- 命令（无输入框，仅做启停/状态） ----------

  orca.commands.register('maestro.startLedger', async () => {
    const res = await startLedgerProcess()
    return res.alreadyRunning ? `Ledger 已在运行（端口 ${res.port}）` : `Ledger 已启动（端口 ${res.port}）`
  })

  orca.commands.register('maestro.stopLedger', async () => {
    const status = await ledgerStatus()
    if (!status.running) return 'Ledger 未运行'
    const token = (await readFile(join(LEDGER_DIR, 'token'), 'utf-8')).trim()
    await fetch(`http://127.0.0.1:${status.port}/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {})
    return 'Ledger 已停止'
  })

  orca.commands.register('maestro.ledgerStatus', async () => {
    const s = await ledgerStatus()
    return s.running ? `Ledger 运行中（端口 ${s.port}）` : 'Ledger 未运行'
  })
}
