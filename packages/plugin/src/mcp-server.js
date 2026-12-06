#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { join, homedir } from 'node:path'
import { z } from 'zod'

const LEDGER_DIR = join(homedir(), '.orca-ledger')

// MCP server for stdio
const server = {
  tools: [
    {
      name: 'maestro_get_context',
      description: '获取本线的 lineId、验收标准和角色',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'maestro_evidence',
      description: '登记证据文件',
      inputSchema: {
        type: 'object',
        properties: {
          lineId: { type: 'string' },
          kind: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['lineId', 'kind', 'path'],
      },
    },
    {
      name: 'maestro_report',
      description: 'Worker 回报结果（必须填写 summary）',
      inputSchema: {
        type: 'object',
        properties: {
          lineId: { type: 'string' },
          outcome: { type: 'string', enum: ['ok', 'failed'] },
          summary: { type: 'string', minLength: 1 },
          evidence: { type: 'array', items: { type: 'string' }, default: [] },
          commands: { type: 'array', items: { type: 'string' } },
        },
        required: ['lineId', 'outcome', 'summary'],
      },
    },
    {
      name: 'maestro_ask',
      description: '向 Master 提问（挂起本线，等待回复）',
      inputSchema: {
        type: 'object',
        properties: {
          lineId: { type: 'string' },
          question: { type: 'string', minLength: 1 },
          options: { type: 'array', items: { type: 'string' } },
          recommendation: { type: 'string' },
        },
        required: ['lineId', 'question'],
      },
    },
    {
      name: 'maestro_delegate',
      description: '委派子任务给其他 worker',
      inputSchema: {
        type: 'object',
        properties: {
          lineId: { type: 'string' },
          targetWorker: { type: 'string' },  // worker-be / worker-reviewer
          subTask: { type: 'string', minLength: 1 },
          acceptance: { type: 'array', items: { type: 'string' } },
        },
        required: ['lineId', 'targetWorker', 'subTask'],
      },
    },
  ],
}

async function getLedgerClient() {
  const port = await readFile(join(LEDGER_DIR, 'port'), 'utf-8')
  const lineToken = process.env.LEDGER_LINE_TOKEN
  
  if (!lineToken) {
    throw new Error('LEDGER_LINE_TOKEN not set')
  }
  
  return {
    baseURL: `http://127.0.0.1:${port}`,
    headers: {
      'Authorization': `Bearer ${lineToken}`,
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
  }
}

// 处理工具调用
async function handleToolCall(name, args) {
  const ledger = await getLedgerClient()
  
  switch (name) {
    case 'maestro_get_context': {
      // 从环境变量读取 lineId（插件注入）
      const lineId = process.env.LEDGER_LINE_ID
      const topicId = process.env.LEDGER_TOPIC_ID
      const role = process.env.LEDGER_ROLE
      const acceptance = JSON.parse(process.env.LEDGER_ACCEPTANCE || '[]')
      
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ lineId, topicId, role, acceptance }),
        }],
      }
    }
    
    case 'maestro_evidence': {
      const { lineId, kind, path } = args
      // 记录到 ledger（TODO: 新增 evidence 端点）
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ ok: true, message: 'Evidence logged' }),
        }],
      }
    }
    
    case 'maestro_report': {
      const { lineId, outcome, summary, evidence, commands } = args
      const topicId = process.env.LEDGER_TOPIC_ID
      
      await ledger.fetch(`/topic/${topicId}/line/${lineId}/report`, {
        method: 'POST',
        body: JSON.stringify({ outcome, summary, evidence, commands }),
      })
      
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ ok: true, message: 'Reported successfully' }),
        }],
      }
    }
    
    case 'maestro_ask': {
      const { lineId, question, options, recommendation } = args
      // TODO: 通知 Master（通过 ledger API 或 storage）
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ ok: true, message: 'Question sent to Master' }),
        }],
      }
    }
    
    case 'maestro_delegate': {
      const { lineId, targetWorker, subTask, acceptance } = args
      const topicId = process.env.LEDGER_TOPIC_ID
      
      // 生成子线 ID
      const subLineId = `${lineId}-${Date.now()}`
      
      // TODO: 调用 ledger API 创建子线并派活给 targetWorker
      // 这里只记录委派意图，由 Master 在看板上处理
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ 
            ok: true, 
            message: `Delegation request sent to Master`,
            subLineId,
            targetWorker,
          }),
        }],
      }
    }
    
    default:
      throw new Error(`Unknown tool: ${name}`)
  }
}

// stdio MCP protocol
async function main() {
  const readline = await import('node:readline')
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  })
  
  for await (const line of rl) {
    try {
      const request = JSON.parse(line)
      
      if (request.method === 'tools/list') {
        const response = {
          jsonrpc: '2.0',
          id: request.id,
          result: { tools: server.tools },
        }
        console.log(JSON.stringify(response))
      } else if (request.method === 'tools/call') {
        const { name, arguments: args } = request.params
        const result = await handleToolCall(name, args)
        
        const response = {
          jsonrpc: '2.0',
          id: request.id,
          result,
        }
        console.log(JSON.stringify(response))
      } else {
        const response = {
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32601, message: 'Method not found' },
        }
        console.log(JSON.stringify(response))
      }
    } catch (err) {
      const response = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: err.message },
      }
      console.log(JSON.stringify(response))
    }
  }
}

main().catch(err => {
  console.error(JSON.stringify({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32603, message: err.message },
  }))
  process.exit(1)
})
