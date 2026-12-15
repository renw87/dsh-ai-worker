/**
 * Task Runtime: Scheduler + Worker + Run Manager + Recovery Manager.
 *
 *  - tick(): every schedulerIntervalSec, for each known workspace:
 *      reconcile() — poll dsh-bot for every active run, write results back to the
 *                    kanban, fail runs whose lease expired (Recovery Manager);
 *      dispatch()   — claim ready bot-assigned issues within global/per-bot
 *                    concurrency limits and start them through the adapter (Worker);
 *      sweep()      — roll finished children up to their pipeline parent.
 *  - consider(workspaceId, issueId): the hook task-board calls for todo bot issues.
 *  Every write-back is guarded by run.status so a restart can never apply it twice.
 */
import { RUN_STATUS, ACTIVE_RUN_STATUSES } from './store.js'
import { readyIssue } from './workflow.js'
import { runStatusFromPod, isDelivered, firstLine } from './pod-status.js'
import { reportPathFor, podWorkspaceRoot } from './adapter.js'

const nowIso = () => new Date().toISOString()

export class TaskRuntime {
  constructor({ stores, kanban, pod, registry, adapter, workflow, log, warn, workspaceRegistry }) {
    this.stores = stores
    this.workspaceRegistry = workspaceRegistry
    this.kanban = kanban
    this.pod = pod
    this.registry = registry
    this.adapter = adapter
    this.workflow = workflow
    this.log = log || console.log
    this.warn = warn || console.warn
    this.claiming = new Set()
    this.ticking = false
    this.lastTickAt = null
  }

  ready() { return !!(this.kanban && this.pod && this.registry.available()) }

  // ------------------------------------------------------------------ scheduler
  /** One pass over all workspaces. Concurrent callers wait for the in-flight pass and then run once more, so a
   *  caller that just created tasks never observes a tick that started before they existed. */
  async tick() {
    if (this.pending) { await this.pending.catch(() => {}); if (this.pending) return this.pending }
    this.pending = this.runTick().finally(() => { this.pending = null })
    return this.pending
  }

  async runTick() {
    this.ticking = true
    try {
      // make sure every registered workspace has a loaded store (they are created lazily)
      for (const ws of (this.workspaceRegistry ? this.workspaceRegistry.list() : [])) {
        try { await this.stores.storeOf(ws) } catch (e) { /* skip */ }
      }
      for (const store of this.stores.all()) {
        if (!store.state) continue
        // adopt live dsh-bot tasks whose ledger run was lost (restart with a dropped persist)
        try {
          if (this.kanban && this.pod) {
            const orphaned = await this.kanban.listIssues(store.ws.id, (i) => i.assigneeType === 'bot' && i.status === 'in_progress' && !i.archivedAt)
            for (const issue of orphaned) await this.adoptLivePodTask(store, issue)
          }
        } catch (e) { /* best effort */ }
        try { if (this.pod) await this.sweepOrphanPodTasks(store) } catch (e) { /* best effort */ }
        try { await this.reconcile(store) } catch (e) { this.warn('ai-worker: reconcile failed ' + store.ws.id, e) }
        try { await this.sweep(store) } catch (e) { this.warn('ai-worker: sweep failed ' + store.ws.id, e) }
        // dispatch() also handles "dsh-bot unavailable" (parks bot issues with a hint)
        if (this.kanban) { try { await this.dispatch(store) } catch (e) { this.warn('ai-worker: dispatch failed ' + store.ws.id, e) } }
      }
      this.lastTickAt = nowIso()
    } finally {
      this.ticking = false
    }
  }

