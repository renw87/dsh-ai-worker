/**
 * Task Runtime: Scheduler + Worker + Run Manager + Recovery Manager.
 *
 *  - tick(): every schedulerIntervalSec, for each known workspace:
 *      reconcile() — poll dsh-bot for every active run, write results back to the
 *                    kanban, fail runs whose lease expired (Recovery Manager);
 *      dispatch()   — claim ready bot-assigned issues within global/per-bot
 *                    concurrency limits and start them through the adapter (Worker);
 *  - consider(workspaceId, issueId): the hook task-board calls for todo bot issues.
 *  Every write-back is guarded by run.status so a restart can never apply it twice.
 */
import { isStuck, stuckReason } from './pod-status.js'
import { principleByKey } from './principles.js'
import { parsePlan, planComment, materializePlan, validatePlan, decisionEntry, acceptanceReport, REQUIREMENT_TYPE } from './plan.js'
import { readFileSync, existsSync } from 'node:fs'
import { RUN_STATUS, ACTIVE_RUN_STATUSES } from './store.js'
/** FINISH_TO_START: a todo issue is ready when every blockedBy issue is done/canceled.
 *  A review may start on a delivered-but-unverified (in_review) task: the review is its verification. */
export function dependencyMet(dep, issue) {
  if (!dep) return false
  return dep.status === 'done' || dep.status === 'canceled' || (dep.status === 'in_review' && (issue.taskType || 'general') === 'review')
}
function readyIssue(issue, byId) {
  if (!issue || issue.status !== 'todo' || issue.archivedAt) return false
  if (issue.run && issue.run.status === 'running') return false
  return (issue.blockedBy || []).every((id) => dependencyMet(byId[id], issue))
}
import { runStatusFromPod, isDelivered, firstLine } from './pod-status.js'
import { reportPathFor, podWorkspaceRoot } from './adapter.js'

const nowIso = () => new Date().toISOString()

