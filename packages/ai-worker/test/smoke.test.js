/**
 * End-to-end smoke test: the REAL host halves of dsh-task-board (extended) and
 * dsh-ai-worker run against an in-memory DSH ctx and a fake dsh-bot, and the MVP
 * loop from the design doc completes: parent → design (architect) → development
 * → review + test in parallel → parent done, plus the rework path on a failed review.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const WS = { id: 'ws1', title: 'proj', path: '/ws/proj', sessionIds: [] }

function memoryCtx() {
  const files = new Map()
  const services = new Map()
  const routes = []
  const tools = []
  const intervals = []
  const fs = {
    resolve: async (rel, opts) => ((opts && opts.cwd) || WS.path) + '/' + rel,
    readText: async (p) => { if (!files.has(p)) throw new Error('ENOENT ' + p); return files.get(p) },
    writeText: async (p, text) => { files.set(p, text) },
  }
  const shell = {
    resolve: (o) => o,
    // git commands fail (non-git workspace → no worktrees); mkdir/rm (state-file lock, report dirs) succeed
    run: async (o) => ({ exitCode: /^(mkdir|rm -rf|stat)/.test(o.command) ? 0 : 1, stdout: { text: '' }, stderr: { text: 'not a git repo' } }),
  }
  const timer = { interval: (fn) => { intervals.push(fn); return () => {} }, timeout: (fn) => { setTimeout(fn, 0); return () => {} } }
  // like cordis: ctx.get(name) returns a provided service or a directly attached one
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

function fakePod(store /* ai-worker stores manager, set later */) {
  const bots = [
    { id: 'lead', name: '主管', title: '', role: 'lead', capabilities: [], toolProfile: 'exec', archivedAt: null, card: {} },
    { id: 'arch', name: '架构师小甲', title: '架构师', role: 'member', capabilities: ['架构设计', '设计'], toolProfile: 'exec', archivedAt: null, card: {} },
    { id: 'dev', name: '开发小乙', title: '开发工程师', role: 'member', capabilities: ['开发', '编码'], toolProfile: 'exec', archivedAt: null, card: {} },
    { id: 'rev', name: '审核员小丙', title: '代码审核', role: 'member', capabilities: ['代码审核'], toolProfile: 'exec', archivedAt: null, card: {} },
    { id: 'tst', name: '测试员小丁', title: '测试工程师', role: 'member', capabilities: ['测试'], toolProfile: 'exec', archivedAt: null, card: {} },
  ]
  const tasks = new Map()
  let seq = 0
  const extra = [] // tools registered through ctx.pod.registerTool
  const createTaskArgs = []
  const pod = {
    extra, createTaskArgs,
    bots: { active: () => bots, get: (id) => bots.find((b) => b.id === id), resolve: (x) => bots.find((b) => b.id === x || b.name === x), lead: () => bots[0] },
    settings: { get: () => ({ paused: false }) },
    registry: { forTask: () => pod._liveSessions || [] },
    _liveSessions: null,
    registerTool: (e) => { extra.push(e); return () => {} },
    async createTask(input) {
      createTaskArgs.push(input)
      const id = 'pod-' + (++seq)
      const task = { id, title: input.title, status: 'queued', updatedAt: Date.now(), result: { summary: '', files: [], assumptions: [], unverified: [] } }
      tasks.set(id, task)
      // the "bot" starts immediately
      task.status = 'running'
      return { ok: true, value: task }
    },
    tasks: {
      get: (id) => tasks.get(id),
      control: (id, action) => { const t = tasks.get(id); if (t && (action === 'accept')) { t.status = 'done'; pod.accepted.push(id) } return { ok: true, value: t } },
    },
    accepted: [],
    /** test helper: deliver a result for a pod task */
    complete(id, summary, status = 'done') { const t = tasks.get(id); t.status = status; t.updatedAt = Date.now(); t.result = { ...t.result, summary }; t.endedAt = Date.now() },
    waiting(id) { const t = tasks.get(id); t.status = 'waiting'; t.updatedAt = Date.now() },
    resume(id) { const t = tasks.get(id); t.status = 'running'; t.updatedAt = Date.now() },
    _tasks: tasks,
  }
  return pod
}