  /** task-board executor hook: try to start one bot-assigned issue right now. */
  /** Re-run an issue inside its previous dsh-bot task: dsh-bot's 'retry' reopens the ended task and
   *  queues a new run; the launcher reuses the task's session when it is still alive, so the bot
   *  keeps its context. Returns false when there is no reusable task (first run) → normal dispatch. */
  async reuseExistingPodTask(store, issue, bot, run) {
    if (!this.pod || !this.pod.tasks || typeof this.pod.tasks.roots !== 'function') return false
    try {
      const previous = this.pod.tasks.roots(100)
        .filter((t) => (t.title || '').includes('[' + issue.id + ']'))
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      const last = previous[previous.length - 1]
      if (!last) return false
      if (!last.endedAt && ['queued', 'running', 'waiting', 'paused'].includes(last.status)) return false // already live
      const out = this.pod.tasks.control(last.id, 'retry', 'ai-worker', '看板任务再次执行')
      if (!out || out.ok === false) return false
      await store.mutate((s) => {
        s.updateRun(run.id, { status: RUN_STATUS.RUNNING, podTaskId: last.id, startedAt: nowIso(), heartbeatAt: nowIso() })
        s.addStep(run.id, '复用原 dsh-bot 任务（原会话继续）', 'running', last.id)
        s.addEvent({ taskId: issue.id, runId: run.id, eventType: 'run.reused_pod_task', actorType: 'SYSTEM', payload: { podTaskId: last.id } })
      })
      this.log?.('ai-worker: ' + issue.id + ' 复用原任务 ' + last.id + ' 再次执行')
      return true
    } catch (e) { return false }
  }

  /** Cancel dsh-bot tasks from earlier runs of this issue that are still active (otherwise each
   *  re-dispatch leaves another live bot session behind). */
  async cancelOrphanPodTasks(store, taskId) {
    if (!this.pod || !this.pod.tasks) return
    for (const r of store.runsOf(taskId)) {
      if (!r.podTaskId || r.status === RUN_STATUS.RUNNING || r.status === RUN_STATUS.QUEUED) {
        if (!r.podTaskId) continue
        // the run is marked active in our ledger but a new dispatch is starting: it is an orphan
      }
      try {
        const t = this.pod.tasks.get(r.podTaskId)
        if (t && ['queued', 'running', 'waiting', 'paused'].includes(t.status)) this.adapter.cancel(r, '重新派发前取消旧任务')
        // retire the old ledger run here so reconcile never mistakes it for the issue's current execution
        if (r.status !== RUN_STATUS.CANCELLED) await store.mutate((s) => s.updateRun(r.id, { status: RUN_STATUS.CANCELLED, finishedAt: nowIso(), error: '重新派发，旧任务已取消' }), false)
      } catch (e) { /* best effort */ }
    }
  }

  /** After a restart (or a lost ledger) an in_progress bot issue may have no TaskRun while its
   *  dsh-bot task is still alive. Adopt that task into a fresh run instead of re-dispatching and
   *  opening a second session. Returns true when a live pod task was adopted. */
  async adoptLivePodTask(store, issue) {
    if (!this.pod || !this.pod.tasks || typeof this.pod.tasks.roots !== 'function') return false
    if (store.runsOf(issue.id).some((r) => ACTIVE_RUN_STATUSES.has(r.status))) return false
    try {
      const live = this.pod.tasks.roots(50).filter((t) => !t.endedAt && ['queued', 'running', 'waiting', 'paused'].includes(t.status) && (t.title || '').includes('[' + issue.id + ']'))
      if (!live.length) return false
      const podTask = live[live.length - 1]
      await store.mutate((s) => {
        const r = s.createRun({ taskId: issue.id, workspaceId: store.ws.id, botId: podTask.ownerBotId || issue.assigneeId, botName: issue.assignee, executorType: 'BOT', executorId: podTask.ownerBotId || issue.assigneeId, taskType: issue.taskType || 'general' })
        s.updateRun(r.id, { status: RUN_STATUS.RUNNING, podTaskId: podTask.id, startedAt: nowIso(), heartbeatAt: nowIso() })
        s.addStep(r.id, '接管重启前已在执行的 dsh-bot 任务', 'running', podTask.id)
        s.addEvent({ taskId: issue.id, runId: r.id, eventType: 'run.adopted', actorType: 'SYSTEM', payload: { podTaskId: podTask.id } })
      })
      this.log?.('ai-worker: ' + issue.id + ' 接管了已在执行的 dsh-bot 任务 ' + podTask.id)
      // the bot session died with the previous process: let dsh-bot resume the same task
      // (same session when it can, a fresh turn otherwise) instead of leaving it stalled
      if (!this.sessionLive({ podTaskId: podTask.id }, podTask)) {
        try { this.pod.tasks.control(podTask.id, 'resume', 'ai-worker', '服务重启后继续执行') ; this.log?.('ai-worker: 已让 dsh-bot 继续执行 ' + podTask.id) } catch (e) { /* best effort */ }
      }
      return true
    } catch (e) { return false }
  }

