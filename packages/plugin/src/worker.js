import { readFile, writeFile, mkdir, copyFile, rename, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { BOT_TEMPLATES, findTemplate, templateToArgs } from './bot-templates.js'

const LEDGER_DIR = join(homedir(), '.orca-ledger')

// ============================================================
// Ledger 客户端（插件 worker 有完整 Node 权限，HTTP 直连）
// ============================================================

async function ledger() {
  const port = (await readFile(join(LEDGER_DIR, 'port'), 'utf-8')).trim()
  const token = (await readFile(join(LEDGER_DIR, 'token'), 'utf-8')).trim()
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  }
  return {
    port,
    async call(path, options = {}) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        ...options,
        headers: { ...headers, ...(options.headers || {}) },
        signal: AbortSignal.timeout(10000),
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`ledger ${res.status}: ${text.slice(0, 300)}`)
      return text ? JSON.parse(text) : {}
    },
  }
}

// Orca CLI：插件 worker 有完整 Node 权限，用它拿真实 bot 列表 / 提议新 bot
const ORCA_BIN_CANDIDATES = [
  process.env.ORCA_CLI,
  '/Applications/Orca.app/Contents/Resources/bin/orca',
].filter(Boolean)

async function orcaCli(args, timeoutMs = 20000, extraEnv = null) {
  const { execFile } = await import('node:child_process')
  const bins = [...ORCA_BIN_CANDIDATES, 'orca']
  const errors = []
  for (const bin of bins) {
    try {
      // Orca CLI 有些子命令会内部再 spawn `orca`，所以把它所在目录塞进 PATH
      const dir = bin.includes('/') ? dirname(bin) : ''
      const base = { ...process.env, ...(extraEnv || {}) }
      const env = dir ? { ...base, PATH: `${dir}:${base.PATH || ''}` } : base
      return await new Promise((resolve, reject) => {
        execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env }, (err, stdout) => {
          if (err) return reject(new Error(`${bin}: ${err.message}`))
          try {
            resolve(JSON.parse(stdout))
          } catch {
            resolve({ raw: stdout })
          }
        })
      })
    } catch (err) {
      errors.push(err.message)
    }
  }
  throw new Error(`orca CLI 不可用。尝试过：\n${errors.join('\n')}`)
}

/** Orca 里真实的 bot 列表（形状做防御式映射，不同版本字段可能不同） */
async function listOrcaBots() {
  try {
    const res = await orcaCli(['bot', 'list', '--json'])
    const bots = res?.result?.bots ?? res?.bots ?? []
    return bots.map((b) => ({
      botId: b.id ?? b.botId ?? b.name,
      botName: b.name ?? b.displayName ?? b.id,
      purpose: b.purpose ?? b.specialty ?? b.description ?? '',
      agent: b.agent ?? '',
      exists: true,
    }))
  } catch (err) {
    return []
  }
}

/** 读 roles/*.md 的可用角色 */
async function listRoles() {
  const { readdir } = await import('node:fs/promises')
  try {
    const dir = fileURLToPath(new URL('../roles/', import.meta.url))
    const files = await readdir(dir)
    return files.filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''))
  } catch {
    return []
  }
}

async function ledgerStatus() {
  try {
    const port = (await readFile(join(LEDGER_DIR, 'port'), 'utf-8')).trim()
    const token = (await readFile(join(LEDGER_DIR, 'token'), 'utf-8')).trim()
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    })
    return { running: res.ok, port }
  } catch {
    return { running: false }
  }
}

async function startLedgerProcess() {
  const status = await ledgerStatus()
  if (status.running) return { ...status, alreadyRunning: true }

  // 优先用全局 CLI（插件装在 ~/Library/... 下，源码目录不在快照里）
  const candidates = [
    { bin: process.env.ORCA_LEDGER_BIN || 'orca-ledger', args: ['start'] },
    {
      // 开发时：插件目录旁边就是 ledger 包
      bin: process.execPath,
      args: [fileURLToPath(new URL('../../ledger/src/server.js', import.meta.url))],
    },
  ]

  const tried = []
  for (const { bin, args } of candidates) {
    try {
      const child = spawn(bin, args, {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env },
      })
      child.on('error', () => {})
      child.unref()
    } catch (err) {
      tried.push(`${bin}: ${err.message}`)
      continue
    }

    // CLI 只是转手拉起守护进程，等端口文件 + /health 就绪
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 300))
      const check = await ledgerStatus()
      if (check.running) return check
    }
    tried.push(`${bin}: 12 秒内未就绪`)
  }

  throw new Error(
    `起不来。先装一次：npm i -g <repo>/packages/ledger（或用 npm link），确认 shell 里 \`orca-ledger status\` 可用。\n尝试过：\n${tried.join('\n')}`
  )
}

// ============================================================
// 群组（Orca bot group）：组织 = 群组
// 群组没有独立 id，只暴露「每个成员各自的成员聊天 id」，所以用标题认群
// ============================================================

const GROUP_PREFIX = 'bot-group'

/** 读 JSON，失败返回 null */
async function readJsonFile(p) {
  try {
    return JSON.parse(await readFile(p, 'utf-8'))
  } catch {
    return null
  }
}

/** bot 的目录：~/.orca/bots/<slug>/，用 bot.json 里的 id/name 对上 */
async function findBotDir(botId, botName) {
  const { readdir } = await import('node:fs/promises')
  const root = join(homedir(), '.orca', 'bots')
  let dirs = []
  try {
    dirs = await readdir(root, { withFileTypes: true })
  } catch {
    return null
  }
  for (const d of dirs) {
    if (!d.isDirectory() || d.name.startsWith('group-')) continue
    const meta = await readFile(join(root, d.name, 'bot.json'), 'utf-8').catch(() => null)
    if (!meta) continue
    let m
    try {
      m = JSON.parse(meta)
    } catch {
      continue
    }
    if (m.id !== botId && m.name !== botName) continue
    return join(root, d.name)
  }
  return null
}

async function botSoul(botId, botName) {
  const dir = await findBotDir(botId, botName)
  if (!dir) return ''
  return (await readFile(join(dir, 'SOUL.md'), 'utf-8').catch(() => '')) || ''
}

