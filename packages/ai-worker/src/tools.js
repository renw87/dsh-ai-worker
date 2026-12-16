/**
 * Agent tools (main DSH session). Two ways to start work, both through the task ledger:
 *   - ai_worker_submit_requirement: hand a requirement to the lead bot, which forms a team
 *     (AI 研发团队) and coordinates subtasks itself — shown in the「流水线」view;
 *   - ai_worker_create_task: one kanban issue executed by a specific / role-matched bot.
 */
import { TASK_TYPES } from './store.js'
import { PRINCIPLES, principleByKey, PRINCIPLE_KEYS } from './principles.js'
import { submitRequirement } from './pipeline.js'

/** Default acceptance criteria per task type (used when a task does not define its own). */
const CRITERIA = {
  design: ['技术方案覆盖需求中的全部功能点', '给出数据模型与接口定义', '说明风险与未决问题'],
  development: ['按技术方案实现功能', '运行相关测试并通过', '只在自己的分支上提交，不合并主分支'],
  review: ['逐条检查代码规范、安全与逻辑缺陷', '输出明确结论：VERDICT: pass 或 VERDICT: fail', 'fail 时列出可执行的返工点'],
  test: ['编写或补充自动化测试', '运行测试并给出结果', '输出测试报告与缺陷清单'],
  general: ['按描述完成任务并给出结果说明'],
}
export const criteriaFor = (type) => [...(CRITERIA[type] || CRITERIA.general)]

function toolDef(name, description, properties, required, execute) {
  return {
    name, description, parameters: { type: 'object', properties, required },
    output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, message: { type: 'string' }, issues: { type: 'array', items: { type: 'object', additionalProperties: true } } } } },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    execute,
  }
}
const str = (d) => ({ type: 'string', description: d })
const strList = (d) => ({ type: 'array', items: { type: 'string' }, description: d })

function cwdOf(session) {
  try { return (session && ((session.header && session.header.cwd) || (session.meta && session.meta.cwd))) || null } catch (e) { return null }
}