  /** One dsh-bot task per issue: cancel live pod tasks that no active run references
   *  (left behind by re-dispatches before this rule existed). */
  /** Background cleanup, deliberately conservative: only cancel live dsh-bot tasks whose issue is
   *  gone (deleted / done / canceled). Extra sessions of a live issue are handled deterministically
   *  at dispatch time (cancelOrphanPodTasks), never by a background sweep — the sweep's timing
   *  relative to ledger writes caused every wrongful cancel today. */
  async sweepOrphanPodTasks(store) {
    if (!this.pod || !this.pod.tasks || typeof this.pod.tasks.roots !== 'function') return
    try {
      const live = this.pod.tasks.roots(100).filter((t) => !t.endedAt && ['queued', 'running', 'waiting', 'paused'].includes(t.status))
      for (const t of live) {
        const m = (t.title || '').match(/\[(k-[a-z0-9-]+)\]/)
        if (!m) continue
        if (t.createdAt && Date.now() - t.createdAt < 10 * 60 * 1000) continue
        const issue = await this.kanban.getIssue(store.ws.id, m[1])
        const gone = !issue || issue.status === 'canceled' || issue.status === 'done' || issue.archivedAt
        if (!gone) continue
        try { this.adapter.cancel({ podTaskId: t.id }, '议题已结束，取消遗留任务') } catch (e) { /* best effort */ }
      }
    } catch (e) { /* best effort */ }
  }

  /** A todo issue whose run still says 'running' (no live TaskRun behind it) is a stale marker: clear it. */
  async clearStaleRun(store, issue) {
    if (!issue || !issue.run || issue.run.status !== 'running') return issue
    if (store.runsOf(issue.id).some((r) => ACTIVE_RUN_STATUSES.has(r.status))) return issue
    try {
      const ks = await this.kanban.storeOf(issue.workspaceId || store.ws.id)
      await this.kanban.mutate(ks, (s) => { const c = this.kanban.findIssue(s, issue.id); if (c && c.run && c.run.status === 'running') c.run = null; return { commit: true } })
      return { ...issue, run: null }
    } catch (e) { return issue }
  }

  async consider(workspaceId, issueId) {
    if (!this.kanban) return false
    if (!this.registry.available()) {
      await this.kanban.setStatus(workspaceId, issueId, 'blocked', { by: 'system', comment: 'dsh-bot 不可用：请安装并启用 dsh-bot（或启动其宿主插件），任务会自动回到待执行' })
      return false
    }
    if (!this.ready()) return false
    const ws = this.kanban.workspaceOf ? this.kanban.workspaceOf(workspaceId) : null
    const store = ws ? await this.stores.storeOf(ws) : null
    if (!store) return false
    if (this.claiming.has(issueId)) return false
    this.claiming.add(issueId)
    try {
      let issue = await this.kanban.getIssue(workspaceId, issueId)
      if (!issue || issue.assigneeType !== 'bot' || store.pipeline(issueId)) return false
      issue = await this.clearStaleRun(store, issue)
      const all = await this.kanban.listIssues(workspaceId)
      // a parent is a container, never an executable task (covers pipelines created before this guard)
      if (all.some((c) => c.parentId === issueId)) return false
      const byId = Object.fromEntries(all.map((i) => [i.id, i]))
      if (!readyIssue(issue, byId)) return false
      return await this.startRun(store, issue)
    } finally {
      this.claiming.delete(issueId)
    }
  }

