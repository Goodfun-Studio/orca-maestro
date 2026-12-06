#!/usr/bin/env node
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import Fastify from 'fastify'
import { z } from 'zod'

const LEDGER_DIR = join(homedir(), '.orca-ledger')
const TOKEN_FILE = join(LEDGER_DIR, 'token')
const PORT_FILE = join(LEDGER_DIR, 'port')

// === 数据模型 ===

const TopicSchema = z.object({
  id: z.string(),
  goal: z.string().min(1),
  boundaries: z.string(),
  acceptance: z.array(z.string().min(1)).min(1), // 空数组被拒
  channel: z.array(z.string()).optional(),
  status: z.enum(['running', 'done']),
  createdAt: z.number(),
})

const LineSchema = z.object({
  id: z.string(),
  topicId: z.string(),
  workerId: z.string().optional(),  // 旧字段，保留兼容
  botId: z.string().optional(),     // 执行这条线的 bot
  botName: z.string().optional(),
  parentLineId: z.string().optional(),
  role: z.string(),
  spec: z.string().min(1),
  acceptance: z.array(z.string().min(1)).min(1),
  dispatchId: z.string().optional(),
  workspaceId: z.string().optional(),
  terminalId: z.string().optional(),
  path: z.string().nullable().optional(),
  agent: z.string().optional(),
  status: z.enum(['draft', 'dispatched', 'running', 'reported', 'verifying', 'accepted', 'rejected', 'needs-owner']),
  rejectCount: z.number().default(0),
  overrideCount: z.number().default(0),
  evidence: z.array(z.string()).default([]),
  verdict: z.enum(['pass', 'fail']).optional(),
})

const LedgerEntrySchema = z.object({
  timestamp: z.number(),
  action: z.string().min(1),
  target: z.string(), // lineId 或其他对象
  reason: z.string().min(1), // 必填
  artifacts: z.array(z.string()).optional(),
  decision: z.object({
    type: z.enum(['master-confirmed', 'owner-needed']),
    status: z.enum(['open', 'resolved']),
    question: z.string(),
    recommendation: z.string(),
  }).optional(),
})

// === 文件层 ===

class Store {
  constructor(ledgerDir = LEDGER_DIR) {
    this.ledgerDir = ledgerDir
  }

  topicDir(topicId) {
    return join(this.ledgerDir, topicId)
  }

  async ensureDir(path) {
    await mkdir(path, { recursive: true })
  }

  async readJSON(path) {
    try {
      const content = await readFile(path, 'utf-8')
      return JSON.parse(content)
    } catch (err) {
      if (err.code === 'ENOENT') return null
      throw err
    }
  }

  async writeJSON(path, data) {
    await writeFile(path, JSON.stringify(data, null, 2))
  }

  async appendNDJSON(path, entry) {
    await writeFile(path, JSON.stringify(entry) + '\n', { flag: 'a' })
  }

  // Topic

  async getTopic(topicId) {
    const path = join(this.topicDir(topicId), 'topic.json')
    return await this.readJSON(path)
  }

  async saveTopic(topic) {
    const dir = this.topicDir(topic.id)
    await this.ensureDir(dir)
    await this.ensureDir(join(dir, 'lines'))
    await this.ensureDir(join(dir, 'evidence'))
    await this.writeJSON(join(dir, 'topic.json'), topic)
  }

  // Line

  async getLine(topicId, lineId) {
    const path = join(this.topicDir(topicId), 'lines', `${lineId}.json`)
    return await this.readJSON(path)
  }

  async saveLine(topicId, line) {
    const path = join(this.topicDir(topicId), 'lines', `${line.id}.json`)
    await this.writeJSON(path, line)
  }

  async saveLineToken(topicId, lineId, token) {
    const path = join(this.topicDir(topicId), 'lines', `${lineId}.token`)
    await writeFile(path, token, { mode: 0o600 })
  }