export function createTools({ runtime, registry, stores, kanban, pod, workspaceRegistry, agents }) {
  async function storeFor(exec, workspacePath) {
    if (!kanban || !workspaceRegistry) return null
    let ws = null
    if (workspacePath) { try { ws = await workspaceRegistry.resolveByPath(workspacePath) } catch (e) { ws = null } }
    if (!ws) {
      const init = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
      const cwd = cwdOf(exec && exec.agent && exec.agent.session) || cwdOf(init && init.session)
      if (cwd) { try { ws = await workspaceRegistry.resolveByPath(cwd) } catch (e) { ws = null } }
    }
    if (!ws) ws = workspaceRegistry.list()[0]
    return ws ? stores.storeOf(ws) : null
  }
  const needBot = () => (registry.available() ? null : 'dsh-bot 不可用：请先安装并启用 dsh-bot')

  return [
    toolDef('ai_worker_list_bots', '列出 AI Worker 可用的 Bot（来自 dsh-bot）：id/名称/角色/能力，以及各任务类型当前匹配到哪个 Bot。',
      {}, [],
      async (_a, exec) => {
        const store = await storeFor(exec)
        if (!store) return { ok: false, message: '无法解析工作区' }
        const bots = registry.list(store).map((b) => ({ id: b.id, name: b.name, role: b.role, capabilities: b.capabilities }))
        const mapping = Object.fromEntries(TASK_TYPES.map((t) => [t, (registry.pickFor(t, store) || {}).name || null]))
        return { ok: true, message: JSON.stringify({ bots, mapping }), issues: bots, mapping }
      }),

    toolDef('ai_worker_submit_requirement', '把一个研发需求交给主 bot（Super-Worker）：它会组建 AI 研发团队（架构师/开发/审核/测试）并协调完成。用于完整的研发需求。',
      { title: str('需求标题'), description: str('需求描述'), workspacePath: str('可选：工作区路径') },
      ['title', 'description'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        const noBot = needBot(); if (noBot || !store) return { ok: false, message: noBot || '无法解析工作区' }
        const out = submitRequirement(pod, { title: a.title, description: a.description })
        return out
      }),

    toolDef('ai_worker_create_task', '创建单个看板任务并交给指定 Bot（或按类型自动匹配）执行。类型：design 架构师 / development 开发 / review 审核 / test 测试。',
      { title: str('标题'), description: str('说明'), type: str('任务类型'), assigneeBotId: str('可选：Bot id 或名称'), parentId: str('可选：父任务 id'), dependsOn: strList('可选：依赖的任务 id'), acceptanceCriteria: strList('可选：验收标准'), workspacePath: str('可选：工作区路径') },
      ['title', 'description'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        const noBot = needBot(); if (noBot || !store) return { ok: false, message: noBot || '无法解析工作区' }
        const type = TASK_TYPES.includes(a.type) ? a.type : 'general'
        const bot = (a.assigneeBotId && registry.get(a.assigneeBotId, store)) || registry.pickFor(type, store)
        const deps = Array.isArray(a.dependsOn) ? a.dependsOn : []
        const out = await kanban.createIssue(store.ws.id, { title: a.title, description: a.description, taskType: type, parentId: a.parentId || null, blockedBy: deps, assigneeType: 'bot', assigneeId: bot ? bot.id : null, assignee: bot ? bot.name : null, acceptanceCriteria: a.acceptanceCriteria || criteriaFor(type), labels: ['AI 任务'], status: deps.length ? 'backlog' : 'todo' })
        if (out.ok) void runtime.tick()
        return out
      }),

    toolDef('ai_worker_list_tasks', '列出当前工作区的 AI 任务（可按状态过滤），含执行 Bot 与最近一次执行状态。',
      { status: str('可选：backlog/todo/in_progress/in_review/blocked/done'), workspacePath: str('可选：工作区路径') },
      {},
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        if (!store) return { ok: false, message: '无法解析工作区' }
        const list = (await kanban.listIssues(store.ws.id, (i) => (i.labels || []).includes('AI 任务') && (!a.status || i.status === a.status)))
          .map((i) => ({ id: i.id, title: i.title, status: i.status, type: i.taskType, assignee: i.assignee, parentId: i.parentId, blockedBy: i.blockedBy }))
        return { ok: true, count: list.length, issues: list, message: JSON.stringify(list) }
      }),

    toolDef('ai_worker_task_status', '查看一个 AI 任务的详情：看板状态、执行记录（每次尝试、Bot、dsh-bot 任务）与交付物。',
      { taskId: str('任务 id'), workspacePath: str('可选：工作区路径') }, ['taskId'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        if (!store) return { ok: false, message: '无法解析工作区' }
        const issue = await kanban.getIssue(store.ws.id, a.taskId)
        if (!issue) return { ok: false, message: '任务不存在' }
        return { ok: true, issue: { id: issue.id, title: issue.title, status: issue.status, assignee: issue.assignee }, runs: store.runsOf(issue.id).map((r) => ({ attempt: r.attempt, status: r.status, bot: r.botName, podTaskId: r.podTaskId, error: r.error })), artifacts: store.artifactsOf(issue.id).map((x) => ({ type: x.type, uri: x.uri })) }
      }),


    toolDef('ai_worker_steer', '按工程原则纠偏一个正在执行的 Bot 任务（pstack 风格的“一句话纠偏”）。principle 取原则名（见列表），detail 可补充这次任务的具体要求；纠偏会发到该任务原有的会话里。',
      { taskId: str('任务 id'), principle: str('原则名，可选值：' + PRINCIPLES.map((p) => p.key + '（' + p.zh + '）').join('、')), detail: str('可选：针对本任务的具体说明'), workspacePath: str('可选：工作区路径') },
      ['taskId', 'principle'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        if (!store) return { ok: false, message: '无法解析工作区' }
        const p = principleByKey(a.principle)
        if (!p) return { ok: false, message: '未知原则。可用：' + PRINCIPLE_KEYS.join(', ') }
        const run = store.runsOf(a.taskId).find((r) => ['QUEUED', 'RUNNING', 'WAITING_INPUT', 'WAITING_APPROVAL'].includes(r.status) && r.podTaskId)
        const task = pod ? pod.tasks.get(run?.podTaskId) : null
        if (!run || !task) return { ok: false, message: '该任务当前没有正在执行的 Bot 会话' }
        const text = '[工程纠偏 · ' + p.zh + ' / ' + p.en + '] ' + p.fix + (a.detail ? '\n本次任务的具体要求：' + a.detail : '') + '\n请按此调整当前做法，并在汇报里说明这条原则改变了哪个决定。'
        const sent = pod.tasks.sendToTask(task, text, { kind: 'user' })
        if (!sent || sent.ok === false) return { ok: false, message: '发送纠偏失败' }
        await store.mutate((s) => s.addEvent({ taskId: a.taskId, runId: run.id, eventType: 'run.steered', actorType: 'USER', payload: { principle: p.key, detail: a.detail || null } }), false)
        return { ok: true, message: '已向「' + (a.taskId) + '」的会话发送纠偏：' + p.zh }
      }),

    toolDef('ai_worker_pause', '暂停或继续一个任务的 Bot 执行（保留原会话）。action=pause 暂停，action=resume 继续。',
      { taskId: str('任务 id'), action: str('pause 或 resume'), workspacePath: str('可选：工作区路径') }, ['taskId', 'action'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        if (!store) return { ok: false, message: '无法解析工作区' }
        return runtime.pauseRun(store, a.taskId, a.action === 'resume')
      }),

    toolDef('ai_worker_cancel', '取消一个任务正在进行的 Bot 执行（同时停止 dsh-bot 任务）。',
      { taskId: str('任务 id'), reason: str('可选：原因'), workspacePath: str('可选：工作区路径') }, ['taskId'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        if (!store) return { ok: false, message: '无法解析工作区' }
        return runtime.cancelRun(store, a.taskId, a.reason)
      }),
  ]
}