async function boot() {
  const env = memoryCtx()
  const tb = await import('../../task-board/src/index.js')
  tb.apply(env.mk())
  const kanban = env.services.get('kanban')
  assert.ok(kanban, 'task-board provides ctx.kanban')
  const pod = fakePod()
  const aiCtx = env.mk()
  env.services.set('pod', pod)
  const ai = await import('../src/index.js')
  ai.apply(aiCtx)
  const team = env.services.get('aiWorker')
  assert.ok(team, 'ai-worker provides ctx.aiWorker')
  const rpc = env.routes.find((r) => r.path === '/dsh-ai-worker').handler
  const call = async (method, args) => {
    let out
    const res = { setHeader() {}, writeHead() {}, end: (b) => { out = JSON.parse(b) } }
    const req = Readable.from([Buffer.from(JSON.stringify({ method, args }))])
    req.method = 'POST'
    await rpc(req, res)
    return out
  }
  return { ...env, kanban, pod, team, call, store: await team.stores.storeOf(WS) }
}
import { Readable } from 'node:stream'

test('MVP loop: pipeline design → development → review + test → parent done', async () => {
  const { kanban, pod, team, call, store } = await boot()
  const created = await call('team.createTask', { workspaceId: WS.id, title: '用户权限管理模块', description: '实现基于角色的权限管理', mode: 'pipeline', useLlm: false })
  assert.ok(created.ok, created.message)
  const parentId = created.parentId
  assert.equal(created.children.length, 4)

  // scheduler tick 1: design (no deps) is dispatched to the architect bot
  await team.runtime.tick()
  let issues = await kanban.listIssues(WS.id)
  const byKey = Object.fromEntries(created.children.map((c) => [c.key, c.id]))
  const design = issues.find((i) => i.id === byKey.design)
  assert.equal(design.status, 'in_progress')
  assert.equal(design.assigneeId, 'arch')
  assert.equal(issues.find((i) => i.id === byKey.dev).status, 'backlog', 'dependent stays in backlog')
  const designRun = store.runsOf(design.id)[0]
  assert.equal(designRun.status, 'RUNNING')
  assert.match(pod.createTaskArgs[0].brief, /架构师小甲/)

  // architect delivers → dev unblocked → todo → dispatched on the same tick's sweep + next tick
  pod.complete(designRun.podTaskId, 'STATUS: done\n方案：RBAC，接口见文档')
  await team.runtime.tick()
  issues = await kanban.listIssues(WS.id)
  assert.equal(issues.find((i) => i.id === byKey.design).status, 'done')
  assert.ok(store.artifactsOf(design.id).some((a) => a.type === 'DESIGN_DOC'))
  const dev = issues.find((i) => i.id === byKey.dev)
  assert.equal(dev.status, 'in_progress', 'development started after design completed')
  assert.equal(dev.assigneeId, 'dev')

  // developer delivers → review + test both unblocked and run in parallel
  const devRun = store.runsOf(dev.id)[0]
  pod.complete(devRun.podTaskId, 'STATUS: done\n实现完成，分支 at/' + dev.id)
  await team.runtime.tick()
  issues = await kanban.listIssues(WS.id)
  assert.equal(issues.find((i) => i.id === byKey.dev).status, 'done')
  assert.equal(issues.find((i) => i.id === byKey.review).status, 'in_progress')
  assert.equal(issues.find((i) => i.id === byKey.test).status, 'in_progress')
  assert.equal(issues.find((i) => i.id === byKey.review).assigneeId, 'rev')
  assert.equal(issues.find((i) => i.id === byKey.test).assigneeId, 'tst')
  assert.equal(issues.find((i) => i.id === parentId).status, 'in_progress')

  // both deliver → parent done
  pod.complete(store.runsOf(byKey.review)[0].podTaskId, 'STATUS: done\nVERDICT: pass\n无阻塞问题')
  pod.complete(store.runsOf(byKey.test)[0].podTaskId, 'STATUS: done\n12 个用例全部通过')
  await team.runtime.tick()
  issues = await kanban.listIssues(WS.id)
  assert.equal(issues.find((i) => i.id === byKey.review).status, 'done')
  assert.equal(issues.find((i) => i.id === byKey.test).status, 'done')
  assert.equal(issues.find((i) => i.id === parentId).status, 'done')
  const parent = issues.find((i) => i.id === parentId)
  assert.ok(parent.comments.some((c) => c.text.includes('全部子任务已完成')))
  assert.ok(store.artifactsOf(byKey.review).some((a) => a.type === 'REVIEW_REPORT'))
  assert.ok(store.artifactsOf(byKey.test).some((a) => a.type === 'TEST_REPORT'))
  assert.equal(store.state.events.filter((e) => e.eventType === 'run.succeeded').length, 4)
  // the browser-facing detail RPC agrees
  const detail = await call('team.getTaskDetail', { workspaceId: WS.id, issueId: byKey.dev })
  assert.equal(detail.runs.length, 1)
  assert.equal(detail.runs[0].status, 'SUCCEEDED')
  assert.equal(detail.pipeline.id, parentId)
})