  async getLineToken(topicId, lineId) {
    const path = join(this.topicDir(topicId), 'lines', `${lineId}.token`)
    try {
      return await readFile(path, 'utf-8')
    } catch (err) {
      if (err.code === 'ENOENT') return null
      throw err
    }
  }

  async listLines(topicId) {
    const { readdir } = await import('node:fs/promises')
    const linesDir = join(this.topicDir(topicId), 'lines')
    try {
      const files = await readdir(linesDir)
      const lines = []
      for (const file of files) {
        if (file.endsWith('.json')) {
          const line = await this.readJSON(join(linesDir, file))
          if (line) lines.push(line)
        }
      }
      return lines
    } catch (err) {
      if (err.code === 'ENOENT') return []
      throw err
    }
  }

  // Ledger

  async appendBotLedger(line) {
    await this.appendNDJSON(join(this.ledgerDir, 'bots.ndjson'), {
      timestamp: Date.now(),
      line,
    })
  }

  async appendLedger(topicId, entry) {
    const validated = LedgerEntrySchema.parse(entry)
    const path = join(this.topicDir(topicId), 'ledger.ndjson')
    await this.appendNDJSON(path, validated)
  }

  // Bot 管理（bot 是身份，角色只是挂在 bot 上的属性）
  async getBots() {
    const botsPath = join(this.ledgerDir, 'bots.json')
    const data = await this.readJSON(botsPath)
    if (Array.isArray(data)) return data
    // 迁移旧的 workers.json（旧模型只有 botId + role）
    const legacy = await this.readJSON(join(this.ledgerDir, 'workers.json'))
    if (Array.isArray(legacy) && legacy.length) {
      const migrated = legacy.map((w) => ({
        botId: w.botId,
        botName: w.botId,
        kind: 'worker',
        role: w.role || '',
        purpose: w.description || '',
      }))
      await this.writeJSON(botsPath, migrated)
      return migrated
    }
    return []
  }

  async registerBot(bot) {
    const bots = await this.getBots()
    const existing = bots.findIndex((b) => b.botId === bot.botId)
    if (existing >= 0) bots[existing] = { ...bots[existing], ...bot }
    else bots.push(bot)
    await this.writeJSON(join(this.ledgerDir, 'bots.json'), bots)
  }

  async unregisterBot(botId) {
    const bots = await this.getBots()
    await this.writeJSON(join(this.ledgerDir, 'bots.json'), bots.filter((b) => b.botId !== botId))
  }
}

// === HTTP 服务器 ===