export class TaskRuntime {
  constructor({ stores, kanban, pod, registry, adapter, log, warn, workspaceRegistry }) {
    this.stores = stores
    this.workspaceRegistry = workspaceRegistry
    this.kanban = kanban
    this.pod = pod
    this.registry = registry
    this.adapter = adapter
    this.log = log || console.log
    this.warn = warn || console.warn
    this.claiming = new Set()
    this.processStartedAt = Date.now()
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
        try { await this.releaseChildren(store); await this.rollUpParents(store) } catch (e) { /* best effort */ }
        try { await this.reconcile(store) } catch (e) { this.warn('ai-worker: reconcile failed ' + store.ws.id, e) }
        // dispatch() also handles "dsh-bot unavailable" (parks bot issues with a hint)
        if (this.kanban) { try { await this.dispatch(store) } catch (e) { this.warn('ai-worker: dispatch failed ' + store.ws.id, e) } }
      }
      this.lastTickAt = nowIso()
    } finally {
      this.ticking = false
    }
  }

  /** task-board executor hook: try to start one bot-assigned issue right now. */
  /** Full text of the bot's own report for a run (null when absent). */
  async readReportText(store, run) {
    try {
      const arts = store.artifactsOf(run.taskId).filter((a) => a.runId === run.id)
      const uri = arts.at(-1)?.uri
      if (uri) { try { return readFileSync(uri.replace(/^file:\/\//, ''), 'utf8') } catch (e) {} }
      const p = this.adapter.reportPathFor ? this.adapter.reportPathFor({ id: run.taskId }, this.adapter.podRoot()) : null
      return p && existsSync(p) ? readFileSync(p, 'utf8') : null
    } catch (e) { return null }
  }

  /** 项目群（每个需求一个）：成员 = 主 bot + 各子任务对应的岗位 Bot。返回群 id。 */
  async ensureProjectRoom(store, issue, plan) {
    try {
      const groups = this.pod && this.pod.rooms && this.pod.rooms.groups
      if (!groups || typeof groups.create !== 'function') return null
      const existing = store.state.plans?.[issue.id]?.roomId
      if (existing) return existing
      const memberIds = new Set()
      for (const t of (plan?.subtasks || [])) {
        const type = t.type || 'general'
        let b = this.registry.pickFor(type, store)
        if (type === 'development' && t.stack) { const s = t.stack === 'frontend' ? '前端' : '后端'; b = this.registry.list(store).find((x) => x.name.includes(s) && x.botRole !== 'lead') || b }
        if (b) memberIds.add(b.id)
      }
      // the lead bot (Super-Worker) is the group leader; announcements are posted in its name
      // dsh-bot: the lead bot never chairs a group; 技术负责人 leads the project room when present
      const chair = this.registry.list(store).find((b) => b.name === '技术负责人' && b.botRole !== 'lead' && !b.archivedAt) || null
      if (chair) memberIds.add(chair.id)
      const out = groups.create({ name: '需求：' + String(issue.title).slice(0, 40), memberIds: [...memberIds], leaderId: chair ? chair.id : undefined, topic: '看板需求 ' + issue.id + ' · ' + (plan?.summary || '').slice(0, 60) }, 'ai-worker')
      const roomId = out && out.ok ? (out.value && out.value.id) : null
      if (roomId) await store.mutate((s) => { if (s.plans[issue.id]) s.plans[issue.id].roomId = roomId }, false)
      return roomId
    } catch (e) { return null }
  }

  /** 验收标准（群播报用） */
  acceptanceLines(issue) {
    const cs = (issue && issue.acceptanceCriteria) || []
    return cs.length ? '\n验收标准：\n' + cs.slice(0, 6).map((c) => '- ' + String(c).slice(0, 100)).join('\n') : ''
  }

  /** 交付播报：把报告里的关键部分带进群，而不只是一行标题。 */
  async deliverToRoom(store, issue, run, result, ref) {
    let text = String((result && result.summary) || '').trim()
    if (text.length < 200 && ref) { const full = await this.readReportText(store, run); if (full) text = full }
    const keep = []
    for (const line of text.split('\n')) {
      const l = line.trim()
      if (!l || /^STATUS:/.test(l)) continue
      if (/^##?\s*(验证证据|决策记录|未验证项|结论|变更|实现|测试)/.test(l)) keep.push('\n' + l)
      else if (keep.length < 28 && (l.startsWith('-') || l.startsWith('*') || /^#{1,3} /.test(l) || l.length < 160)) keep.push(l)
    }
    const body = keep.join('\n').replace(/\n{3,}/g, '\n\n').slice(0, 1800)
    void this.announce(store, issue.id, '「' + issue.title + '」已交付（' + (run.botName || 'Bot') + '）' + (result.verdict ? '，结论：' + (result.verdict === 'pass' ? '通过' : '不通过') : '') + (ref ? '\n报告：' + ref : '') + (body ? '\n' + body : ''))
  }

  /** 向需求的项目群播报（子任务通过 parentId 找到所属需求）。 */
  async announce(store, issueId, text) {
    try {
      if (!this.pod || !this.pod.rooms) return false
      const plans = store.state.plans || {}
      let room = plans[issueId]?.roomId
      if (!room) {
        for (const p of Object.values(plans)) { if ((p.children || []).some((c) => c.issueId === issueId || c.id === issueId)) { room = p.roomId; break } }
      }
      if (!room) return false
      // post as the lead bot so the chat renders a real avatar (an unknown author shows up as a "deleted bot")
      const lead = this.pod.bots && this.pod.bots.lead ? this.pod.bots.lead() : null
      this.pod.rooms.post(room, { author: lead ? lead.id : 'ai-worker', kind: 'text', body: '[看板] ' + text, data: { source: 'ai-worker' } })
      return true
    } catch (e) { return false }
  }

  /** Human confirmed the plan: create the subtasks (with dependencies) and make the parent a container. */
  async confirmPlan(store, issueId) {
    const plan = store.state.plans?.[issueId]
    const issue = await this.kanban.getIssue(store.ws.id, issueId)
    if (!issue) return { ok: false, message: '任务不存在' }
    if (!plan || !plan.subtasks.length) return { ok: false, message: '没有可执行的计划，请先重新规划' }
    const created = await materializePlan(this.kanban, store, issue, plan)
    await store.mutate((s) => { s.plans[issueId] = { ...plan, confirmedAt: nowIso(), children: created }; s.addEvent({ taskId: issueId, eventType: 'plan.confirmed', actorType: 'USER', payload: { count: created.length } }) }, false)
    // 项目群：把参与的岗位 Bot 拉进一个群，执行过程在群里播报
    const roomId = await this.ensureProjectRoom(store, issue, plan)
    if (roomId) await this.announce(store, issueId, '计划已确认，共 ' + created.length + ' 个子任务：\n' + created.map((c) => '· ' + c.title + ' → ' + (c.assignee || this.registry.pickFor(c.taskType, store)?.name || '待分配')).join('\n') + '\n我会在群里同步每个子任务的开始、交付和受阻情况。')
    try { this.adapter.appendTeamRules?.(this.pod, '\n## 项目决策记录\n' + decisionEntry(issue, plan) + '\n') } catch (e) { /* best effort */ }
    await this.kanban.setStatus(store.ws.id, issueId, 'in_progress', { by: 'system', comment: '计划已确认，已生成 ' + created.length + ' 个子任务；子任务全部完成后本需求自动完成。' })
    return { ok: true, count: created.length, children: created }
  }

  /** Human asked for a new plan: back to todo → the lead plans again. */
  async replan(store, issueId) {
    await store.mutate((s) => { delete s.plans[issueId] }, false)
    await this.kanban.setStatus(store.ws.id, issueId, 'todo', { by: 'system', resetRun: true, comment: '重新规划' })
    this.kanban.scheduleBatch?.(await this.kanban.storeOf(store.ws.id))
    return { ok: true }
  }

  /** Parents roll up: a requirement whose children are all done/canceled is done. */
  async rollUpParents(store) {
    const parents = await this.kanban.listIssues(store.ws.id, (i) => (i.taskType || 'general') === REQUIREMENT_TYPE && i.status === 'in_progress' && !i.archivedAt)
    // self-heal: a confirmed plan without its project room (e.g. created before the room fix) gets one now
    for (const p of parents) { const plan = store.state.plans?.[p.id]; if (plan && plan.confirmedAt && !plan.roomId) await this.ensureProjectRoom(store, p, plan) }
    for (const p of parents) {
      const children = await this.kanban.listIssues(store.ws.id, (c) => c.parentId === p.id && !c.archivedAt)
      if (children.length && children.every((c) => c.status === 'done' || c.status === 'canceled')) {
        await this.kanban.setStatus(store.ws.id, p.id, 'done', { by: 'system', comment: '需求完成：全部子任务已完成（' + children.filter((c) => c.status === 'done').length + '/' + children.length + '）。' })
        void this.announce(store, p.id, '需求「' + p.title + '」已完成：全部子任务交付（' + children.filter((c) => c.status === 'done').length + '/' + children.length + '）。')
      }
    }
  }

  /** Children waiting in backlog for their dependencies move to todo once those are done. */
  async releaseChildren(store) {
    const all = await this.kanban.listIssues(store.ws.id, (i) => !i.archivedAt)
    const byId = Object.fromEntries(all.map((i) => [i.id, i]))
    for (const i of all) {
      if (i.status !== 'backlog' || !(i.blockedBy || []).length) continue
      if (i.blockedBy.every((id) => dependencyMet(byId[id], i))) await this.kanban.setStatus(store.ws.id, i.id, 'todo', { by: 'system', comment: '前置任务已完成，开始执行' })
    }
  }

  /** Minimal self-improvement loop: after a failure / failed review / steering, ask the lead bot to
   *  review the event and append the lesson to the team rules (AGENTS.md). One request per run. */
  async requestRetro(store, run, kind, detail) {
    if (!this.pod || !this.pod.rooms || run.retroRequested) return
    try {
      // 复盘请求发到该需求的项目群（没有项目群则跳过），不再堆进主管的主对话
      const plans = store.state.plans || {}
      let roomId = plans[run.taskId]?.roomId
      if (!roomId) { for (const p of Object.values(plans)) { if ((p.children || []).some((c) => c.issueId === run.taskId || c.id === run.taskId)) { roomId = p.roomId; break } } }
      if (!roomId) return
      const room = { id: roomId }
      const issue = await this.kanban.getIssue(run.workspaceId, run.taskId)
      this.pod.rooms.post(room.id, { author: 'owner', kind: 'text', data: { source: 'ai-worker', title: '复盘' }, body: [
        '【复盘请求 · ' + kind + '】请复盘下面这次任务执行，并把教训固化下来：',
        '任务: [' + run.taskId + '] ' + (issue ? issue.title : '') + '（岗位 ' + (run.botName || run.botId) + '，第 ' + run.attempt + ' 次）',
        detail ? '情况: ' + detail : '',
        '要求：1) 用一句话写清现象与根因；2) 判断该固化到哪一层：守则（写进 ai-worker/AGENTS.md 的「本项目」一节，可直接追加，一条一 行）、测试/检查脚本（只给出建议内容，不要改代码）、或人设/流程（只提出建议，由人决定）；3) 守则类直接追加到 ' + (this.adapter.teamRulesPath ? this.adapter.teamRulesPath(this.pod) : 'ai-worker/AGENTS.md') + '，其余写在回复里。',
      ].filter(Boolean).join('\n') })
      await store.mutate((s) => s.updateRun(run.id, { retroRequested: true }), false)
      await store.mutate((s) => s.addEvent({ taskId: run.taskId, runId: run.id, eventType: 'run.retro_requested', actorType: 'SYSTEM', payload: { kind } }), false)
    } catch (e) { /* best effort */ }
  }

  /** Review failed → create a rework task for the original developer and a re-review that waits for it.
   *  Bounded by cfg.maxReworks per reviewed task; beyond that a human decides. */
  async createRework(store, reviewIssue, run, findings) {
    const cfg = store.config()
    const parentId = reviewIssue.parentId || null
    const siblings = await this.kanban.listIssues(store.ws.id, (i) => (parentId ? i.parentId === parentId : true) && !i.archivedAt)
    const reworks = siblings.filter((i) => (i.labels || []).includes('返工'))
    const round = reworks.length + 1
    if (round > cfg.maxReworks) return { ok: false, message: '已达返工次数上限（' + cfg.maxReworks + '），请人工处理' }
    // the developer who produced the reviewed work: the latest finished development task in this scope
    const dev = siblings.filter((i) => i.taskType === 'development' && i.status === 'done').at(-1)
    const reviewed = (reviewIssue.blockedBy || [])[0] ? siblings.find((i) => i.id === reviewIssue.blockedBy[0]) : null
    const target = dev || reviewed
    const base = target ? target.title : reviewIssue.title.replace(/^复审：|^审核[:：]?/, '')
    const reworkTitle = '返工：' + base
    const rereviewTitle = '复审：' + base
    const rw = await this.kanban.createIssue(store.ws.id, {
      title: reworkTitle, taskType: 'development', parentId, labels: ['AI 任务', '返工'], status: 'todo',
      description: '根据代码审核意见返工。\n\n审核意见：' + (findings || '见审核报告') + '\n\n原任务：' + (target ? '[' + target.id + '] ' + target.title : '（见父任务）') + (target && target.acceptanceCriteria?.length ? '\n原验收标准：\n' + target.acceptanceCriteria.map((c) => '- ' + c).join('\n') : ''),
      acceptanceCriteria: ['审核意见逐条处理并说明', '原有验收标准仍满足', '相关测试通过'],
      assigneeType: 'bot', assigneeId: target ? target.assigneeId : null, assignee: target ? target.assignee : null,
    })
    if (!rw || !rw.ok) return { ok: false, message: '创建返工任务失败' }
    const rr = await this.kanban.createIssue(store.ws.id, {
      title: rereviewTitle, taskType: 'review', parentId, labels: ['AI 任务', '返工'], status: 'backlog', blockedBy: [rw.issueId],
      description: '复审返工后的实现：重点核对上次审核意见是否逐条解决，并确认没有引入新问题。', acceptanceCriteria: ['逐条回应上次审核意见', 'VERDICT: pass 或列出剩余问题'],
    })
    if (rr && rr.ok) await this.kanban.updateIssue(store.ws.id, rw.issueId, { blocks: [rr.issueId] })
    await store.mutate((s) => s.addEvent({ taskId: reviewIssue.id, runId: run.id, eventType: 'plan.rework_created', actorType: 'SYSTEM', payload: { reworkId: rw.issueId, rereviewId: rr && rr.issueId, round } }), false)
    this.kanban.scheduleBatch?.(await this.kanban.storeOf(store.ws.id))
    return { ok: true, round, max: cfg.maxReworks, reworkTitle, rereviewTitle }
  }

  /** 工具结果观察：终端命令失败记入执行记录并累计“连续失败”，成功即清零。只做观察，不改变任务状态。 */
  async onToolResult(info) {
    try {
      if (!info || !info.taskId) return
      for (const store of this.stores.all()) {
        if (!store.state) continue
        const run = store.activeRuns().find((r) => r.podTaskId === info.taskId)
        if (!run) continue
        const isShell = info.name === 'bash' || info.name === 'shell'
        if (info.ok) {
          if (!isShell || !run.consecutiveFails) return
          await store.mutate((s) => { s.updateRun(run.id, { consecutiveFails: 0 }); s.addStep(run.id, '终端命令成功，连续失败计数已清零', 'done') }, false)
          return
        }
        const n = (run.consecutiveFails || 0) + 1
        const label = (isShell ? '终端命令失败' : '工具调用失败') + '（观察，不影响任务' + (n > 1 ? '，连续 ' + n + ' 次' : '') + '）'
        const detail = (info.command ? String(info.command).slice(0, 120) + ' -> ' : '') + String(info.detail || '').slice(0, 160)
        await store.mutate((s) => {
          s.updateRun(run.id, { consecutiveFails: n })
          s.addStep(run.id, label, 'failed', detail)
          s.addEvent({ taskId: run.taskId, runId: run.id, eventType: 'tool.failed', actorType: 'SYSTEM', payload: { tool: info.name, command: info.command ? String(info.command).slice(0, 200) : null, detail: String(info.detail || '').slice(0, 200), consecutive: n } })
        }, false)
        if (n === 3) void this.announce(store, run.taskId, '「' + (await this.kanban.getIssue(store.ws.id, run.taskId))?.title + '」的终端命令已连续失败 3 次，请留意是否在原地打转（任务未判失败）。')
        return
      }
    } catch (e) { /* observation only */ }
  }
  /** 纠偏（执行中）：把一句要求（可带一条工程原则）发到正在执行的 Bot 会话。 */
  async steer(store, issueId, { principle = null, text = '' } = {}) {
    if (!store || !store.state) return { ok: false, message: '工作区不可用' }
    const run = store.runsOf(issueId).find((x) => ACTIVE_RUN_STATUSES.has(x.status) && x.podTaskId)
    if (!run || !this.pod || !this.pod.tasks) return { ok: false, message: '该任务当前没有正在执行的 Bot' }
    const task = this.pod.tasks.get(run.podTaskId)
    if (!task || task.endedAt) return { ok: false, message: '该任务的 Bot 会话已结束' }
    const p = principle ? principleByKey(principle) : null
    if (principle && !p) return { ok: false, message: '未知原则：' + principle }
    const body = '[工程纠偏 · ' + (p ? p.zh + ' / ' + p.en : '人工纠偏') + '] ' + (p ? p.fix : '') + (text ? '\n本次任务的具体要求：' + text : '') + '\n请按此调整当前做法，并在汇报里说明这条纠偏改变了哪个决定。'
    const sent = this.pod.tasks.sendToTask(task, body, { kind: 'user' }, body)
    if (!sent || sent.ok === false) return { ok: false, message: '发送纠偏失败' }
    await store.mutate((s) => s.addEvent({ taskId: issueId, runId: run.id, eventType: 'run.steered', actorType: 'USER', payload: { principle: p ? p.key : null, text: String(text || '').slice(0, 300) } }), false)
    void this.announce(store, issueId, '对「' + (this.kanban && (await this.kanban.getIssue(store.ws.id, issueId))?.title || issueId) + '」进行了纠偏' + (p ? '（' + p.zh + '）' : '') + (text ? '：' + String(text).slice(0, 200) : ''))
    return { ok: true, message: '纠偏已送达正在执行的 Bot（原会话）' }
  }

  /** 发起合并请求：验收后把任务分支推到远端并给出 PR 链接（不并 master）。 */
  async createMergeRequest(store, issue) {
    const run = store.runsOf(issue.id).filter((r) => r.branch).at(-1)
    if (!run || !run.branch) return { ok: false, message: '该任务没有可合并的任务分支' }
    const out = await this.adapter.createMergeRequest(store.ws, run.branch)
    if (!out.ok) return { ok: false, message: out.error || '推送分支失败' }
    await this.kanban.comment(store.ws.id, issue.id, 'ai-worker', '已发起合并请求：分支 ' + out.branch + (out.url ? ' → ' + out.url : '') + '（请在 PR 里评审并决定是否合并，不自动并 master）')
    void this.announce(store, issue.id, '「' + issue.title + '」已发起合并请求' + (out.url ? '：' + out.url : ''))
    return { ok: true, branch: out.branch, url: out.url }
  }

  /** 人工验收通过：核心交付已完成、仅附加验证无法执行时，由人直接判定完成（停止残留执行，记录说明）。 */
  async acceptManually(store, issue, note = '') {
    if (issue.status === 'done') return { ok: true, message: '已完成' }
    if (issue.status === 'in_progress') await this.cancelRun(store, issue.id, '人工验收通过')
    const comment = '人工验收通过' + (note ? '：' + String(note).slice(0, 300) : '') + (issue.status === 'blocked' ? '（任务原处于受阻；未完成的验证项视为已接受）' : '')
    const out = await this.kanban.setStatus(store.ws.id, issue.id, 'done', { by: 'user', resetRun: true, comment })
    if (out.ok) { void this.announce(store, issue.id, '「' + issue.title + '」已由人工验收通过' + (note ? '：' + String(note).slice(0, 120) : '')); void this.tick() }
    return out
  }

  /** 打回重做（已完成/受阻）：记录说明，任务回到待执行；派发时复用原会话并带上说明。 */
  async rework(store, issue, { reason = '', principle = null } = {}) {
    reason = String(reason || '').trim()
    if (!reason) return { ok: false, message: '请说明哪里不对、期望是什么' }
    if (['in_progress', 'todo', 'backlog'].includes(issue.status)) return { ok: false, message: '任务尚未完成，请用「纠偏」' }
    const last = store.runsOf(issue.id).at(-1)
    const report = (store.artifactsOf(issue.id).at(-1) || {}).uri || null
    await store.mutate((s) => { s.addRework({ taskId: issue.id, reason, principle, fromRunId: last ? last.id : null, reportUri: report }) }, false)
    const out = await this.kanban.setStatus(store.ws.id, issue.id, 'todo', { by: 'user', resetRun: true, comment: '打回重做: ' + reason.slice(0, 200) + (report ? '（上次报告：' + report + '）' : '') })
    void this.announce(store, issue.id, '「' + issue.title + '」被打回重做：' + reason.slice(0, 200) + '\n将在原会话里继续修改。')
    if (out.ok) void this.tick()
    return out
  }

  /** A human commented on an issue: forward it into the executing bot's session (same session, like steer). */
  async onIssueComment(workspaceId, issueId, text) {
    const store = this.stores.all().find((s) => s.ws.id === workspaceId) || (workspaceId ? await this.stores.storeOf({ id: workspaceId }) : null)
    if (!store || !store.state) return { delivered: false }
    const run = store.runsOf(issueId).find((x) => ACTIVE_RUN_STATUSES.has(x.status) && x.podTaskId)
    if (!run || !this.pod || !this.pod.tasks) return { delivered: false }
    const task = this.pod.tasks.get(run.podTaskId)
    if (!task || task.endedAt) return { delivered: false }
    const sent = this.pod.tasks.sendToTask(task, '[看板评论 · ' + issueId + '] ' + text, { kind: 'user' }, '[看板评论 · ' + issueId + '] ' + text)
    if (!sent || sent.ok === false) return { delivered: false }
    await store.mutate((s) => s.addEvent({ taskId: issueId, runId: run.id, eventType: 'run.user_comment', actorType: 'USER', payload: { text: String(text).slice(0, 200) } }), false)
    return { delivered: true }
  }

  /** Pause / resume the running bot task of an issue (same task, same session). */
  async pauseRun(store, issueId, resume = false) {
    const run = store.runsOf(issueId).find((r) => ACTIVE_RUN_STATUSES.has(r.status) && r.podTaskId)
    if (!run) return { ok: false, message: '该任务当前没有正在执行的 Bot' }
    try { this.pod.tasks.control(run.podTaskId, resume ? 'resume' : 'pause', 'ai-worker', resume ? '继续执行' : '用户暂停') } catch (e) { return { ok: false, message: String(e && e.message || e) } }
    const issue = await this.kanban.getIssue(store.ws.id, issueId)
    await this.kanban.setStatus(store.ws.id, issueId, resume ? 'in_progress' : 'blocked', { by: 'user', comment: resume ? '已继续执行（原会话）' : '已暂停；点「继续执行」恢复' })
    await store.mutate((s) => s.addEvent({ taskId: issueId, runId: run.id, eventType: resume ? 'run.resumed' : 'run.paused', actorType: 'USER' }), false)
    return { ok: true }
  }

  /** Re-run an issue inside its previous dsh-bot task: dsh-bot's 'retry' reopens the ended task and
   *  queues a new run; the launcher reuses the task's session when it is still alive, so the bot
   *  keeps its context. Returns false when there is no reusable task (first run) → normal dispatch. */
  async reuseExistingPodTask(store, issue, bot, run, rework = null) {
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
      // always hand the bot the CURRENT acceptance criteria of the kanban issue: dsh-bot keeps the
      // original ones on its task, so an edited criteria list must travel with the re-run
      try {
        const criteria = (issue.acceptanceCriteria || []).map((c) => '- ' + c).join('\n')
        this.pod.tasks.sendToTask(last, '[继续执行 · ' + issue.id + '] 本次执行以下面的验收标准为准（看板当前版本）：\n' + (criteria || '- 按任务说明完成并提交报告') + '\n验证以构建/测试等可自动判定的方式为准；附加验证无法执行时写入「未验证项」并正常交付。', { kind: 'user' }, '[继续执行 · ' + issue.id + '] 本次执行以下面的验收标准为准（看板当前版本）：\n' + (criteria || '- 按任务说明完成并提交报告') + '\n验证以构建/测试等可自动判定的方式为准；附加验证无法执行时写入「未验证项」并正常交付。')
      } catch (e) { /* best effort */ }
      // tell the bot (in its own session) why it is being asked to redo the work
      if (rework) {
        try { this.pod.tasks.sendToTask(last, '[打回重做 · ' + issue.id + '] 上次交付不符合要求，请在原上下文基础上修正，不要从头重做。\n上次的问题：' + rework.reason + (rework.reportUri ? '\n上次报告：' + rework.reportUri : '') + (rework.principle ? '\n参考原则：' + (principleByKey(rework.principle)?.fix || rework.principle) : ''), { kind: 'user' }, '[打回重做 · ' + issue.id + '] 上次交付不符合要求，请在原上下文基础上修正，不要从头重做。\n上次的问题：' + rework.reason + (rework.reportUri ? '\n上次报告：' + rework.reportUri : '') + (rework.principle ? '\n参考原则：' + (principleByKey(rework.principle)?.fix || rework.principle) : '')) } catch (e) { /* best effort */ }
      }
      await store.mutate((s) => {
        if (rework) s.consumeRework(rework.id)
        s.updateRun(run.id, { status: RUN_STATUS.RUNNING, podTaskId: last.id, startedAt: nowIso(), heartbeatAt: nowIso() })
        s.addStep(run.id, rework ? '打回重做：复用原 dsh-bot 任务（原会话继续）' : '复用原 dsh-bot 任务（原会话继续）', 'running', last.id)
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
      void this.announce(store, issue.id, '服务已重启，已接管「' + issue.title + '」继续执行')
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
        // grace period by LAST UPDATE: a task that was (re)opened, resumed or retried recently is never
        // touched — a reused old task has an old createdAt but a fresh updatedAt
        const touched = Number(t.updatedAt || t.createdAt) || 0
        if (touched && Date.now() - touched < 10 * 60 * 1000) continue
        const issue = await this.kanban.getIssue(store.ws.id, m[1])
        const gone = !issue || issue.status === 'canceled' || issue.status === 'done' || issue.archivedAt
        if (!gone) continue
        this.log?.('ai-worker: 清理遗留任务 ' + t.id + '（议题 ' + m[1] + ' 状态 ' + (issue ? issue.status : '不存在') + '）')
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
      if (!issue || issue.assigneeType !== 'bot') return false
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
      if (parentIds.has(issue.id)) continue // parents are containers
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
    // Independent Review: the bot that produced the reviewed work never reviews it
    const exclude = (issue.taskType || 'general') === 'review'
      ? [...new Set((issue.blockedBy || []).flatMap((id) => store.runsOf(id).map((r) => r.botId)).filter(Boolean))]
      : []
    let bot = (!exclude.includes(issue.assigneeId) && this.registry.get(issue.assigneeId, store)) || this.registry.pickFor(issue.taskType, store, { exclude })
    const isRequirement = (issue.taskType || 'general') === REQUIREMENT_TYPE
    if (isRequirement) { try { bot = this.adapter.leadProfile ? this.adapter.leadProfile(store) : this.registry.lead(store) } catch (e) { bot = null } }
    // the lead bot orchestrates; it must not be the executor when a role bot fits the task type
    if (!isRequirement && bot && bot.botRole === 'lead') { const roleBot = this.registry.pickFor(issue.taskType, store, { exclude }); if (roleBot && roleBot.id !== bot.id) bot = roleBot }
    // 前端 / 后端 子任务交给对应岗位的 Bot（看板标签或计划里的 stack）
    if (!isRequirement && !issue.assigneeId && (issue.taskType || 'general') === 'development') {
      const stack = (issue.labels || []).includes('前端') ? '前端' : (issue.labels || []).includes('后端') ? '后端' : null
      if (stack) { const specific = this.registry.list(store).find((b) => b.name.includes(stack) && b.botRole !== 'lead' && b.enabled !== false); if (specific) bot = specific }
    }
    if (!bot || !bot.enabled) {
      await this.kanban.setStatus(store.ws.id, issue.id, 'blocked', { by: 'system', comment: exclude.length && !bot
        ? '没有可用的审核 Bot：被审任务的执行 Bot（' + exclude.join('、') + '）不能审核自己的工作，请指定另一位 Bot'
        : '没有可用的 Bot（请在 dsh-bot 中创建并启用对应的 Bot，或调整 AI Worker的角色映射）' })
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
      // 打回重做：说明随本次派发下发（复用原会话时直接发到会话里）
      const rework = isRequirement ? null : store.pendingRework(issue.id)
      // re-running an issue reopens its existing dsh-bot task (same session, with its context)
      // instead of creating a new task and a new session
      if (!isRequirement && await this.reuseExistingPodTask(store, issue, bot, run, rework)) return true
      try {
        const out = isRequirement ? await this.adapter.executePlan({ store, issue, bot }) : await this.adapter.execute({ store, issue, bot, rework })
        await store.mutate((s) => {
          if (rework) s.consumeRework(rework.id)
          s.updateRun(run.id, { status: RUN_STATUS.RUNNING, podTaskId: out.podTaskId, worktreePath: out.worktreePath, branch: out.branch, prompt: out.prompt, startedAt: nowIso(), heartbeatAt: nowIso() })
          s.addStep(run.id, out.worktreePath ? '已创建 worktree ' + out.branch : '已交给 dsh-bot', 'running', out.podTaskId)
          s.addEvent({ taskId: issue.id, runId: run.id, eventType: 'run.started', actorType: 'BOT', actorId: bot.id, payload: { podTaskId: out.podTaskId, worktreePath: out.worktreePath, branch: out.branch } })
        })
        this.log('ai-worker: ' + issue.id + ' → ' + bot.name + ' (pod ' + out.podTaskId + ')')
        void this.announce(store, issue.id, '「' + issue.title + '」已交给 ' + bot.name + ' 开始执行（第 ' + run.attempt + ' 次）' + this.acceptanceLines(issue))
        return true
      } catch (e) {
        this.warn?.('ai-worker: 派发失败 ' + issue.id, e)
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
          if (podTask.note) void this.announce(store, run.taskId, '「' + issue.title + '」被看门狗停止：' + (podTask.note || '长时间没有汇报') + '。已保留原会话，可在 dsh-bot 中重试。')
          await this.kanban.setStatus(run.workspaceId, run.taskId, 'blocked', { by: 'system', comment: 'dsh-bot 看门狗已停止该任务（' + (podTask.note || '长时间没有汇报') + '）。已在原会话中保留现场：在 dsh-bot 的任务对话里点「重试」即从原会话继续，或在这里取消。' })
        }
        continue
      }
      // restart recovery: a run that was live before the process restarted comes back as 'stopped'
      // (dsh-bot marks interrupted runs on startup). Resume it in the same session instead of cancelling.
      if (podTask.status === 'stopped' && run.status === RUN_STATUS.RUNNING && !run.restartResumed && this.processStartedAt && podTask.endedAt && podTask.endedAt >= this.processStartedAt - 60_000) {
        try {
          this.pod.tasks.control(run.podTaskId, 'retry', 'ai-worker', '服务重启后继续执行')
          await store.mutate((s) => { s.updateRun(run.id, { restartResumed: true, heartbeatAt: nowIso() }); s.addStep(run.id, '服务重启后恢复执行（原会话）', 'running', run.podTaskId); s.addEvent({ taskId: run.taskId, runId: run.id, eventType: 'run.resumed', actorType: 'SYSTEM', payload: { podTaskId: run.podTaskId, reason: 'restart' } }) }, false)
          void this.announce(store, run.taskId, '服务重启后已恢复「' + issue.title + '」的执行')
          continue
        } catch (e) { /* fall through to terminal handling */ }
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
        void this.announce(store, run.taskId, '「' + issue.title + '」的 ' + (run.botName || 'Bot') + ' 有问题需要你回答：\n' + (podTask.note || '（见任务会话）') + '\n→ 在任务会话里回答，或在工作台对该任务纠偏。')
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
    let status = outcome.status
    let error = outcome.error || null
    // development gate: objective evidence, not the bot's word. Runs inside the task worktree,
    // or in the workspace itself when the task had no worktree (non-git workspace).
    // Without a verify command there is no evidence either: the gate records that and the issue goes to a human.
    let gate = null
    const type = issue ? (issue.taskType || 'general') : 'general'
    const isCode = type === 'development' || type === 'test'
    if (status === RUN_STATUS.SUCCEEDED && isCode) {
      const gateCwd = run.worktreePath || (issue ? ws.path : null)
      if (cfg.verifyCommand && typeof this.verify === 'function' && gateCwd) {
        try { gate = { command: cfg.verifyCommand, ...(await this.verify(gateCwd, cfg.verifyCommand, cfg.verifyTimeoutSec || 600)) } } catch (e) { gate = { command: cfg.verifyCommand, exitCode: -1, output: String(e && e.message || e) } }
        if (gate.exitCode !== 0) { status = RUN_STATUS.FAILED; error = '开发门禁未通过（' + cfg.verifyCommand + ' exit ' + gate.exitCode + '）' }
      } else {
        gate = { command: null, exitCode: null, output: '', unverified: cfg.verifyCommand ? '无法执行验证命令（没有可用目录或 shell）' : '未配置验证命令（verifyCommand），交付未经自动验证' }
      }
    }
    await store.mutate((s) => {
      s.updateRun(run.id, { status, finishedAt: nowIso(), result, error, podStatus: outcome.podStatus || null, ...(gate ? { gate } : {}) })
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
    // 项目群播报：交付 / 失败 / 受阻
    if (status === RUN_STATUS.SUCCEEDED) void this.deliverToRoom(store, issue, run, result, ref)
    else void this.announce(store, issue.id, '「' + issue.title + '」' + (status === RUN_STATUS.FAILED ? '执行失败' : '已停止') + '：' + (outcome.error || head || '见执行记录'))
    let ref2 = null
    const withRef2 = (t) => t + (ref2 ? '（验收报告 ' + ref2 + '）' : '')

    if (status === RUN_STATUS.SUCCEEDED && (issue.taskType || 'general') === REQUIREMENT_TYPE) {
      // planning finished: store the plan and hand it to the human (clarify / confirm)
      const plan = parsePlan(result.summary) || parsePlan(await this.readReportText(store, run))
      if (!plan) {
        await this.kanban.setStatus(run.workspaceId, issue.id, 'blocked', { by: 'system', comment: withRef('规划失败：主 bot 没有给出可解析的计划') + '；点「重新规划」重试。' })
        return
      }
      if (!plan.clarify.length) {
        const problems = validatePlan(plan)
        if (problems.length) {
          const again = !store.state.plans?.[issue.id]?.gateRetried
          await store.mutate((s) => { s.plans[issue.id] = { ...plan, runId: run.id, createdAt: nowIso(), gateRetried: true, problems } }, false)
          await this.kanban.comment(run.workspaceId, issue.id, 'ai-worker', '【计划未通过门禁】' + problems.join('；') + (again ? '。已退回主 bot 重新规划。' : '。已退回一次仍不合格，请人工处理或重新规划。'))
          if (again) { await this.kanban.setStatus(run.workspaceId, issue.id, 'todo', { by: 'system', resetRun: true }); return }
          await this.kanban.setStatus(run.workspaceId, issue.id, 'blocked', { by: 'system', comment: '计划两次未通过门禁，请人工处理或重新规划。' }); return
        }
      }
      await store.mutate((s) => { s.plans[issue.id] = { ...plan, runId: run.id, createdAt: nowIso(), gateRetried: store.state.plans?.[issue.id]?.gateRetried || false } })
      await this.kanban.comment(run.workspaceId, issue.id, 'ai-worker', planComment(plan))
      await this.kanban.setStatus(run.workspaceId, issue.id, plan.clarify.length ? 'blocked' : 'in_review', { by: 'system', comment: plan.clarify.length ? '待澄清：请在评论中回答主 bot 的问题，然后移回「待认领」' : '待确认计划：请在任务详情中确认（生成子任务）或重新规划' })
      return
    }
    if (status === RUN_STATUS.SUCCEEDED) {
      if (outcome.podStatus === 'review') this.adapter.accept(run)
      // a review without an explicit verdict is not a pass: hand it to a human instead of treating it as one
      if (issue.taskType === 'review' && result.verdict !== 'pass' && result.verdict !== 'fail') {
        await this.kanban.setStatus(run.workspaceId, issue.id, 'blocked', { by: 'system', comment: withRef('审核员没有给出明确结论') + '；审核报告第一行需要 VERDICT: pass 或 VERDICT: fail。请退回重审或人工判断。' })
        if (run.worktreePath) { try { await this.adapter.removeWorktree(ws, issue) } catch (e) {} }
        return
      }
      // a failed code review needs a human decision (rework is coordinated by the lead bot / user)
      if (issue.taskType === 'review' && result.verdict === 'fail') {
        await this.requestRetro(store, run, '审核不通过', head)
        const findings = String(result.summary || '').split('\n').map((l) => l.trim()).filter((l) => l && !/^(STATUS|VERDICT):/i.test(l)).join('\n')
        const rework = await this.createRework(store, issue, run, findings || head)
        if (rework.ok) {
          await this.kanban.setStatus(run.workspaceId, issue.id, 'done', { by: 'system', comment: withRef('审核未通过: ' + (head || '见审核报告')) + '。已自动创建返工任务「' + rework.reworkTitle + '」与复审任务「' + rework.rereviewTitle + '」（第 ' + rework.round + ' 次返工，上限 ' + rework.max + '）。' })
        } else {
          await this.kanban.setStatus(run.workspaceId, issue.id, 'blocked', { by: 'system', comment: withRef('审核未通过: ' + (head || '见审核报告')) + '；' + rework.message })
        }
        if (run.worktreePath) { try { await this.adapter.removeWorktree(ws, issue) } catch (e) {} }
        return
      }
      // acceptance report: criteria, evidence, gate result, deliverables
      try {
        const review = (await this.kanban.listIssues(run.workspaceId, (i) => i.taskType === 'review' && (i.blockedBy || []).includes(issue.id) && i.status === 'done' && !i.archivedAt)).at(-1)
        const reviewText = review ? (review.title + '：' + ((review.comments || []).at(-1)?.text || '')) : null
        const text = acceptanceReport({ issue, run, result, review: reviewText, gate, artifacts: store.artifactsOf(issue.id).filter((a) => a.type !== 'ACCEPTANCE') })
        const uri = await this.adapter.writeReport(ws, issue.id + '-acceptance-run' + run.attempt + '.md', text)
        if (uri) { await store.mutate((s) => s.addArtifact({ taskId: issue.id, runId: run.id, type: 'ACCEPTANCE', name: issue.title + ' · 验收报告 #' + run.attempt, uri, botId: run.botId }), false); ref2 = uri }
      } catch (e) { /* best effort */ }
      const human = (cfg.approvalMode === 'human' && (issue.taskType === 'development' || issue.taskType === 'design'))
        || (isCode && !(gate && gate.exitCode === 0)) // no passing gate = no evidence: a human decides
      const note = human && isCode && !(gate && gate.exitCode === 0) ? '（交付未经自动验证：' + (gate && gate.unverified ? gate.unverified : '门禁未执行') + '，请人工确认）' : ''
      await this.kanban.setStatus(run.workspaceId, issue.id, human ? 'in_review' : 'done', { by: 'system', comment: withRef2(withRef('完成: ' + (head || '已交付'))) + note + (run.branch ? '，分支 ' + run.branch : '') })
      // worktree no longer needed on success (the branch stays); keep it on failure for debugging
      if (run.worktreePath) { try { await this.adapter.removeWorktree(ws, issue) } catch (e) {} }
    } else if (status === RUN_STATUS.FAILED && isStuck(result.summary)) {
      await this.requestRetro(store, run, '卡住', stuckReason(result.summary))
      // the bot stopped on purpose at a genuine dead end (pstack "逃生口"): no blind retry
      void this.announce(store, issue.id, '「' + issue.title + '」卡住了：' + (stuckReason(result.summary) || '未说明原因') + '。需要人工处理后重试。')
      await this.kanban.setStatus(run.workspaceId, issue.id, 'blocked', { by: 'system', comment: withRef('Bot 卡住，等待人工处理: ' + (stuckReason(result.summary) || '未说明原因')) + '；排除障碍后在 dsh-bot 中重试即可从原会话继续。' })
    } else if (status === RUN_STATUS.FAILED) {
      await this.requestRetro(store, run, '执行失败', head || outcome.error)
      const retry = run.attempt < cfg.maxAttempts
      // back-off before the next attempt so a failing bot cannot spin up session after session
      const base = Number(cfg.retryBackoffSec) || 0
      const delaySec = base <= 0 ? 0 : base * (run.attempt <= 1 ? 1 : run.attempt === 2 ? 4 : 8)
      if (retry) await store.mutate((s) => s.updateRun(run.id, { retryNotBefore: new Date(Date.now() + delaySec * 1000).toISOString() }), false)
      await this.kanban.setStatus(run.workspaceId, issue.id, retry ? 'todo' : 'blocked', { by: 'system', resetRun: true, comment: withRef('失败（第 ' + run.attempt + ' 次）: ' + (error || head || '未知原因')) + (retry ? (delaySec > 0 ? '，' + (delaySec >= 60 ? Math.round(delaySec / 60) + ' 分钟' : delaySec + ' 秒') + '后自动重试' : '，将自动重试') : '，已达最大重试次数，请人工处理') })
      // the pod task may still be alive (e.g. lease expiry): stop it so no orphan session remains
      try { this.adapter.cancel(run, '执行失败，取消旧任务') } catch (e) {}
    } else if (status === RUN_STATUS.CANCELLED) {
      await this.kanban.setStatus(run.workspaceId, issue.id, 'blocked', { by: 'system', resetRun: true, comment: '已取消: ' + (outcome.error || '用户或 dsh-bot 停止了任务') })
    }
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
}