/** 扫所有 bot 的聊天，聚出群组：{ title: { title, members:[{botName, chatId}] } } */
async function listGroups() {
  let bots = []
  try {
    bots = await listOrcaBots()
  } catch {
    return {}
  }
  const groups = {}
  for (const b of bots) {
    let chats = []
    try {
      const res = await orcaCli(['bot', 'chats', '--bot', b.botName, '--json'])
      chats = res?.result?.chats ?? res?.chats ?? []
    } catch {
      continue
    }
    for (const c of chats) {
      if (!String(c.id).startsWith(GROUP_PREFIX)) continue
      const g = (groups[c.title] ||= { title: c.title, members: [] })
      g.members.push({ botId: b.botId, botName: b.botName, purpose: b.purpose || '', chatId: c.id })
    }
  }
  // 顺手把成员落盘，给 maestro CLI 读（CLI 只有 master token，读不到台账的 /bots）
  try {
    const { mkdir, writeFile } = await import('node:fs/promises')
    const dir = join(LEDGER_DIR, 'group-members')
    await mkdir(dir, { recursive: true })
    // 每个 bot 当前在飞的线（给 master 看 ETA，不是用来改派的）
    const busy = {}
    try {
      const l = await ledger()
      const { topicIds } = await l.call('/topics')
      for (const t of topicIds) {
        const { lines } = await l.call(`/topic/${t}`)
        for (const line of lines || []) {
          if (!['dispatched', 'running'].includes(line.status)) continue
          if (line.botId && !busy[line.botId]) {
            busy[line.botId] = { topicId: t, lineId: line.id }
          }
        }
      }
    } catch {}

    for (const g of Object.values(groups)) {
      const key = encodeURIComponent(`group:${g.title}`)
      await writeFile(
        join(dir, `${key}.json`),
        JSON.stringify(g.members.map((m) => ({ botId: m.botId, botName: m.botName, purpose: m.purpose || '' })), null, 2)
      )
      const mine = {}
      for (const m of g.members) if (busy[m.botId]) mine[m.botId] = busy[m.botId]
      await writeFile(join(dir, `${key}.busy.json`), JSON.stringify(mine, null, 2))
    }
  } catch (err) {
    // 刷不进去不影响主流程
  }

  return groups
}

/** 话题级里程碑播报（line 级不播）；受群组 announce 开关控制 */
async function announceForTopic(topicId, subject, body) {
  try {
    const l = await ledger()
    const { topic } = await l.call(`/topic/${topicId}`)
    if (!topic?.groupId) return { ok: false, reason: 'no group' }
    const { groups } = await l.call('/groups')
    const group = groups.find((g) => g.groupId === topic.groupId)
    if (!group || group.announce === false) return { ok: false, reason: 'announce off' }
    const orgId = `group:${group.title}`
    return await announce(orgId, subject, body)
  } catch (err) {
    return { ok: false, reason: err.message }
  }
}

/** 往群里发一条（会唤醒收件人；用 master 收，尽量少唤醒） */
async function announce(orgId, subject, body) {
  try {
    const l = await ledger()
    const { orgs } = await l.call('/orgs')
    const org = orgs.find((o) => o.orgId === orgId)
    if (!org) return { ok: false, reason: 'org not found' }

    const groups = await listGroups()
    const title = org.name || String(orgId).replace(/^group:/, '')
    const group = groups[title]
    if (!group) return { ok: false, reason: `群组「${title}」不存在` }

    const member = group.members.find((m) => m.botId === org.masterBotId) || group.members[0]
    if (!member) return { ok: false, reason: '群组没有成员' }

    await orcaCli([
      'orchestration', 'send',
      '--to', `bot:${member.botName}`,
      '--chat', member.chatId,
      '--type', 'handoff',
      '--subject', subject,
      '--body', body,
      '--json',
    ])
    return { ok: true, to: member.botName }
  } catch (err) {
    return { ok: false, reason: err.message }
  }
}

// ============================================================
// 派活：orca worktree create（嵌套在项目 main 下）+ 写标记文件
// ============================================================

/** 这个 bot 当前有没有在飞的线（dispatched / running） */
async function busyLineOf(l, botId, exceptTopicId = '') {
  const { topicIds } = await l.call('/topics')
  for (const t of topicIds) {
    if (t === exceptTopicId) continue
    try {
      const { lines } = await l.call(`/topic/${t}`)
      const busy = (lines || []).find(
        (x) => x.botId === botId && ['dispatched', 'running'].includes(x.status)
      )
      if (busy) return { topicId: t, lineId: busy.id }
    } catch {}
  }
  return null
}

/** 项目的 main worktree 路径（作为新建 worktree 的 parent） */
async function mainWorktreeOf(projectId) {
  const res = await orcaCli(['worktree', 'ps', '--json'])
  const list = res?.result?.worktrees ?? res?.worktrees ?? []
  const main = list.find((w) => w.repoId === projectId && w.isMainWorktree)
  return main?.path || ''
}

/** 建一条线的 worktree（嵌套在该项目的 main 下），返回 { id, path, parentWorktreeId } */
async function createLineWorktree({ projectId, topicId, lineId, prompt, agent, launchAgent = true, extraArgs = [] }) {
  const parentPath = await mainWorktreeOf(projectId)
  if (!parentPath) throw new Error(`找不到项目 ${projectId} 的 main worktree`)

  const baseName = `${String(topicId).replace(/^topic-/, '')}-${lineId}`
  const taken = new Set(
    ((await orcaCli(['worktree', 'ps', '--json']))?.result?.worktrees ?? []).map((w) => w.displayName)
  )
  let name = baseName
  for (let i = 2; taken.has(name) && i < 20; i++) name = `${baseName}-${i}`

  const res = await orcaCli(
    [
      'worktree', 'create',
      '--repo', `id:${projectId}`,
      '--name', name,
      '--parent-worktree', `path:${parentPath}`,
      ...(launchAgent ? ['--agent', agent || 'pi', '--prompt', prompt] : []),
      ...extraArgs,
      '--json',
    ],
    180000
  )
  const wt = res?.result?.worktree
  if (!wt?.path) {
    throw new Error(`worktree 创建失败：${JSON.stringify(res).slice(0, 300)}`)
  }
  return { id: wt.id, path: wt.path, parentWorktreeId: wt.parentWorktreeId || '', name }
}