async function createServer(ledgerDir = LEDGER_DIR) {
  const store = new Store(ledgerDir)
  const fastify = Fastify({ logger: false })

  // zod 错误处理
  fastify.setErrorHandler((error, request, reply) => {
    if (error.name === 'ZodError') {
      reply.code(400).send({ error: 'Validation failed', details: error.errors })
    } else {
      reply.code(500).send({ error: error.message })
    }
  })

  // Bearer token 认证
  const tokenFile = join(ledgerDir, 'token')
  let token
  try {
    token = await readFile(tokenFile, 'utf-8')
  } catch (err) {
    if (err.code === 'ENOENT') {
      token = randomBytes(32).toString('base64url')
      await mkdir(ledgerDir, { recursive: true })
      await writeFile(tokenFile, token, { mode: 0o600 })
      console.log(`Generated token: ${token}`)
    } else {
      throw err
    }
  }

  // 双层认证：worker 操作用 line token，Master 操作用 global token
  fastify.addHook('preHandler', async (request, reply) => {
    const auth = request.headers.authorization
    const { topicId, lineId } = request.params
    const { method, url } = request

    // Worker 专属端点：必须用 line token
    const isWorkerEndpoint = lineId && (
      url.includes('/report') ||
      url.includes('/ask')
    )

    if (isWorkerEndpoint) {
      const lineToken = await store.getLineToken(topicId, lineId)
      if (!lineToken) {
        reply.code(404).send({ error: 'Line not found' })
        return
      }
      if (!auth || auth !== `Bearer ${lineToken}`) {
        reply.code(403).send({ error: 'Forbidden: invalid line token' })
        return
      }
    } else {
      // Master 端点或 topic-level：必须用 global token
      if (!auth || auth !== `Bearer ${token}`) {
        reply.code(401).send({ error: 'Unauthorized' })
        return
      }
    }
  })

  // POST /topic - 创建话题
  fastify.post('/topic', async (request, reply) => {
    const body = TopicSchema.parse(request.body)
    await store.saveTopic(body)
    return { ok: true, topicId: body.id }
  })

  // GET /topics — 列出所有话题 id
  fastify.get('/topics', async () => {
    const { readdir } = await import('node:fs/promises')
    try {
      const entries = await readdir(ledgerDir ?? LEDGER_DIR, { withFileTypes: true })
      const topicIds = []
      for (const e of entries) {
        if (!e.isDirectory() || !e.name.startsWith('topic')) continue
        topicIds.push(e.name)
      }
      return { topicIds }
    } catch (err) {
      if (err.code === 'ENOENT') return { topicIds: [] }
      throw err
    }
  })

  // GET /bots — bot 清单（bot 为身份，role/kind 是挂在它上面的属性）
  fastify.get('/bots', async () => ({ bots: await store.getBots() }))

  // POST /bot — 登记或更新一个 bot 的绑定（kind: master|worker, role）
  fastify.post('/bot', async (request, reply) => {
    const BotSchema = z.object({
      botId: z.string().min(1),
      botName: z.string().default(''),
      kind: z.enum(['master', 'worker']).default('worker'),
      role: z.string().default(''),
      purpose: z.string().default(''),
    })
    const bot = BotSchema.parse(request.body)
    await store.registerBot(bot)
    await store.appendBotLedger(`bot:${bot.botId} 绑定 kind=${bot.kind} role=${bot.role || '-'}`)
    return { ok: true, botId: bot.botId }
  })

  // DELETE /bot/:botId — 解绑（不影响 Orca 里真实的 bot）
  fastify.delete('/bot/:botId', async (request) => {
    await store.unregisterBot(request.params.botId)
    return { ok: true }
  })

  // GET /topic/:topicId - 读话题
  fastify.get('/topic/:topicId', async (request, reply) => {
    const { topicId } = request.params
    const topic = await store.getTopic(topicId)
    if (!topic) {
      reply.code(404).send({ error: 'Topic not found' })
      return
    }
    const lines = await store.listLines(topicId)
    return { topic, lines }
  })

  // POST /topic/:topicId/line - 新增线
  fastify.post('/topic/:topicId/line', async (request, reply) => {
    const { topicId } = request.params
    const body = LineSchema.parse(request.body)
    if (body.topicId !== topicId) {
      reply.code(400).send({ error: 'topicId mismatch' })
      return
    }
    await store.saveLine(topicId, body)

    // 生成 per-dispatch token
    const lineToken = randomBytes(16).toString('base64url')
    await store.saveLineToken(topicId, body.id, lineToken)

    await store.appendLedger(topicId, {
      timestamp: Date.now(),
      action: `start_line:${body.id}`,
      target: body.id,
      reason: `Start line ${body.id}: ${body.spec.slice(0, 60)}`,
    })
    return { ok: true, lineId: body.id, token: lineToken }
  })

  // POST /topic/:topicId/line/:lineId/report - worker 回报
  fastify.post('/topic/:topicId/line/:lineId/report', async (request, reply) => {
    const { topicId, lineId } = request.params
    const ReportSchema = z.object({
      outcome: z.enum(['ok', 'failed']),
      summary: z.string().min(1), // 空 summary 被拒
      evidence: z.array(z.string()).default([]),
      commands: z.array(z.string()).optional(),
    })
    const body = ReportSchema.parse(request.body)

    const line = await store.getLine(topicId, lineId)
    if (!line) {
      reply.code(404).send({ error: 'Line not found' })
      return
    }

    line.status = 'reported'
    line.evidence = [...line.evidence, ...body.evidence]
    await store.saveLine(topicId, line)

    await store.appendLedger(topicId, {
      timestamp: Date.now(),
      action: `report:${lineId}`,
      target: lineId,
      reason: body.summary,
      artifacts: body.evidence,
    })

    return { ok: true }
  })

  // POST /topic/:topicId/line/:lineId/ask — worker 提问（挂起本线）
  fastify.post('/topic/:topicId/line/:lineId/ask', async (request, reply) => {
    const { topicId, lineId } = request.params
    const AskSchema = z.object({
      question: z.string().min(1),
      options: z.array(z.string()).default([]),
      recommendation: z.string().default(''),
    })
    const body = AskSchema.parse(request.body)

    const line = await store.getLine(topicId, lineId)
    if (!line) {
      reply.code(404).send({ error: 'Line not found' })
      return
    }

    line.status = 'needs-owner'
    await store.saveLine(topicId, line)

    await store.appendLedger(topicId, {
      timestamp: Date.now(),
      action: `ask:${lineId}`,
      target: lineId,
      reason: body.question,
      artifacts: body.options,
      decision: {
        type: 'owner-needed',
        status: 'open',
        question: body.question,
        recommendation: body.recommendation,
      },
    })

    return { ok: true, status: line.status }
  })

  // POST /topic/:topicId/line/:lineId/delegate — worker 登记子线（等 Master 派活）
  fastify.post('/topic/:topicId/line/:lineId/delegate', async (request, reply) => {
    const { topicId, lineId } = request.params
    const DelegateSchema = z.object({
      subLineId: z.string().min(1),
      role: z.string().min(1),
      spec: z.string().min(1),
      acceptance: z.array(z.string().min(1)).min(1),
    })
    const body = DelegateSchema.parse(request.body)

    const parent = await store.getLine(topicId, lineId)
    if (!parent) {
      reply.code(404).send({ error: 'Line not found' })
      return
    }

    const subLine = {
      id: body.subLineId,
      topicId,
      parentLineId: lineId,
      role: body.role,
      spec: body.spec,
      acceptance: body.acceptance,
      status: 'needs-owner',
      rejectCount: 0,
      overrideCount: 0,
      evidence: [],
    }
    await store.saveLine(topicId, subLine)

    await store.appendLedger(topicId, {
      timestamp: Date.now(),
      action: `delegate:${lineId} → ${body.subLineId}`,
      target: body.subLineId,
      reason: `由 ${lineId} 委派：${body.spec.slice(0, 80)}`,
    })

    return { ok: true, subLineId: body.subLineId }
  })

  // POST /topic/:topicId/line/:lineId/dispatch — 登记 worktree
  fastify.post('/topic/:topicId/line/:lineId/dispatch', async (request, reply) => {
    const { topicId, lineId } = request.params
    const DispatchSchema = z.object({
      workspaceId: z.string().min(1),
      terminalId: z.string().nullable().optional(),
      path: z.string().nullable().optional(),
    })
    const body = DispatchSchema.parse(request.body)

    const line = await store.getLine(topicId, lineId)
    if (!line) {
      reply.code(404).send({ error: 'Line not found' })
      return
    }

    line.workspaceId = body.workspaceId
    line.path = body.path ?? null
    if (body.terminalId) line.terminalId = body.terminalId
    if (line.status === 'draft') line.status = 'dispatched'
    await store.saveLine(topicId, line)

    return { ok: true }
  })

  fastify.post('/topic/:topicId/line/:lineId/reject', async (request, reply) => {
    const { topicId, lineId } = request.params
    const RejectSchema = z.object({
      reason: z.string().min(1), // 必填
    })
    const body = RejectSchema.parse(request.body)

    const line = await store.getLine(topicId, lineId)
    if (!line) {
      reply.code(404).send({ error: 'Line not found' })
      return
    }

    line.rejectCount += 1
    line.status = 'rejected'
    const needsOwnerAttention = line.rejectCount >= 2
    await store.saveLine(topicId, line)

    await store.appendLedger(topicId, {
      timestamp: Date.now(),
      action: `reject:${lineId}`,
      target: lineId,
      reason: body.reason,
    })

    return { ok: true, rejectCount: line.rejectCount, needsOwnerAttention }
  })

  // GET /workers — 获取 worker 清单
  fastify.get('/workers', async (request, reply) => {
    const workers = await store.getWorkers()
    return { workers }
  })

  // POST /worker — 注册 worker
  fastify.post('/worker', async (request, reply) => {
    const WorkerSchema = z.object({
      botId: z.string().min(1),
      role: z.string().min(1),
      skills: z.array(z.string()).optional(),
      description: z.string().optional(),
    })

    const data = WorkerSchema.parse(request.body)
    await store.registerWorker(data)

    return { ok: true, botId: data.botId }
  })

  // DELETE /worker/:botId — 注销 worker
  fastify.delete('/worker/:botId', async (request, reply) => {
    const { botId } = request.params
    await store.unregisterWorker(botId)
    return { ok: true }
  })

  // POST /topic/:topicId/line/:lineId/accept — 验收通过
  fastify.post('/topic/:topicId/line/:lineId/accept', async (request, reply) => {
    const { topicId, lineId } = request.params
    const AcceptSchema = z.object({
      reason: z.string().min(1),
      watcherVerdict: z.enum(['pass', 'fail']),
      overrideReason: z.string().optional(),
      artifacts: z.array(z.string()).optional(),
    })
    const body = AcceptSchema.parse(request.body)

    const line = await store.getLine(topicId, lineId)
    if (!line) {
      reply.code(404).send({ error: 'Line not found' })
      return
    }

    line.status = 'accepted'
    line.verdict = body.watcherVerdict

    if (body.watcherVerdict === 'fail' && body.overrideReason) {
      line.overrideCount += 1
    }

    await store.saveLine(topicId, line)

    await store.appendLedger(topicId, {
      timestamp: Date.now(),
      action: `accept:${lineId}`,
      target: lineId,
      reason: body.reason,
      artifacts: body.artifacts,
    })

    const lines = await store.listLines(topicId)
    const allAccepted = lines.every(l => l.status === 'accepted')
    const needsOwnerAttention = line.overrideCount >= 2

    if (allAccepted) {
      const topic = await store.getTopic(topicId)
      topic.status = 'done'
      await store.saveTopic(topic)
    }

    return {
      ok: true,
      allAccepted,
      acceptedLines: lines.filter(l => l.status === 'accepted').length,
      totalLines: lines.length,
      needsOwnerAttention,
      overrideCount: line.overrideCount,
    }
  })

  // GET /health
  fastify.get('/health', async () => ({ ok: true }))

  // POST /shutdown — 优雅关闭（仅接受 global token）
  fastify.post('/shutdown', async (request, reply) => {
    reply.send({ ok: true, message: 'Shutting down...' })
    
    // 延迟关闭，让响应先发出去
    setTimeout(async () => {
      await fastify.close()
      process.exit(0)
    }, 100)
  })

  return fastify
}

// === 启动 ===

async function start() {
  const fastify = await createServer()
  const port = process.env.PORT || 0 // 0 = 随机端口
  await fastify.listen({ port, host: '127.0.0.1' })
  
  const address = fastify.server.address()
  const actualPort = address.port
  
  await mkdir(LEDGER_DIR, { recursive: true })
  await writeFile(PORT_FILE, String(actualPort))
  
  console.log(`orca-ledger listening on http://127.0.0.1:${actualPort}`)
  console.log(`Token file: ${TOKEN_FILE}`)
  console.log(`Port file: ${PORT_FILE}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  start().catch(err => {
    console.error(err)
    process.exit(1)
  })
}

export { createServer, Store }
