/**
 * Per-workspace Task Center sidecar store for dsh-ai-worker.
 *
 * Task Board's kanban-state.json remains the single task ledger (issues ARE the
 * tasks). This store keeps everything the kanban model has no slot for and the
 * design calls for: TaskRun (one per execution attempt), TaskStep (inside a run),
 * TaskEvent, Artifact, pipeline bookkeeping (parent → children, rework loops),
 * Bot role mapping and runtime config.
 *
 * Persistence: <workspace>/.dsh/ai-worker-state.json, written through the DSH fs
 * service with an explicit full-access policy for that one file (same approach as
 * task-board). Mutations are serialized per workspace; every write bumps version.
 */

import { mkdirSync, writeFileSync, readFileSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'

export const STORE_VERSION = 1

/** Write the ledger with Node's own fs: the plugin runs inside the DSH host process, which has
 *  plain disk access, so this avoids the sandboxed fs service / shell-API quirks that silently
 *  dropped every persist (and lost all runs on restart). Atomic: write a temp file, keep the
 *  previous ledger as .bak, then rename over the target — a crash never leaves a half-written
 *  ledger. Falls back to the DSH fs service only when plain fs is unavailable. */
async function writeFileDurable(path, text, dshFs, workspaceRoot) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = path + '.tmp'
    writeFileSync(tmp, text)
    try { renameSync(path, path + '.bak') } catch (e) { /* no previous ledger */ }
    renameSync(tmp, path)
    return
  } catch (e) { /* fall through to the DSH fs service */ }
  if (dshFs) await dshFs.writeText(path, text, undefined, undefined, { mode: 'danger-full-access', workspaceRoot })
}

export const DEFAULT_CONFIG = Object.freeze({
  globalConcurrency: 4,
  /** max parallel runs per bot; '*' is the fallback for bots without an entry */
  botMaxConcurrency: { '*': 2 },
  schedulerIntervalSec: 10,
  /** a RUNNING run whose heartbeat is older than this (and whose dsh-bot task shows
   * no progress) is considered lost and failed; dsh-bot's own recovery owns sessions */
  leaseSec: 300,
  maxAttempts: 3,
  /** development gate: shell command run by AI Worker inside the task worktree (or the workspace
   *  when the task has no worktree) after a dev/test task reports done; empty = no gate, and the
   *  task then lands in in_review as "unverified" instead of done */
  verifyCommand: '',
  verifyTimeoutSec: 600,
  /** review fail → automatic rework tasks per reviewed task before a human is needed */
  maxReworks: 1,
  /** base back-off (seconds) before retrying a failed run; scaled by attempt (1×, 2×, 4×) */
  retryBackoffSec: 60,
  /** 'auto': bot-reviewed tasks go straight to done. 'human': they land in in_review. */
  approvalMode: 'auto',
  /** merge at/<id> branches into the base branch when a development task passes review */
  mergeOnReviewPass: false,
  /** development/test tasks get an isolated git worktree (git workspaces only) */
  isolatedWorktrees: true,
})

export const DEFAULT_ROLES = Object.freeze({
  lead: { botId: null, keywords: ['负责人', '主管', 'lead', 'lead bot', 'super'] },
  architect: { botId: null, keywords: ['架构', '设计', 'architect', 'design'] },
  developer: { botId: null, keywords: ['开发', '编码', '工程师', 'develop', 'engineer', 'coding'] },
  reviewer: { botId: null, keywords: ['审核', '审查', 'review', 'code review'] },
  tester: { botId: null, keywords: ['测试', 'test', 'qa'] },
})

export const TASK_TYPES = ['general', 'design', 'development', 'review', 'test', 'requirement']
export const ROLE_FOR_TYPE = Object.freeze({ general: 'developer', design: 'architect', development: 'developer', review: 'reviewer', test: 'tester', requirement: 'lead' })

export const RUN_STATUS = Object.freeze({
  QUEUED: 'QUEUED', RUNNING: 'RUNNING', WAITING_INPUT: 'WAITING_INPUT', WAITING_APPROVAL: 'WAITING_APPROVAL',
  SUCCEEDED: 'SUCCEEDED', FAILED: 'FAILED', CANCELLED: 'CANCELLED',
})
export const ACTIVE_RUN_STATUSES = new Set([RUN_STATUS.QUEUED, RUN_STATUS.RUNNING, RUN_STATUS.WAITING_INPUT, RUN_STATUS.WAITING_APPROVAL])

