/**
 * CSV export (PATCHES.md P12) through the REAL host half of dsh-task-board.
 * Same in-memory ctx as smoke.test.js (memoryCtx is not exported there, so it is copied
 * verbatim); data is created through the kanban service (createIssue / archiveIssue /
 * moveIssue) and the registered /dsh-task-board/export.csv handler is invoked with
 * Node-style req/res stubs, the way dsh-host-webserver hands the request over.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

const WS = { id: 'ws1', title: 'proj', path: '/ws/proj', sessionIds: [] }
const HEADER = ['id', '标题', '状态', '类型', '负责人', '创建时间']

// verbatim copy of memoryCtx() in smoke.test.js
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

async function boot() {
  const env = memoryCtx()
  const tb = await import('../../task-board/src/index.js')
  tb.apply(env.mk())
  const kanban = env.services.get('kanban')
  const route = env.routes.find((r) => r.path === '/dsh-task-board/export.csv')
  assert.ok(route && typeof route.handler === 'function', 'export route registered by the host half')
  // kanban.archiveIssue only exists as an RPC method on the board channel (not on the service)
  const board = async (method, args) => {
    let out
    const res = { setHeader() {}, writeHead() {}, end: (b) => { out = JSON.parse(b) } }
    const req = Readable.from([Buffer.from(JSON.stringify({ method, args }))]); req.method = 'POST'
    await env.routes.find((r) => r.path === '/dsh-task-board').handler(req, res)
    return out
  }
  return { ...env, kanban, board, handler: route.handler }
}

async function archiveIssue(h, id) {
  const r = await h.board('kanban.archiveIssue', { workspaceId: WS.id, id, archived: true })
  assert.ok(r.ok, r.message)
}

// call the route like dsh-host-webserver does: raw req (method + url), Node-like res
async function call(handler, { method = 'GET', url = '/dsh-task-board/export.csv?workspaceId=' + WS.id } = {}) {
  const out = { headers: {}, status: 200, chunks: [] }
  const res = {
    setHeader: (k, v) => { out.headers[String(k).toLowerCase()] = v },
    writeHead: (status) => { out.status = status },
    end: (b) => { if (b != null) out.chunks.push(Buffer.isBuffer(b) ? b : Buffer.from(String(b))) },
  }
  await handler({ method, url }, res)
  out.body = Buffer.concat(out.chunks)
  return out
}

// minimal RFC 4180 reader (BOM-aware) used only to cross-check the output
function parseCsv(buf) {
  const text = buf.toString('utf8').replace(/^\uFEFF/, '')
  const rows = []; let row = []; let field = ''; let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++ } else quoted = false }
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\r' && text[i + 1] === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++ }
    else if (c === '\n' || c === '\r') { row.push(field); rows.push(row); row = []; field = '' }
    else field += c
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row) }
  return rows
}

async function createIssue(h, args) {
  const r = await h.kanban.createIssue(WS.id, args)
  assert.ok(r.ok, r.message)
  return r.issueId
}

test('export: data rows = non-archived issues, fixed header, UTF-8 BOM (EF BB BF)', async () => {
  const h = await boot()
  const ids = []
  for (const title of ['任务甲', '任务乙', '任务丙', '任务丁']) ids.push(await createIssue(h, { title, taskType: 'development', assignee: '张三' }))
  await archiveIssue(h, ids[1])
  const out = await call(h.handler)
  assert.equal(out.status, 200)
  assert.equal(out.headers['content-type'], 'text/csv; charset=utf-8')
  assert.deepEqual([...out.body.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'first 3 bytes are EF BB BF')
  const rows = parseCsv(out.body)
  assert.deepEqual(rows[0], HEADER, 'header')
  const expected = await h.kanban.listIssues(WS.id, (i) => !i.archivedAt)
  assert.equal(rows.length - 1, expected.length, 'data rows = non-archived issue count')
  assert.equal(rows.length - 1, 3)
  const exportedIds = rows.slice(1).map((r) => r[0]).sort()
  assert.deepEqual(exportedIds, [ids[0], ids[2], ids[3]].sort(), 'archived issue is not exported')
  assert.ok(!out.body.toString('utf8').includes(ids[1]), 'archived id absent from the file')
  for (const r of rows.slice(1)) {
    const issue = await h.kanban.getIssue(WS.id, r[0])
    assert.deepEqual(r.slice(0, 5), [issue.id, issue.title, issue.status, issue.taskType, '张三'])
    assert.equal(r[5], issue.createdAt)
  }
})

test('export: a canceled issue that is not archived is exported with status canceled', async () => {
  const h = await boot()
  const id = await createIssue(h, { title: '已取消的任务', taskType: 'test' })
  const m = await h.kanban.setStatus(WS.id, id, 'canceled')
  assert.ok(m.ok, m.message)
  assert.equal((await h.kanban.getIssue(WS.id, id)).status, 'canceled')
  const rows = parseCsv((await call(h.handler)).body)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[1].slice(0, 4), [id, '已取消的任务', 'canceled', 'test'])
})

test('export: commas, double quotes and newlines are RFC 4180 escaped and round-trip', async () => {
  const h = await boot()
  const title = '标题, 带"引号"和\n换行'
  const id = await createIssue(h, { title, taskType: null, assigneeId: 'bot-7' })
  const out = await call(h.handler)
  assert.equal(out.status, 200)
  assert.ok(out.body.toString('utf8').includes('"标题, 带""引号""和\n换行"'), 'quoted, inner quotes doubled')
  const rows = parseCsv(out.body)
  assert.equal(rows.length, 2, 'one data row despite the embedded newline')
  assert.equal(rows[1][1], title, 'title round-trips')
  assert.deepEqual(rows[1].slice(0, 1).concat(rows[1].slice(2, 5)), [id, 'backlog', '', 'bot-7'], 'null taskType → empty, assigneeId as fallback')
})

test('export: missing or unknown workspaceId → 400 invalid workspaceId', async () => {
  const h = await boot()
  for (const url of ['/dsh-task-board/export.csv', '/dsh-task-board/export.csv?workspaceId=', '/dsh-task-board/export.csv?workspaceId=nope']) {
    const out = await call(h.handler, { url })
    assert.equal(out.status, 400, url)
    assert.equal(out.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(out.body.toString('utf8')), { ok: false, message: 'invalid workspaceId' })
  }
})

test('export: POST (any non-GET) → 405 with Allow: GET and no CSV body', async () => {
  const h = await boot()
  await createIssue(h, { title: 'x' })
  for (const method of ['POST', 'HEAD', 'PUT']) {
    const out = await call(h.handler, { method })
    assert.equal(out.status, 405, method)
    assert.equal(out.headers.allow, 'GET')
    assert.deepEqual(JSON.parse(out.body.toString('utf8')), { ok: false, message: 'method not allowed' })
  }
})