  async dispatch(store) {
    const wsId = store.ws.id
    if (!this.registry.available()) {
      // dsh-bot is not installed/enabled: park bot issues with an explanation instead of leaving them in todo
      const pending = await this.kanban.listIssues(wsId, (i) => i.assigneeType === 'bot' && i.status === 'todo' && !i.archivedAt)
      for (const i of pending) await this.kanban.setStatus(wsId, i.id, 'blocked', { by: 'system', comment: 'dsh-bot 不可用：请安装并启用 dsh-bot（或启动其宿主插件），任务会自动回到待执行' })
      return
    }
    // dsh-bot is back: release issues that were parked only because it was unavailable
    for (const i of await this.kanban.listIssues(wsId, (x) => x.assigneeType === 'bot' && x.status === 'blocked' && (x.comments || []).some((c) => String(c.text || '').includes('dsh-bot 不可用')))) {
      await this.kanban.setStatus(wsId, i.id, 'todo', { by: 'system', comment: 'dsh-bot 已可用，重新加入执行队列' })
    }
    const issues = await this.kanban.listIssues(wsId, (i) => i.assigneeType === 'bot' && i.status === 'todo' && !i.archivedAt)
    const byId = Object.fromEntries((await this.kanban.listIssues(wsId)).map((i) => [i.id, i]))
    const parentIds = new Set(Object.values(byId).filter((x) => x.parentId).map((x) => x.parentId))
    for (const issue of issues) {
      if (store.pipeline(issue.id) || parentIds.has(issue.id)) continue // parents are containers
      await this.clearStaleRun(store, issue)
      if (!readyIssue(issue, byId)) continue
      if (await this.startRun(store, issue)) byId[issue.id] = { ...issue, status: 'in_progress' }
    }
  }

  // ------------------------------------------------------------------ worker
  capacityFor(store, bot) {
    const cfg = store.config()
    const active = store.activeRuns()
    if (active.length >= cfg.globalConcurrency) return false
    return store.activeRunsByBot(bot.id).length < store.maxConcurrencyFor(bot.id)
  }

  async startRun(store, issue) {
    if (this.claiming.has(issue.id)) return false
    let bot = this.registry.get(issue.assigneeId, store) || this.registry.pickFor(issue.taskType, store)
    // the lead bot orchestrates; it must not be the executor when a role bot fits the task type
    if (bot && bot.botRole === 'lead') { const roleBot = this.registry.pickFor(issue.taskType, store); if (roleBot && roleBot.id !== bot.id) bot = roleBot }
    if (!bot || !bot.enabled) {
      await this.kanban.setStatus(store.ws.id, issue.id, 'blocked', { by: 'system', comment: '没有可用的 Bot（请在 dsh-bot 中创建并启用对应的 Bot，或调整 AI Worker的角色映射）' })
      return false
    }
    if (!this.capacityFor(store, bot)) return false
    // retry back-off: a failed run schedules the next attempt no earlier than retryNotBefore
    const lastFailed = store.runsOf(issue.id).filter((r) => r.status === RUN_STATUS.FAILED && r.retryNotBefore).at(-1)
    if (lastFailed && Date.now() < new Date(lastFailed.retryNotBefore).getTime()) return false
    this.claiming.add(issue.id)
    try {
      const claimed = await this.kanban.claimForBot(store.ws.id, issue.id, bot.id, bot.name)
      if (!claimed || !claimed.ok) return false
      // one session per task: cancel dsh-bot tasks left active by earlier runs of this issue
      await this.cancelOrphanPodTasks(store, issue.id)
      const cfg = store.config()
      const run = await store.mutate((s) => {
        const r = s.createRun({ taskId: issue.id, workspaceId: store.ws.id, botId: bot.id, botName: bot.name, executorType: 'BOT', executorId: bot.id, taskType: issue.taskType || 'general', leaseUntil: new Date(Date.now() + cfg.leaseSec * 1000).toISOString() })
        s.addStep(r.id, '分配给 ' + bot.name, 'done')
        s.addEvent({ taskId: issue.id, runId: r.id, eventType: 'run.queued', actorType: 'SYSTEM', payload: { botId: bot.id } })
        return r
      })
      // re-running an issue reopens its existing dsh-bot task (same session, with its context)
      // instead of creating a new task and a new session
      if (await this.reuseExistingPodTask(store, issue, bot, run)) return true
      try {
        const out = await this.adapter.execute({ store, issue, bot, pipeline: store.pipelineOf(issue.id) })
        await store.mutate((s) => {
          s.updateRun(run.id, { status: RUN_STATUS.RUNNING, podTaskId: out.podTaskId, worktreePath: out.worktreePath, branch: out.branch, prompt: out.prompt, startedAt: nowIso(), heartbeatAt: nowIso() })
          s.addStep(run.id, out.worktreePath ? '已创建 worktree ' + out.branch : '已交给 dsh-bot', 'running', out.podTaskId)
          s.addEvent({ taskId: issue.id, runId: run.id, eventType: 'run.started', actorType: 'BOT', actorId: bot.id, payload: { podTaskId: out.podTaskId, worktreePath: out.worktreePath, branch: out.branch } })
        })
        this.log('ai-worker: ' + issue.id + ' → ' + bot.name + ' (pod ' + out.podTaskId + ')')
        return true
      } catch (e) {
        await this.failRun(store, store.updateRun(run.id, { error: String(e && e.message || e) }), '派发失败: ' + String(e && e.message || e))
        return false
      }
    } finally {
      this.claiming.delete(issue.id)
    }
  }

