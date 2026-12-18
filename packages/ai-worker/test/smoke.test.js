/**
 * End-to-end smoke tests: the REAL host halves of dsh-task-board (extended) and dsh-ai-worker run
 * against an in-memory DSH ctx and a fake dsh-bot. Covers the one-task-one-session model:
 * dispatch, retry/back-off, waiting/resume, cancel, watchdog stop, session reuse on re-run,
 * adoption after a restart, and "the lead bot is never the executor".
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

const WS = { id: 'ws1', title: 'proj', path: '/ws/proj', sessionIds: [] }

function memoryCtx() {
  const files = new Map(); const services = new Map(); const routes = []; const tools = []
  const fs = {
    resolve: async (rel, opts) => ((opts && opts.cwd) || WS.path) + '/' + rel,
    readText: async (p) => { if (!files.has(p)) throw new Error('ENOENT ' + p); return files.get(p) },
    writeText: async (p, text) => { files.set(p, text) },
  }
  const shell = { resolve: (o) => o, run: async (o) => ({ exitCode: /^(mkdir|rm -rf|stat|test)/.test(o.command) ? 0 : 1, stdout: { text: '' }, stderr: { text: 'not a git repo' } }) }
  const timer = { interval: (fn) => { intervals.push(fn); return () => {} }, timeout: (fn) => { setTimeout(fn, 0); return () => {} } }
  const intervals = []
  const mk = () => {
    const base = {
      fs, shell, timer,
      logger: { info() {}, warn() {}, error() {} },
      webServer: { register: (r) => { routes.push(r); return () => {} } },
      tools: { register: (t) => { tools.push(t); return () => {} } },
      workspaceRegistry: { get: (id) => (id === WS.id ? WS : null), list: () => [WS], resolveByPath: async (p) => (p.startsWith(WS.path) ? WS : null) },
      agents: { get: () => undefined, list: () => [], currentInitiator: () => undefined },
      subagents: { start: async () => { throw new Error('no subagents in smoke test') } },
      effect: (fn) => { try { return fn() } catch (e) { return () => {} } },
      provide: (name, value) => { services.set(name, value); return () => services.delete(name) },
      get: (name) => (services.has(name) ? services.get(name) : base[name]),
    }
    return base
  }
  return { ctx: mk(), files, services, routes, tools, intervals, mk }
}

function fakePod() {
  const bots = [
    { id: 'lead', name: 'Super-Worker', title: '主管', role: 'lead', capabilities: ['统筹'], toolProfile: 'exec', archivedAt: null, card: {} },
    { id: 'dev', name: '开发工程师小乙', title: '开发工程师', role: 'member', capabilities: ['开发', '编码'], toolProfile: 'exec', archivedAt: null, card: {} },
    { id: 'rev', name: '审核员小丙', title: '代码审核', role: 'member', capabilities: ['代码审核'], toolProfile: 'exec', archivedAt: null, card: {} },
    { id: 'tst', name: '测试员小丁', title: '测试工程师', role: 'member', capabilities: ['测试'], toolProfile: 'exec', archivedAt: null, card: {} },
  ]
  const tasks = new Map(); const sessions = new Map(); let seq = 0; const posted = []
  const audit = []
  const pod = {
    audit,
    workspaceRoot: '/tmp/pod-smoke-' + process.pid, // writable so team rules can be written in tests
    bots: { active: () => bots, get: (id) => bots.find((b) => b.id === id), resolve: (x) => bots.find((b) => b.id === x || b.name === x), lead: () => bots[0] },
    leadId: 'lead',
    settings: { get: () => ({ paused: false }) },
    registry: { forTask: (taskId) => [...sessions.values()].filter((s) => s.taskId === taskId) },
    registerTool: () => () => {},
    registerTemplate: () => () => {},
    teams: { list: () => [], fromTemplate: () => ({ ok: true, value: { id: 'team1' } }) },
    rooms: { ensureLeadRoom: () => ({ id: 'room-lead' }), groups: { create: ({ name, memberIds }) => { const room = { id: 'room-p-' + (++seq), kind: 'task', title: name, memberIds }; return { ok: true, value: room } } }, post: (roomId, m) => { posted.push({ roomId, ...m }); return { id: 'msg-' + (++seq), roomId, ...m } } },
    async createTask(input) {
      const id = 'task_' + (++seq)
      const task = { id, title: input.title, status: 'running', createdAt: Date.now(), updatedAt: Date.now(), endedAt: null, endReason: null, note: '', ownerBotId: input.bot, result: { summary: '', files: [], assumptions: [], unverified: [] } }
      tasks.set(id, task)
      sessions.set('sess-' + id, { id: 'sess-' + id, taskId: id, status: 'active' })
      audit.push({ kind: 'task.delegate', subject: id })
      return { ok: true, value: task }
    },
    tasks: {
      get: (id) => tasks.get(id),
      roots: () => [...tasks.values()],
      control: (id, action, actor, why) => {
        const t = tasks.get(id); if (!t) return { ok: false }
        audit.push({ kind: 'task.' + action, subject: id, actor })
        if (action === 'cancel' || action === 'stop') { t.status = 'stopped'; t.endedAt = Date.now(); t.endReason = 'stopped' }
        else if (action === 'resume' || action === 'retry') { t.status = 'running'; t.endedAt = null; t.endReason = null; t.updatedAt = Date.now() }
        else if (action === 'accept') { t.status = 'done'; t.endedAt = Date.now() }
        return { ok: true, value: t }
      },
      sendToTask: () => ({ ok: true }),
    },
    _posted: posted,
    // test helpers
    complete(id, summary, status = 'done') { const t = tasks.get(id); t.status = status; t.updatedAt = Date.now(); t.result = { ...t.result, summary }; if (status === 'done') t.endedAt = Date.now() },
    waiting(id) { const t = tasks.get(id); t.status = 'waiting'; t.updatedAt = Date.now() },
    watchdogStop(id) { const t = tasks.get(id); t.status = 'stopped'; t.note = '连续 3 次提醒都没有汇报，已停下等处理'; sessions.forEach((s) => { if (s.taskId === id) s.status = 'active' }) },
    retireSession(id) { sessions.forEach((s) => { if (s.taskId === id) s.status = 'retired' }) },
    _tasks: tasks,
  }
  return pod
}

async function boot() {
  const env = memoryCtx()
  const tb = await import('../../task-board/src/index.js')
  tb.apply(env.mk())
  const kanban = env.services.get('kanban')
  const pod = fakePod()
  env.services.set('pod', pod)
  const ai = await import('../src/index.js')
  aiCtx = env.mk()
  ai.apply(aiCtx)
  const team = env.services.get('aiWorker')
  const rpc = env.routes.find((r) => r.path === '/dsh-ai-worker').handler
  const call = async (method, args) => {
    let out
    const res = { setHeader() {}, writeHead() {}, end: (b) => { out = JSON.parse(b) } }
    const req = Readable.from([Buffer.from(JSON.stringify({ method, args }))]); req.method = 'POST'
    await rpc(req, res)
    return out
  }
  const store = await team.stores.storeOf(WS)
  return { ...env, kanban, pod, team, call, store }
}
let aiCtx

async function makeIssue(h, extra = {}) {
  const r = await h.call('team.createTask', { workspaceId: WS.id, title: 'T', description: 'd', mode: 'single', type: 'development', ...extra })
  assert.ok(r.ok, r.message)
  return r.issueId
}

test('dispatch → running → done: one run, one dsh-bot task, artifact + done status (gate passes in the workspace itself)', async () => {
  const h = await boot()
  // a passing development gate is required for done; this fake workspace is not a git repo, so the gate runs in ws.path
  await h.call('team.setConfig', { workspaceId: WS.id, patch: { verifyCommand: 'pnpm test' } })
  h.team.runtime.verify = async (cwd) => { assert.equal(cwd, WS.path); return { exitCode: 0, output: 'ok' } }
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  assert.equal(run.status, 'RUNNING'); assert.ok(run.podTaskId)
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'in_progress')
  h.pod.complete(run.podTaskId, 'STATUS: done\n实现完成')
  await h.team.runtime.tick()
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'done')
  assert.equal(h.store.runsOf(id)[0].status, 'SUCCEEDED')
  assert.equal(h.store.runsOf(id)[0].gate.exitCode, 0)
  assert.ok(h.store.artifactsOf(id).some((a) => a.type === 'CODE_DIFF'))
  assert.equal(h.pod._tasks.size, 1, 'exactly one dsh-bot task')
})

test('without a verify command a development task is delivered unverified (in_review), never done on the bot\'s word', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  h.pod.complete(h.store.runsOf(id)[0].podTaskId, 'STATUS: done\n实现完成')
  await h.team.runtime.tick()
  const issue = await h.kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'in_review')
  assert.ok(issue.comments.some((c) => c.text.includes('未经自动验证')))
  assert.equal(h.store.runsOf(id)[0].gate.exitCode, null)
})

test('the bot that wrote the code never reviews it, even when pinned as the reviewer', async () => {
  const h = await boot()
  const devId = await makeIssue(h, { type: 'development', assigneeBotId: 'dev' })
  await h.team.runtime.tick()
  assert.equal(h.store.runsOf(devId)[0].botId, 'dev')
  h.pod.complete(h.store.runsOf(devId)[0].podTaskId, 'STATUS: done'); await h.team.runtime.tick()
  const rv = await h.call('team.createTask', { workspaceId: WS.id, title: '审核', description: 'd', mode: 'single', type: 'review', blockedBy: [devId], assigneeBotId: 'dev' })
  await h.team.runtime.tick()
  const run = h.store.runsOf(rv.issueId)[0]
  assert.ok(run, 'review dispatched to another bot')
  assert.notEqual(run.botId, 'dev')
})

test('a review without an explicit verdict is blocked for a human, not treated as a pass', async () => {
  const h = await boot()
  const devId = await makeIssue(h, { type: 'development' })
  await h.team.runtime.tick()
  h.pod.complete(h.store.runsOf(devId)[0].podTaskId, 'STATUS: done'); await h.team.runtime.tick()
  const rv = await h.call('team.createTask', { workspaceId: WS.id, title: '审核', description: 'd', mode: 'single', type: 'review', blockedBy: [devId] })
  await h.team.runtime.tick()
  h.pod.complete(h.store.runsOf(rv.issueId)[0].podTaskId, 'STATUS: done\n我看完了，代码风格总体不错。'); await h.team.runtime.tick()
  const review = await h.kanban.getIssue(WS.id, rv.issueId)
  assert.equal(review.status, 'blocked')
  assert.ok(review.comments.some((c) => c.text.includes('没有给出明确结论')))
  assert.equal((await h.kanban.listIssues(WS.id, (i) => (i.labels || []).includes('返工'))).length, 0, 'no rework without a fail verdict')
})

test('the lead bot is never the executor when a role bot matches the task type', async () => {
  const h = await boot()
  const id = await makeIssue(h, { assigneeBotId: 'lead', type: 'test' })
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  assert.equal(run.botId, 'dev', 'test task folds into self-test -> developer, never the lead')
})

test('failures retry with back-off up to maxAttempts, then block', async () => {
  const h = await boot()
  await h.call('team.setConfig', { workspaceId: WS.id, patch: { maxAttempts: 2, retryBackoffSec: 0 } })
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  let runs = h.store.runsOf(id)
  h.pod.complete(runs[0].podTaskId, 'STATUS: failed\n编译错误', 'failed')
  await h.team.runtime.tick()
  let issue = await h.kanban.getIssue(WS.id, id)
  // with zero back-off the retry may already have been claimed (in_progress) by the board's executor hook
  assert.ok(['todo', 'in_progress'].includes(issue.status)); assert.ok(issue.comments.some((c) => c.text.includes('重试')))
  await h.team.runtime.tick()
  runs = h.store.runsOf(id); assert.equal(runs.length, 2)
  h.pod.complete(runs[1].podTaskId, 'STATUS: failed', 'failed')
  await h.team.runtime.tick()
  issue = await h.kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'blocked'); assert.ok(issue.comments.some((c) => c.text.includes('最大重试')))
})

test('waiting input → blocked, resume → in_progress; cancel → blocked and pod task cancelled', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  h.pod.waiting(run.podTaskId); await h.team.runtime.tick()
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'blocked')
  h.pod._tasks.get(run.podTaskId).status = 'running'; h.pod._tasks.get(run.podTaskId).updatedAt = Date.now()
  await h.team.runtime.tick()
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'in_progress')
  const c = await h.call('team.cancelRun', { workspaceId: WS.id, issueId: id })
  assert.ok(c.ok); assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'blocked')
  assert.equal(h.pod._tasks.get(run.podTaskId).status, 'stopped')
})

test('watchdog stop keeps the same task/session (blocked for a human), retry in dsh-bot resumes it', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  h.pod.watchdogStop(run.podTaskId)
  await h.team.runtime.tick()
  const issue = await h.kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'blocked'); assert.ok(issue.comments.some((c) => c.text.includes('看门狗')))
  assert.equal(h.store.runsOf(id).length, 1, 'no new run / no new session')
  assert.equal(h.store.runsOf(id)[0].status, 'WAITING_INPUT')
  h.pod._tasks.get(run.podTaskId).status = 'running'; h.pod._tasks.get(run.podTaskId).updatedAt = Date.now()
  await h.team.runtime.tick()
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'in_progress')
})

test('re-running a finished issue reuses its dsh-bot task (same session) instead of creating a new one', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  h.pod.complete(run.podTaskId, 'STATUS: done'); await h.team.runtime.tick()
  await h.call('team.retryIssue', { workspaceId: WS.id, issueId: id })
  await h.team.runtime.tick()
  assert.equal(h.pod._tasks.size, 1, 'still one dsh-bot task')
  assert.equal(h.store.runsOf(id)[1].podTaskId, run.podTaskId, 'second run bound to the same pod task')
  assert.ok(h.pod.audit.some((a) => a.kind === 'task.retry'))
})

test('after a restart the runtime adopts the live pod task and asks dsh-bot to resume it', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  h.pod.retireSession(run.podTaskId)
  // simulate a restart: drop the ledger's run and start a fresh runtime over the same pod + kanban
  await h.store.mutate((s) => { s.runs = [] })
  const ai = await import('../src/index.js')
  ai.apply(h.mk())
  const team2 = h.services.get('aiWorker')
  await team2.runtime.tick()
  const adopted = team2.stores && (await team2.stores.storeOf(WS)).runsOf(id)[0]
  assert.ok(adopted && adopted.podTaskId === run.podTaskId, 'adopted the live pod task')
  assert.ok(h.pod.audit.some((a) => a.kind === 'task.resume' && a.subject === run.podTaskId), 'resume requested')
  assert.equal(h.pod._tasks.size, 1)
})

test('without dsh-bot, bot issues are blocked with a hint; the generic executor never takes them', async () => {
  const env = memoryCtx()
  const tb = await import('../../task-board/src/index.js'); tb.apply(env.mk())
  const kanban = env.services.get('kanban')
  const out = await kanban.createIssue(WS.id, { title: 'bot task', assigneeType: 'bot', assigneeId: 'x', status: 'todo' })
  kanban.scheduleBatch(await kanban.storeOf(WS.id))
  await new Promise((r) => setTimeout(r, 50))
  const issue = await kanban.getIssue(WS.id, out.issueId)
  assert.equal(issue.status, 'blocked'); assert.ok(issue.comments.some((c) => c.text.includes('Bot 执行器未就绪')))
})

test('review fail → automatic rework task + re-review (bounded by maxReworks), then human', async () => {
  const h = await boot()
  const id = await makeIssue(h, { type: 'development' })
  await h.team.runtime.tick()
  h.pod.complete(h.store.runsOf(id)[0].podTaskId, 'STATUS: done'); await h.team.runtime.tick()
  const rv = await h.call('team.createTask', { workspaceId: WS.id, title: '审核', description: 'd', mode: 'single', type: 'review', blockedBy: [id], status: 'todo' })
  await h.team.runtime.tick()
  h.pod.complete(h.store.runsOf(rv.issueId)[0].podTaskId, 'STATUS: done\nVERDICT: fail\n缺少空值校验'); await h.team.runtime.tick()
  const review = await h.kanban.getIssue(WS.id, rv.issueId)
  assert.equal(review.status, 'done'); assert.ok(review.comments.some((c) => c.text.includes('返工任务')))
  const rework = (await h.kanban.listIssues(WS.id, (i) => (i.labels || []).includes('返工') && i.taskType === 'development'))[0]
  const rereview = (await h.kanban.listIssues(WS.id, (i) => i.taskType === 'review' && (i.labels || []).includes('返工')))[0]
  assert.ok(rework && rereview)
  assert.ok(['todo', 'in_progress'].includes(rework.status)); assert.equal(rereview.status, 'backlog')
  assert.deepEqual(rereview.blockedBy, [rework.issueId || rework.id])
  assert.ok(rework.description.includes('缺少空值校验'))
})

test('plan gate: a plan with unverifiable subtasks is sent back once, then handed to a human', async () => {
  const h = await boot()
  const id = await makeIssue(h, { type: 'requirement', mode: 'single' })
  await h.team.runtime.tick()
  let run = h.store.runsOf(id)[0]
  h.pod.complete(run.podTaskId, 'STATUS: done\n```plan\n' + JSON.stringify({ clarify: [], goal: 'g', suggestions: [], subtasks: [{ key: 'a', title: 'A', type: 'development', acceptance: [], dependsOn: [] }] }) + '\n```')
  await h.team.runtime.tick()
  assert.ok(['todo', 'in_progress'].includes((await h.kanban.getIssue(WS.id, id)).status), 'sent back for re-planning (may already be re-planning)')
  assert.ok((await h.kanban.getIssue(WS.id, id)).comments.some((c) => c.text.includes('计划未通过门禁')))
  await h.team.runtime.tick()
  run = h.store.runsOf(id).at(-1)
  h.pod.complete(run.podTaskId, 'STATUS: done\n```plan\n' + JSON.stringify({ clarify: [], goal: 'g', suggestions: [], subtasks: [{ key: 'a', title: 'A', type: 'development', acceptance: [], dependsOn: [] }] }) + '\n```')
  await h.team.runtime.tick()
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'blocked', 'second failure → human')
})

test('acceptance report is written for finished work; the development gate turns a "done" into a retry when verifyCommand fails', async () => {
  const h = await boot()
  const id = await makeIssue(h, { type: 'development' })
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  // no worktree in the fake → gate needs one; simulate by pointing the run at a fake path and injecting a failing verifier
  await h.store.mutate((s) => s.updateRun(run.id, { worktreePath: '/fake/wt' }), false)
  await h.call('team.setConfig', { workspaceId: WS.id, patch: { verifyCommand: 'pnpm test', maxAttempts: 1 } })
  h.team.runtime.verify = async () => ({ exitCode: 1, output: 'FAIL sample test' })
  h.pod.complete(run.podTaskId, 'STATUS: done\n实现完成')
  await h.team.runtime.tick()
  const issue = await h.kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'blocked'); assert.ok(issue.comments.some((c) => c.text.includes('开发门禁未通过')))
  assert.ok(h.store.runsOf(id)[0].gate && h.store.runsOf(id)[0].gate.exitCode === 1)
  // passing gate → done + acceptance report artifact
  await h.call('team.retryIssue', { workspaceId: WS.id, issueId: id })
  await h.team.runtime.tick()
  const run2 = h.store.runsOf(id).at(-1)
  await h.store.mutate((s) => s.updateRun(run2.id, { worktreePath: '/fake/wt' }), false)
  h.team.runtime.verify = async () => ({ exitCode: 0, output: 'ok' })
  h.pod.complete(run2.podTaskId, 'STATUS: done\n## 验证证据\n- pnpm test 全部通过'); await h.team.runtime.tick()
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'done')
  const acc = h.store.artifactsOf(id).find((a) => a.type === 'ACCEPTANCE')
  assert.ok(acc && /acceptance/.test(acc.uri))
})

test('pause / resume keeps the same bot task and session', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  const p = await h.call('team.pauseRun', { workspaceId: WS.id, issueId: id })
  assert.ok(p.ok); assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'blocked')
  const r = await h.call('team.resumeRun', { workspaceId: WS.id, issueId: id })
  assert.ok(r.ok); assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'in_progress')
  assert.equal(h.store.runsOf(id).length, 1, 'same run, same pod task')
})

test('a human comment on an issue is forwarded into the executing bot session', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const sent = []
  h.pod.tasks.sendToTask = (task, text) => { sent.push(text); return { ok: true } }
  const board = h.routes.find((r) => r.path === '/dsh-task-board').handler
  const callBoard = async (method, args) => { let out; const res = { setHeader() {}, writeHead() {}, end: (b) => { out = JSON.parse(b) } }; const req = Readable.from([Buffer.from(JSON.stringify({ method, args }))]); req.method = 'POST'; await board(req, res); return out }
  const out = await callBoard('kanban.addComment', { workspaceId: WS.id, id, text: '请顺便补上空值测试' })
  assert.equal(out.ok, true); assert.ok(out.message.includes('转达'), out.message)
  assert.equal(sent.length, 1); assert.ok(sent[0].includes('请顺便补上空值测试'))
  assert.ok(h.store.state.events.some((e) => e.eventType === 'run.user_comment'))
})




test('steer (running): the correction is delivered into the bot session and logged; optional principle is attached', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const sent = []
  h.pod.tasks.sendToTask = (task, text) => { sent.push(text); return { ok: true } }
  const out = await h.call('team.steer', { workspaceId: WS.id, issueId: id, principle: 'fix-root-causes', text: '先复现再修' })
  assert.ok(out.ok, out.message)
  assert.equal(sent.length, 1); assert.ok(sent[0].includes('修根因不修表象') && sent[0].includes('先复现再修'))
  assert.ok(h.store.state.events.some((e) => e.eventType === 'run.steered' && e.payload.principle === 'fix-root-causes'))
  assert.equal((await h.call('team.steer', { workspaceId: WS.id, issueId: id, principle: 'nope', text: 'x' })).ok, false)
})

test('rework (done): the issue goes back to todo, the same pod task/session is reused and the reason is handed to the bot', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  h.pod.complete(run.podTaskId, 'STATUS: done\n实现完成'); await h.team.runtime.tick()
  // a development task without a verify command lands in in_review (gate); rework applies to both
  assert.ok(['done', 'in_review'].includes((await h.kanban.getIssue(WS.id, id)).status))
  assert.equal((await h.call('team.rework', { workspaceId: WS.id, issueId: id, reason: '' })).ok, false, 'reason required')
  const sent = []
  h.pod.tasks.sendToTask = (task, text) => { sent.push(text); return { ok: true } }
  const out = await h.call('team.rework', { workspaceId: WS.id, issueId: id, reason: '没有处理空值', saveRule: true })
  assert.ok(out.ok, out.message)
  const issue = await h.kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'todo'); assert.ok(issue.comments.some((c) => c.text.includes('打回重做') && c.text.includes('没有处理空值')))
  assert.equal(h.pod._tasks.size, 1, 'no new pod task before dispatch')
  await h.team.runtime.tick()
  assert.equal(h.pod._tasks.size, 1, 'same pod task reused')
  assert.equal(h.store.runsOf(id).length, 2, 'history kept')
  assert.ok(sent.some((m) => m.includes('打回重做') && m.includes('没有处理空值')), 'rework reason handed over')
  assert.ok(sent.some((m) => m.includes('验收标准为准')), 'current acceptance criteria travel with the re-run')
  assert.equal((await h.call('team.listRules', {})).rules.some((r) => r.includes('没有处理空值')), true, 'lesson saved as a team rule')
})

test('confirming a plan creates a project group with the participating bots and announces subtask progress in it', async () => {
  const h = await boot()
  // a plan with a backend + a test subtask
  const id = (await h.call('team.createTask', { workspaceId: WS.id, title: '需求：订单导出', description: 'd', mode: 'single', type: 'requirement' })).issueId
  await h.store.mutate((s) => { s.plans[id] = { summary: '导出订单', clarify: [], suggestions: [], subtasks: [{ key: 'a', title: '后端实现', type: 'development', stack: 'backend', acceptance: ['接口返回 CSV'], dependsOn: [] }, { key: 'b', title: '测试', type: 'test', acceptance: ['测试报告通过'], dependsOn: ['a'] }] } }, false)
  const out = await h.call('team.confirmPlan', { workspaceId: WS.id, issueId: id })
  assert.ok(out.ok, out.message)
  const room = h.pod._posted[0]
  assert.ok(room && room.roomId.startsWith('room-p-'), 'announcement went to the project room')
  assert.equal(h.store.state.plans[id].roomId, room.roomId)
  assert.ok(h.pod._posted.some((m) => m.body.includes('计划已确认')))
  assert.ok(h.pod._posted.every((m) => m.author === 'lead'), 'announcements are posted as the lead bot, not as an unknown author')
  // dispatching a child announces who runs it
  const child = h.store.state.plans[id].children[0]
  await h.call('team.retryIssue', { workspaceId: WS.id, issueId: child.issueId || child.id })
  await h.team.runtime.tick()
  assert.ok(h.pod._posted.some((m) => m.body.includes('开始执行')), 'run start announced')
  // detail carries the project room for the child
  const d = await h.call('team.getTaskDetail', { workspaceId: WS.id, issueId: child.issueId || child.id })
  assert.equal(d.projectRoomId, room.roomId)
})

test('comments on an issue reach the bot: clarify answers and user notes appear in the planning and task briefs', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  const board = h.routes.find((r) => r.path === '/dsh-task-board').handler
  const callBoard = async (method, args) => { let out; const res = { setHeader() {}, writeHead() {}, end: (b) => { out = JSON.parse(b) } }; const req = Readable.from([Buffer.from(JSON.stringify({ method, args }))]); req.method = 'POST'; await board(req, res); return out }
  await callBoard('kanban.addComment', { workspaceId: WS.id, id, text: '导出格式用 CSV，不要 Excel' })
  const issue = await h.kanban.getIssue(WS.id, id)
  const { commentsBlock } = await import('../src/plan.js')
  const block = commentsBlock(issue).join('\n')
  assert.ok(block.includes('导出格式用 CSV'), 'user comment is in the brief block')
  assert.ok(!block.includes('已交给'), 'system status lines are not noise in the brief')
})

test('submitting a requirement from the workbench creates a kanban requirement (plan → gate → confirm → room), not just a lead message', async () => {
  const h = await boot()
  const out = await h.call('team.submitRequirement', { workspaceId: WS.id, title: '订单导出', description: '导出订单为 CSV' })
  assert.ok(out.ok && out.issueId, out.message)
  const issue = await h.kanban.getIssue(WS.id, out.issueId)
  assert.equal(issue.taskType, 'requirement')
  assert.equal(h.pod._posted.filter((m) => m.body.includes('订单导出')).length, 0, 'no lead-room chatter; the board drives it')
})

test('a run interrupted by a service restart (pod task marked stopped) is resumed in the same session, not cancelled', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  // simulate: process restarted while the bot was working
  h.team.runtime.processStartedAt = Date.now()
  h.pod._tasks.get(run.podTaskId).status = 'stopped'; h.pod._tasks.get(run.podTaskId).endedAt = Date.now(); h.pod._tasks.get(run.podTaskId).endReason = 'stopped'
  await h.team.runtime.tick()
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'in_progress', 'not blocked/cancelled')
  assert.equal(h.store.runsOf(id)[0].status, 'RUNNING')
  assert.ok(h.pod.audit.some((a) => a.kind === 'task.retry' && a.subject === run.podTaskId), 'resumed the same pod task')
  // a user stop (before this process started) is still a cancellation
  const id2 = await makeIssue(h); await h.team.runtime.tick(); const r2 = h.store.runsOf(id2)[0]
  h.pod._tasks.get(r2.podTaskId).status = 'stopped'; h.pod._tasks.get(r2.podTaskId).endedAt = Date.now() - 3_600_000
  await h.team.runtime.tick()
  assert.equal((await h.kanban.getIssue(WS.id, id2)).status, 'blocked')
})

test('a human can accept a blocked bot task whose core work is done (manual acceptance)', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  h.pod.complete(run.podTaskId, 'STATUS: stuck\n截图无法执行', 'failed'); await h.team.runtime.tick()
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'blocked')
  const out = await h.call('team.acceptManually', { workspaceId: WS.id, issueId: id, note: '代码已提交，截图略' })
  assert.ok(out.ok, out.message)
  const issue = await h.kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'done'); assert.ok(issue.comments.some((c) => c.text.includes('人工验收通过')))
})
