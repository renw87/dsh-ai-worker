/**
 * Agent tools (main DSH session). Two ways to start work, both through the task ledger:
 *   - ai_worker_submit_requirement: hand a requirement to the lead bot, which forms a team
 *     (AI 研发团队) and coordinates subtasks itself — shown in the「流水线」view;
 *   - ai_worker_create_task: one kanban issue executed by a specific / role-matched bot.
 */
import { TASK_TYPES } from './store.js'
import { PRINCIPLES } from './principles.js'
import { appendTeamRule } from './adapter.js'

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

    toolDef('ai_worker_submit_requirement', '把一个研发需求交给主 bot（Super-Worker）：它会组建 AI 研发团队（全栈开发工程师/技术负责人/测试工程师）并协调完成。用于完整的研发需求。',
      { title: str('需求标题'), description: str('需求描述'), workspacePath: str('可选：工作区路径') },
      ['title', 'description'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        const noBot = needBot(); if (noBot || !store) return { ok: false, message: noBot || '无法解析工作区' }
        // 统一路径：需求作为看板任务进入规划流程（门禁 → 确认 → 项目群 → 子任务）
        const out = await kanban.createIssue(store.ws.id, { title: a.title, description: a.description, taskType: 'requirement', assigneeType: 'bot', labels: ['AI 任务'], status: 'todo', priority: 'high' })
        if (out.ok) void runtime.tick()
        return out.ok ? { ...out, message: '已创建需求 ' + out.issueId + '，Super-Worker 正在规划；计划生成后在任务详情中确认即可建群拆分' } : out
      }),

    toolDef('ai_worker_create_task', '创建单个看板任务并交给指定 Bot（或按类型自动匹配）执行。类型：design 技术负责人 / development 全栈开发工程师 / review 技术负责人 / test 测试工程师。',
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


    toolDef('ai_worker_steer', '纠偏一个正在执行的 Bot 任务：发送一句要求，可附一条工程原则（principle 可选值见 ai_worker_principles）。纠偏会发到该任务原有的会话里。',
      { taskId: str('任务 id'), principle: str('可选：原则 key，如 prove-it-works、fix-root-causes'), text: str('本次任务的具体要求'), saveRule: str('可选 "true"：同时保存为团队规则'), workspacePath: str('可选：工作区路径') },
      ['taskId', 'text'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        if (!store) return { ok: false, message: '无法解析工作区' }
        if (String(a.saveRule) === 'true' && a.text) appendTeamRule(pod, a.text)
        return runtime.steer(store, a.taskId, { principle: a.principle || null, text: a.text || '' })
      }),

    toolDef('ai_worker_principles', '列出可用的工程原则（用于 ai_worker_steer 的 principle 参数）。',
      {}, [],
      async () => ({ ok: true, message: PRINCIPLES.map((p) => p.key + '（' + p.zh + '）：' + p.fix).join('\n'), principles: PRINCIPLES })),

    toolDef('ai_worker_cancel', '取消一个任务正在进行的 Bot 执行（同时停止 dsh-bot 任务）。',
      { taskId: str('任务 id'), reason: str('可选：原因'), workspacePath: str('可选：工作区路径') }, ['taskId'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        if (!store) return { ok: false, message: '无法解析工作区' }
        return runtime.cancelRun(store, a.taskId, a.reason)
      }),
  ]
}
