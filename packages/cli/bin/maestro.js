#!/usr/bin/env node
// maestro — master 用的命令行（任意 agent 都能 shell 调用）
//
// 身份来源：从 cwd 向上找 .orca-maestro/master.json（多话题映射），
// 或用 --topic / MAESTRO_TOPIC 指定话题。
//
// P1 只做只读命令：context / bots / queue
// dispatch 在 P2 加（写入侧）

import { readFile } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'

const LEDGER_DIR = process.env.ORCA_LEDGER_DIR || join(homedir(), '.orca-ledger')
const MARKER = join('.orca-maestro', 'master.json')
const WORKER_MARKER = join('.orca-maestro', 'line.json')

const argv = process.argv.slice(2)
const cmd = argv[0]
const flags = new Map()
for (let i = 1; i < argv.length; i++) {
  if (argv[i].startsWith('--')) {
    const k = argv[i].slice(2)
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true
    flags.set(k, v)
  }
}
const asJson = flags.get('json') === true
const topicFlag = flags.get('topic') || process.env.MAESTRO_TOPIC || null

const die = (msg) => {
  console.error(`maestro: ${msg}`)
  process.exit(1)
}

// ---------- 身份 ----------

async function readJSON(p) {
  try {
    return JSON.parse(await readFile(p, 'utf-8'))
  } catch {
    return null
  }
}

async function findMarker() {
  let dir = process.cwd()
  for (let i = 0; i < 12; i++) {
    const m = await readJSON(join(dir, MARKER))
    if (m) return { marker: m, dir, kind: 'master' }
    const w = await readJSON(join(dir, WORKER_MARKER))
    if (w) return { marker: w, dir, kind: 'worker' }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return null
}

async function identity() {
  // worker 模式：--token + --line + --topic 显式给出，不依赖 master.json
  const explicitToken = flags.get('token')
  const explicitLine = flags.get('line')
  if (explicitToken && explicitLine) {
    if (!topicFlag) die('worker 模式需要 --topic <topicId>')
    return {
      dir: process.cwd(),
      topicId: topicFlag,
      lineId: explicitLine,
      token: explicitToken,
      entry: {},
      marker: {},
    }
  }

  const found = await findMarker()
  if (!found) {
    die(
      `找不到 ${MARKER}（从 ${process.cwd()} 向上 12 层）。\n` +
        `这不是一个被 maestro 交给 master 的目录；或在外面用 --topic <topicId>。`
    )
  }
  const { marker, dir, kind } = found

  // worker marker（.orca-maestro/line.json）：自带 lineId + lineToken
  if (kind === 'worker') {
    if (!marker.lineId || !marker.lineToken || !marker.topicId) {
      die('.orca-maestro/line.json 缺 lineId/lineToken/topicId')
    }
    return {
      dir,
      kind: 'worker',
      topicId: topicFlag || marker.topicId,
      lineId: marker.lineId,
      token: marker.lineToken,
      entry: marker,
      marker,
    }
  }

  const topics = marker.topics || {}
  const ids = Object.keys(topics)
  const topicId = topicFlag || marker.default || (ids.length === 1 ? ids[0] : null)

  if (!topicId) {
    die(`master.json 里有 ${ids.length} 个话题，必须用 --topic 指定：${ids.join(', ')}`)
  }
  const entry = topics[topicId]
  if (!entry?.token) {
    die(`master.json 里没有话题 ${topicId} 的 token（现有：${ids.join(', ') || '无'}）`)
  }
  return { dir, topicId, token: entry.token, entry, marker }
}

// ---------- 台账 ----------

async function ledgerBase() {
  const port = (await readFile(join(LEDGER_DIR, 'port'), 'utf-8').catch(() => '')).trim()
  if (!port) die('读不到台账端口（~/.orca-ledger/port）。台账没启动？')
  return `http://127.0.0.1:${port}`
}

async function ledgerGet(path, token) {
  const base = await ledgerBase()
  const res = await fetch(`${base}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  })
  const text = await res.text()
  if (!res.ok) die(`台账 ${res.status}：${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : {}
}

async function ledgerPost(path, token, body, attempts = 3) {
  const base = await ledgerBase()
  let lastErr = ''
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(15000),
      })
      const text = await res.text()
      if (res.ok) return text ? JSON.parse(text) : {}
      if (res.status >= 400 && res.status < 500) die(`台账 ${res.status}：${text.slice(0, 300)}`)
      lastErr = `${res.status}: ${text.slice(0, 200)}`
    } catch (err) {
      lastErr = err.message
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 800 * (i + 1)))
  }
  die(`台账不可达（已重试 ${attempts} 次）：${lastErr}\n先用 orca-ledger status 看看，或稍后重跑。`)
}