test('rework loop: a failed review creates a rework + re-review task, bounded by maxReworks', async () => {
  const { kanban, pod, team, call, store } = await boot()
  const created = await call('team.createTask', { workspaceId: WS.id, title: '订单接口', description: '', mode: 'pipeline', useLlm: false })
  const byKey = Object.fromEntries(created.children.map((c) => [c.key, c.id]))
  await team.runtime.tick()
  pod.complete(store.runsOf(byKey.design)[0].podTaskId, 'STATUS: done')
  await team.runtime.tick()
  pod.complete(store.runsOf(byKey.dev)[0].podTaskId, 'STATUS: done')
  await team.runtime.tick()
  pod.complete(store.runsOf(byKey.review)[0].podTaskId, 'STATUS: done\nVERDICT: fail\n1. 缺少空值校验')
  pod.complete(store.runsOf(byKey.test)[0].podTaskId, 'STATUS: done')
  await team.runtime.tick()
  let issues = await kanban.listIssues(WS.id)
  const rework = issues.find((i) => i.title.startsWith('返工：'))
  assert.ok(rework, 'rework task created')
  assert.equal(rework.assigneeId, 'dev')
  const rereview = issues.find((i) => i.title.startsWith('复审：'))
  assert.equal(rereview.status, 'backlog', 're-review waits for the rework')
  assert.equal(issues.find((i) => i.id === byKey.review).status, 'done')
  assert.equal(issues.find((i) => i.id === created.parentId).status, 'in_progress')
  // rework runs (dispatched on the tick after creation)
  await team.runtime.tick()
  assert.equal((await kanban.getIssue(WS.id, rework.id)).status, 'in_progress')
  pod.complete(store.runsOf(rework.id)[0].podTaskId, 'STATUS: done')
  await team.runtime.tick()
  assert.equal((await kanban.getIssue(WS.id, rereview.id)).status, 'in_progress')
  pod.complete(store.runsOf(rereview.id)[0].podTaskId, 'STATUS: done\nVERDICT: pass')
  await team.runtime.tick()
  issues = await kanban.listIssues(WS.id)
  assert.equal(issues.find((i) => i.id === created.parentId).status, 'done')
})

test('failures retry up to maxAttempts then block; waiting input blocks and resumes; cancel works', async () => {
  const { kanban, pod, team, call, store } = await boot()
  await call('team.setConfig', { workspaceId: WS.id, patch: { maxAttempts: 2, retryBackoffSec: 0 } })
  const single = await call('team.createTask', { workspaceId: WS.id, title: '单独任务', description: 'x', mode: 'single', type: 'development' })
  const id = single.issueId
  await team.runtime.tick()
  let runs = store.runsOf(id)
  assert.equal(runs.length, 1)
  pod.complete(runs[0].podTaskId, 'STATUS: failed\n编译错误', 'failed')
  await team.runtime.tick()
  let issue = await kanban.getIssue(WS.id, id)
  assert.ok(issue.comments.some((c) => c.text.includes('将自动重试')), 'first failure schedules a retry')
  // the retry is claimed immediately through the task-board executor hook (or on the next tick)
  await team.runtime.tick()
  issue = await kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'in_progress')
  runs = store.runsOf(id)
  assert.equal(runs.length, 2, 'second attempt started')
  pod.complete(runs[1].podTaskId, 'STATUS: failed\n还是不行', 'failed')
  await team.runtime.tick()
  issue = await kanban.getIssue(WS.id, id)
  assert.equal(issue.status, 'blocked', 'max attempts reached → blocked')

  // waiting for input mirrors to blocked and back
  const w = await call('team.createTask', { workspaceId: WS.id, title: '会提问的任务', description: '', mode: 'single', type: 'development' })
  await team.runtime.tick()
  const wr = store.runsOf(w.issueId)[0]
  pod.waiting(wr.podTaskId)
  await team.runtime.tick()
  assert.equal((await kanban.getIssue(WS.id, w.issueId)).status, 'blocked')
  assert.equal(store.runsOf(w.issueId)[0].status, 'WAITING_INPUT')
  pod.resume(wr.podTaskId)
  await team.runtime.tick()
  assert.equal((await kanban.getIssue(WS.id, w.issueId)).status, 'in_progress')
  // cancel
  const c = await call('team.cancelRun', { workspaceId: WS.id, issueId: w.issueId })
  assert.ok(c.ok)
  assert.equal((await kanban.getIssue(WS.id, w.issueId)).status, 'blocked')
  assert.equal(store.runsOf(w.issueId)[0].status, 'CANCELLED')
})