export function emptyState() {
  return {
    version: STORE_VERSION, seq: 1,
    runs: [], events: [], artifacts: [], plans: {}, reworks: [], rules: [],
    config: { ...DEFAULT_CONFIG, botMaxConcurrency: { ...DEFAULT_CONFIG.botMaxConcurrency } },
    botRoles: JSON.parse(JSON.stringify(DEFAULT_ROLES)),
  }
}

export function normalizeState(parsed) {
  if (!parsed || typeof parsed !== 'object') return emptyState()
  const base = emptyState()
  const cfg = parsed.config && typeof parsed.config === 'object' ? parsed.config : {}
  return {
    version: STORE_VERSION,
    seq: typeof parsed.seq === 'number' ? parsed.seq : 1,
    runs: Array.isArray(parsed.runs) ? parsed.runs : [],
    events: Array.isArray(parsed.events) ? parsed.events : [],
    artifacts: Array.isArray(parsed.artifacts) ? parsed.artifacts : [],
    reworks: Array.isArray(parsed.reworks) ? parsed.reworks : [],
    rules: Array.isArray(parsed.rules) ? parsed.rules : [],
    plans: parsed.plans && typeof parsed.plans === 'object' ? parsed.plans : {},
    config: { ...base.config, ...cfg, botMaxConcurrency: { ...base.config.botMaxConcurrency, ...(cfg.botMaxConcurrency || {}) } },
    botRoles: { ...base.botRoles, ...(parsed.botRoles || {}) },
  }
}

export function newId(state, prefix) {
  return prefix + '-' + Date.now().toString(36) + '-' + (state.seq++).toString(36) + '-' + Math.floor(Math.random() * 1e4).toString(36)
}

export class WorkspaceStore {
  constructor(ws, io) {
    this.ws = ws
    this.io = io // { readText(path), writeText(path, text) }
    this.path = ws.path + '/.dsh/ai-worker-state.json'
    this.state = null
    this.queue = Promise.resolve()
    this.loading = null
  }

  async load() {
    if (this.state) return this
    if (this.loading) return this.loading
    this.loading = (async () => {
      let parsed = null
      let raw = null
      try { raw = await this.io.readText(this.path) } catch (e) { raw = null }
      if (raw !== null && String(raw).trim() !== '') {
        try { parsed = JSON.parse(raw) } catch (e) {
          // a corrupt ledger must not silently become an empty one (that loses every run): keep the
          // bad file for forensics and fall back to the previous copy written by save()
          this.io.warn?.('ai-worker: ledger unreadable ' + this.path + ': ' + String(e && e.message || e))
          try { (this.io.rename || renameSync)(this.path, this.path + '.corrupt-' + Date.now()) } catch (e2) { /* keep going */ }
          try { parsed = JSON.parse(await this.io.readText(this.path + '.bak')); this.io.warn?.('ai-worker: ledger restored from ' + this.path + '.bak') } catch (e2) { parsed = null }
        }
      }
      this.state = this.attach(normalizeState(parsed))
      return this
    })().finally(() => { this.loading = null })
    return this.loading
  }

  /** Expose the run/event/artifact helpers on the state object itself, so mutate((s) => s.createRun(...)) reads naturally. */
  attach(state) {
    for (const name of ['createRun', 'updateRun', 'runsOf', 'activeRuns', 'activeRunsByBot', 'addStep', 'addEvent', 'addArtifact', 'artifactsOf', 'maxConcurrencyFor', 'addRework', 'pendingRework', 'consumeRework']) {
      Object.defineProperty(state, name, { value: this[name].bind(this), enumerable: false, writable: true })
    }
    return state
  }

  /** serialized mutation; fn(state) → value; persist=true writes the file */
  mutate(fn, persist = true) {
    const run = this.queue.then(async () => {
      await this.load()
      const out = await fn(this.state)
      if (persist) await this.save()
      return out
    })
    this.queue = run.catch(() => {})
    return run
  }

  async save() {
    try {
      await this.io.writeText(this.path, JSON.stringify(this.state, null, 2))
    } catch (e) {
      this.io.warn?.('ai-worker: persist failed ' + this.ws.id + ': ' + String(e))
    }
  }