// ---------- 命令 ----------

async function cmdContext() {
  const { dir, topicId, entry, marker } = await identity()
  const out = {
    cwd: process.cwd(),
    masterDir: dir,
    topicId,
    groupId: entry.groupId || '',
    projectId: entry.projectId || '',
    chatId: entry.chatId || '',
    topics: Object.keys(marker.topics || {}),
    default: marker.default || null,
  }
  if (asJson) return console.log(JSON.stringify(out, null, 2))
  console.log(`topic    ${out.topicId}`)
  console.log(`group    ${out.groupId || '-'}`)
  console.log(`project  ${out.projectId || '-'}`)
  console.log(`chat     ${out.chatId || '-'}`)
  console.log(`同一 bot 上的其他话题：${out.topics.filter((t) => t !== topicId).join(', ') || '无'}`)
}

async function cmdBots() {
  const id = await identity()
  const { topicId, token, entry } = id
  const groupId = entry.groupId || ''
  const members = (await readJSON(join(LEDGER_DIR, 'group-members', `${encodeURIComponent(groupId)}.json`))) || []

  const topic = await ledgerGet(`/topic/${topicId}`, token)
  const selfId = topic?.topic?.masterBotId || ''

  // 忙碌状态：读台账所有话题的线（master token 只能读本话题，所以用插件刷的 busy 快照）
  const busyMap = (await readJSON(join(LEDGER_DIR, 'group-members', `${encodeURIComponent(groupId)}.busy.json`))) || {}

  const workers = members
    .filter((m) => m.botId !== selfId)
    .map((m) => ({
      botId: m.botId,
      botName: m.botName,
      purpose: m.purpose || '',
      busy: busyMap[m.botId] || null,
    }))

  if (asJson) return console.log(JSON.stringify({ topicId, groupId, workers }, null, 2))
  if (!workers.length) {
    console.log(`群组 ${groupId || '(未知)'} 里没有可派的 worker。`)
    return
  }
  for (const w of workers) {
    const state = w.busy ? `忙 · ${w.busy.lineId}` : '空闲'
    const who = (w.purpose || '-').replace(/\s+/g, ' ').slice(0, 46)
    console.log(`${w.botId}\t${w.botName}\t${state}\t${who}`)
  }
  console.log('')
  console.log('按角色选人。目标 bot 忙没关系——那条线会自动排队，等它空下来再跑。')
}

async function cmdQueue() {
  const { topicId, token } = await identity()
  const data = await ledgerGet(`/topic/${topicId}`, token)
  const lines = (data.lines || []).map((l) => ({
    lineId: l.id,
    bot: l.botName || l.botId || '',
    status: l.status,
    rejectCount: l.rejectCount || 0,
    evidence: (l.evidence || []).length,
  }))
  const out = { topicId, topicStatus: data.topic?.status, lines }
  if (asJson) return console.log(JSON.stringify(out, null, 2))
  console.log(`话题 ${topicId} · ${out.topicStatus}`)
  if (!lines.length) return console.log('（还没有线）')
  for (const l of lines) {
    console.log(
      `${l.lineId.padEnd(24)} ${String(l.status).padEnd(10)} ${l.bot || '-'}` +
        (l.rejectCount ? `  打回 ${l.rejectCount}` : '') +
        (l.evidence ? `  证据 ${l.evidence}` : '')
    )
  }
}

