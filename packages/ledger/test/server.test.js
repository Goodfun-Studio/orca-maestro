import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, Store } from '../src/server.js'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('orca-ledger - 完整循环', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'ledger-test-'))
  
  t.after(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  const store = new Store(tempDir)
  const fastify = await createServer(tempDir)
  await fastify.listen({ port: 0, host: '127.0.0.1' })
  
  t.after(async () => {
    await fastify.close()
  })

  const baseURL = `http://127.0.0.1:${fastify.server.address().port}`
  
  // 读取 token
  const { readFile } = await import('node:fs/promises')
  const tokenPath = join(tempDir, 'token')
  const globalToken = await readFile(tokenPath, 'utf-8')
  
  const headers = { 
    'Authorization': `Bearer ${globalToken}`,
    'Content-Type': 'application/json',
  }

  // 1. 创建 topic
  const topicId = `topic-${Date.now()}`
  const createTopicRes = await fetch(`${baseURL}/topic`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: topicId,
      goal: '实现归档功能',
      boundaries: '不动核心渲染逻辑',
      acceptance: ['SessionRow 有归档项', 'vitest 通过'],
      status: 'running',
      createdAt: Date.now(),
    }),
  })
  assert.equal(createTopicRes.ok, true)
  const createTopicData = await createTopicRes.json()
  assert.equal(createTopicData.ok, true)

  // 2. 新增 line（拿到 lineToken）
  const lineId = 'line-archive-ui'
  const createLineRes = await fetch(`${baseURL}/topic/${topicId}/line`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: lineId,
      topicId,
      role: 'frontend-dev',
      spec: '在 SessionRow 右键菜单加归档项',
      acceptance: ['SessionRow.spec.tsx 覆盖归档项', 'vitest 输出含 passed'],
      status: 'draft',
    }),
  })
  assert.equal(createLineRes.ok, true)
  const createLineData = await createLineRes.json()
  assert.equal(createLineData.ok, true)
  assert.ok(createLineData.token) // 拿到 per-dispatch token
  
  const lineToken = createLineData.token
  const lineHeaders = {
    'Authorization': `Bearer ${lineToken}`,
    'Content-Type': 'application/json',
  }

  // 3. worker 回报（用 lineToken）
  const reportRes = await fetch(`${baseURL}/topic/${topicId}/line/${lineId}/report`, {
    method: 'POST',
    headers: lineHeaders,
    body: JSON.stringify({
      outcome: 'ok',
      summary: '已添加归档项并覆盖测试',
      evidence: ['/workspace/src/SessionRow.spec.tsx'],
      commands: ['vitest SessionRow.spec.tsx'],
    }),
  })
  assert.equal(reportRes.ok, true)

  // 4. 验证 line 状态变为 reported
  const getTopicRes = await fetch(`${baseURL}/topic/${topicId}`, { headers })
  const topicData = await getTopicRes.json()
  const line = topicData.lines.find(l => l.id === lineId)
  assert.equal(line.status, 'reported')
  assert.equal(line.evidence.length, 1)

  // 5. 第一次打回（用 globalToken，Master 操作）
  const reject1Res = await fetch(`${baseURL}/topic/${topicId}/line/${lineId}/reject`, {
    method: 'POST',
    headers, // global token
    body: JSON.stringify({
      reason: '第 1 条验收标准未达标：测试覆盖缺漏',
    }),
  })
  assert.equal(reject1Res.ok, true)
  const reject1Data = await reject1Res.json()
  assert.equal(reject1Data.rejectCount, 1)
  assert.equal(reject1Data.needsOwnerAttention, false)

  // 6. 第二次打回 → 触发升级
  const reject2Res = await fetch(`${baseURL}/topic/${topicId}/line/${lineId}/reject`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      reason: '第 2 条验收标准未达标：vitest 输出未贴',
    }),
  })
  assert.equal(reject2Res.ok, true)
  const reject2Data = await reject2Res.json()
  assert.equal(reject2Data.rejectCount, 2)
  assert.equal(reject2Data.needsOwnerAttention, true) // ✅ 升级标志

  // 7. 验收通过
  const acceptRes = await fetch(`${baseURL}/topic/${topicId}/line/${lineId}/accept`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      reason: '逐条标准均有证据支撑：SessionRow.spec.tsx 覆盖归档项，vitest 输出含 2 passed',
      watcherVerdict: 'pass',
      artifacts: ['/workspace/src/SessionRow.spec.tsx'],
    }),
  })
  assert.equal(acceptRes.ok, true)
  const acceptData = await acceptRes.json()
  assert.equal(acceptData.allAccepted, true)
  assert.equal(acceptData.acceptedLines, 1)
  assert.equal(acceptData.totalLines, 1)

  // 8. 验证 topic 状态变为 done
  const finalTopicRes = await fetch(`${baseURL}/topic/${topicId}`, { headers })
  const finalTopic = await finalTopicRes.json()
  assert.equal(finalTopic.topic.status, 'done')
})