async function dispatchLine(orca, { projectId, topicId, lineId, botId, botName, role, spec, acceptance, agent, mode = 'bot', target = 'worktree', pr = null, repo = '' }) {
  const l = await ledger()

  const useMode = mode === 'agent' ? 'agent' : 'bot'
  const useTarget = ['worktree', 'pr', 'none'].includes(target) ? target : 'worktree'
  if (useTarget === 'pr' && !pr) throw new Error('target=pr 需要 pr 号')

  // bot 模式：同一 bot 一次只跑一条线（cwd 共享，并行会踩）。
  // 这里只做执行前的最后一道保险：正常路径由队列按 bot 排队，不会走到这。
  if (useMode === 'bot') {
    const busy = await busyLineOf(await ledger(), botId, topicId)
    if (busy) {
      throw new Error(`${botName || botId} 正忙（${busy.lineId}），应由队列排队而不是直接派`)
    }
  }

  // 1. 台账建线 → 拿 per-dispatch token
  const created = await l.call(`/topic/${topicId}/line`, {
    method: 'POST',
    body: JSON.stringify({
      id: lineId,
      topicId,
      botId,
      botName,
      role,
      target: useTarget,
      pr: useTarget === 'pr' ? Number(pr) : null,
      repo: repo || '',
      spec,
      acceptance,
      status: 'draft',
    }),
  })

  // 2. 人格：优先用这个 bot 自己的 SOUL.md，其次 roles/<role>.md 兜底
  let soul = await botSoul(botId, botName)
  if (!soul && role) {
    soul = await readFile(
      fileURLToPath(new URL(`../roles/${role}.md`, import.meta.url)),
      'utf-8'
    ).catch(() => '')
  }

  // 3. 建 worktree 并拉起 agent（prompt 里告知 lineId）
  const prompt = [
    soul ? `## 你的身份\n\n你是 **${botName || botId}**。\n\n${soul}` : '',
    `## 任务（line: ${lineId}）`,
    spec,
    '',
    '## 验收标准（逐条必须可验证）',
    ...acceptance.map((a, i) => `${i + 1}. ${a}`),
    '',
    '## 回报纪律',
    `完成或卡住后，必须调用 MCP 工具 \`maestro_report\`（lineId="${lineId}"）。`,
    '不回报即视为未完成，这条线会一直停在 running。',
    'summary 不能为空，evidence 用绝对路径，commands 写你实际跑过的命令。',
  ].filter(Boolean).join('\n')

  // 3. 按 target 决定要不要工作区
  let wt = { id: '', path: '', parentWorktreeId: '', name: '' }
  if (useTarget !== 'none') {
    const extraArgs = useTarget === 'pr' ? ['--pr', String(pr)] : []
    wt = await createLineWorktree({
      projectId,
      topicId,
      lineId,
      prompt,
      agent: agent || 'pi',
      launchAgent: useMode === 'agent',
      extraArgs,
    })

    // 身份文件：让 bot/agent 在 worktree 里能自动认领
    const markerDir = join(wt.path, '.orca-maestro')
    await mkdir(markerDir, { recursive: true })
    await copyFile(fileURLToPath(new URL('./mcp-server.js', import.meta.url)), join(markerDir, 'mcp-server.js'))
    await writeFile(
      join(markerDir, 'line.json'),
      JSON.stringify({ topicId, lineId, lineToken: created.token, role, acceptance }, null, 2),
      { mode: 0o600 }
    )
    await writeFile(join(markerDir, '.gitignore'), '*\n').catch(() => {})

    await l.call(`/topic/${topicId}/line/${lineId}/dispatch`, {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: wt.id,
        path: wt.path,
        parentWorktreeId: wt.parentWorktreeId,
      }),
    }).catch(() => {})
  } else {
    await l.call(`/topic/${topicId}/line/${lineId}/dispatch`, {
      method: 'POST',
      body: JSON.stringify({ workspaceId: '', path: null }),
    }).catch(() => {})
  }

  let chatId = ''
  if (useMode === 'bot') {
    const head = [
      `你被派了一条线。`,
      '',
      `- topicId: \`${topicId}\``,
      `- lineId: \`${lineId}\``,
    ]
    if (useTarget === 'worktree') {
      head.push(`- worktree: \`${wt.path}\``, `- 分支: \`${wt.name}\``)
    } else if (useTarget === 'pr') {
      head.push(
        `- 仓库: \`${repo || '(由项目决定)'}\``,
        `- PR: **#${pr}**`,
        `- worktree: \`${wt.path}\`（只是**关联**了这个 PR，分支从 main 起的，不是 PR 分支）`
      )
    } else {
      head.push('- 不需要本地工作区：用你自己的工具/连接器完成')
    }

    const how = useTarget === 'worktree'
      ? [
          '1. `cd` 进上面那个 worktree 再干活',
          '2. 只改任务范围内的文件；补测试；跑验收标准里写明的命令',
          '3. 不 push、不合并',
        ]
      : useTarget === 'pr'
        ? [
            '1. `gh pr diff ${pr}`、`gh pr view ${pr}` 看变更与讨论（不需要 checkout）',
            '2. 要读具体文件时：`cd` 进 worktree 后 `gh pr checkout ${pr}`，再读文件定位',
            '3. 每条意见必须落到 file:line 并说明理由；**不要 push、不要自己合并**',
            '4. 评论 PR 属于对外动作，没被明确授权时先只回报结论',
          ]
        : [
            '1. 不需要 checkout 代码；用你自己的工具查',
            '2. 结论里写清数据来源与时间窗',
          ]

    const tail = useTarget === 'none'
      ? ['干完后回报（不需要 worktree，所以用显式身份）：',
         `  maestro report --topic ${topicId} --line ${lineId} --token ${created.token} \\`,
         '    --summary "做了什么 + 怎么证明" [--evidence <path>] [--command "<命令>"]']
      : ['干完在这个 worktree 里跑：',
         '  maestro report --summary "做了什么 + 怎么证明它对" \\',
         '    --evidence <文件绝对路径> --command "<实际跑过的命令>"',
         '（身份自动从 `.orca-maestro/line.json` 读，不需要 token）']

    const body = [
      ...head,
      '',
      '## 任务',
      spec,
      '',
      '## 验收标准（逐条必须可验证）',
      ...acceptance.map((a, i) => `${i + 1}. ${a}`),
      '',
      '## 怎么做',
      ...how,
      '',
      ...tail,
      '',
      '不回报 = 这条线一直停在 dispatched。',
    ].join('\n')

    chatId = await createTopicChat({
      orca,
      projectId,
      botName,
      subject: `${lineId} · ${spec.slice(0, 40)}`,
      body,
    }).catch(() => '')
  }

  return {
    workspaceId: wt.id,
    lineId,
    path: wt.path,
    parentWorktreeId: wt.parentWorktreeId,
    name: wt.name,
    mode: useMode,
    chatId,
  }
}

// ============================================================
// master.json：一个 bot 承载多个话题的身份映射（原子写 + 文件锁）
// ============================================================

const MARKER_LOCK_RETRY = 40
const MARKER_LOCK_WAIT = 50

async function withFileLock(file, fn) {
  const { open } = await import('node:fs/promises')
  const lock = `${file}.lock`
  let handle = null
  for (let i = 0; i < MARKER_LOCK_RETRY; i++) {
    try {
      handle = await open(lock, 'wx')
      break
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      await new Promise((r) => setTimeout(r, MARKER_LOCK_WAIT))
    }
  }
  if (!handle) throw new Error(`拿不到锁：${lock}（另一个开题还在写？）`)
  try {
    return await fn()
  } finally {
    await handle.close().catch(() => {})
    await rm(lock, { force: true }).catch(() => {})
  }
}

/** 把话题登记进 master.json：追加 topics[id]，并把 default 指向它 */
async function writeMasterMarker(botDir, topicId, entry) {
  const dir = join(botDir, '.orca-maestro')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'master.json')

  return await withFileLock(file, async () => {
    const prev = (await readJsonFile(file)) || {}
    const next = {
      topics: { ...(prev.topics || {}), [topicId]: entry },
      default: topicId,
    }
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
    await rename(tmp, file)
    // 顺手让 .orca-maestro 不进 git
    await writeFile(join(dir, '.gitignore'), '*\n').catch(() => {})
    return next
  })
}

// ============================================================
// 派活队列轮询：master 只能申报，插件 worker 才是动手的人
// （agent 拿不到 workspace.create，所以必须由这里代劳）
// ============================================================

const POLL_MS = 3000
let pollTimer = null
let polling = false

