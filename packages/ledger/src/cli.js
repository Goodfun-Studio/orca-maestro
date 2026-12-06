#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

const LEDGER_DIR = join(homedir(), '.orca-ledger')
const TOKEN_FILE = join(LEDGER_DIR, 'token')
const PORT_FILE = join(LEDGER_DIR, 'port')

const [cmd, ...args] = process.argv.slice(2)

async function main() {
  switch (cmd) {
    case 'start':
      console.log('Starting orca-ledger...')
      const { spawn } = await import('node:child_process')
      spawn('node', [new URL('../src/server.js', import.meta.url).pathname], {
        detached: true,
        stdio: 'ignore',
      }).unref()
      console.log('Started. Check status with: orca-ledger status')
      break

    case 'status':
      try {
        const port = await readFile(PORT_FILE, 'utf-8')
        const token = await readFile(TOKEN_FILE, 'utf-8')
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          headers: { Authorization: `Bearer ${token}` },
        })
        if (response.ok) {
          console.log(`✓ Running on http://127.0.0.1:${port}`)
          console.log(`Token: ${token.slice(0, 16)}...`)
        } else {
          console.log('✗ Not responding')
        }
      } catch (err) {
        console.log('✗ Not running')
      }
      break

    case 'stop':
      console.log('Stopping not implemented yet (kill the process manually)')
      break

    default:
      console.log(`
orca-ledger - 台账守护进程

Commands:
  start     Start the daemon
  status    Check if running
  stop      Stop the daemon

Environment:
  PORT      Override port (default: random)
      `.trim())
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
