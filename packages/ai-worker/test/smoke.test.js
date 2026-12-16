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
  const tasks = new Map(); const sessions = new Map(); let seq = 0
  const audit = []
  const pod = {
    audit,
    workspaceRoot: '/home/u/Pod',
    bots: { active: () => bots, get: (id) => bots.find((b) => b.id === id), resolve: (x) => bots.find((b) => b.id === x || b.name === x), lead: () => bots[0] },
    settings: { get: () => ({ paused: false }) },
    registry: { forTask: (taskId) => [...sessions.values()].filter((s) => s.taskId === taskId) },
    registerTool: () => () => {},
    registerTemplate: () => () => {},
    teams: { list: () => [], fromTemplate: () => ({ ok: true, value: { id: 'team1' } }) },
    rooms: { ensureLeadRoom: () => ({ id: 'room-lead' }), post: (roomId, m) => ({ id: 'msg-' + (++seq), roomId, ...m }) },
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

test('dispatch → running → done: one run, one dsh-bot task, artifact + done status', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  assert.equal(run.status, 'RUNNING'); assert.ok(run.podTaskId)
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'in_progress')
  h.pod.complete(run.podTaskId, 'STATUS: done\n实现完成')
  await h.team.runtime.tick()
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'done')
  assert.equal(h.store.runsOf(id)[0].status, 'SUCCEEDED')
  assert.ok(h.store.artifactsOf(id).some((a) => a.type === 'CODE_DIFF'))
  assert.equal(h.pod._tasks.size, 1, 'exactly one dsh-bot task')
})

test('the lead bot is never the executor when a role bot matches the task type', async () => {
  const h = await boot()
  const id = await makeIssue(h, { assigneeBotId: 'lead', type: 'test' })
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  assert.equal(run.botId, 'tst', 'test task goes to the tester, not to Super-Worker')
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

test('a failed code review blocks the issue for a human decision (no automatic rework loop)', async () => {
  const h = await boot()
  const id = await makeIssue(h, { type: 'review' })
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  h.pod.complete(run.podTaskId, 'STATUS: done\nVERDICT: fail\n缺少空值校验')
  await h.team.runtime.tick()
  const issue = await h.kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'blocked'); assert.ok(issue.comments.some((c) => c.text.includes('审核未通过')))
})

test('STATUS: stuck blocks the issue for a human without retrying (escape hatch)', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  h.pod.complete(run.podTaskId, 'STATUS: stuck\n没有测试环境的访问权限', 'failed')
  await h.team.runtime.tick()
  const issue = await h.kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'blocked')
  assert.ok(issue.comments.some((c) => c.text.includes('卡住') && c.text.includes('访问权限')))
  assert.equal(h.store.runsOf(id).length, 1, 'no retry')
})

test('ai_worker_steer sends a principle correction into the running task session and logs it', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  const sent = []
  h.pod.tasks.sendToTask = (task, text) => { sent.push(text); return { ok: true } }
  const tool = h.tools.find((t) => t.name === 'ai_worker_steer')
  assert.ok(tool, 'tool registered')
  const out = await tool.execute({ taskId: id, principle: 'prove-it-works', detail: '请贴出真实测试输出' }, { agent: { session: { header: { cwd: WS.path } } } })
  assert.equal(out.ok, true, out.message)
  assert.equal(sent.length, 1)
  assert.ok(sent[0].includes('拿真证据证明能跑') && sent[0].includes('请贴出真实测试输出'))
  assert.ok(h.store.state.events.some((e) => e.eventType === 'run.steered' && e.payload.principle === 'prove-it-works'))
  const bad = await tool.execute({ taskId: id, principle: 'nope' }, { agent: { session: { header: { cwd: WS.path } } } })
  assert.equal(bad.ok, false)
})

const PLAN = 'STATUS: done\n计划已就绪\n```plan\n' + JSON.stringify({ clarify: [], goal: '导出全部行', suggestions: ['用流式写入'], subtasks: [
  { key: 'api', title: '定义导出接口契约', description: '字段与错误码', type: 'design', acceptance: ['契约文档评审通过'], dependsOn: [] },
  { key: 'be', title: '后端实现导出', description: '实现接口', type: 'development', stack: 'backend', acceptance: ['60k 行 fixture 全部导出'], dependsOn: ['api'] },
  { key: 'fe', title: '前端导出按钮', description: '调用接口', type: 'development', stack: 'frontend', acceptance: ['点击后下载文件'], dependsOn: ['api'] },
  { key: 'qa', title: '联调测试', description: '', type: 'test', acceptance: ['测试报告'], dependsOn: ['be', 'fe'] },
] }) + '\n```'