  // ------------------------------------------------------------------ run manager
  async reconcile(store) {
    const cfg = store.config()
    const runs = store.activeRuns()
    if (!runs.length) return
    if (!this.pod || !this.pod.tasks) return
    let paused = false
    try { paused = !!this.pod.settings.get().paused } catch (e) { paused = false }
    for (const run of runs) {
      const st = this.adapter.getStatus(run)
      if (st.missing) { await this.finishRun(store, run, { status: RUN_STATUS.FAILED, error: 'dsh-bot 中找不到任务 ' + run.podTaskId + '（数据可能已重置）' }); continue }
      const podTask = st.podTask
      // heartbeat / lease: the run is alive while dsh-bot reports progress (task
      // updatedAt) OR its session is still running a turn (a long test command
      // produces no task update for minutes). Only a stale task with NO live
      // session for a whole lease is treated as lost — never re-dispatch blindly.
      const touched = typeof podTask.updatedAt === 'number' ? podTask.updatedAt : null
      const since = touched ? Date.now() - touched : Date.now() - new Date(run.heartbeatAt || run.createdAt).getTime()
      const liveSession = this.sessionLive(run, podTask)
      if (since < cfg.leaseSec * 1000 || liveSession) {
        if (since < cfg.leaseSec * 1000) await store.mutate((s) => s.updateRun(run.id, { heartbeatAt: nowIso(), leaseUntil: new Date(Date.now() + cfg.leaseSec * 1000).toISOString() }), false)
      } else if (st.status === RUN_STATUS.RUNNING && !paused) {
        // the pod task is considered dead: stop it so it cannot linger as an orphan session
        try { this.adapter.cancel(run, '租约过期') } catch (e) {}
        await this.finishRun(store, run, { status: RUN_STATUS.FAILED, error: '执行超过 ' + cfg.leaseSec + ' 秒无进展且会话已不活跃（租约过期）' })
        continue
      }
      const issue = await this.kanban.getIssue(run.workspaceId, run.taskId)
      if (!issue) { try { this.adapter.cancel(run, '看板议题已删除') } catch (e) {} ; await this.finishRun(store, run, { status: RUN_STATUS.CANCELLED, error: '看板议题已删除' }); continue }
      // dsh-bot's watchdog stopped the task ("已停下等处理"): the bot circled without reporting.
      // Keep the same task and session; block the issue for a human decision (retry in dsh-bot resumes
      // the same session) instead of failing and re-dispatching into a brand-new session.
      if (podTask.status === 'stopped' && !podTask.endedAt) {
        if (!run.waitingFlagged) {
          await store.mutate((s) => { s.updateRun(run.id, { status: RUN_STATUS.WAITING_INPUT, waitingFlagged: true }); s.addEvent({ taskId: run.taskId, runId: run.id, eventType: 'run.watchdog_stopped', actorType: 'SYSTEM', payload: { note: podTask.note || null } }) }, false)
          await this.kanban.setStatus(run.workspaceId, run.taskId, 'blocked', { by: 'system', comment: 'dsh-bot 看门狗已停止该任务（' + (podTask.note || '长时间没有汇报') + '）。已在原会话中保留现场：在 dsh-bot 的任务对话里点「重试」即从原会话继续，或在这里取消。' })
        }
        continue
      }
      if (isDelivered(podTask.status) || podTask.status === 'failed' || podTask.status === 'cancelled' || podTask.status === 'stopped') {
        const result = this.adapter.getResult(podTask)
        // 'review' = the bot delivered and awaits acceptance inside dsh-bot: that is a
        // successful run from the Task Center's point of view (we accept it in finishRun).
        const status = isDelivered(podTask.status) ? RUN_STATUS.SUCCEEDED : runStatusFromPod(podTask.status)
        await this.finishRun(store, run, { status, result, podStatus: podTask.status })
        continue
      }
      // restart recovery: the pod task is still 'running' but its session is gone → resume once
      if (st.status === RUN_STATUS.RUNNING && podTask.status === 'running' && !this.sessionLive(run, podTask) && !run.resumedAfterRestart) {
        try {
          this.pod.tasks.control(run.podTaskId, 'resume', 'ai-worker', '服务重启后继续执行')
          await store.mutate((s) => { s.updateRun(run.id, { resumedAfterRestart: true }); s.addEvent({ taskId: run.taskId, runId: run.id, eventType: 'run.resumed', actorType: 'SYSTEM', payload: { podTaskId: run.podTaskId } }) }, false)
          this.log?.('ai-worker: 重启后继续执行 ' + run.podTaskId)
        } catch (e) { /* best effort */ }
      }
      // live state → mirror waiting/running on the kanban
      if (st.status === RUN_STATUS.WAITING_INPUT && !run.waitingFlagged) {
        await store.mutate((s) => { s.updateRun(run.id, { status: RUN_STATUS.WAITING_INPUT, waitingFlagged: true }); s.addEvent({ taskId: run.taskId, runId: run.id, eventType: 'run.waiting_input', actorType: 'SYSTEM', payload: { podStatus: podTask.status } }) })
        await this.kanban.setStatus(run.workspaceId, run.taskId, 'blocked', { by: 'system', comment: 'Bot 正在等待你的输入或被暂停：请在 dsh-bot 的任务对话中回答或继续；恢复后会自动回到执行中' })
      } else if (st.status === RUN_STATUS.RUNNING && run.waitingFlagged) {
        await store.mutate((s) => { s.updateRun(run.id, { status: RUN_STATUS.RUNNING, waitingFlagged: false }) })
        await this.kanban.setStatus(run.workspaceId, run.taskId, 'in_progress', { by: 'system', comment: 'Bot 已恢复执行' })
      } else if (run.status !== st.status) {
        await store.mutate((s) => s.updateRun(run.id, { status: st.status }), false)
      }
    }
  }

