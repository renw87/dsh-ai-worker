/**
 * CSV export route (PATCHES.md P12): the REAL host half of dsh-task-board runs against the
 * smoke-test style in-memory ctx; the registered /dsh-task-board/export.csv handler is invoked
 * directly with Node-style req/res stubs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

const WS = { id: 'ws1', title: 'proj', path: '/ws/proj', sessionIds: [] }

function memoryCtx() {
  const files = new Map(); const routes = []; const services = new Map()
  const fs = {
    readText: async (p) => { if (!files.has(p)) throw new Error('ENOENT ' + p); return files.get(p) },
    writeText: async (p, text) => { files.set(p, text) },
  }
  const base = {
    fs,
    shell: { resolve: (o) => o, run: async () => ({ exitCode: 1, stdout: { text: '' }, stderr: { text: '' } }) },
    timer: { interval: () => () => {}, timeout: (fn) => { setTimeout(fn, 0); return () => {} } },
    logger: { info() {}, warn() {}, error() {} },
    webServer: { register: (r) => { routes.push(r); return () => {} } },
    tools: { register: () => () => {} },
    workspaceRegistry: { get: (id) => (id === WS.id ? WS : null), list: () => [WS], resolveByPath: async () => null },
    agents: { get: () => undefined, list: () => [], currentInitiator: () => undefined },
    subagents: { start: async () => { throw new Error('no subagents in test') } },
    effect: (fn) => { try { return fn() } catch (e) { return () => {} } },
    provide: (name, value) => { services.set(name, value); return () => services.delete(name) },
  }
  base.get = (name) => (services.has(name) ? services.get(name) : base[name])
  return { ctx: base, routes, services }
}

async function boot() {
  const env = memoryCtx()
  const tb = await import('../src/index.js')
  tb.apply(env.ctx)
  const route = env.routes.find((r) => r.path === '/dsh-task-board/export.csv')
  assert.ok(route, 'export route registered')
  const rpc = env.routes.find((r) => r.path === '/dsh-task-board').handler
  const board = async (method, args) => {
    let out
    const res = { setHeader() {}, writeHead() {}, end: (b) => { out = JSON.parse(b) } }
    const req = Readable.from([Buffer.from(JSON.stringify({ method, args }))]); req.method = 'POST'
    await rpc(req, res)
    return out
  }
  return { ...env, handler: route.handler, board }
}

// call the route the way dsh-host-webserver does: raw req (method + url) and a Node-like res
async function call(handler, { method = 'GET', url = '/dsh-task-board/export.csv?workspaceId=' + WS.id } = {}) {
  const out = { headers: {}, status: 200, chunks: [] }
  const res = {
    setHeader: (k, v) => { out.headers[k.toLowerCase()] = v },
    writeHead: (status) => { out.status = status },
    end: (b) => { if (b != null) out.chunks.push(Buffer.isBuffer(b) ? b : Buffer.from(String(b))) },
  }
  await handler({ method, url }, res)
  out.body = Buffer.concat(out.chunks)
  return out
}

// minimal RFC 4180 reader for cross-checking the output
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
    else field += c
  }
  return rows
}

test('export: BOM + fixed header, only non-archived issues, sorted by createdAt', async () => {
  const h = await boot()
  const ids = []
  for (const title of ['A', 'B', 'C']) {
    const r = await h.board('kanban.createIssue', { workspaceId: WS.id, title, taskType: 'development', assignee: '张三' })
    ids.push(r.issueId)
  }
  await h.board('kanban.archiveIssue', { workspaceId: WS.id, id: ids[1], archived: true })
  const out = await call(h.handler)
  assert.equal(out.status, 200)
  assert.equal(out.headers['content-type'], 'text/csv; charset=utf-8')
  assert.equal(out.headers['cache-control'], 'no-store')
  assert.equal(out.headers['content-disposition'], 'attachment; filename="issues-ws1.csv"')
  assert.deepEqual([...out.body.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'starts with EF BB BF')
  const rows = parseCsv(out.body)
  assert.deepEqual(rows[0], ['id', '标题', '状态', '类型', '负责人', '创建时间'])
  assert.equal(rows.length, 3, 'header + exactly 2 data rows')
  assert.deepEqual(rows[1].slice(0, 4), [ids[0], 'A', 'backlog', 'development'])
  assert.equal(rows[1][4], '张三')
  assert.deepEqual(rows[2].slice(0, 4), [ids[2], 'C', 'backlog', 'development'])
  assert.ok(out.body.toString('utf8').endsWith('\r\n'), 'CRLF line endings, trailing newline')
})

test('export: commas, quotes and newlines are RFC 4180 quoted and round-trip', async () => {
  const h = await boot()
  const title = '标题, 带"引号"和\n换行'
  const r = await h.board('kanban.createIssue', { workspaceId: WS.id, title, taskType: null, assigneeId: 'bot-7' })
  const out = await call(h.handler)
  const text = out.body.toString('utf8')
  assert.ok(text.includes('"标题, 带""引号""和\n换行"'), 'quoted with doubled quotes')
  const rows = parseCsv(out.body)
  assert.equal(rows.length, 2)
  assert.equal(rows[1][1], title, 'title round-trips')
  assert.equal(rows[1][3], '', 'null taskType → empty')
  assert.equal(rows[1][4], 'bot-7', 'falls back to assigneeId')
  assert.equal(rows[1][5], (await h.services.get('kanban').getIssue(WS.id, r.issueId)).createdAt)
})

test('export: empty board → header only', async () => {
  const h = await boot()
  const out = await call(h.handler)
  assert.equal(out.status, 200)
  assert.equal(out.body.toString('utf8'), '\uFEFFid,标题,状态,类型,负责人,创建时间\r\n')
})

test('export: missing / unknown workspaceId → 400, non-GET → 405 with Allow', async () => {
  const h = await boot()
  for (const url of ['/dsh-task-board/export.csv', '/dsh-task-board/export.csv?workspaceId=', '/dsh-task-board/export.csv?workspaceId=nope']) {
    const out = await call(h.handler, { url })
    assert.equal(out.status, 400, url)
    assert.equal(out.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(out.body.toString('utf8')), { ok: false, message: 'invalid workspaceId' })
  }
  for (const method of ['POST', 'HEAD', 'PUT']) {
    const out = await call(h.handler, { method })
    assert.equal(out.status, 405, method)
    assert.equal(out.headers.allow, 'GET')
    assert.deepEqual(JSON.parse(out.body.toString('utf8')), { ok: false, message: 'method not allowed' })
  }
})
