#!/usr/bin/env node
// 迁移：旧模型（orgs / 带 role 的 bots / 无快照的 topic）→ 新模型（groups + 快照 topic）
//
// 幂等：重复执行结果一致；已迁移的字段不覆盖非空值。
// 安全：改动前把原文件复制成 *.bak-<时间戳>，从不删除文件。
//
//   node scripts/migrate.mjs           # 干跑，只打印要做的事
//   node scripts/migrate.mjs --write   # 真写

import { readFile, writeFile, copyFile, readdir, access, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

const LEDGER_DIR = process.env.ORCA_LEDGER_DIR || join(homedir(), '.orca-ledger')
const WRITE = process.argv.includes('--write')
const stamp = new Date().toISOString().replace(/[:.]/g, '-')

const log = (...a) => console.log(...a)
const action = (kind, msg) => log(`${kind === 'write' ? '✏️ ' : '·  '}${msg}`)

async function readJSON(p) {
  try {
    return JSON.parse(await readFile(p, 'utf-8'))
  } catch {
    return null
  }
}

async function backup(p) {
  try {
    await access(p)
  } catch {
    return null
  }
  if (!WRITE) return null
  const bak = `${p}.bak-${stamp}`
  await copyFile(p, bak)
  return bak
}

async function main() {
  log(`ledger: ${LEDGER_DIR}`)
  log(WRITE ? '模式：真写' : '模式：干跑（加 --write 才落盘）')
  log('')

  const orgsPath = join(LEDGER_DIR, 'orgs.json')
  const botsPath = join(LEDGER_DIR, 'bots.json')
  const groupsPath = join(LEDGER_DIR, 'groups.json')

  const orgs = (await readJSON(orgsPath)) || []
  const bots = (await readJSON(botsPath)) || []
  const groups = (await readJSON(groupsPath)) || []

  // ---------- 1. orgs → groups ----------
  const nextGroups = [...groups]
  for (const o of orgs) {
    if (!o.orgId) continue
    const i = nextGroups.findIndex((g) => g.groupId === o.orgId)
    const next = {
      groupId: o.orgId,
      title: o.name || o.orgId.replace(/^group:/, ''),
      defaultProjectId: o.projectId || '',
      defaultMasterBotId: o.masterBotId || '',
      agent: o.agent || 'pi',
      announce: true,
    }
    if (i >= 0) {
      // 已有 groups 条目：只补空缺，不覆盖
      nextGroups[i] = {
        ...next,
        ...Object.fromEntries(Object.entries(nextGroups[i]).filter(([, v]) => v !== '' && v != null)),
      }
      action('write', `groups 已存在 ${o.orgId}，补齐默认值`)
    } else {
      nextGroups.push(next)
      action('write', `新建 groups 条目 ${o.orgId}（master=${next.defaultMasterBotId || '无'} project=${next.defaultProjectId || '无'}）`)
    }
  }

  // ---------- 2. bots：去 role/kind/projectId，orgId → groupId ----------
  const nextBots = bots.map((b) => {
    const groupId = b.groupId || b.orgId || ''
    const cleaned = { botId: b.botId, botName: b.botName || b.botId, groupId }
    if (b.role) action('write', `bot ${b.botName || b.botId}：删除 role=${b.role}（人格改由 SOUL.md 提供）`)
    return cleaned
  })

  // ---------- 3. topic：补 groupId / projectId / masterBotId ----------
  const dirs = (await readdir(LEDGER_DIR, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory() && e.name.startsWith('topic'))
    .map((e) => e.name)

  const groupOf = (id) => nextGroups.find((g) => g.groupId === id)
  const topicEdits = []

  for (const t of dirs) {
    const p = join(LEDGER_DIR, t, 'topic.json')
    const topic = await readJSON(p)
    if (!topic) continue

    const groupId = topic.groupId || topic.orgId || ''
    const g = groupOf(groupId)
    const patch = {}
    if (!topic.groupId && groupId) patch.groupId = groupId
    if (!topic.projectId && g?.defaultProjectId) patch.projectId = g.defaultProjectId
    if (!topic.masterBotId && g?.defaultMasterBotId) patch.masterBotId = g.defaultMasterBotId
    if (topic.orgId) patch.orgId = undefined // 迁移后清掉旧字段

    if (Object.keys(patch).length) {
      topicEdits.push({ id: t, path: p, patch })
      action(
        'write',
        `${t}：groupId=${patch.groupId ?? topic.groupId ?? '-'} projectId=${patch.projectId ?? topic.projectId ?? '-'} masterBotId=${patch.masterBotId ?? topic.masterBotId ?? '-'}`
      )
    }
  }

  // ---------- 3b. 线：补 dispatchedAt（静默告警依赖它） ----------
  const { stat } = await import('node:fs/promises')
  const lineEdits = []
  for (const t of dirs) {
    const linesDir = join(LEDGER_DIR, t, 'lines')
    const files = await readdir(linesDir).catch(() => [])
    for (const f of files) {
      if (!f.endsWith('.json')) continue
      const lp = join(linesDir, f)
      const line = await readJSON(lp)
      if (!line) continue
      if (!['dispatched', 'running'].includes(line.status)) continue
      if (line.dispatchedAt) continue
      const st = await stat(lp).catch(() => null)
      const at = st ? Math.round(st.mtimeMs) : Date.now()
      lineEdits.push({ id: `${t}/${f}`, path: lp, patch: { dispatchedAt: at } })
      action('write', `${t}/${f}：补 dispatchedAt=${new Date(at).toISOString().slice(11, 16)}`)
    }
  }

  // ---------- 落盘 ----------
  log('')
  if (!WRITE) {
    log(`干跑结束：groups ${orgs.length} → ${nextGroups.length}；bots ${nextBots.length}；topic 待补 ${topicEdits.length}；线待补 ${lineEdits.length}`)
    return
  }

  if (orgs.length) {
    const b = await backup(orgsPath)
    if (b) log(`备份 ${b}`)
  }
  if (bots.length) {
    const b = await backup(botsPath)
    if (b) log(`备份 ${b}`)
  }

  await mkdir(LEDGER_DIR, { recursive: true })
  await writeFile(groupsPath, JSON.stringify(nextGroups, null, 2))
  await writeFile(botsPath, JSON.stringify(nextBots, null, 2))

  for (const e of lineEdits) {
    const line = await readJSON(e.path)
    await writeFile(e.path, JSON.stringify({ ...line, ...e.patch }, null, 2))
  }

  for (const e of topicEdits) {
    await backup(e.path)
    const topic = await readJSON(e.path)
    const next = { ...topic, ...e.patch }
    if (next.orgId === undefined) delete next.orgId
    await writeFile(e.path, JSON.stringify(next, null, 2))
  }

  log(`完成：groups ${nextGroups.length}，bots ${nextBots.length}，topic 补写 ${topicEdits.length}，线补写 ${lineEdits.length}`)
  log('原 orgs.json 保留未删（新代码不再读它）')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