async function pollDispatchQueue(orca) {
  if (polling) return
  polling = true
  try {
    const l = await ledger()
    const { pending } = await l.call('/dispatch/pending')
    for (const { topicId, request } of pending) {
      const base = `/dispatch/${topicId}/${request.id}`

      // 容量约束：同一 bot 一次只跑一条线。忙就留 pending（排队），不拒绝、不改派
      const busy = await busyLineOf(l, request.botId, topicId).catch(() => null)
      if (busy) {
        orca.log(
          `queued ${request.lineId}: ${request.botName || request.botId} 正忙（${busy.lineId}）`
        )
        continue
      }

      // 先领，避免并发重复执行
      try {
        await l.call(`${base}/claim`, { method: 'POST', body: '{}' })
      } catch {
        continue
      }

      try {
        const res = await dispatchLine(orca, {
          projectId: request.projectId,
          topicId,
          lineId: request.lineId,
          botId: request.botId,
          botName: request.botName,
          role: request.role,
          spec: request.spec,
          acceptance: request.acceptance,
          agent: request.agent,
          mode: request.mode,
          target: request.target,
          pr: request.pr,
          repo: request.repo,
        })
        await l.call(`${base}/done`, {
          method: 'POST',
          body: JSON.stringify({ workspaceId: res.workspaceId, path: res.path }),
        })
        orca.log(`dispatched ${request.lineId} (master 申报) → ${res.path}`)
        // 线级事件不播报（只在话题级里程碑播报，避免刷屏 + 省 token）
      } catch (err) {
        await l.call(`${base}/fail`, {
          method: 'POST',
          body: JSON.stringify({ error: err.message }),
        }).catch(() => {})
        orca.log(`dispatch failed ${request.lineId}: ${err.message}`)
      }
    }
  } catch (err) {
    // ledger 没起来时静默，别刷日志
  } finally {
    polling = false
  }
}

// ============================================================
// 台账守护 + 静默告警
// ============================================================

const WATCHDOG_EVERY_MS = 15000
const STALE_MINUTES = 20          // 一条线 dispatched/running 超过这么久算静默
const STALE_SCAN_EVERY_MS = 60000

let watchdogBusy = false
let staleScanBusy = false

/** 用户手动停了台账就别自动拉起；手动启动会清掉这个标记 */
async function ledgerWatchdog(orca) {
  if (watchdogBusy) return
  watchdogBusy = true
  try {
    const manualStop = await orca.storage.get('ledger.manualStop').catch(() => false)
    if (manualStop) return

    const st = await ledgerStatus()
    if (st.running) return

    orca.log('ledger 不在，尝试拉起…')
    try {
      const res = await startLedgerProcess()
      orca.log(`ledger 已恢复（${res.port}）`)
      await orca.host.call('notifications.show', {
        title: 'Maestro',
        body: `台账曾中断，已自动拉起（${res.port}）`,
      })
    } catch (err) {
      orca.log(`ledger 拉起失败：${err.message}`)
    }
  } catch {
  } finally {
    watchdogBusy = false
  }
}

/** 静默线扫描：dispatched/running 太久没动静 → 状态栏 + 通知（每条只提醒一次） */
async function scanStaleLines(orca) {
  if (staleScanBusy) return
  staleScanBusy = true
  try {
    const l = await ledger()
    const { topicIds } = await l.call('/topics')
    const now = Date.now()
    const stale = []
    for (const t of topicIds) {
      const { lines } = await l.call(`/topic/${t}`)
      for (const line of lines || []) {
        if (!['dispatched', 'running'].includes(line.status)) continue
        const since = line.dispatchedAt || line.createdAt || 0
        if (!since) continue
        const mins = Math.round((now - since) / 60000)
        if (mins >= STALE_MINUTES) stale.push({ topicId: t, lineId: line.id, mins, bot: line.botName || '' })
      }
    }

    if (stale.length) {
      orca.log(`静默线 ${stale.length} 条：` + stale.map((x) => `${x.lineId}(${x.mins}m)`).join(', '))
    }

    const notifiedKey = 'staleNotified'
    const notified = (await orca.storage.get(notifiedKey).catch(() => null)) || {}
    for (const s of stale) {
      const k = `${s.topicId}/${s.lineId}`
      const prev = notified[k]
      // 同一条线 20 分钟内不重复提醒
      if (prev && now - prev < 20 * 60 * 1000) continue
      notified[k] = now
      await orca.host.call('notifications.show', {
        title: 'Maestro',
        body: `${s.lineId}（${s.bot || 'worker'}）已 ${s.mins} 分钟没回报，可能卡住了`,
      }).catch(() => {})
    }
    // 清掉已不再静默的记录
    for (const k of Object.keys(notified)) {
      if (!stale.find((s) => `${s.topicId}/${s.lineId}` === k)) delete notified[k]
    }
    await orca.storage.set(notifiedKey, notified).catch(() => {})

    await orca.host.call('statusBar.update', {
      id: 'needs-you',
      text: stale.length ? `Master ⚠${stale.length}` : 'Maestro',
      tone: stale.length ? 'warning' : 'neutral',
    }).catch(() => {})
  } catch {
  } finally {
    staleScanBusy = false
  }
}

// ============================================================
// 收件箱：普通会话里聊出话题后，用文件投递（普通会话没有 token）
// 目录：~/.orca-maestro/inbox → 插件校验并执行 → done/ 或 failed/
// ============================================================

const INBOX_ROOT = join(homedir(), '.orca-maestro')
const INBOX_DIR = join(INBOX_ROOT, 'inbox')
const INBOX_RESULT = join(INBOX_ROOT, 'last-result.json')
const DONE_DIR = join(INBOX_DIR, 'done')
const FAILED_DIR = join(INBOX_DIR, 'failed')

async function firstGitProject(orca) {
  const res = await orca.host.call('project.list', {})
  return res.projects.find((p) => p.kind === 'git' && !p.hidden) || null
}

/** 插件进程没有会话身份，发 orchestration 消息需要借一个终端 handle */
async function ensureSenderTerminal(orca, projectId) {
  const mainPath = await mainWorktreeOf(projectId)
  const list = await orca.host.call('workspace.list', {})
  const ws = list.workspaces.find((w) => w.path === mainPath)
  if (!ws) throw new Error(`找不到项目主工作区（${mainPath || projectId}）`)

  const key = `sender:${ws.id}`
  const cached = await orca.storage.get(key)
  const tl = await orca.host.call('terminal.list', { workspaceId: ws.id }).catch(() => null)
  if (cached && tl?.terminals?.some((t) => t.id === cached)) return cached

  let handle = tl?.terminals?.[0]?.id
  if (!handle) {
    const created = await orca.host.call('terminal.create', { workspaceId: ws.id, title: 'maestro' })
    handle = created.terminalId
  }
  await orca.storage.set(key, handle)
  return handle
}