test('空 summary 被拒', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'ledger-test-'))
  t.after(async () => { await rm(tempDir, { recursive: true, force: true }) })

  const fastify = await createServer(tempDir)
  await fastify.listen({ port: 0, host: '127.0.0.1' })
  t.after(async () => { await fastify.close() })

  const baseURL = `http://127.0.0.1:${fastify.server.address().port}`
  const { readFile } = await import('node:fs/promises')
  const tokenPath = join(tempDir, 'token')
  const globalToken = await readFile(tokenPath, 'utf-8')
  
  const headers = { 
    'Authorization': `Bearer ${globalToken}`,
    'Content-Type': 'application/json',
  }

  // 建 topic + line
  const topicId = `topic-${Date.now()}`
  await fetch(`${baseURL}/topic`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: topicId,
      goal: 'test',
      boundaries: '',
      acceptance: ['test'],
      status: 'running',
      createdAt: Date.now(),
    }),
  })

  const lineId = 'line-test'
  const lineRes = await fetch(`${baseURL}/topic/${topicId}/line`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: lineId,
      topicId,
      role: 'test',
      spec: 'test',
      acceptance: ['test'],
      status: 'draft',
    }),
  })
  const lineData = await lineRes.json()
  const lineToken = lineData.token
  
  // 空 summary
  const reportRes = await fetch(`${baseURL}/topic/${topicId}/line/${lineId}/report`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${lineToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      outcome: 'ok',
      summary: '', // ❌ 空
      evidence: [],
    }),
  })
  
  assert.equal(reportRes.ok, false)
  assert.equal(reportRes.status, 400) // zod 校验失败
})

test('worker 只能操作自己的 line', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'ledger-test-'))
  t.after(async () => { await rm(tempDir, { recursive: true, force: true }) })

  const fastify = await createServer(tempDir)
  await fastify.listen({ port: 0, host: '127.0.0.1' })
  t.after(async () => { await fastify.close() })

  const baseURL = `http://127.0.0.1:${fastify.server.address().port}`
  const { readFile } = await import('node:fs/promises')
  const tokenPath = join(tempDir, 'token')
  const globalToken = await readFile(tokenPath, 'utf-8')
  
  const headers = { 
    'Authorization': `Bearer ${globalToken}`,
    'Content-Type': 'application/json',
  }

  // 建 topic + 两条 line
  const topicId = `topic-${Date.now()}`
  await fetch(`${baseURL}/topic`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: topicId,
      goal: 'test',
      boundaries: '',
      acceptance: ['test'],
      status: 'running',
      createdAt: Date.now(),
    }),
  })

  const line1Res = await fetch(`${baseURL}/topic/${topicId}/line`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'line-1',
      topicId,
      role: 'test',
      spec: 'test',
      acceptance: ['test'],
      status: 'draft',
    }),
  })
  const line1Data = await line1Res.json()
  const token1 = line1Data.token

  const line2Res = await fetch(`${baseURL}/topic/${topicId}/line`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'line-2',
      topicId,
      role: 'test',
      spec: 'test',
      acceptance: ['test'],
      status: 'draft',
    }),
  })
  const line2Data = await line2Res.json()
  const token2 = line2Data.token

  // worker1 用 token1 尝试 report line-2 → 应该被拒
  const reportRes = await fetch(`${baseURL}/topic/${topicId}/line/line-2/report`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token1}`, // 用 line-1 的 token
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      outcome: 'ok',
      summary: '越权测试',
      evidence: [],
    }),
  })
  
  assert.equal(reportRes.ok, false)
  assert.equal(reportRes.status, 403) // ✅ 被拒
})

test('master 只能申报，插件 worker 领走执行', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'ledger-test-'))
  t.after(async () => { await rm(tempDir, { recursive: true, force: true }) })

  const fastify = await createServer(tempDir)
  await fastify.listen({ port: 0, host: '127.0.0.1' })
  t.after(async () => { await fastify.close() })

  const base = `http://127.0.0.1:${fastify.server.address().port}`
  const globalToken = (await readFile(join(tempDir, 'token'), 'utf-8')).trim()
  const G = { Authorization: `Bearer ${globalToken}`, 'Content-Type': 'application/json' }

  const topicId = 'topic-q'
  await fetch(`${base}/topic`, {
    method: 'POST', headers: G,
    body: JSON.stringify({
      id: topicId, goal: 'g', boundaries: '', acceptance: ['a'], status: 'running', createdAt: Date.now(),
    }),
  })

  // 1. 取 master token
  const mtRes = await fetch(`${base}/topic/${topicId}/master-token`, { method: 'POST', headers: G })
  const { masterToken } = await mtRes.json()
  assert.ok(masterToken)
  const M = { Authorization: `Bearer ${masterToken}`, 'Content-Type': 'application/json' }

  // 2. master 申报
  const reqBody = {
    lineId: 'line-1', botId: 'bot-a', botName: 'reviewer-1', role: 'code-reviewer',
    spec: '看看 PR', acceptance: ['给出结论'], agent: 'pi', projectId: 'proj-1',
  }
  const dRes = await fetch(`${base}/topic/${topicId}/dispatch`, {
    method: 'POST', headers: M, body: JSON.stringify(reqBody),
  })
  assert.equal(dRes.status, 200)
  const d = await dRes.json()
  assert.equal(d.status, 'pending')

  // 3. 重复申报同一条线 → 409
  const dup = await fetch(`${base}/topic/${topicId}/dispatch`, {
    method: 'POST', headers: M, body: JSON.stringify(reqBody),
  })
  assert.equal(dup.status, 409)

  // 4. 空验收标准 → 400（master 也不能绕过）
  const bad = await fetch(`${base}/topic/${topicId}/dispatch`, {
    method: 'POST', headers: M,
    body: JSON.stringify({ ...reqBody, lineId: 'line-2', acceptance: [] }),
  })
  assert.equal(bad.status, 400)

  // 5. 插件 worker 拉到待办
  const pRes = await fetch(`${base}/dispatch/pending`, { headers: G })
  const { pending } = await pRes.json()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].request.lineId, 'line-1')

  // 6. 领任务 → 完成
  await fetch(`${base}/dispatch/${topicId}/${d.requestId}/claim`, { method: 'POST', headers: G, body: '{}' })
  const done = await fetch(`${base}/dispatch/${topicId}/${d.requestId}/done`, {
    method: 'POST', headers: G,
    body: JSON.stringify({ workspaceId: 'ws-1', path: '/tmp/x' }),
  })
  assert.equal((await done.json()).status, 'done')

  const after = await (await fetch(`${base}/dispatch/pending`, { headers: G })).json()
  assert.equal(after.pending.length, 0)

  // 7. master token 只能申报，不能判决
  const forbidden = await fetch(`${base}/topic/${topicId}/line/line-1/reject`, {
    method: 'POST', headers: M, body: JSON.stringify({ reason: 'x' }),
  })
  assert.equal(forbidden.status, 401)
})