async function cmdDispatch() {
  const { topicId, token, entry } = await identity()

  const lineId = flags.get('line')
  const botId = flags.get('bot')
  const spec = flags.get('spec')
  const projectId = flags.get('project') || entry.projectId
  const target = String(flags.get('target') || 'worktree')
  const prRaw = flags.get('pr')
  const pr = prRaw === undefined ? null : Number(prRaw)
  // --acceptance 可重复；也支持 --acceptance-file 每行一条
  const acc = []
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--acceptance') acc.push(argv[i + 1])
  }

  if (!lineId) die('缺少 --line <lineId>')
  if (!botId) die('缺少 --bot <botId>（用 maestro bots 查）')
  if (!spec) die('缺少 --spec "<任务说明>"')
  if (!acc.length) die('缺少 --acceptance "<可验证标准>"（可重复）')
  if (!projectId) die('master.json 里没有 projectId，也没传 --project')

  const workers = await (async () => {
    const p = join(LEDGER_DIR, 'group-members', `${encodeURIComponent(entry.groupId || '')}.json`)
    return (await readJSON(p)) || []
  })()
  const bot = workers.find((w) => w.botId === botId || w.botName === botId)
  if (!bot) die(`--bot 不在本群成员里：${botId}（先跑 maestro bots）`)

  const res = await ledgerPost(`/topic/${topicId}/dispatch`, token, {
    lineId,
    botId: bot.botId,
    botName: bot.botName,
    role: '',
    spec,
    acceptance: acc,
    agent: flags.get('agent') || 'pi',
    projectId,
    target,
    pr: target === 'pr' ? pr : null,
    repo: String(flags.get('repo') || ''),
  })

  if (asJson) return console.log(JSON.stringify({ topicId, lineId, ...res }, null, 2))
  const what = target === 'pr' ? `PR #${pr}` : target === 'none' ? '（无工作区，用它自己的工具）' : 'worktree'
  console.log(`已申报 ${lineId} → ${bot.botName} · ${what}（插件会在数秒内执行）`)
}

async function cmdReport() {
  const id = await identity()
  const lineId = flags.get('line') || id.lineId
  const token = flags.get('token') || id.token
  const topicId = topicFlag || id.topicId
  if (!lineId) die('认不出 lineId：请在 worktree 里跑，或用 --line')
  if (!token) die('认不出 token：请在 worktree 里跑，或用 --token')
  if (!topicId) die('认不出 topicId：请在 worktree 里跑，或用 --topic')

  const outcome = flags.get('outcome') || 'ok'
  const summary = flags.get('summary')
  if (!summary) die('缺少 --summary "<做了什么 / 怎么证明>"')
  if (!['ok', 'failed'].includes(outcome)) die('--outcome 只能是 ok 或 failed')

  const evidence = []
  const commands = []
  for (let i = 1; i < argv.length - 1; i++) {
    if (argv[i] === '--evidence') evidence.push(argv[i + 1])
    if (argv[i] === '--command') commands.push(argv[i + 1])
  }

  const res = await ledgerPost(`/topic/${topicId}/line/${lineId}/report`, token, {
    outcome,
    summary,
    evidence,
    commands,
  })
  if (asJson) return console.log(JSON.stringify({ topicId, lineId, ...res }, null, 2))
  console.log(`已回报 ${lineId}（${outcome}）`)
}

function usage() {
  console.log(`maestro — master 的命令行

用法：
  maestro context             看本话题身份（topicId / group / project / chat）
  maestro bots                看本群可派的 worker
  maestro queue               看本话题的线与状态
  maestro dispatch            申报一条线（只排队，插件建 worktree）
      --line <id> --bot <id|名字> --spec "..." --acceptance "..." [--acceptance "..."]
      [--target worktree|pr|none] [--pr <n>] [--repo owner/name]
  maestro report              回报一条线（worker 用）
      cd 进派给你的 worktree 后直接跑（身份从 .orca-maestro/line.json 读，无需传 token）
      --summary "..." [--outcome ok|failed] [--evidence <path>]... [--command "<命令>"]...
      （显式覆盖身份可用 --topic/--line/--token）

通用：
  --topic <topicId>           指定话题（缺省用 master.json 的 default）
  --json                      机器可读输出

身份文件：从 cwd 向上找 .orca-maestro/master.json`)
}

// ---------- 入口 ----------

const main = async () => {
  switch (cmd) {
    case 'context': return cmdContext()
    case 'bots': return cmdBots()
    case 'queue': return cmdQueue()
    case 'dispatch': return cmdDispatch()
    case 'report': return cmdReport()
    case undefined:
    case '-h':
    case '--help':
    case 'help': return usage()
    default:
      console.error(`maestro: 未知命令 ${cmd}`)
      usage()
      process.exit(1)
  }
}

main().catch((err) => {
  console.error(`maestro: ${err.message}`)
  process.exit(1)
})