/** 在 master bot 上开一个专属 chat：返回 chatId（靠前后 chats diff 认出来） */
async function createTopicChat({ orca, projectId, botName, subject, body }) {
  const chatsOf = async () => {
    const res = await orcaCli(['bot', 'chats', '--bot', botName, '--json'])
    return (res?.result?.chats ?? res?.chats ?? []).map((c) => ({ id: c.id, title: c.title }))
  }
  const before = new Set((await chatsOf().catch(() => [])).map((c) => c.id))

  // 插件没有会话身份：借一个终端 handle，并剥掉可能继承来的 session 变量
  const env = { ...process.env }
  delete env.ORCA_AGENT_SESSION_ID
  delete env.ORCA_SESSION_ID
  delete env.ORCA_STRUCTURED_SESSION

  try {
    const from = await ensureSenderTerminal(orca, projectId)
    await orcaCli(
      [
        'orchestration', 'send',
        '--to', `bot:${botName}`,
        '--chat', 'new',
        '--type', 'handoff',
        '--subject', subject,
        '--body', body,
        '--from', from,
        '--json',
      ],
      60000,
      env
    )
  } catch (err) {
    console.error(`[maestro] send 到 ${botName} 失败：${err.message}`)
    return ''
  }

  for (let i = 0; i < 30; i++) {
    const after = await chatsOf().catch(() => [])
    const fresh = after.filter((c) => !before.has(c.id))
    if (fresh.length) return fresh[fresh.length - 1].id
    await new Promise((r) => setTimeout(r, 400))
  }
  const all = await chatsOf().catch(() => [])
  const byTitle = all.filter((c) => String(c.title || '').includes(subject.slice(0, 12)))
  if (byTitle.length) return byTitle[byTitle.length - 1].id
  console.error(`[maestro] 没能认出 ${botName} 上新建的 chat（subject=${subject}）`)
  return ''
}

/** 开题：建 topic + 在 master bot 上开专属 chat + 写 master.json + 投递三要素 */
async function openTopicForGroup(orca, { groupId, projectId, goal, boundaries, acceptance }) {
  const l = await ledger()
  const { groups } = await l.call('/groups')
  const group = groups.find((g) => g.groupId === groupId)
  if (!group) throw new Error(`群组未配置：${groupId}（先在设置里设默认 master 和默认项目）`)

  const masterBotId = group.defaultMasterBotId
  if (!masterBotId) throw new Error(`群组「${group.title}」没有默认 master`)
  const useProject = projectId || group.defaultProjectId
  if (!useProject) throw new Error(`群组「${group.title}」没有默认项目，且未指定 projectId`)

  const { bots } = await l.call('/bots')
  const master = bots.find((b) => b.botId === masterBotId)
  const masterBotName = master?.botName || ''
  if (!masterBotName) throw new Error(`master bot ${masterBotId} 不在 bot 索引里`)

  const masterDir = await findBotDir(masterBotId, masterBotName)
  if (!masterDir) throw new Error('找不到 master bot 的目录（~/.orca/bots/*）')

  const g = String(goal || '').trim()
  const acc = (acceptance || []).map((a) => String(a).trim()).filter(Boolean)
  if (!g) throw new Error('goal 不能为空')
  if (!acc.length) throw new Error('验收标准不能为空')

  const topicId = `topic-${Date.now().toString(36)}`

  await l.call('/topic', {
    method: 'POST',
    body: JSON.stringify({
      id: topicId,
      groupId,
      projectId: useProject,
      masterBotId,
      goal: g,
      boundaries: String(boundaries || ''),
      acceptance: acc,
      status: 'running',
      createdAt: Date.now(),
    }),
  })

  const { masterToken } = await l.call(`/topic/${topicId}/master-token`, { method: 'POST', body: '{}' })

  const groupsMap = await listGroups()
  const info = groupsMap[group.title]
  const workers = (info?.members || []).filter((m) => m.botId !== masterBotId)

  const body = [
    `你是这个话题的 master。你要做的是【拆线并申报】，不是自己实现，也不是自己验证。`,
    '',
    `## 话题（topicId: ${topicId}）`,
    `目标：${g}`,
    boundaries ? `边界：${boundaries}` : '',
    '',
    '## 验收标准（这是 worker 要满足的，不是你要去验证的）',
    ...acc.map((a, i) => `${i + 1}. ${a}`),
    '',
    '## 你的做法',
    '1. 把话题拆成 3-5 条互不依赖的线，一条线一个焦点',
    `2. 逐条申报：maestro dispatch --topic ${topicId} --line <lineId> --bot <botId> --spec "<任务>" --acceptance "<可验证标准>"`,
    '   · 改代码：默认 `--target worktree`（插件建 worktree，worker cd 进去干活）',
    '   · 审 PR：`--target pr --pr <PR号> [--repo owner/name]`（worktree 会 checkout 该 PR）',
    '   · 不需要代码（查日志/triage/汇总）：`--target none`（不建工作区，worker 用自己的工具）',
    '3. 申报完就结束本轮；之后用 maestro queue 看状态',
    '',
    '## 本群可派的 worker',
    workers.length ? workers.map((w) => `- ${w.botName}（${w.botId}）`).join('\n') : '（没有其他成员）',
    '',
    '## 规则',
    '- 你不动代码、不建 worktree、不自己跑验收',
    '- 每条线的 --acceptance 必须能被执行成命令；答不上就别派',
    '- **按角色/能力选人**，不要因为某个 bot 忙就改派给不对口的 bot——忙的话那条线会自动排队',
  ].filter(Boolean).join('\n')

  const chatId = await createTopicChat({
    orca,
    projectId: useProject,
    botName: masterBotName,
    subject: g.slice(0, 60),
    body,
  })

  if (chatId) {
    await l.call(`/topic/${topicId}/master-chat`, {
      method: 'POST',
      body: JSON.stringify({ masterChatId: chatId, masterBotId }),
    })
  }
  await writeMasterMarker(masterDir, topicId, {
    token: masterToken,
    projectId: useProject,
    groupId,
    chatId,
  })

  return {
    topicId,
    groupId,
    projectId: useProject,
    master: masterBotName,
    masterDir,
    chatId,
    workers: workers.map((w) => w.botName),
  }
}

/** 从 master.json 里摘掉一个话题；摘完为空就删文件 */
async function pruneMasterMarker(botDir, topicId) {
  if (!botDir) return
  const file = join(botDir, '.orca-maestro', 'master.json')
  await withFileLock(file, async () => {
    const cur = await readJsonFile(file)
    if (!cur?.topics?.[topicId]) return
    delete cur.topics[topicId]
    const rest = Object.keys(cur.topics)
    if (!rest.length) {
      await rm(file, { force: true })
      return
    }
    cur.default = cur.default === topicId ? rest[rest.length - 1] : cur.default
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    await writeFile(tmp, JSON.stringify(cur, null, 2), { mode: 0o600 })
    await rename(tmp, file)
  })
}

