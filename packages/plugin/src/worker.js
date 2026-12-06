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
    const topicId = `topic-${Date.now()}`
    const goal = await orca.prompt('目标（一句话）')
    if (!goal) return
    
    const boundaries = await orca.prompt('边界（不能动什么）', { required: false })
    const acceptanceText = await orca.prompt('验收标准（每行一条）')
    if (!acceptanceText) return
    
    const acceptance = acceptanceText.split('\n').filter(line => line.trim())
    
    await ledger.createTopic({
      id: topicId,
      goal,
      boundaries: boundaries || '',
      acceptance,
      status: 'running',
      createdAt: Date.now(),
    })
    
    // 记录到 storage
    const topics = await orca.storage.get('topics') || []
    await orca.storage.set('topics', [...topics, topicId])
    
    await orca.notifications.show({
      title: 'Maestro',
      message: `话题 ${topicId} 已创建`,
    })
  })

  // 命令：注册 worker
  orca.commands.register('maestro.registerWorker', async () => {
    const botId = await orca.prompt('Worker Bot ID（如 worker-fe）')
    if (!botId) return
    
    const role = await orca.prompt('角色（如 frontend-dev）')
    if (!role) return
    
    const description = await orca.prompt('描述（可选）', { required: false })
    
    try {
      await ledger.fetch('/worker', {
        method: 'POST',
        body: JSON.stringify({
          botId,
          role,
          description: description || '',
        }),
      })
      
      await orca.notifications.show({
        title: 'Maestro',
        message: `Worker ${botId} 已注册`,
      })
    } catch (err) {
      await orca.notifications.show({
        title: 'Maestro 错误',
        message: err.message,
        type: 'error',
      })
    }
  })
  
  // 命令：派活
  orca.commands.register('maestro.startLine', async () => {
    try {
      // 1. 获取话题 ID
      const topicId = await orca.prompt('话题 ID')
      if (!topicId) return
      
      const lineId = await orca.prompt('线 ID（如 line-ui）')
      if (!lineId) return
      
      // 2. 获取 worker 清单
      const { workers } = await ledger.fetch('/workers')
      
      if (workers.length === 0) {
        await orca.notifications.show({
          title: 'Maestro',
          message: '没有注册的 worker，请先注册',
          type: 'warning',
        })
        return
      }
      
      // 3. 让用户选择 worker
      const workerChoices = workers.map(w => `${w.botId} (${w.role})`)
      const selectedIndex = await orca.select('选择 Worker', workerChoices)
      if (selectedIndex === undefined) return
      
      const selectedWorker = workers[selectedIndex]
      
      // 4. 获取任务说明和验收标准
      const spec = await orca.prompt('任务说明')
      if (!spec) return
      
      const acceptanceText = await orca.prompt('验收标准（每行一条）')
      if (!acceptanceText) return
      
      const acceptance = acceptanceText.split('\n').filter(line => line.trim())
      
      // 5. 调 ledger API 创建线，拿 lineToken
      const { lineId: createdLineId, token: lineToken } = await ledger.startLine(topicId, {
        id: lineId,
        topicId,
        workerId: selectedWorker.botId,  // 指定 worker
        role: selectedWorker.role,
        spec,
        acceptance,
        status: 'draft',
      })
      
      // 6. 创建 worktree
      const workspace = await orca.workspace.create({
        name: `${topicId}/${lineId}`,
        isolation: 'worktree',
      })
      
      // 7. 存储映射
      await orca.storage.set(`workspace:${workspace.id}`, lineId)
      await orca.storage.set(`line:${lineId}:role`, selectedWorker.role)
      await orca.storage.set(`line:${lineId}:acceptance`, acceptance)
      await orca.storage.set(`line:${lineId}:topicId`, topicId)
      await orca.storage.set(`line:${lineId}:token`, lineToken)
      await orca.storage.set(`line:${lineId}:workerId`, selectedWorker.botId)
      
      // 8. 启动 worker
      await orca.agent.launch({
        workspaceId: workspace.id,
        botId: selectedWorker.botId,  // 指定 bot
        env: {
          LEDGER_LINE_TOKEN: lineToken,
          LEDGER_TOPIC_ID: topicId,
          LEDGER_LINE_ID: lineId,
          LEDGER_ROLE: selectedWorker.role,
          LEDGER_ACCEPTANCE: JSON.stringify(acceptance),
        },
        task: spec,
      })
      
      await orca.notifications.show({
        title: 'Maestro',
        message: `已派活给 ${selectedWorker.botId}`,
      })
    } catch (err) {
      await orca.notifications.show({
        title: 'Maestro 错误',
        message: err.message,
        type: 'error',
      })
    }
  })
  
  // 命令：下判决
  orca.commands.register('maestro.verdict', async () => {
    const topicId = await orca.prompt('话题 ID')
    if (!topicId) return
    
    const lineId = await orca.prompt('线 ID')
    if (!lineId) return
    
    const verdict = await orca.select('判决', ['通过', '打回'])
    if (!verdict) return
    
    const reason = await orca.prompt('理由')
    if (!reason) return
    
    try {
      if (verdict === '打回') {
        const { rejectCount, needsOwnerAttention } = await ledger.reject(topicId, lineId, reason)
        
        let message = `已打回 ${lineId}（第 ${rejectCount} 次）`
        if (needsOwnerAttention) {
          message += ' - 需要你的决定'
        }
        
        await orca.notifications.show({
          title: 'Maestro',
          message,
        })
      } else {
        // 通过
        const watcherVerdict = await orca.select('Verifier 判定', ['pass', 'fail'])
        if (!watcherVerdict) return
        
        const { allAccepted } = await ledger.accept(topicId, lineId, {
          reason,
          watcherVerdict,
        })
        
        let message = `已验收通过 ${lineId}`
        if (allAccepted) {
          message += ' - 话题完成！'
        }
        
        await orca.notifications.show({
          title: 'Maestro',
          message,
        })
      }
    } catch (err) {
      await orca.notifications.show({
        title: 'Maestro 错误',
        message: err.message,
        type: 'error',
      })
    }
  })
  
  // 注册 ledger 控制命令
  await registerLedgerCommands(orca)

  // 面板通过 orca.pluginRequest 调用这些 handler
  orca.panels.handle('ledger.status', async () => {
    return await checkLedgerStatus()
  })

  orca.panels.handle('ledger.start', async () => {
    const status = await checkLedgerStatus()
    if (status.running) return { ok: true, port: status.port, alreadyRunning: true }

    const { spawn } = await import('node:child_process')
    const cliPath = new URL('../../ledger/src/server.js', import.meta.url).pathname
    const child = spawn('node', [cliPath], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env },
    })
    child.unref()

    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => setTimeout(resolve, 500))
      const check = await checkLedgerStatus()
      if (check.running) return { ok: true, port: check.port }
    }
    throw new Error('启动超时')
  })

  orca.panels.handle('ledger.stop', async () => {
    const status = await checkLedgerStatus()
    if (!status.running) return { ok: true, alreadyStopped: true }

    const token = await readFile(join(LEDGER_DIR, 'token'), 'utf-8')
    await fetch(`http://127.0.0.1:${status.port}/shutdown`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` },
    })
    return { ok: true }
  })

  console.log('Maestro worker ready.')
}

// ==========================================
// Ledger 守护进程控制
// ==========================================

async function checkLedgerStatus() {
  try {
    const port = await readFile(join(LEDGER_DIR, 'port'), 'utf-8')
    const token = await readFile(join(LEDGER_DIR, 'token'), 'utf-8')
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { 'Authorization': `Bearer ${token}` },
      signal: AbortSignal.timeout(2000),
    })
    return { running: res.ok, port }
  } catch (err) {
    return { running: false, error: err.message }
  }
}

export async function registerLedgerCommands(orca) {
  // 启动 ledger
  orca.commands.register('maestro.startLedger', async () => {
    const status = await checkLedgerStatus()
    if (status.running) {
      await orca.notifications.show({
        title: 'Maestro',
        message: `Ledger 已在运行 (端口 ${status.port})`,
      })
      return
    }
    
    try {
      const { spawn } = await import('node:child_process')
      const cliPath = new URL('../../ledger/src/server.js', import.meta.url).pathname
      
      const child = spawn('node', [cliPath], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env },
      })
      child.unref()
      
      // 等待启动
      for (let i = 0; i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 500))
        const check = await checkLedgerStatus()
        if (check.running) {
          await orca.notifications.show({
            title: 'Maestro',
            message: `✓ Ledger 已启动 (端口 ${check.port})`,
          })
          return
        }
      }
      
      throw new Error('启动超时')
    } catch (err) {
      await orca.notifications.show({
        title: 'Maestro 错误',
        message: `启动失败: ${err.message}`,
        type: 'error',
      })
    }
  })
  
  // 停止 ledger
  orca.commands.register('maestro.stopLedger', async () => {
    const status = await checkLedgerStatus()
    if (!status.running) {
      await orca.notifications.show({
        title: 'Maestro',
        message: 'Ledger 未运行',
      })
      return
    }
    
    try {
      const port = status.port
      const token = await readFile(join(LEDGER_DIR, 'token'), 'utf-8')
      await fetch(`http://127.0.0.1:${port}/shutdown`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` },
      })
      
      await orca.notifications.show({
        title: 'Maestro',
        message: '✓ Ledger 已停止',
      })
    } catch (err) {
      await orca.notifications.show({
        title: 'Maestro 错误',
        message: `停止失败: ${err.message}`,
        type: 'error',
      })
    }
  })
  
  // 查询状态
  orca.commands.register('maestro.ledgerStatus', async () => {
    const status = await checkLedgerStatus()
    await orca.notifications.show({
      title: 'Maestro',
      message: status.running
        ? `✓ Ledger 运行中 (端口 ${status.port})`
        : `✗ Ledger 未运行`,
    })
  })
}