test('群组默认值 + topic 快照', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'ledger-test-'))
  t.after(async () => { await rm(tempDir, { recursive: true, force: true }) })

  const fastify = await createServer(tempDir)
  await fastify.listen({ port: 0, host: '127.0.0.1' })
  t.after(async () => { await fastify.close() })

  const base = `http://127.0.0.1:${fastify.server.address().port}`
  const token = (await readFile(join(tempDir, 'token'), 'utf-8')).trim()
  const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const gid = 'group:maestro'

  // 1. 群组默认值
  const g = await fetch(`${base}/group`, {
    method: 'POST', headers: H,
    body: JSON.stringify({
      groupId: gid, title: 'maestro',
      defaultProjectId: 'proj-1', defaultMasterBotId: 'bot-m', agent: 'pi', announce: true,
    }),
  })
  assert.equal(g.status, 200)

  const groups = (await (await fetch(`${base}/groups`, { headers: H })).json()).groups
  const grp = groups.find((x) => x.groupId === gid)
  assert.equal(grp.defaultProjectId, 'proj-1')
  assert.equal(grp.defaultMasterBotId, 'bot-m')
  assert.equal(grp.announce, true)

  // 2. bot 归属群组，kind 由「是不是默认 master」推导
  for (const [id, name] of [['bot-m', 'Master 一'], ['bot-w', '开发']]) {
    await fetch(`${base}/bot`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ botId: id, botName: name, groupId: gid }),
    })
  }
  const { bots } = await (await fetch(`${base}/bots`, { headers: H })).json()
  assert.equal(bots.find((b) => b.botId === 'bot-m').kind, 'master')
  assert.equal(bots.find((b) => b.botId === 'bot-w').kind, 'worker')
  assert.equal(bots.find((b) => b.botId === 'bot-w').groupId, gid)
  // 不再写 role
  assert.equal(bots.find((b) => b.botId === 'bot-w').role, undefined)

  // 3. 旧面板字段仍可用（兼容别名）
  const legacy = await (await fetch(`${base}/bots`, { headers: H })).json()
  assert.equal(legacy.orgs.find((o) => o.orgId === gid).masterBotId, 'bot-m')

  // 4. topic 快照 + master chat 登记
  await fetch(`${base}/topic`, {
    method: 'POST', headers: H,
    body: JSON.stringify({
      id: 'topic-snap', goal: 'g', boundaries: '', acceptance: ['a'],
      status: 'running', createdAt: Date.now(),
      groupId: gid, projectId: 'proj-1', masterBotId: 'bot-m',
    }),
  })
  const chat = await fetch(`${base}/topic/topic-snap/master-chat`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ masterChatId: 'chat-1' }),
  })
  assert.equal((await chat.json()).masterChatId, 'chat-1')

  const { topic } = await (await fetch(`${base}/topic/topic-snap`, { headers: H })).json()
  assert.equal(topic.projectId, 'proj-1')
  assert.equal(topic.masterBotId, 'bot-m')
  assert.equal(topic.masterChatId, 'chat-1')
})