  // ---- runs ----
  createRun(fields) {
    const now = new Date().toISOString()
    const run = {
      id: newId(this.state, 'run'), attempt: 1, status: RUN_STATUS.QUEUED,
      steps: [], events: 0, leaseUntil: null, heartbeatAt: now,
      createdAt: now, updatedAt: now, startedAt: null, finishedAt: null,
      result: null, error: null, podTaskId: null, sessionId: null, worktreePath: null, branch: null,
      ...fields,
    }
    const previous = this.state.runs.filter((r) => r.taskId === run.taskId)
    run.attempt = previous.length + 1
    this.state.runs.push(run)
    return run
  }

  updateRun(runId, patch) {
    const run = this.state.runs.find((r) => r.id === runId)
    if (!run) return null
    Object.assign(run, patch, { updatedAt: new Date().toISOString() })
    return run
  }

  runsOf(taskId) { return this.state.runs.filter((r) => r.taskId === taskId).sort((a, b) => a.attempt - b.attempt) }
  activeRuns() { return this.state.runs.filter((r) => ACTIVE_RUN_STATUSES.has(r.status)) }
  activeRunsByBot(botId) { return this.activeRuns().filter((r) => r.botId === botId) }

  addStep(runId, name, status = 'done', detail) {
    const run = this.state.runs.find((r) => r.id === runId)
    if (!run) return null
    const step = { id: newId(this.state, 'step'), name, status, detail: detail || null, at: new Date().toISOString() }
    run.steps.push(step)
    return step
  }

  // ---- events ----
  addEvent(fields) {
    const event = { id: newId(this.state, 'evt'), at: new Date().toISOString(), actorType: 'SYSTEM', actorId: null, runId: null, payload: {}, ...fields }
    this.state.events.push(event)
    // bound the journal: keep the newest 2000 events per workspace
    if (this.state.events.length > 2000) this.state.events = this.state.events.slice(-2000)
    return event
  }

  // ---- artifacts ----
  addArtifact(fields) {
    const artifact = { id: newId(this.state, 'art'), runId: null, at: new Date().toISOString(), ...fields }
    this.state.artifacts.push(artifact)
    return artifact
  }
  artifactsOf(taskId) { return this.state.artifacts.filter((a) => a.taskId === taskId) }

  /** 纠偏：打回重做的说明（按任务保存，派发时随任务下发；历史尝试保留在 runs 里） */
  addRework(input) {
    const r = { id: 'rw-' + Math.random().toString(36).slice(2, 10), taskId: input.taskId, reason: input.reason, principle: input.principle || null, fromRunId: input.fromRunId || null, reportUri: input.reportUri || null, at: new Date().toISOString(), consumed: false }
    this.state.reworks.push(r)
    return r
  }
  pendingRework(taskId) { return [...this.state.reworks].reverse().find((r) => r.taskId === taskId && !r.consumed) || null }
  consumeRework(id) { const r = this.state.reworks.find((x) => x.id === id); if (r) r.consumed = true }
  config() { return this.state.config }
  maxConcurrencyFor(botId) {
    const c = this.state.config.botMaxConcurrency || {}
    const n = Number(botId && c[botId] !== undefined ? c[botId] : c['*'])
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_CONFIG.botMaxConcurrency['*']
  }
}

export function createStoreManager({ fs, shell, warn }) {
  const stores = new Map()
  async function storeOf(ws) {
    if (!ws || !ws.path || !fs) return null
    let store = stores.get(ws.id)
    if (!store) {
      const io = {
        // node fs first: the DSH fs service is sandboxed and silently failed to read the ledger after a
        // restart (every run looked lost); fall back to it only when the plain read fails
        readText: async (path) => {
          try { return readFileSync(path, 'utf8') } catch (e) { return fs.readText(path, undefined, { mode: 'danger-full-access', workspaceRoot: ws.path }) }
        },
        // fs first; shell fallback when the host's atomic temp-dir rename fails (EXDEV etc.)
        writeText: (path, text) => writeFileDurable(path, text, fs, ws.path),
        warn,
      }
      store = new WorkspaceStore(ws, io)
      stores.set(ws.id, store)
    }
    await store.load()
    return store
  }
  function all() { return [...stores.values()] }
  return { storeOf, all }
}