test('requirement: planning run by the lead → plan awaiting confirmation → confirm creates wired subtasks → roll-up', async () => {
  const h = await boot()
  const id = await makeIssue(h, { type: 'requirement', mode: 'single' })
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  assert.equal(run.botId, 'lead', 'planning is done by the lead bot')
  assert.ok(h.pod._tasks.get(run.podTaskId).title.startsWith('[' + id + '] 规划'), 'planning task, not implementation')
  h.pod.complete(run.podTaskId, PLAN); await h.team.runtime.tick()
  let issue = await h.kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'in_review'); assert.ok(issue.comments.some((c) => c.text.includes('待确认') && c.text.includes('后端实现导出')))
  assert.equal(h.store.state.plans[id].subtasks.length, 4)
  const c = await h.call('team.confirmPlan', { workspaceId: WS.id, issueId: id })
  assert.ok(c.ok && c.count === 4, c.message)
  issue = await h.kanban.getIssue(WS.id, id); assert.equal(issue.status, 'in_progress')
  const children = await h.kanban.listIssues(WS.id, (i) => i.parentId === id)
  const byTitle = Object.fromEntries(children.map((ch) => [ch.title, ch]))
  assert.equal(byTitle['定义导出接口契约'].status, 'todo', 'no dependencies → todo')
  assert.equal(byTitle['后端实现导出'].status, 'backlog', 'has dependencies → backlog')
  assert.deepEqual(byTitle['联调测试'].blockedBy.sort(), [byTitle['后端实现导出'].id, byTitle['前端导出按钮'].id].sort())
  assert.ok(byTitle['前端导出按钮'].labels.includes('前端'))
  // dependency done → child released to todo
  await h.kanban.setStatus(WS.id, byTitle['定义导出接口契约'].id, 'done', { by: 'system' })
  await h.team.runtime.tick()
  // released to todo; the same tick may already claim it (in_progress) — it must no longer be backlog
  assert.ok(['todo', 'in_progress'].includes((await h.kanban.getIssue(WS.id, byTitle['后端实现导出'].id)).status))
  // all children done → parent done
  for (const ch of children) await h.kanban.setStatus(WS.id, ch.id, 'done', { by: 'system' })
  await h.team.runtime.tick()
  issue = await h.kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'done'); assert.ok(issue.comments.some((x) => x.text.includes('需求完成')))
})

test('requirement: when the lead needs clarification the parent is blocked with the questions; replan re-queues it', async () => {
  const h = await boot()
  const id = await makeIssue(h, { type: 'requirement', mode: 'single' })
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  h.pod.complete(run.podTaskId, 'STATUS: done\n需要澄清\n```plan\n' + JSON.stringify({ clarify: ['目标用户是谁？'], goal: '', suggestions: [], subtasks: [] }) + '\n```')
  await h.team.runtime.tick()
  const issue = await h.kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'blocked'); assert.ok(issue.comments.some((c) => c.text.includes('目标用户是谁')))
  const r = await h.call('team.replan', { workspaceId: WS.id, issueId: id })
  assert.ok(r.ok); assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'todo')
})

test('briefs carry the team rules (AGENTS.md) and a failed run asks the lead for a retro', async () => {
  const h = await boot()
  const id = await makeIssue(h)
  await h.team.runtime.tick()
  const run = h.store.runsOf(id)[0]
  assert.ok(run.prompt.includes('团队守则'), 'team rules injected into the brief')
  const posts = []
  const origPost = h.pod.rooms.post; h.pod.rooms.post = (rid, m) => { posts.push(m); return origPost(rid, m) }
  h.pod.complete(run.podTaskId, 'STATUS: failed\nTypeError: x is not a function', 'failed')
  await h.team.runtime.tick()
  assert.ok(posts.some((m) => m.body.includes('复盘请求') && m.body.includes('执行失败')), 'retro requested in the lead room')
})