  /** Is one of the dsh-bot sessions for this task still running a turn? (best effort; false when unavailable) */
  sessionLive(run, podTask) {
    try {
      const registry = this.pod && this.pod.registry
      const dispatcher = this.pod && this.pod.dispatcher
      if (!registry || typeof registry.forTask !== 'function') return false
      const sessions = registry.forTask(podTask.id) || []
      // an active session is live even between turns (a long tool call or a slow model does not
      // bump the task's updatedAt); only a retired/absent session lets the lease expire
      return sessions.some((s) => s.status === 'active')
    } catch (e) { return false }
  }

  /** The bot writes its full report inside the Pod workspace (sandbox-free). Copy it into
   * the project workspace as the artifact; returns the project-relative uri, or null. */
  async importBotReportToProject(store, issue, run) {
    const podRoot = podWorkspaceRoot(this.pod)
    const fs = this.adapter.fs
    if (!podRoot || !fs) return null
    const src = reportPathFor(issue, podRoot)
    let text = null
    try { text = await fs.readText(src) } catch (e) { return null }
    if (!text || !text.trim()) return null
    return this.adapter.writeReport(store.ws, issue.id + '-run' + run.attempt + '.md', text)
  }

  /** Terminal write-back (idempotent: only applies to an active run). */
  async finishRun(store, run, outcome) {
    if (!run || !ACTIVE_RUN_STATUSES.has(run.status)) return
    const ws = store.ws
    const cfg = store.config()
    const issue = await this.kanban.getIssue(run.workspaceId, run.taskId)
    const result = outcome.result || { summary: outcome.error || '', files: [], assumptions: [], unverified: [], verdict: null }
    const status = outcome.status
    await store.mutate((s) => {
      s.updateRun(run.id, { status, finishedAt: nowIso(), result, error: outcome.error || null, podStatus: outcome.podStatus || null })
      s.addStep(run.id, status === RUN_STATUS.SUCCEEDED ? '交付' : '结束：' + status, status === RUN_STATUS.SUCCEEDED ? 'done' : 'failed', firstLine(result.summary, 200))
      s.addEvent({ taskId: run.taskId, runId: run.id, eventType: 'run.' + status.toLowerCase(), actorType: 'BOT', actorId: run.botId, payload: { error: outcome.error || null, files: result.files } })
    })
    if (issue && (result.summary || result.files.length)) {
      // prefer the bot's own full report (written inside the Pod workspace), copied here;
      // fall back to a report generated from the returned summary
      let uri = await this.importBotReportToProject(store, issue, run)
      if (!uri) uri = await this.adapter.writeReport(ws, issue.id + '-run' + run.attempt + '.md', this.adapter.reportText(issue, { ...run, finishedAt: nowIso() }, result))
      if (uri) await store.mutate((s) => s.addArtifact({ taskId: issue.id, runId: run.id, type: this.adapter.artifactType(issue.taskType), name: issue.title + ' · 执行报告 #' + run.attempt, uri, botId: run.botId }))
    }
    if (!issue) return
    // a superseded run (a newer dispatch is already active) must not move the issue's status
    const superseded = store.runsOf(issue.id).some((x) => x.id !== run.id && ACTIVE_RUN_STATUSES.has(x.status))
    if (superseded) { this.log?.('ai-worker: ' + issue.id + ' 的旧执行 ' + run.id + ' 已被新执行取代，仅更新账本'); return }
    const head = firstLine(result.summary, 140)
    const ref = (await store.artifactsOf(issue.id)).at(-1)?.uri
    const withRef = (t) => t + (ref ? '（详见 ' + ref + '）' : '')

    if (status === RUN_STATUS.SUCCEEDED) {
      if (outcome.podStatus === 'review') this.adapter.accept(run)
      const pipeline = store.pipelineOf(issue.id)
      if ((issue.taskType || 'general') === 'development' && pipeline) {
        await store.mutate((s) => { const p = s.pipelines[pipeline.id]; if (run.branch) { p.lastDevBranch = run.branch; p.lastDevIssueId = issue.id } })
      }
      if (issue.taskType === 'review' && result.verdict === 'fail') {
        const rework = await this.workflow.createRework(store, issue, 'fail', result.summary)
        await this.kanban.setStatus(run.workspaceId, issue.id, 'done', { by: 'system', comment: rework ? '审核未通过，已创建返工任务 ' + rework.reworkId + ' 与复审任务' : '审核未通过，且已达到返工上限（' + cfg.maxReworks + '），请人工处理' })
        if (!rework) await this.kanban.setStatus(run.workspaceId, issue.id, 'blocked', { by: 'system' })
        if (!rework) await this.kanban.comment(run.workspaceId, pipeline ? pipeline.id : issue.id, 'ai-worker', '流水线因审核反复未通过而暂停')
      } else {
        const human = cfg.approvalMode === 'human' && (issue.taskType === 'development' || issue.taskType === 'design')
        await this.kanban.setStatus(run.workspaceId, issue.id, human ? 'in_review' : 'done', { by: 'system', comment: withRef('完成: ' + (head || '已交付')) + (run.branch ? '，分支 ' + run.branch : '') })
        if (issue.taskType === 'review' && result.verdict === 'pass' && pipeline && pipeline.lastDevBranch && cfg.mergeOnReviewPass) {
          const base = await this.adapter.currentBranch(ws)
          if (base) {
            const m = await this.adapter.mergeBranch(ws, pipeline.lastDevBranch, base, pipeline.lastDevIssueId)
            await this.kanban.comment(run.workspaceId, pipeline.id, 'ai-worker', m.ok ? '审核通过，已合并 ' + pipeline.lastDevBranch + ' → ' + base : '合并失败：' + m.error)
          }
        }
      }
      // worktree no longer needed on success (the branch stays); keep it on failure for debugging
      if (run.worktreePath) { try { await this.adapter.removeWorktree(ws, issue) } catch (e) {} }
    } else if (status === RUN_STATUS.FAILED) {
      const retry = run.attempt < cfg.maxAttempts
      // back-off before the next attempt so a failing bot cannot spin up session after session
      const base = Number(cfg.retryBackoffSec) || 0
      const delaySec = base <= 0 ? 0 : base * (run.attempt <= 1 ? 1 : run.attempt === 2 ? 4 : 8)
      if (retry) await store.mutate((s) => s.updateRun(run.id, { retryNotBefore: new Date(Date.now() + delaySec * 1000).toISOString() }), false)
      await this.kanban.setStatus(run.workspaceId, issue.id, retry ? 'todo' : 'blocked', { by: 'system', resetRun: true, comment: withRef('失败（第 ' + run.attempt + ' 次）: ' + (head || outcome.error || '未知原因')) + (retry ? (delaySec > 0 ? '，' + (delaySec >= 60 ? Math.round(delaySec / 60) + ' 分钟' : delaySec + ' 秒') + '后自动重试' : '，将自动重试') : '，已达最大重试次数，请人工处理') })
      // the pod task may still be alive (e.g. lease expiry): stop it so no orphan session remains
      try { this.adapter.cancel(run, '执行失败，取消旧任务') } catch (e) {}
    } else if (status === RUN_STATUS.CANCELLED) {
      await this.kanban.setStatus(run.workspaceId, issue.id, 'blocked', { by: 'system', resetRun: true, comment: '已取消: ' + (outcome.error || '用户或 dsh-bot 停止了任务') })
    }
    await this.sweep(store)
  }

