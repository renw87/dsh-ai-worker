/**
 * Workflow Engine: turns a plan into kanban issues (parent + children with
 * blockedBy dependencies) and propagates completion through the dependency graph.
 * All issue access goes through the task-board host API (ctx.kanban).
 */
import { ROLE_FOR_TYPE, TASK_TYPES } from './store.js'
import { criteriaFor } from './planner.js'

export const LABEL = 'ai-worker'

export function isPipelineParent(store, issueId) { return !!store.pipeline(issueId) }

/** Dependencies are satisfied when every blockedBy issue is done (or canceled). */
export function readyIssue(issue, byId) {
  if (!issue || issue.status !== 'todo' || issue.archivedAt) return false
  if (issue.run && issue.run.status === 'running') return false
  return (issue.blockedBy || []).every((id) => { const d = byId[id]; return !!d && (d.status === 'done' || d.status === 'canceled') })
}

/** Remove a finished child from its dependents' blockedBy; return the ids that became unblocked. */
export function unblockDependents(issues, doneId) {
  const freed = []
  for (const i of issues) {
    if (!(i.blockedBy || []).includes(doneId)) continue
    i.blockedBy = i.blockedBy.filter((x) => x !== doneId)
    if (i.blockedBy.length === 0 && (i.status === 'backlog' || i.status === 'blocked')) freed.push(i.id)
  }
  return freed
}

export class WorkflowEngine {
  constructor({ kanban, registry, log }) {
    this.kanban = kanban
    this.registry = registry
    this.log = log || (() => {})
  }

  /** Create a pipeline: a container parent plus one child issue per plan subtask. */
  async createPipeline(store, { title, description, plan, type = 'development', priority = 'high' }) {
    const wsId = store.ws.id
    const wsTitle = store.ws.title
    const lead = this.registry.lead(store) || this.registry.pickFor('general', store)
    const parentId = await store.mutate(async (state) => {
      const parent = await this.kanban.createIssue(wsId, {
        title: plan.title || title, description: (plan.summary ? plan.summary + '\n\n' : '') + description, priority,
        labels: [LABEL, 'pipeline'], status: 'backlog',
        assigneeType: 'bot', assigneeId: lead ? lead.id : null, assignee: lead ? lead.name : null, taskType: type,
      })
      if (!parent || !parent.ok) throw new Error('创建父任务失败: ' + (parent && parent.message))
      const byKey = {}
      const children = []
      for (const sub of plan.subtasks) {
        const bot = (sub.assigneeBotId && this.registry.get(sub.assigneeBotId, store)) || this.registry.pickFor(sub.type, store)
        const taskType = TASK_TYPES.includes(sub.type) ? sub.type : 'general'
        const created = await this.kanban.createIssue(wsId, {
          title: sub.title, description: sub.description, priority, parentId: parent.issueId,
          blockedBy: (sub.dependsOn || []).map((k) => byKey[k]).filter(Boolean),
          assigneeType: 'bot', assigneeId: bot ? bot.id : null, assignee: bot ? bot.name : null,
          taskType, acceptanceCriteria: sub.acceptanceCriteria || criteriaFor(taskType),
          labels: [LABEL, taskType], status: 'backlog',
        })
        if (!created || !created.ok) throw new Error('创建子任务失败: ' + (created && created.message))
        byKey[sub.key] = created.issueId
        children.push({ key: sub.key, id: created.issueId, type: taskType })
      }
      // children without dependencies start in todo; the rest wait in backlog
      const issues = await this.kanban.listIssues(wsId, (i) => i.parentId === parent.issueId)
      for (const i of issues) if (!(i.blockedBy || []).length) await this.kanban.setStatus(wsId, i.id, 'todo', { by: 'system', comment: '前置任务已完成，进入执行队列' })
      state.pipelines[parent.issueId] = { id: parent.issueId, title: plan.title || title, workspaceId: wsId, childIds: children.map((c) => c.id), children, reworks: 0, lastDevBranch: null, lastDevIssueId: null, createdAt: new Date().toISOString(), wsTitle }
      state.addEvent({ taskId: parent.issueId, eventType: 'pipeline.created', actorType: 'SYSTEM', payload: { children: children.map((c) => c.id), plan: plan.summary } })
      return parent.issueId
    })
    await this.kanban.comment(wsId, parentId, 'ai-worker', 'AI 研发流水线已创建（' + plan.subtasks.length + ' 个子任务），将按依赖顺序自动执行')
    return store.pipeline(parentId)
  }