test('without a bot executor, bot issues are blocked with a hint and the generic executor never takes them', async () => {
  const env = memoryCtx()
  const tb = await import('../../task-board/src/index.js')
  tb.apply(env.mk())
  const kanban = env.services.get('kanban')
  const out = await kanban.createIssue(WS.id, { title: 'bot task', assigneeType: 'bot', assigneeId: 'x', status: 'todo' })
  kanban.scheduleBatch(await kanban.storeOf(WS.id))
  await new Promise((r) => setTimeout(r, 50))
  const issue = await kanban.getIssue(WS.id, out.issueId)
  assert.equal(issue.status, 'blocked')
  assert.ok(issue.comments.some((c) => c.text.includes('Bot 执行器未就绪')))
  assert.equal(env.services.size >= 1, true)
})

test('ai_team tools create pipelines through the same runtime (no work outside the ledger)', async () => {
  const { team, call, kanban, tools, pod } = await boot()
  const tool = tools.find((t) => t.name === 'ai_worker_create_subtask')
  assert.ok(tool, 'main agent tools registered')
  assert.ok(tools.some((t) => t.name === 'ai_worker_list_bots'))
  const created = await call('team.createTask', { workspaceId: WS.id, title: 'P', description: '', mode: 'pipeline', useLlm: false })
  const exec = { agent: { session: { header: { cwd: WS.path } } } }
  const out = await tool.execute({ parentTaskId: created.parentId, title: '补充：文档', description: 'd', type: 'general' }, exec)
  assert.ok(out.ok, out.message)
  const issues = await kanban.listIssues(WS.id)
  assert.ok(issues.some((i) => i.id === out.issueId && i.parentId === created.parentId))
  // bot-session tool from ctx.pod.registerTool
  assert.equal(pod.extra.length, 1, 'bot tool registered through ctx.pod.registerTool')
  assert.equal(pod.extra[0].applies({ kind: 'task' }), true)
  assert.equal(pod.extra[0].applies({ kind: 'consult' }), false)
})

test("dsh-bot 'review' delivery counts as success and is accepted; a stale task with a live session is not failed", async () => {
  const { kanban, pod, team, call, store } = await boot()
  const single = await call('team.createTask', { workspaceId: WS.id, title: '提交待验收', description: '', mode: 'single', type: 'development' })
  await team.runtime.tick()
  const run = store.runsOf(single.issueId)[0]
  // the bot submitted and dsh-bot put the task into 'review' (awaiting acceptance)
  pod.complete(run.podTaskId, 'STATUS: done\n实现完成', 'review')
  pod._liveSessions = null
  await team.runtime.tick()
  assert.equal(store.runsOf(single.issueId)[0].status, 'SUCCEEDED')
  assert.equal((await kanban.getIssue(WS.id, single.issueId)).status, 'done')
  assert.deepEqual(pod.accepted, [run.podTaskId], "pod task accepted so dsh-bot's ledger closes it")

  // lease: no task update for a long time, but the session is still running → keep the run
  const slow = await call('team.createTask', { workspaceId: WS.id, title: '长命令', description: '', mode: 'single', type: 'development' })
  await team.runtime.tick()
  const slowRun = store.runsOf(slow.issueId)[0]
  const task = pod._tasks.get(slowRun.podTaskId)
  task.updatedAt = Date.now() - 10 * 60 * 1000 // 10 minutes without a task update
  pod._liveSessions = [{ id: 'sess-1', status: 'active' }]
  await team.runtime.tick()
  assert.equal(store.runsOf(slow.issueId)[0].status, 'RUNNING', 'live session keeps the lease')
  // the session is gone and the task is stale → lost worker
  pod._liveSessions = [{ id: 'sess-1', status: 'retired' }]
  await team.runtime.tick()
  assert.equal(store.runsOf(slow.issueId)[0].status, 'FAILED')
  assert.ok(store.runsOf(slow.issueId)[0].error.includes('租约过期'))
})