/** 给一个已存在的话题补/取 master chat（旧话题迁移、面板「交给 master」都用它） */
async function ensureMasterChat(orca, topicId) {
  const l = await ledger()
  const { topic } = await l.call(`/topic/${topicId}`)
  if (!topic) throw new Error(`话题不存在：${topicId}`)
  if (!topic.masterBotId) throw new Error('这条话题没有 masterBotId（先迁移或用群组默认值重建）')

  const bots = await l.call('/bots')
  const master = bots.bots.find((b) => b.botId === topic.masterBotId)
  const masterBotName = master?.botName || ''
  if (!masterBotName) throw new Error(`master bot ${topic.masterBotId} 不在 bot 索引里`)

  const masterDir = await findBotDir(topic.masterBotId, masterBotName)
  if (!masterDir) throw new Error('找不到 master bot 的目录')

  // 已有 chat：直接打开
  if (topic.masterChatId) {
    await orcaCli(['bot', 'chats', 'open', topic.masterChatId, '--bot', masterBotName, '--focus', '--json'])
    return { topicId, master: masterBotName, chatId: topic.masterChatId, reused: true }
  }

  // 没有 chat：现开一个
  const { masterToken } = await l.call(`/topic/${topicId}/master-token`, { method: 'POST', body: '{}' })
  const groupsMap = await listGroups()
  const group = Object.values(groupsMap).find((g) => `group:${g.title}` === topic.groupId)
  const workers = (group?.members || []).filter((m) => m.botId !== topic.masterBotId)

  const body = [
    `你是这个话题的 master。你要做的是【拆线并申报】，不是自己实现，也不是自己验证。`,
    '',
    `## 话题（topicId: ${topicId}）`,
    `目标：${topic.goal}`,
    topic.boundaries ? `边界：${topic.boundaries}` : '',
    '',
    '## 验收标准（这是 worker 要满足的，不是你要去验证的）',
    ...(topic.acceptance || []).map((a, i) => `${i + 1}. ${a}`),
    '',
    '## 你的做法',
    '1. 把话题拆成 3-5 条互不依赖的线',
    `2. 逐条申报：maestro dispatch --topic ${topicId} --line <lineId> --bot <botId> --spec "..." --acceptance "..."`,
    '3. 申报完结束本轮，之后用 maestro queue 看状态',
    '',
    '## 本群可派的 worker',
    workers.length ? workers.map((w) => `- ${w.botName}（${w.botId}）`).join('\n') : '（没有其他成员）',
    '',
    '## 规则',
    '- 你不动代码、不建 worktree、不自己跑验收',
    '- **按角色/能力选人**；目标 bot 忙不用改派，排队即可',
  ].filter(Boolean).join('\n')

  const chatId = await createTopicChat({
    orca,
    projectId: topic.projectId,
    botName: masterBotName,
    subject: String(topic.goal).slice(0, 60),
    body,
  })
  if (chatId) {
    await l.call(`/topic/${topicId}/master-chat`, {
      method: 'POST',
      body: JSON.stringify({ masterChatId: chatId, masterBotId: topic.masterBotId }),
    })
  }
  await writeMasterMarker(masterDir, topicId, {
    token: masterToken,
    projectId: topic.projectId,
    groupId: topic.groupId,
    chatId,
  })
  return { topicId, master: masterBotName, chatId, reused: false }
}

async function processInbox(orca) {
  const { readdir } = await import('node:fs/promises')
  let files = []
  try {
    files = await readdir(INBOX_DIR)
  } catch {
    return
  }
  // 只处理 open-*.json；结果文件在收件箱外层，避免被当请求
  for (const f of files.filter((x) => /^open-.*\.json$/.test(x))) {
    const src = join(INBOX_DIR, f)
    let req
    try {
      req = JSON.parse(await readFile(src, 'utf-8'))
    } catch (err) {
      await mkdir(FAILED_DIR, { recursive: true }).catch(() => {})
      await rename(src, join(FAILED_DIR, f)).catch(() => {})
      continue
    }

    try {
      const result = await openTopicForGroup(orca, {
        groupId: req.groupId || req.orgId,
        projectId: req.projectId,
        goal: req.goal,
        boundaries: req.boundaries,
        acceptance: req.acceptance,
      })
      await mkdir(DONE_DIR, { recursive: true }).catch(() => {})
      await writeFile(
        INBOX_RESULT,
        JSON.stringify({ at: Date.now(), file: f, ok: true, ...result }, null, 2)
      )
      await rename(src, join(DONE_DIR, f)).catch(() => {})
      orca.log(`open-topic ${result.topicId} → master ${result.master} @ ${result.path}`)
      await orca.host.call('notifications.show', {
        title: 'Maestro',
        body: `话题已开：${result.topicId}，master 已启动`,
      })
    } catch (err) {
      await mkdir(FAILED_DIR, { recursive: true }).catch(() => {})
      await writeFile(
        INBOX_RESULT,
        JSON.stringify({ at: Date.now(), file: f, ok: false, error: err.message }, null, 2)
      )
      await rename(src, join(FAILED_DIR, f)).catch(() => {})
      orca.log(`open-topic failed: ${err.message}`)
    }
  }
}

// ============================================================
// activate
// ============================================================

export function deactivate() {
  if (pollTimer) clearInterval(pollTimer)
}