test('复派同一条线：保留打回计数与证据', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'ledger-test-'))
  t.after(async () => { await rm(tempDir, { recursive: true, force: true }) })

  const fastify = await createServer(tempDir)
  await fastify.listen({ port: 0, host: '127.0.0.1' })
  t.after(async () => { await fastify.close() })

  const base = `http://127.0.0.1:${fastify.server.address().port}`
  const token = (await readFile(join(tempDir, 'token'), 'utf-8')).trim()
  const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  await fetch(`${base}/topic`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ id: 'tp', goal: 'g', boundaries: '', acceptance: ['a'], status: 'running', createdAt: Date.now() }),
  })

  const mk = (spec) => fetch(`${base}/topic/tp/line`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ id: 'l1', topicId: 'tp', spec, acceptance: ['a'], status: 'draft' }),
  })

  const r1 = await (await mk('第一版')).json()
  assert.ok(r1.token)

  // 打回一次 + 记一条证据（用 line token）
  await fetch(`${base}/topic/tp/line/l1/report`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${r1.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ outcome: 'ok', summary: '第一版做完了', evidence: ['/tmp/a.txt'] }),
  })
  await fetch(`${base}/topic/tp/line/l1/reject`, {
    method: 'POST', headers: H, body: JSON.stringify({ reason: '不合格' }),
  })

  // 复派：换 spec，计数与证据必须还在
  const r2 = await (await mk('第二版')).json()
  assert.ok(r2.token)
  assert.notEqual(r2.token, r1.token) // token 换新

  const { lines } = await (await fetch(`${base}/topic/tp`, { headers: H })).json()
  const line = lines.find((l) => l.id === 'l1')
  assert.equal(line.spec, '第二版')
  assert.equal(line.rejectCount, 1)
  assert.deepEqual(line.evidence, ['/tmp/a.txt'])
})

test('撤线：不参与收敛判断', async (t) => {
  const tempDir = await mkdtemp(join(tmpdir(), 'ledger-test-'))
  t.after(async () => { await rm(tempDir, { recursive: true, force: true }) })
  const fastify = await createServer(tempDir)
  await fastify.listen({ port: 0, host: '127.0.0.1' })
  t.after(async () => { await fastify.close() })

  const base = `http://127.0.0.1:${fastify.server.address().port}`
  const token = (await readFile(join(tempDir, 'token'), 'utf-8')).trim()
  const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  await fetch(`${base}/topic`, { method: 'POST', headers: H,
    body: JSON.stringify({ id: 'tp', goal: 'g', boundaries: '', acceptance: ['a'], status: 'running', createdAt: Date.now() }) })

  for (const id of ['keep', 'drop']) {
    await fetch(`${base}/topic/tp/line`, { method: 'POST', headers: H,
      body: JSON.stringify({ id, topicId: 'tp', spec: 's', acceptance: ['a'], status: 'draft' }) })
  }

  // 撤掉 drop，再验收 keep → 话题应收敛
  const ab = await fetch(`${base}/topic/tp/line/drop/abandon`, {
    method: 'POST', headers: H, body: JSON.stringify({ reason: '被新线取代' }) })
  assert.equal(ab.status, 200)

  const acc = await (await fetch(`${base}/topic/tp/line/keep/accept`, {
    method: 'POST', headers: H,
    body: JSON.stringify({ reason: '达标', watcherVerdict: 'pass' }),
  })).json()
  assert.equal(acc.allAccepted, true)
  assert.equal(acc.totalLines, 2) // 仍列出两行，但撤掉的不参与判断

  const { topic } = await (await fetch(`${base}/topic/tp`, { headers: H })).json()
  assert.equal(topic.status, 'done')

  // 已验收的线不能撤
  const deny = await fetch(`${base}/topic/tp/line/keep/abandon`, {
    method: 'POST', headers: H, body: JSON.stringify({ reason: 'x' }) })
  assert.equal(deny.status, 409)
})
