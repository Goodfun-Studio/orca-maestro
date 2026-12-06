import { readFile } from 'node:fs/promises'
import { join, homedir } from 'node:path'

const LEDGER_DIR = join(homedir(), '.orca-ledger')

let ledgerClient

async function getLedgerClient() {
  if (ledgerClient) return ledgerClient
  
  const port = await readFile(join(LEDGER_DIR, 'port'), 'utf-8')
  const globalToken = await readFile(join(LEDGER_DIR, 'token'), 'utf-8')
  
  ledgerClient = {
    baseURL: `http://127.0.0.1:${port}`,
    headers: {
      'Authorization': `Bearer ${globalToken}`,
      'Content-Type': 'application/json',
    },
    
    async fetch(path, options = {}) {
      const res = await fetch(`${this.baseURL}${path}`, {
        ...options,
        headers: { ...this.headers, ...options.headers },
      })
      if (!res.ok) {
        const text = await res.text()
        throw new Error(`Ledger API error: ${res.status} ${text}`)
      }
      return await res.json()
    },
    
    async getTopic(topicId) {
      return await this.fetch(`/topic/${topicId}`)
    },
    
    async createTopic(topic) {
      return await this.fetch('/topic', {
        method: 'POST',
        body: JSON.stringify(topic),
      })
    },
    
    async startLine(topicId, line) {
      return await this.fetch(`/topic/${topicId}/line`, {
        method: 'POST',
        body: JSON.stringify(line),
      })
    },
    
    async reject(topicId, lineId, reason) {
      return await this.fetch(`/topic/${topicId}/line/${lineId}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      })
    },
    
    async accept(topicId, lineId, data) {
      return await this.fetch(`/topic/${topicId}/line/${lineId}/accept`, {
        method: 'POST',
        body: JSON.stringify(data),
      })
    },
  }
  
  return ledgerClient
}

// 新建话题
export async function createTopic({ goal, boundaries, acceptance }) {
  const ledger = await getLedgerClient()
  const topicId = `topic-${Date.now()}`
  
  await ledger.createTopic({
    id: topicId,
    goal,
    boundaries: boundaries || '',
    acceptance: Array.isArray(acceptance) ? acceptance : acceptance.split('\n').filter(Boolean),
    status: 'running',
    createdAt: Date.now(),
  })
  
  return { topicId }
}

// 派活
export async function startLine({ topicId, lineId, role, spec, acceptance }) {
  const ledger = await getLedgerClient()
  
  // 1. 调 ledger API 创建线，拿 lineToken
  const { lineId: createdLineId, token: lineToken } = await ledger.startLine(topicId, {
    id: lineId,
    topicId,
    role,
    spec,
    acceptance: Array.isArray(acceptance) ? acceptance : acceptance.split('\n').filter(Boolean),
    status: 'draft',
  })
  
  // 2. 启动 worker（Pi subagent）
  // 注意：这里需要在调用方手动调 subagent()，因为 Pi 技能不能直接调 subagent
  return {
    lineId: createdLineId,
    lineToken,
    env: {
      LEDGER_LINE_TOKEN: lineToken,
      LEDGER_TOPIC_ID: topicId,
      LEDGER_LINE_ID: lineId,
      LEDGER_ROLE: role,
      LEDGER_ACCEPTANCE: JSON.stringify(Array.isArray(acceptance) ? acceptance : acceptance.split('\n').filter(Boolean)),
    },
  }
}

// 下判决（打回）
export async function reject({ topicId, lineId, reason }) {
  const ledger = await getLedgerClient()
  const { rejectCount, needsOwnerAttention } = await ledger.reject(topicId, lineId, reason)
  
  return { rejectCount, needsOwnerAttention }
}

// 下判决（通过）
export async function accept({ topicId, lineId, reason, watcherVerdict, overrideReason, artifacts }) {
  const ledger = await getLedgerClient()
  const result = await ledger.accept(topicId, lineId, {
    reason,
    watcherVerdict,
    overrideReason,
    artifacts,
  })
  
  return result
}

// 查询话题状态
export async function getTopicStatus({ topicId }) {
  const ledger = await getLedgerClient()
  return await ledger.getTopic(topicId)
}
