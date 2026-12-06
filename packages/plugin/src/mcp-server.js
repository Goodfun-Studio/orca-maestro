#!/usr/bin/env node
// maestro MCP server（stdio，无依赖）
// 身份来源：从 cwd 向上找 .orca-maestro/line.json（插件派活时写入）
// 环境变量 LEDGER_LINE_TOKEN / LEDGER_LINE_ID 可覆盖，便于手动测试

import { readFile, access } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'

const LEDGER_DIR = join(homedir(), '.orca-ledger')
const MARKER = join('.orca-maestro', 'line.json')

let cached = null

async function findMarker(startDir) {
  let dir = startDir
  for (let i = 0; i < 12; i++) {
    const p = join(dir, MARKER)
    try {
      await access(p)
      return JSON.parse(await readFile(p, 'utf-8'))
    } catch {}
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
      lineId: process.env.LEDGER_LINE_ID,
      topicId: process.env.LEDGER_TOPIC_ID,
      lineToken: process.env.LEDGER_LINE_TOKEN,
      role: process.env.LEDGER_ROLE || 'worker',
      acceptance: JSON.parse(process.env.LEDGER_ACCEPTANCE || '[]'),
    }
    return cached
  }
  const marker = await findMarker(process.cwd())
  if (!marker) throw new Error('找不到 .orca-maestro/line.json：这不是一个 maestro 派活的 workspace')
  cached = marker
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
      return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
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
