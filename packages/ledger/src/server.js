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
  groupId: z.string().optional(),
  projectId: z.string().optional(),
  masterBotId: z.string().optional(),
  masterChatId: z.string().optional(),
  orgId: z.string().optional(),   // 旧字段，迁移后不再使用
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
  role: z.string().default(''),   // 不再使用；人格来自 bot 的 SOUL.md
  target: z.enum(['worktree', 'pr', 'none']).default('worktree'),  // 工作对象
  pr: z.number().nullable().optional(),
  repo: z.string().default(''),   // owner/name，pr 模式用
  spec: z.string().min(1),
  acceptance: z.array(z.string().min(1)).min(1),
  dispatchId: z.string().optional(),
  workspaceId: z.string().optional(),
  terminalId: z.string().optional(),
  path: z.string().nullable().optional(),
  agent: z.string().optional(),
  status: z.enum(['draft', 'dispatched', 'running', 'reported', 'verifying', 'accepted', 'rejected', 'needs-owner', 'abandoned']),
  rejectCount: z.number().default(0),
  overrideCount: z.number().default(0),
  evidence: z.array(z.string()).default([]),
  verdict: z.enum(['pass', 'fail']).optional(),
  dispatchedAt: z.number().optional(),   // 派活时刻（静默告警用）
  reportedAt: z.number().optional(),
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

  // Master token（每个话题一个，只允许该话题内的派活申报）
  async getMasterToken(topicId) {
    try {
      return (await readFile(join(this.topicDir(topicId), 'master.token'), 'utf-8')).trim()
    } catch (err) {
      if (err.code === 'ENOENT') return null
      throw err
    }
  }

  async ensureMasterToken(topicId) {
    const existing = await this.getMasterToken(topicId)
    if (existing) return existing
    const token = randomBytes(24).toString('base64url')
    await mkdir(this.topicDir(topicId), { recursive: true })
    await writeFile(join(this.topicDir(topicId), 'master.token'), token, { mode: 0o600 })
    return token
  }

  // 派活队列：master 只能申报，由插件 worker 领走并执行
  async listDispatchRequests(topicId) {
    const data = await this.readJSON(join(this.topicDir(topicId), 'dispatch-queue.json'))
    return Array.isArray(data) ? data : []
  }

  async saveDispatchRequests(topicId, list) {
    await this.writeJSON(join(this.topicDir(topicId), 'dispatch-queue.json'), list)
  }

  async listAllPendingDispatches() {
    const { readdir } = await import('node:fs/promises')
    let entries = []
    try {
      entries = await readdir(this.ledgerDir, { withFileTypes: true })
    } catch {
      return []
    }
    const out = []
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.startsWith('topic')) continue
      const list = await this.listDispatchRequests(e.name)
      for (const r of list) {
        if (r.status === 'pending') out.push({ topicId: e.name, request: r })
      }
    }
    return out.sort((a, b) => a.request.createdAt - b.request.createdAt)
  }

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

  // 组织（Orca 里的一个项目/频道 = 一个组织，只能有一个 master）
  // 群组默认值（替代旧的 orgs）
  async getGroups() {
    const data = await this.readJSON(join(this.ledgerDir, 'groups.json'))
    return Array.isArray(data) ? data : []
  }

  async registerGroup(group) {
    const groups = await this.getGroups()
    const i = groups.findIndex((g) => g.groupId === group.groupId)
    if (i >= 0) groups[i] = { ...groups[i], ...group }
    else groups.push(group)
    await this.writeJSON(join(this.ledgerDir, 'groups.json'), groups)
  }

  async unregisterGroup(groupId) {
    const groups = await this.getGroups()
    await this.writeJSON(
      join(this.ledgerDir, 'groups.json'),
      groups.filter((g) => g.groupId !== groupId)
    )
  }

  async setTopicFields(topicId, patch) {
    const topic = await this.getTopic(topicId)
    if (!topic) return null
    const next = { ...topic, ...patch }
    await this.writeJSON(join(this.topicDir(topicId), 'topic.json'), next)
    return next
  }

  async getOrgs() {
    const data = await this.readJSON(join(this.ledgerDir, 'orgs.json'))
    return Array.isArray(data) ? data : []
  }

  async registerOrg(org) {
    const orgs = await this.getOrgs()
    const i = orgs.findIndex((o) => o.orgId === org.orgId)
    if (i >= 0) orgs[i] = { ...orgs[i], ...org }
    else orgs.push(org)
    await this.writeJSON(join(this.ledgerDir, 'orgs.json'), orgs)
  }

  async unregisterOrg(orgId) {
    const orgs = await this.getOrgs()
    await this.writeJSON(join(this.ledgerDir, 'orgs.json'), orgs.filter((o) => o.orgId !== orgId))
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

  // 容忍「声明 application/json 但 body 为空」的 POST（如只取 token 的调用）
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (!body || !String(body).trim()) return done(null, {})
    try {
      done(null, JSON.parse(body))
    } catch (err) {
      done(Object.assign(err, { statusCode: 400 }))
    }
  })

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
    const path = request.url.split('?')[0]

    // ① worker 专属端点：line token 只能动自己的线
    const isWorkerEndpoint = lineId && /\/(report|ask|delegate)$/.test(path)
    if (isWorkerEndpoint) {
      const lineToken = await store.getLineToken(topicId, lineId)
      if (!lineToken) return reply.code(404).send({ error: 'Line not found' })
      if (auth !== `Bearer ${lineToken}`) {
        return reply.code(403).send({ error: 'Forbidden: invalid line token' })
      }
      return
    }

    // ② master 申报派活：master token 或 global token 都行
    if (topicId && /^\/topic\/[^/]+\/dispatch$/.test(path)) {
      const masterToken = await store.getMasterToken(topicId)
      if (auth && (auth === `Bearer ${token}` || (masterToken && auth === `Bearer ${masterToken}`))) return
      return reply.code(403).send({ error: 'Forbidden: master token required' })
    }

    // ②b master 的只读权限：看本话题、看可派的 bot 清单
    const isMasterRead =
      (request.method === 'GET' && topicId && /^\/topic\/[^/]+$/.test(path)) ||
      (request.method === 'GET' && path === '/bots' && request.query?.topic)
    if (isMasterRead) {
      const scopeTopic = topicId || request.query.topic
      const masterToken = await store.getMasterToken(scopeTopic)
      if (auth && masterToken && auth === `Bearer ${masterToken}`) return
      // 落到 global 校验
    }

    // ③ 其余（含插件 worker 轮询队列、判决、领任务）：global token
    if (auth !== `Bearer ${token}`) {
      return reply.code(401).send({ error: 'Unauthorized' })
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

  // POST /topic/:topicId/master-token — 插件 worker 取/建该话题的 master token
  fastify.post('/topic/:topicId/master-token', async (request, reply) => {
    const { topicId } = request.params
    const topic = await store.getTopic(topicId)
    if (!topic) return reply.code(404).send({ error: 'Topic not found' })
    const token = await store.ensureMasterToken(topicId)
    return { ok: true, masterToken: token }
  })

  // POST /topic/:topicId/dispatch — master 申报一条派活（不建 worktree）
  fastify.post('/topic/:topicId/dispatch', async (request, reply) => {
    const { topicId } = request.params
    const DispatchReqSchema = z.object({
      lineId: z.string().min(1),
      botId: z.string().min(1),
      botName: z.string().default(''),
      role: z.string().default(''),   // 不再使用
      spec: z.string().min(1),
      acceptance: z.array(z.string().min(1)).min(1),
      agent: z.string().default('pi'),
      projectId: z.string().min(1),
      target: z.enum(['worktree', 'pr', 'none']).default('worktree'),
      pr: z.number().nullable().optional(),
      repo: z.string().default(''),
    })
    const body = DispatchReqSchema.parse(request.body)

    const topic = await store.getTopic(topicId)
    if (!topic) return reply.code(404).send({ error: 'Topic not found' })
    if (topic.status !== 'running') {
      return reply.code(409).send({ error: 'Topic is not running' })
    }

    const list = await store.listDispatchRequests(topicId)
    // 同一条线只能有一条在飞的申报
    const dup = list.find(
      (r) => r.lineId === body.lineId && ['pending', 'claimed', 'done'].includes(r.status)
    )
    if (dup) {
      return reply.code(409).send({ error: `line ${body.lineId} already dispatched (${dup.status})` })
    }

    const req = {
      id: `req-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      ...body,
      status: 'pending',
      createdAt: Date.now(),
    }
    list.push(req)
    await store.saveDispatchRequests(topicId, list)

    await store.appendLedger(topicId, {
      timestamp: Date.now(),
      action: `dispatch-request:${body.lineId}`,
      target: body.lineId,
      reason: `master 申报派活 → ${body.botName || body.botId}（${body.role}）`,
    })

    return { ok: true, requestId: req.id, status: 'pending' }
  })

  // GET /dispatch/pending — 插件 worker 拉待执行队列
  fastify.get('/dispatch/pending', async () => ({
    pending: await store.listAllPendingDispatches(),
  }))

  // 队列状态流转（插件 worker 用 global token）
  for (const [action, status] of [['claim', 'claimed'], ['done', 'done'], ['fail', 'failed']]) {
    fastify.post(`/dispatch/:topicId/:requestId/${action}`, async (request, reply) => {
      const { topicId, requestId } = request.params
      const list = await store.listDispatchRequests(topicId)
      const item = list.find((r) => r.id === requestId)
      if (!item) return reply.code(404).send({ error: 'Request not found' })

      item.status = status
      item[`${action}At`] = Date.now()
      if (action === 'claim') item.claimedBy = 'plugin-worker'
      if (action === 'fail') {
        item.error = String(request.body?.error ?? 'unknown')
      }
      if (action === 'done') {
        item.workspaceId = request.body?.workspaceId ?? null
        item.path = request.body?.path ?? null
      }
      await store.saveDispatchRequests(topicId, list)

      if (action === 'fail') {
        await store.appendLedger(topicId, {
          timestamp: Date.now(),
          action: `dispatch-failed:${item.lineId}`,
          target: item.lineId,
          reason: item.error.slice(0, 300),
        })
      }
      return { ok: true, status }
    })
  }

  // GET /groups — 群组默认值（不含成员；成员由 Orca 群组决定，插件刷新到 group-members/）
  fastify.get('/groups', async () => ({ groups: await store.getGroups() }))

  // POST /group — 设群组默认值（默认项目 / 默认 master / agent / 播报开关）
  fastify.post('/group', async (request) => {
    const GroupSchema = z.object({
      groupId: z.string().min(1),
      title: z.string().default(''),
      defaultProjectId: z.string().default(''),
      defaultMasterBotId: z.string().default(''),
      agent: z.string().default('pi'),
      announce: z.boolean().default(true),
    })
    const g = GroupSchema.parse(request.body)
    await store.registerGroup({
      groupId: g.groupId,
      title: g.title || g.groupId.replace(/^group:/, ''),
      defaultProjectId: g.defaultProjectId,
      defaultMasterBotId: g.defaultMasterBotId,
      agent: g.agent,
      announce: g.announce,
    })
    await store.appendBotLedger(
      `group:${g.groupId} master=${g.defaultMasterBotId || '未设'} project=${g.defaultProjectId || '未设'}`
    )
    return { ok: true, groupId: g.groupId }
  })

  // DELETE /group/:groupId
  fastify.delete('/group/:groupId', async (request) => {
    await store.unregisterGroup(request.params.groupId)
    return { ok: true }
  })

  // POST /topic/:topicId/master-chat — 登记 master 在 bot 上的专属 chat
  fastify.post('/topic/:topicId/master-chat', async (request, reply) => {
    const { topicId } = request.params
    const ChatSchema = z.object({
      masterChatId: z.string().min(1),
      masterBotId: z.string().default(''),
    })
    const body = ChatSchema.parse(request.body)
    const topic = await store.setTopicFields(topicId, {
      masterChatId: body.masterChatId,
      ...(body.masterBotId ? { masterBotId: body.masterBotId } : {}),
    })
    if (!topic) return reply.code(404).send({ error: 'Topic not found' })
    return { ok: true, masterChatId: topic.masterChatId }
  })

  // GET /orgs — 组织清单（含 master 与 worker 归属）
  fastify.get('/orgs', async () => {
    const [orgs, bots] = await Promise.all([store.getOrgs(), store.getBots()])
    return {
      orgs: orgs.map((o) => ({
        ...o,
        master: bots.find((b) => b.botId === o.masterBotId) || null,
        workers: bots.filter((b) => b.orgId === o.orgId && b.botId !== o.masterBotId),
      })),
    }
  })

  // POST /org — 设组织的 master（一个组织只能有一个，重设即替换）
  fastify.post('/org', async (request, reply) => {
    const OrgSchema = z.object({
      orgId: z.string().min(1),
      name: z.string().default(''),
      masterBotId: z.string().default(''),
      masterBotName: z.string().default(''),
      projectId: z.string().default(''),
      agent: z.string().default('pi'),
    })
    const org = OrgSchema.parse(request.body)

    if (org.masterBotId) {
      // 一个 bot 只能当同一个组织的 master
      const orgs = await store.getOrgs()
      const conflict = orgs.find((o) => o.masterBotId === org.masterBotId && o.orgId !== org.orgId)
      if (conflict) {
        return reply.code(409).send({ error: `该 bot 已是组织 ${conflict.orgId} 的 master` })
      }

      // 还没绑进台账的 bot 自动补绑（面板是「先设 master」，不能要求它先绑）
      const bots = await store.getBots()
      if (!bots.find((b) => b.botId === org.masterBotId)) {
        await store.registerBot({
          botId: org.masterBotId,
          botName: org.masterBotName || org.masterBotId,
          orgId: org.orgId,
          role: 'master',
          purpose: '',
          agent: org.agent,
        })
      }
    }

    await store.registerOrg({
      orgId: org.orgId,
      name: org.name,
      masterBotId: org.masterBotId,
      projectId: org.projectId,
      agent: org.agent,
    })
    await store.appendBotLedger(
      `org:${org.orgId} master=${org.masterBotId || '未设'} agent=${org.agent}`
    )
    return { ok: true, orgId: org.orgId, masterBotId: org.masterBotId }
  })

  // DELETE /org/:orgId — 解绑组织（不动 Orca 项目本身）
  fastify.delete('/org/:orgId', async (request) => {
    await store.unregisterOrg(request.params.orgId)
    return { ok: true }
  })

  // GET /bots — bot 索引 + 群组默认值（kind 由「是不是本群默认 master」推导，兼容旧面板）
  fastify.get('/bots', async () => {
    const [groups, bots] = await Promise.all([store.getGroups(), store.getBots()])
    const shaped = bots.map((b) => {
      const g = groups.find((x) => x.groupId === b.groupId)
      const isMaster = g && g.defaultMasterBotId === b.botId
      return { ...b, kind: isMaster ? 'master' : 'worker', orgId: b.groupId || '' }
    })
    return {
      bots: shaped,
      groups,
      // 旧面板还在读 orgs，先给个别名（P4 面板重做后删掉）
      orgs: groups.map((g) => ({
        orgId: g.groupId,
        name: g.title,
        masterBotId: g.defaultMasterBotId || '',
        projectId: g.defaultProjectId || '',
        agent: g.agent,
      })),
    }
  })

  // POST /bot — 把 bot 绑到组织并规定角色
  fastify.post('/bot', async (request, reply) => {
    const BotSchema = z.object({
      botId: z.string().min(1),
      botName: z.string().default(''),
      groupId: z.string().default(''),
      orgId: z.string().default(''),   // 旧字段，等价于 groupId
      role: z.string().default(''),    // 旧字段，已不使用（人格来自 bot 的 SOUL.md）
      purpose: z.string().default(''),
      projectId: z.string().default(''),
      agent: z.string().default(''),
    })
    const raw = BotSchema.parse(request.body)
    const bot = {
      botId: raw.botId,
      botName: raw.botName,
      groupId: raw.groupId || raw.orgId || '',
      purpose: raw.purpose,
      agent: raw.agent,
    }
    await store.registerBot(bot)
    await store.appendBotLedger(`bot:${bot.botId} group=${bot.groupId || '-'}`)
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
    // 复派同一条线：保留打回/推翻计数与历史证据，只更新本期内容

    const prev = await store.getLine(topicId, body.id)

    const merged = prev

      ? {

          ...body,

          rejectCount: prev.rejectCount ?? 0,

          overrideCount: prev.overrideCount ?? 0,

          evidence: prev.evidence ?? [],

        }

      : body

    await store.saveLine(topicId, merged)

    // 生成 per-dispatch token
    const lineToken = randomBytes(16).toString('base64url')
    await store.saveLineToken(topicId, body.id, lineToken)

    await store.appendLedger(topicId, {
      timestamp: Date.now(),
      action: `${prev ? 'redispatch_line' : 'start_line'}:${body.id}`,
      target: body.id,
      reason: `${prev ? `复派（保留打回 ${prev.rejectCount ?? 0} 次）` : 'Start line'} ${body.id}: ${body.spec.slice(0, 60)}`,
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
    line.reportedAt = Date.now()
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
      workspaceId: z.string().default(''),
      terminalId: z.string().nullable().optional(),
      path: z.string().nullable().optional(),
      parentWorktreeId: z.string().nullable().optional(),
    })
    const body = DispatchSchema.parse(request.body)

    const line = await store.getLine(topicId, lineId)
    if (!line) {
      reply.code(404).send({ error: 'Line not found' })
      return
    }

    if (body.workspaceId) line.workspaceId = body.workspaceId
    line.path = body.path ?? null
    line.dispatchedAt = line.dispatchedAt || Date.now()
    if (body.parentWorktreeId !== undefined) line.parentWorktreeId = body.parentWorktreeId
    if (body.terminalId) line.terminalId = body.terminalId
    if (line.status === 'draft') line.status = 'dispatched'
    await store.saveLine(topicId, line)

    return { ok: true }
  })

  // POST /topic/:topicId/line/:lineId/abandon — 撤线（被新线取代/不再需要）
  fastify.post('/topic/:topicId/line/:lineId/abandon', async (request, reply) => {
    const { topicId, lineId } = request.params
    const AbandonSchema = z.object({ reason: z.string().min(1) })
    const body = AbandonSchema.parse(request.body)

    const line = await store.getLine(topicId, lineId)
    if (!line) return reply.code(404).send({ error: 'Line not found' })
    if (line.status === 'accepted') return reply.code(409).send({ error: '已验收的线不能撤' })

    line.status = 'abandoned'
    line.abandonedAt = Date.now()
    await store.saveLine(topicId, line)

    await store.appendLedger(topicId, {
      timestamp: Date.now(),
      action: `abandon:${lineId}`,
      target: lineId,
      reason: body.reason,
    })

    const all = await store.listLines(topicId)
    const live = all.filter((l) => l.status !== 'abandoned')
    const allAccepted = live.length > 0 && live.every((l) => l.status === 'accepted')
    if (allAccepted) await store.setTopicFields(topicId, { status: 'done' })

    return { ok: true, lineId, allAccepted, liveLines: live.length }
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
    const live = lines.filter((l) => l.status !== 'abandoned')
    const allAccepted = live.length > 0 && live.every((l) => l.status === 'accepted')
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