  /** A child finished (by bot or by human acceptance): unblock its dependents. Idempotent. */
  async onChildTerminal(store, childId, outcome) {
    if (outcome !== 'done') return
    const pipeline = store.pipelineOf(childId)
    if (!pipeline) return
    const wsId = pipeline.workspaceId
    const issues = await this.kanban.listIssues(wsId, (i) => i.parentId === pipeline.id)
    for (const i of issues) {
      if (!(i.blockedBy || []).includes(childId)) continue
      const rest = i.blockedBy.filter((x) => x !== childId)
      await this.kanban.updateIssue(wsId, i.id, { blockedBy: rest })
      if (rest.length === 0 && (i.status === 'backlog' || i.status === 'blocked')) {
        await this.kanban.setStatus(wsId, i.id, 'todo', { by: 'system', comment: '前置任务已完成，进入执行队列' })
      }
    }
  }

  /** Review failed: create a rework development task plus a fresh review, bounded by maxReworks. */
  async createRework(store, reviewIssue, verdict, findings) {
    const pipeline = store.pipelineOf(reviewIssue.id)
    if (!pipeline) return null
    const wsId = pipeline.workspaceId
    const cfg = store.config()
    if (pipeline.reworks >= cfg.maxReworks) return null
    const dev = this.registry.pickFor('development', store)
    const reviewer = this.registry.pickFor('review', store)
    const out = await store.mutate(async (state) => {
      const rework = await this.kanban.createIssue(wsId, {
        title: '返工：' + reviewIssue.title.replace(/^代码审核[:：]/, ''), description: '根据代码审核意见返工。\n\n审核结论：' + verdict + '\n\n审核意见：\n' + findings,
        priority: 'high', parentId: pipeline.id, blockedBy: [], assigneeType: 'bot', assigneeId: dev ? dev.id : null, assignee: dev ? dev.name : null,
        taskType: 'development', acceptanceCriteria: criteriaFor('development'), labels: [LABEL, 'development', 'rework'], status: 'todo',
      })
      if (!rework || !rework.ok) return null
      const review = await this.kanban.createIssue(wsId, {
        title: '复审：' + reviewIssue.title.replace(/^代码审核[:：]/, ''), description: '复审返工后的代码。', priority: 'high', parentId: pipeline.id,
        blockedBy: [rework.issueId], assigneeType: 'bot', assigneeId: reviewer ? reviewer.id : null, assignee: reviewer ? reviewer.name : null,
        taskType: 'review', acceptanceCriteria: criteriaFor('review'), labels: [LABEL, 'review'], status: 'backlog',
      })
      const p = state.pipelines[pipeline.id]
      p.reworks += 1
      p.childIds.push(rework.issueId); p.children.push({ key: 'rework-' + p.reworks, id: rework.issueId, type: 'development' })
      if (review && review.ok) { p.childIds.push(review.issueId); p.children.push({ key: 'rereview-' + p.reworks, id: review.issueId, type: 'review' }) }
      p.lastDevIssueId = rework.issueId
      state.addEvent({ taskId: reviewIssue.id, eventType: 'review.rework', actorType: 'SYSTEM', payload: { reworkId: rework.issueId, reviewId: review && review.issueId, findings: String(findings || '').slice(0, 2000) } })
      return { reworkId: rework.issueId, reviewId: review && review.issueId }
    })
    await this.kanban.setStatus(wsId, pipeline.id, 'in_progress', { by: 'system' })
    await store.mutate((s) => { s.pipelines[pipeline.id].status = 'running' })
    return out
  }
}
