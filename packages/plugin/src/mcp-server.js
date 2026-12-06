#!/usr/bin/env node
// maestro MCP server（stdio，无依赖）
// 身份来源：从 cwd 向上找 .orca-maestro/line.json（插件派活时写入）
// 环境变量 LEDGER_LINE_TOKEN / LEDGER_LINE_ID 可覆盖，便于手动测试

import { readFile, writeFile, access } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const LEDGER_DIR = join(homedir(), '.orca-ledger')
const MARKERS = [join('.orca-maestro', 'master.json'), join('.orca-maestro', 'line.json')]

let cached = null

async function findMarker(startDir) {
  let dir = startDir
  for (let i = 0; i < 12; i++) {
    for (const rel of MARKERS) {
      const p = join(dir, rel)
      try {
        await access(p)
        const data = JSON.parse(await readFile(p, 'utf-8'))
        return rel.includes('master') ? { ...data, kind: 'master' } : { ...data, kind: 'worker' }
      } catch {}
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

async function context() {
  if (cached) return cached
  if (process.env.LEDGER_LINE_TOKEN && process.env.LEDGER_LINE_ID) {
    cached = {
      kind: 'worker',
      lineId: process.env.LEDGER_LINE_ID,
      topicId: process.env.LEDGER_TOPIC_ID,
      lineToken: process.env.LEDGER_LINE_TOKEN,
      role: process.env.LEDGER_ROLE || 'worker',
      acceptance: JSON.parse(process.env.LEDGER_ACCEPTANCE || '[]'),
    }
    return cached
  }
  const marker = await findMarker(process.cwd())
  if (marker) {
    cached = marker
    return cached
  }
  // 普通 Orca 会话：没有身份标记，只能开题（投递到收件箱）
  cached = { kind: 'session', cwd: process.cwd() }
  return cached
}

async function ledgerPost(path, body, token) {
  const port = (await readFile(join(LEDGER_DIR, 'port'), 'utf-8')).trim()
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`ledger ${res.status}: ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : {}
}

const SESSION_TOOLS = [
  {
    name: 'maestro_orgs',
    description:
      '列出组织（Orca 里的项目）及其 master 和 worker。开题前先看，把「在哪个组织开、交给哪个 master」告诉用户确认。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'maestro_open_topic',
    description:
      '在一个组织里开题并交给该组织的 master。必须先在对话里与用户确认组织、以及目标/边界/验收标准。',
    inputSchema: {
      type: 'object',
      properties: {
        orgId: { type: 'string', minLength: 1 },
        goal: { type: 'string', minLength: 1 },
        boundaries: { type: 'string' },
        acceptance: { type: 'array', items: { type: 'string' } },
      },
      required: ['orgId', 'goal', 'acceptance'],
    },
  },
  {
    name: 'maestro_topic_status',
    description: '看已有话题及其线状态（只读）。',
    inputSchema: {
      type: 'object',
      properties: { topicId: { type: 'string' } },
    },
  },
]

const MASTER_TOOLS = [
  {
    name: 'maestro_bots',
    description: '列出可派活的 worker bot（名字、kind、绑定角色、职责）。拆线前先看这个。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'maestro_dispatch',
    description:
      '申报一条派活（只排队，插件会建 worktree 并拉起 worker）。验收标准必须逐条可验证。',
    inputSchema: {
      type: 'object',
      properties: {
        lineId: { type: 'string', minLength: 1 },
        botId: { type: 'string', minLength: 1 },
        botName: { type: 'string' },
        role: { type: 'string', minLength: 1 },
        spec: { type: 'string', minLength: 1 },
        acceptance: { type: 'array', items: { type: 'string' } },
        agent: { type: 'string' },
      },
      required: ['lineId', 'botId', 'role', 'spec', 'acceptance'],
    },
  },
  {
    name: 'maestro_queue',
    description: '看本话题的派活队列（pending/claimed/done/failed）。',
    inputSchema: { type: 'object', properties: {} },
  },
]


// ============================================================
// 只读：直接读台账文件（普通会话没有 token）
// ============================================================

async function readJSONFile(p) {
  try {
    return JSON.parse(await readFile(p, 'utf-8'))
  } catch {
    return null
  }
}

async function readOrgs() {
  return (await readJSONFile(join(LEDGER_DIR, 'orgs.json'))) || []
}

async function readBots() {
  return (await readJSONFile(join(LEDGER_DIR, 'bots.json'))) || []
}

async function readTopicIds() {
  const { readdir } = await import('node:fs/promises')
  try {
    const entries = await readdir(LEDGER_DIR, { withFileTypes: true })
    return entries.filter((e) => e.isDirectory() && e.name.startsWith('topic')).map((e) => e.name)
  } catch {
    return []
  }
}

async function readTopic(topicId) {
  const topic = await readJSONFile(join(LEDGER_DIR, topicId, 'topic.json'))
  if (!topic) return null
  const { readdir } = await import('node:fs/promises')
  let lines = []
  try {
    const files = await readdir(join(LEDGER_DIR, topicId, 'lines'))
    for (const f of files.filter((x) => x.endsWith('.json'))) {
      const l = await readJSONFile(join(LEDGER_DIR, topicId, 'lines', f))
      if (l) lines.push(l)
    }
  } catch {}
  return { topic, lines }
}

async function deliverOpenTopic(req) {
  const dir = join(homedir(), '.orca-maestro', 'inbox')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dir, { recursive: true })
  const name = `open-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.json`
  await writeFile(join(dir, name), JSON.stringify(req, null, 2))
  return { file: name, dir }
}

const TOOLS = [
  {
    name: 'maestro_context',
    description: '查看本线的 lineId、角色和验收标准。开工前先调用。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'maestro_report',
    description: '回报本线结果。summary 不能为空；evidence 用绝对路径；commands 写实际跑过的命令。不调用会被视为未完成。',
    inputSchema: {
      type: 'object',
      properties: {
        outcome: { type: 'string', enum: ['ok', 'failed'] },
        summary: { type: 'string', minLength: 1 },
        evidence: { type: 'array', items: { type: 'string' } },
        commands: { type: 'array', items: { type: 'string' } },
      },
      required: ['outcome', 'summary'],
    },
  },
  {
    name: 'maestro_ask',
    description: '向 Master 提一个问题，然后结束本轮等回复。',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', minLength: 1 },
        options: { type: 'array', items: { type: 'string' } },
        recommendation: { type: 'string' },
      },
      required: ['question'],
    },
  },
  {
    name: 'maestro_delegate',
    description: '把一条子任务挂到当前话题下，等 Master 决定派给谁。返回子线 id。',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string' },
        spec: { type: 'string', minLength: 1 },
        acceptance: { type: 'array', items: { type: 'string' } },
      },
      required: ['role', 'spec'],
    },
  },
]

async function callTool(name, args = {}) {
  const ctx = await context()

  switch (name) {
    case 'maestro_context':
      return {
        lineId: ctx.lineId,
        topicId: ctx.topicId,
        role: ctx.role,
        acceptance: ctx.acceptance,
      }

    case 'maestro_report': {
      if (!args.summary || !args.summary.trim()) throw new Error('summary 不能为空')
      await ledgerPost(
        `/topic/${ctx.topicId}/line/${ctx.lineId}/report`,
        {
          outcome: args.outcome,
          summary: args.summary,
          evidence: args.evidence || [],
          commands: args.commands || [],
        },
        ctx.lineToken
      )
      return { ok: true, lineId: ctx.lineId, message: '已回报给 Master' }
    }

    case 'maestro_ask': {
      await ledgerPost(
        `/topic/${ctx.topicId}/line/${ctx.lineId}/ask`,
        {
          question: args.question,
          options: args.options || [],
          recommendation: args.recommendation || '',
        },
        ctx.lineToken
      )
      return { ok: true, message: '问题已提交，结束本轮等待 Master 回复' }
    }

    case 'maestro_delegate': {
      const subLineId = `${ctx.lineId}-sub-${Date.now().toString(36)}`
      await ledgerPost(
        `/topic/${ctx.topicId}/line/${ctx.lineId}/delegate`,
        {
          subLineId,
          role: args.role,
          spec: args.spec,
          acceptance: args.acceptance || [],
        },
        ctx.lineToken
      )
      return { ok: true, subLineId, message: '已在话题下登记子线，等待 Master 派活' }
    }

    case 'maestro_orgs': {
      const [bots, orgs] = await Promise.all([readBots(), readOrgs()])
      const rows = orgs.map((o) => ({
        orgId: o.orgId,
        name: o.name || o.orgId,
        master: (() => {
          const m = bots.find((b) => b.botId === o.masterBotId)
          return m ? { botId: m.botId, botName: m.botName, role: m.role } : null
        })(),
        workers: bots
          .filter((b) => b.orgId === o.orgId && b.botId !== o.masterBotId)
          .map((b) => ({ botId: b.botId, botName: b.botName, role: b.role })),
      }))
      return {
        orgs: rows,
        note: rows.some((r) => r.master)
          ? '把「在哪个组织开、交给哪个 master」给用户确认，确认后再调 maestro_open_topic'
          : '没有任何组织绑定了 master。请让用户在 Maestro 面板为某个组织指定 master。',
      }
    }

    case 'maestro_open_topic': {
      if (ctx.kind !== 'session') throw new Error('只有普通会话能开题（master/worker 请用各自工具）')
      const { orgId, goal, boundaries, acceptance } = args
      const acc = (acceptance || []).map((a) => String(a).trim()).filter(Boolean)
      if (!acc.length) throw new Error('验收标准不能为空')
      const orgs = await readOrgs()
      const org = orgs.find((o) => o.orgId === orgId)
      if (!org) throw new Error(`组织未配置：${orgId}`)
      if (!org.masterBotId) throw new Error(`组织「${org.name || orgId}」还没有 master`)
      const out = await deliverOpenTopic({
        orgId,
        goal: String(goal).trim(),
        boundaries: String(boundaries || ''),
        acceptance: acc,
        requestedBy: ctx.cwd,
        createdAt: Date.now(),
      })
      return {
        ok: true,
        ...out,
        note: '已投递到收件箱，插件会在数秒内开题并启动 master。用 maestro_topic_status 看结果。',
      }
    }

    case 'maestro_topic_status': {
      const ids = args.topicId ? [args.topicId] : await readTopicIds()
      const out = []
      for (const id of ids) {
        const data = await readTopic(id)
        if (!data) continue
        out.push({
          topicId: id,
          goal: data.topic.goal,
          status: data.topic.status,
          lines: data.lines.map((l) => ({
            lineId: l.id,
            bot: l.botName || l.botId || '',
            role: l.role,
            status: l.status,
            rejectCount: l.rejectCount || 0,
            evidence: l.evidence?.length ?? 0,
          })),
        })
      }
      return { topics: out }
    }

    case 'maestro_bots': {
      if (ctx.kind !== 'master') throw new Error('只有 master 能查 bot 清单')
      const port = (await readFile(join(LEDGER_DIR, 'port'), 'utf-8')).trim()
      const res = await fetch(
        `http://127.0.0.1:${port}/bots?topic=${encodeURIComponent(ctx.topicId)}`,
        { headers: { Authorization: `Bearer ${ctx.masterToken}` }, signal: AbortSignal.timeout(8000) }
      )
      if (!res.ok) throw new Error(`读取 bot 清单失败：${res.status}`)
      const { bots } = await res.json()
      // 只能派给本组织的 worker
      return {
        orgId: ctx.orgId,
        bots: bots
          .filter((b) => b.orgId === ctx.orgId && b.kind === 'worker')
          .map((b) => ({ botId: b.botId, botName: b.botName, role: b.role, purpose: b.purpose })),
      }
    }

    case 'maestro_dispatch': {
      if (ctx.kind !== 'master') throw new Error('只有 master 能申报派活')
      const { lineId, botId, botName, role, spec, acceptance, agent } = args
      if (!Array.isArray(acceptance) || !acceptance.length) {
        throw new Error('验收标准不能为空，且每条必须可验证')
      }
      const result = await ledgerPost(
        `/topic/${ctx.topicId}/dispatch`,
        {
          lineId,
          botId,
          botName: botName || '',
          role,
          spec,
          acceptance,
          agent: agent || ctx.agent || 'pi',
          projectId: ctx.projectId,
        },
        ctx.masterToken
      )
      return { ...result, lineId, note: '已排队，插件 worker 会在数秒内建 worktree 并拉起 worker' }
    }

    case 'maestro_queue': {
      if (ctx.kind !== 'master') throw new Error('只有 master 能看队列')
      const port = (await readFile(join(LEDGER_DIR, 'port'), 'utf-8')).trim()
      const res = await fetch(`http://127.0.0.1:${port}/topic/${ctx.topicId}`, {
        headers: { Authorization: `Bearer ${ctx.masterToken}` },
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) throw new Error(`读取队列失败：${res.status}`)
      const data = await res.json()
      return {
        topicStatus: data.topic?.status,
        lines: data.lines.map((l) => ({
          lineId: l.id,
          bot: l.botName || l.botId || '',
          role: l.role,
          status: l.status,
          rejectCount: l.rejectCount,
          evidence: l.evidence?.length ?? 0,
        })),
      }
    }

    default:
      throw new Error(`未知工具：${name}`)
  }
}

// ---------------- stdio JSON-RPC ----------------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

async function handle(msg) {
  const { id, method, params } = msg

  // 通知（无 id）不需要回应
  if (id === undefined) return

  try {
    if (method === 'initialize') {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'maestro', version: '0.1.0' },
        },
      })
    }
    if (method === 'tools/list') {
      let tools = TOOLS
      try {
        const ctx = await context()
        tools = ctx.kind === 'master' ? MASTER_TOOLS : ctx.kind === 'session' ? SESSION_TOOLS : TOOLS
      } catch {}
      return send({ jsonrpc: '2.0', id, result: { tools } })
    }
    if (method === 'tools/call') {
      const { name, arguments: args } = params || {}
      const result = await callTool(name, args)
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
      })
    }
    if (method === 'ping') {
      return send({ jsonrpc: '2.0', id, result: {} })
    }
    return send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } })
  } catch (err) {
    return send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } })
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (!line) continue
    try {
      handle(JSON.parse(line)).catch(() => {})
    } catch {}
  }
})
