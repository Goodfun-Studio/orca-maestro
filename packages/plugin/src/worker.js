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

// 注册 hooks
export async function main({ orca }) {
  console.log('Maestro worker starting...')
  
  const ledger = await getLedgerClient()
  
  // agent.prompt.before: 注入角色
  orca.hooks.on('agent.prompt.before', async ({ workspaceId, prompt }) => {
    try {
      // 从 storage 查 workspaceId -> lineId -> role
      const lineId = await orca.storage.get(`workspace:${workspaceId}`)
      if (!lineId) return { prompt }
      
      const role = await orca.storage.get(`line:${lineId}:role`)
      const acceptance = await orca.storage.get(`line:${lineId}:acceptance`)
      
      if (!role || !acceptance) return { prompt }
      
      // 读取角色人格
      const soulPath = new URL(`../roles/${role}.md`, import.meta.url).pathname
      let soul
      try {
        soul = await readFile(soulPath, 'utf-8')
      } catch (err) {
        console.warn(`Role ${role} not found, skipping injection`)
        return { prompt }
      }
      
      const injected = `${soul}\n\n## 本线验收标准\n${acceptance.join('\n')}\n\n${prompt}`
      return { prompt: injected }
    } catch (err) {
      console.error('agent.prompt.before error:', err)
      return { prompt }
    }
  })
  
  // agent.tool.after: 旁路记证据（仅记工具名，不记参数）
  orca.hooks.on('agent.tool.after', async ({ workspaceId, toolName, result }) => {
    try {
      const lineId = await orca.storage.get(`workspace:${workspaceId}`)
      if (!lineId) return
      
      // 记录到 storage（临时，真正的证据由 worker 通过 MCP 主动交）
      const existing = await orca.storage.get(`line:${lineId}:tools`) || []
      await orca.storage.set(`line:${lineId}:tools`, [
        ...existing,
        { tool: toolName, timestamp: Date.now() },
      ])
    } catch (err) {
      console.error('agent.tool.after error:', err)
    }
  })
  
  // agent.status.changed: 检测 needs-owner
  orca.events.on('agent.status.changed', async ({ agentId, status }) => {
    try {
      if (status !== 'stopped') return
      
      // 检查是否有 needsOwnerAttention 的线
      const topics = await orca.storage.get('topics') || []
      for (const topicId of topics) {
        const { lines } = await ledger.getTopic(topicId)
        const needsAttention = lines.some(l => 
          l.rejectCount >= 2 || l.overrideCount >= 2
        )
        
        if (needsAttention) {
          await orca.notifications.show({
            title: 'Maestro',
            message: `话题 ${topicId} 需要你的决定`,
          })
          
          // 更新 statusBar
          await orca.statusBar.update('needs-you', {
            text: `⚠️ ${lines.filter(l => l.rejectCount >= 2 || l.overrideCount >= 2).length}`,
          })
        }
      }
    } catch (err) {
      console.error('agent.status.changed error:', err)
    }
  })
  
  // 命令：新建话题
  orca.commands.register('maestro.topic', async () => {
    // TODO: 打开表单（需要 panel 支持）
    console.log('maestro.topic: TODO')
  })
  
  // 命令：派活
  orca.commands.register('maestro.startLine', async () => {
    // TODO: 打开派活表单
    console.log('maestro.startLine: TODO')
  })
  
  // 命令：下判决
  orca.commands.register('maestro.verdict', async () => {
    // TODO: 打开判决表单
    console.log('maestro.verdict: TODO')
  })
  
  console.log('Maestro worker ready.')
}