export default async function activate(orca) {
  orca.log('maestro worker activated')

  // 插件 worker 常驻（有 statusBar item），用它当派活队列的执行者
  pollTimer = setInterval(() => {
    pollDispatchQueue(orca).catch(() => {})
    processInbox(orca).catch(() => {})
  }, POLL_MS)

  const watchdogTimer = setInterval(() => ledgerWatchdog(orca).catch(() => {}), WATCHDOG_EVERY_MS)
  const staleTimer = setInterval(() => scanStaleLines(orca).catch(() => {}), STALE_SCAN_EVERY_MS)
  watchdogTimer.unref?.()
  staleTimer.unref?.()
  pollDispatchQueue(orca).catch(() => {})
  processInbox(orca).catch(() => {})

  // ---------- 面板请求入口 ----------

  // Ledger 状态
  orca.panels.handle('ledger.status', async () => ledgerStatus())

  // Ledger 启动
  orca.panels.handle('ledger.start', async () => {
    await orca.storage.set('ledger.manualStop', false).catch(() => {})
    return await startLedgerProcess()
  })

  // Ledger 停止
  orca.panels.handle('ledger.stop', async () => {
    // 手动停：告诉 watchdog 别自动拉起
    await orca.storage.set('ledger.manualStop', true).catch(() => {})
    const status = await ledgerStatus()
    if (!status.running) return { ok: true, alreadyStopped: true }
    const token = (await readFile(join(LEDGER_DIR, 'token'), 'utf-8')).trim()
    await fetch(`http://127.0.0.1:${status.port}/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    }).catch(() => {})
    return { ok: true }
  })

  // 项目列表（派活要用 projectId）
  orca.panels.handle('projects.list', async () => {
    const res = await orca.host.call('project.list', {})
    return { projects: res.projects.filter((p) => p.kind === 'git' && !p.hidden) }
  })

  // 组织 = 群组：群组成员来自 Orca，角色/默认仓库/master 来自台账
  orca.panels.handle('orgs.list', async () => {
    const l = await ledger()
    const [{ bots: bindings, orgs }, realBots, roles, projects, groups] = await Promise.all([
      l.call('/bots'),
      listOrcaBots(),
      listRoles(),
      orca.host.call('project.list', {}),
      listGroups(),
    ])

    const bindOf = (botId) => bindings.find((b) => b.botId === botId)
    const gitProjects = projects.projects.filter((p) => p.kind === 'git' && !p.hidden)

    const rows = Object.values(groups).map((g) => {
      const orgId = `group:${g.title}`
      const o = orgs.find((x) => x.orgId === orgId) || {}
      const members = g.members.map((m) => {
        const bind = bindOf(m.botId)
        return {
          botId: m.botId,
          botName: m.botName,
          role: bind?.role || '',
          bound: !!bind,
          exists: true,
        }
      })
      const master = members.find((m) => m.botId === o.masterBotId) || null
      return {
        orgId,
        kind: 'group',
        name: g.title,
        projectId: o.projectId || '',
        projectName: gitProjects.find((p) => p.id === o.projectId)?.name || '',
        masterBotId: o.masterBotId || '',
        agent: o.agent || 'pi',
        master,
        members,
        workers: members.filter((m) => m.botId !== o.masterBotId),
        projects: gitProjects.map((p) => ({ id: p.id, name: p.name })),
      }
    })

    // 台账里有、Orca 里已消失的组织（提示用，别静默丢）
    for (const o of orgs) {
      if (rows.find((r) => r.orgId === o.orgId)) continue
      rows.push({
        orgId: o.orgId,
        kind: 'ghost',
        name: o.name || o.orgId,
        projectId: o.projectId || '',
        masterBotId: o.masterBotId || '',
        agent: o.agent || 'pi',
        master: null,
        members: [],
        workers: [],
        projects: gitProjects.map((p) => ({ id: p.id, name: p.name })),
      })
    }

    return { orgs: rows, bots: realBots, roles }
  })

  // 把群组成员绑定到 group（只记归属，人格来自 SOUL.md）
  const bindMember = async (l, botId, botName, groupId, agent) => {
    if (!botId) return
    await l.call('/bot', {
      method: 'POST',
      body: JSON.stringify({ botId, botName: botName || '', groupId, agent: agent || 'pi' }),
    }).catch(() => {})
  }

  // 保存群组默认值（master / 项目 / agent 一起写，避免两次写互相覆盖）
  const saveGroup = async ({ orgId, name, masterBotId, projectId, agent }) => {
    const l = await ledger()
    const { groups } = await l.call('/groups')
    const cur = groups.find((g) => g.groupId === orgId) || {}
    const next = {
      groupId: orgId,
      title: name || cur.title || String(orgId).replace(/^group:/, ''),
      defaultProjectId: projectId !== undefined ? projectId : cur.defaultProjectId || '',
      defaultMasterBotId: masterBotId !== undefined ? masterBotId : cur.defaultMasterBotId || '',
      agent: agent || cur.agent || 'pi',
      announce: cur.announce !== false,
    }
    await l.call('/group', { method: 'POST', body: JSON.stringify(next) })
    if (next.defaultMasterBotId) {
      const bots = await l.call('/bots')
      const bot = bots.bots.find((b) => b.botId === next.defaultMasterBotId)
      await bindMember(l, next.defaultMasterBotId, bot?.botName || '', orgId, next.agent)
    }
    return { ok: true, groupId: orgId, ...next }
  }

  orca.panels.handle('orgs.setMaster', async ({ orgId, name, masterBotId, agent }) => {
    return await saveGroup({ orgId, name, masterBotId, agent })
  })

  orca.panels.handle('orgs.setProject', async ({ orgId, name, projectId, agent }) => {
    return await saveGroup({ orgId, name, projectId, agent })
  })

  // 给群组里的成员绑角色（成员资格由 Orca 群组决定，这里只定角色）
  // 话题
  // 打开某个 bot 的 Home 聊天——bot 只能在自己的聊天里发起创建 bot
  orca.panels.handle('bots.openChat', async ({ botName }) => {
    if (!botName) throw Object.assign(new Error('先选一个 bot'), { code: 'invalid_params' })
    const list = await orcaCli(['bot', 'chats', '--bot', botName, '--json'])
    const chats = list?.result?.chats ?? list?.chats ?? []
    const home = chats.find((c) => c.home) || chats[0]
    if (!home) throw Object.assign(new Error(`${botName} 还没有聊天`), { code: 'action_failed' })
    const opened = await orcaCli(['bot', 'chats', 'open', home.id, '--bot', botName, '--focus', '--json'])
    return { bot: botName, chatId: home.id, title: home.title, ...(opened?.result ?? {}) }
  })

  // bot 模板清单（面板预填用）
  orca.panels.handle('bots.templates', async () => ({
    templates: BOT_TEMPLATES.map(({ soulHints, ...rest }) => rest),
  }))

  // 提议新 bot（Orca 只能提议，由你在 Orca 里点“创建”）
  orca.panels.handle('bots.propose', async ({ name, purpose, agent, templateId }) => {
    const n = String(name || '').trim()
    if (!n) throw Object.assign(new Error('bot 名不能为空'), { code: 'invalid_params' })

    const template = findTemplate(templateId || 'blank')
    if (!template) throw Object.assign(new Error(`未知模板：${templateId}`), { code: 'invalid_params' })

    const usePurpose = String(purpose || template.purpose || '').trim()
    if (!usePurpose) throw Object.assign(new Error('职责不能为空'), { code: 'invalid_params' })

    const args = templateToArgs(template, { name: n, purpose: usePurpose, agent })
    const extra = template.soulHints?.length
      ? `\n\n纪律：\n${template.soulHints.map((h, i) => `${i + 1}. ${h}`).join('\n')}`
      : ''
    const fields = {
      name: n,
      purpose: usePurpose,
      watches: template.watches,
      does: template.does,
      reports: template.reports,
      agent: agent || template.agent,
      role: template.role,
    }

    // Orca 只允许「从 bot 的 chat 里」创建 bot，插件造不出来：
    // 先试一次，失败就把可粘贴的载荷还给面板
    try {
      const res = await orcaCli([...args, '--json'])
      return { mode: 'offered', ...(res?.result ?? res), fields }
    } catch (err) {
      const manual = /bot's chat|spawn orca ENOENT/i.test(err.message)
      if (!manual) throw err
      return {
        mode: 'manual',
        fields,
        cliArgs: [...args, '--json'].map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' '),
        botChatMessage:
          `用 orca bot create 帮我建一个 bot，名字用「${n}」。` +
          `\n\n职责（SOUL.md 首行）：${usePurpose}${extra}` +
          (template.watches ? `\n\n它盯什么：${template.watches}` : '') +
          (template.does ? `\n\n它做什么：${template.does}` : '') +
          (template.reports ? `\n\n它回报什么：${template.reports}` : '') +
          `\n\nagent 用 ${fields.agent}。建好后告诉我，我会把它绑进组织。`,
        note: 'Orca 只允许从 bot 的 chat 里创建 bot。把下面两段之一交给 Orca：粘贴字段到创建对话框，或发给任一已有 bot 让它建。',
      }
    }
  })

  orca.panels.handle('topics.list', async () => {
    const l = await ledger()
    const { topicIds } = await l.call('/topics')
    const rows = []
    for (const id of topicIds) {
      try {
        rows.push(await l.call(`/topic/${id}`))
      } catch {}
    }
    return { topics: rows }
  })

  orca.panels.handle('topics.create', async ({ groupId, orgId, projectId, goal, boundaries, acceptance }) => {
    try {
      const r = await openTopicForGroup(orca, {
        groupId: groupId || orgId,
        projectId,
        goal,
        boundaries,
        acceptance: acceptance || [],
      })
      await orca.host.call('notifications.show', {
        title: 'Maestro',
        body: `话题已开：${r.topicId}（master ${r.master}）`,
      })
      return { ok: true, ...r }
    } catch (err) {
      orca.log(`topics.create failed: ${err.message}`)
      throw Object.assign(new Error(err.message), { code: 'action_failed' })
    }
  })

  // 删话题：连带删它的线 worktree，再清台账与 master.json
  orca.panels.handle('topics.remove', async ({ topicId }) => {
    const l = await ledger()
    const { topic, lines } = await l.call(`/topic/${topicId}`)
    if (!topic) throw Object.assign(new Error(`话题不存在：${topicId}`), { code: 'invalid_params' })

    const removed = []
    const failed = []
    // 先删线 worktree（它们都是项目 main 的 child）
    for (const line of lines || []) {
      const target = line.path || line.workspaceId
      if (!target) continue
      try {
        const res = await orcaCli(
          ['worktree', 'rm', '--worktree', `path:${line.path}`, '--force', '--delete-branch', '--json'],
          120000
        )
        if (res?.ok === false) throw new Error(res?.error?.message || 'worktree rm failed')
        removed.push(line.id)
      } catch (err) {
        failed.push(`${line.id}: ${err.message.slice(0, 120)}`)
      }
    }

    // 没人再用的 master.json 条目摘掉
    try {
      const bots = await l.call('/bots')
      const master = bots.bots.find((b) => b.botId === topic.masterBotId)
      if (master) {
        const dir = await findBotDir(master.botId, master.botName)
        await pruneMasterMarker(dir, topicId)
      }
    } catch {}

    // 删台账目录
    await rm(join(LEDGER_DIR, topicId), { recursive: true, force: true })

    await orca.host.call('notifications.show', {
      title: 'Maestro',
      body: `已删除话题 ${topicId}（清理 ${removed.length} 个 worktree${failed.length ? `，${failed.length} 个失败` : ''}）`,
    })
    return { ok: true, topicId, removedWorktrees: removed, failed }
  })

  // 「交给 master」：已有 chat 就直接打开，没有就现开一个（不再建 worktree）
  orca.panels.handle('master.launch', async ({ topicId }) => {
    try {
      const r = await ensureMasterChat(orca, topicId)
      return { ok: true, ...r }
    } catch (err) {
      orca.log(`master.launch failed: ${err.message}`)
      throw Object.assign(new Error(err.message), { code: 'action_failed' })
    }
  })

  // 队列状态（面板展示用）
  orca.panels.handle('queue.list', async () => {
    const l = await ledger()
    const { pending } = await l.call('/dispatch/pending')
    return { pending }
  })

  // 派活
  // 补派：只入队，执行统一由队列做（与 master 的 maestro dispatch 同一条路）
  orca.panels.handle('line.dispatch', async (input) => {
    const l = await ledger()
    try {
      const res = await l.call(`/topic/${input.topicId}/dispatch`, {
        method: 'POST',
        body: JSON.stringify({
          lineId: input.lineId,
          botId: input.botId,
          botName: input.botName || '',
          role: input.role || '',
          spec: input.spec,
          acceptance: input.acceptance,
          agent: input.agent || 'pi',
          projectId: input.projectId,
          target: input.target || 'worktree',
          pr: input.pr ?? null,
          repo: input.repo || '',
          mode: input.mode || 'bot',
        }),
      })
      return { ok: true, queued: true, ...res }
    } catch (err) {
      orca.log(`enqueue failed: ${err.message}`)
      throw Object.assign(new Error(err.message), { code: 'action_failed' })
    }
  })

  // 判决
  orca.panels.handle('line.verdict', async ({ topicId, lineId, verdict, reason, watcherVerdict }) => {
    const l = await ledger()
    if (verdict === 'reject') {
      const res = await l.call(`/topic/${topicId}/line/${lineId}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      })
      if (res.needsOwnerAttention) {
        await orca.host.call('notifications.show', {
          title: 'Maestro',
          body: `${lineId} 已打回 ${res.rejectCount} 次，需要你决定`,
        })
      }
      if (res.needsOwnerAttention) {
        await announceForTopic(topicId, `需要你拍板：${lineId} 已打回 ${res.rejectCount} 次`, reason).catch(() => {})
      }
      return { ok: true, ...res }
    }
    const topic = await l.call(`/topic/${topicId}`).catch(() => null)
    const res = await l.call(`/topic/${topicId}/line/${lineId}/accept`, {
      method: 'POST',
      body: JSON.stringify({
        reason,
        watcherVerdict: watcherVerdict || 'pass',
      }),
    })
    if (res.allAccepted) {
      await announceForTopic(topicId, `话题完成：${topic?.topic?.goal?.slice(0, 40) || topicId}`, reason).catch(() => {})
    }
    return { ok: true, ...res }
  })

  // ---------- 事件：needs-owner 提示 ----------

  orca.events.on('agent.status.changed', async (e) => {
    if (e.state !== 'done' && e.state !== 'blocked' && e.state !== 'waiting') return
    try {
      const l = await ledger()
      const { topicIds } = await l.call('/topics')
      let count = 0
      for (const id of topicIds) {
        const { lines } = await l.call(`/topic/${id}`)
        count += lines.filter((x) => x.rejectCount >= 2 || x.overrideCount >= 2).length
      }
      if (count > 0) {
        await orca.host.call('statusBar.update', {
          id: 'needs-you',
          text: `Maestro ${count}`,
          tone: 'warning',
        })
      }
    } catch (err) {
      orca.log(`status check failed: ${err.message}`)
    }
  })

  // ---------- 命令（无输入框，仅做启停/状态） ----------

  orca.commands.register('maestro.startLedger', async () => {
    const res = await startLedgerProcess()
    return res.alreadyRunning ? `Ledger 已在运行（端口 ${res.port}）` : `Ledger 已启动（端口 ${res.port}）`
  })

  orca.commands.register('maestro.stopLedger', async () => {
    const status = await ledgerStatus()
    if (!status.running) return 'Ledger 未运行'
    const token = (await readFile(join(LEDGER_DIR, 'token'), 'utf-8')).trim()
    await fetch(`http://127.0.0.1:${status.port}/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {})
    return 'Ledger 已停止'
  })

  orca.commands.register('maestro.ledgerStatus', async () => {
    const s = await ledgerStatus()
    return s.running ? `Ledger 运行中（端口 ${s.port}）` : 'Ledger 未运行'
  })
}