  async failRun(store, run, message) {
    if (!run) return
    await this.finishRun(store, { ...run, status: RUN_STATUS.RUNNING }, { status: RUN_STATUS.FAILED, error: message, result: { summary: message, files: [], assumptions: [], unverified: [], verdict: null } })
  }

  async cancelRun(store, taskId, reason) {
    const run = store.runsOf(taskId).find((r) => ACTIVE_RUN_STATUSES.has(r.status))
    if (!run) return { ok: false, message: '该任务没有进行中的执行' }
    if (run.podTaskId) this.adapter.cancel(run, reason)
    await this.finishRun(store, run, { status: RUN_STATUS.CANCELLED, error: reason || '用户取消', result: { summary: reason || '用户取消', files: [], assumptions: [], unverified: [], verdict: null } })
    return { ok: true, runId: run.id }
  }

  // ------------------------------------------------------------------ roll-up
  /** Roll children states up to pipeline parents; idempotent, called every tick. */
  async sweep(store) {
    for (const pipeline of Object.values(store.state.pipelines)) {
      if (!pipeline.childIds.length) continue
      const children = await this.kanban.listIssues(pipeline.workspaceId, (i) => pipeline.childIds.includes(i.id))
      const allTerminal = children.length > 0 && children.every((c) => c.status === 'done' || c.status === 'canceled')
      const anyStuck = children.some((c) => c.status === 'blocked')
      const parent = await this.kanban.getIssue(pipeline.workspaceId, pipeline.id)
      if (!parent) continue
      // a child finished (by bot or by human acceptance) → unblock its dependents (once per child)
      for (const c of children) if (c.status === 'done' && !pipeline.processed?.[c.id]) await this.workflow.onChildTerminal(store, c.id, 'done')
      await store.mutate((s) => { const p = s.pipelines[pipeline.id]; p.processed = { ...(p.processed || {}) }; for (const c of children) if (c.status === 'done' || c.status === 'canceled') p.processed[c.id] = true })
      const next = allTerminal ? 'done' : anyStuck ? 'blocked' : 'in_progress'
      if (parent.status === next) continue
      if (parent.status === 'done' && next !== 'done') continue // manual override wins
      const comment = next === 'done' ? '全部子任务已完成，流水线交付' : next === 'blocked' ? '有子任务受阻，流水线暂停；解决后把子任务移回待执行即可继续' : undefined
      await this.kanban.setStatus(pipeline.workspaceId, pipeline.id, next, { by: 'system', comment })
      await store.mutate((s) => { s.pipelines[pipeline.id].status = next; s.addEvent({ taskId: pipeline.id, eventType: 'pipeline.' + next, actorType: 'SYSTEM' }) })
    }
  }
}
