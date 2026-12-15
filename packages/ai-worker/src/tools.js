/**
 * Agent tools (main DSH session) + the bot-session tool registered through
 * ctx.pod.registerTool. All task creation goes through the Task Runtime, so a bot
 * can never create "official" work outside the kanban ledger.
 */
import { TASK_TYPES } from './store.js'
import { criteriaFor } from './planner.js'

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

export function createTools({ runtime, workflow, planner, registry, stores, kanban, workspaceRegistry, agents }) {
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

  async function summarize(store, issueId) {
    const issue = await kanban.getIssue(store.ws.id, issueId)
    if (!issue) return { ok: false, message: '任务不存在: ' + issueId }
    return { ok: true, issue, runs: store.runsOf(issueId).map((r) => ({ id: r.id, attempt: r.attempt, status: r.status, botId: r.botId, podTaskId: r.podTaskId, branch: r.branch, error: r.error })), artifacts: store.artifactsOf(issueId).map((a) => ({ type: a.type, name: a.name, uri: a.uri })) }
  }

  const requireReady = () => (kanban && registry.available()) || null

  const mainTools = [
    toolDef('ai_worker_list_bots', '列出 AI Worker可用的 Bot（来自 dsh-bot）：id/名称/角色/能力/工具档案，以及各任务类型当前映射到哪个 Bot。',
      {}, [],
      async (_a, exec) => {
        const store = await storeFor(exec)
        if (!store) return { ok: false, message: '无法解析工作区' }
        const bots = registry.list(store).map((b) => ({ id: b.id, name: b.name, role: b.role, capabilities: b.capabilities, toolProfile: b.toolProfile }))
        const mapping = Object.fromEntries(TASK_TYPES.map((t) => [t, (registry.pickFor(t, store) || {}).name || null]))
        return { ok: true, message: JSON.stringify({ bots, mapping }), issues: bots, mapping }
      }),

    toolDef('ai_worker_create_pipeline', '创建一条 AI 研发流水线：先拆解需求（架构设计 → 开发 → 代码审核 + 测试，或用 LLM 规划），在看板生成父任务与带依赖的子任务，并按依赖自动交给对应 Bot 执行。返回父任务 id 与子任务清单。',
      { title: str('需求标题'), description: str('需求描述'), type: str('development/design/review/test，默认 development'), useLlm: { type: 'boolean', description: '是否用 LLM 规划（默认读取工作区配置）' }, priority: str('none/urgent/high/medium/low，默认 high'), workspacePath: str('可选：工作区路径') },
      ['title', 'description'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        if (!requireReady() || !store) return { ok: false, message: kanban ? 'dsh-bot 不可用：请先安装并启用 dsh-bot' : '任务看板（扩展版 dsh-task-board）不可用' }
        const plan = (a.useLlm ?? store.config().llmPlanning) ? await planner.plan({ title: a.title, description: a.description, type: a.type || 'development', store }) : null
        const pipeline = await workflow.createPipeline(store, { title: a.title, description: a.description, type: a.type || 'development', priority: a.priority || 'high', plan: plan || planner.static({ title: a.title, description: a.description, type: a.type || 'development' }) })
        void runtime.tick()
        return { ok: true, message: '已创建流水线 ' + pipeline.id + '（' + pipeline.childIds.length + ' 个子任务）', issues: pipeline.children }
      }),

    toolDef('ai_worker_create_task', '创建单个任务并交给指定 Bot（或按类型自动选择 Bot）执行。type 决定角色：design→架构师，development→开发，review→审核，test→测试。',
      { title: str('标题'), description: str('说明'), type: str('任务类型'), assigneeBotId: str('可选：Bot id 或名称'), parentId: str('可选：父任务 id'), dependsOn: strList('可选：依赖的任务 id'), acceptanceCriteria: strList('可选：验收标准'), workspacePath: str('可选：工作区路径') },
      ['title', 'description'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        if (!requireReady() || !store) return { ok: false, message: 'dsh-bot 或任务看板不可用' }
        const type = TASK_TYPES.includes(a.type) ? a.type : 'general'
        const bot = (a.assigneeBotId && registry.get(a.assigneeBotId, store)) || registry.pickFor(type, store)
        const deps = Array.isArray(a.dependsOn) ? a.dependsOn : []
        const out = await kanban.createIssue(store.ws.id, { title: a.title, description: a.description, type, taskType: type, parentId: a.parentId || null, blockedBy: deps, assigneeType: 'bot', assigneeId: bot ? bot.id : null, assignee: bot ? bot.name : null, acceptanceCriteria: a.acceptanceCriteria || criteriaFor(type), labels: ['ai-worker', type], status: deps.length ? 'backlog' : 'todo' })
        if (out.ok) void runtime.tick()
        return out
      }),

    toolDef('ai_worker_create_subtask', '在已有 AI Worker父任务下创建子任务（统一入口 create_subtask）：记录父子关系、目标 Bot、依赖与验收标准，然后由 Task Runtime 调度执行。',
      { parentTaskId: str('父任务 id（必须是 AI Worker流水线的父任务）'), title: str('标题'), description: str('说明'), type: str('development/design/review/test'), assigneeBotId: str('可选：Bot id'), dependsOn: strList('可选：依赖的子任务 id'), acceptanceCriteria: strList('可选：验收标准') },
      ['parentTaskId', 'title', 'description'],
      async (a, exec) => {
        const store = await storeFor(exec)
        if (!requireReady() || !store) return { ok: false, message: 'dsh-bot 或任务看板不可用' }
        return createSubtask(store, a)
      }),

    toolDef('ai_worker_list_tasks', '列出当前工作区的 AI Worker任务（可按父任务/状态过滤），含执行 Bot 与最近一次执行状态。',
      { parentId: str('可选：父任务 id'), status: str('可选：backlog/todo/in_progress/in_review/blocked/done'), workspacePath: str('可选：工作区路径') },
      {},
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        if (!store || !kanban) return { ok: false, message: '无法解析工作区或看板不可用' }
        const list = (await kanban.listIssues(store.ws.id, (i) => (i.labels || []).includes('ai-worker') && (!a.parentId || i.parentId === a.parentId) && (!a.status || i.status === a.status)))
          .map((i) => ({ id: i.id, title: i.title, status: i.status, type: i.taskType, assignee: i.assignee, parentId: i.parentId, blockedBy: i.blockedBy }))
        return { ok: true, count: list.length, issues: list, message: JSON.stringify(list) }
      }),

    toolDef('ai_worker_task_status', '查看一个 AI Worker任务的详情：看板状态、执行记录（每次尝试、Bot、分支、dsh-bot 任务 id）与交付物。',
      { taskId: str('任务 id'), workspacePath: str('可选：工作区路径') }, ['taskId'],
      async (a, exec) => {
        const store = await storeFor(exec, a.workspacePath)
        if (!store) return { ok: false, message: '无法解析工作区' }
        return summarize(store, a.taskId)
      }),

    toolDef('ai_worker_cancel', '取消一个任务正在进行中的 Bot 执行（同时停止 dsh-bot 任务），任务回到阻塞状态。',
      { taskId: str('任务 id'), reason: str('可选：取消原因') }, ['taskId'],
      async (a, exec) => {
        const store = await storeFor(exec)
        if (!store) return { ok: false, message: '无法解析工作区' }
        return runtime.cancelRun(store, a.taskId, a.reason)
      }),
  ]

  async function createSubtask(store, a) {
    const parent = await kanban.getIssue(store.ws.id, a.parentTaskId)
    if (!parent) return { ok: false, message: '父任务不存在' }
    const pipeline = store.pipeline(a.parentTaskId)
    const type = TASK_TYPES.includes(a.type) ? a.type : 'development'
    const bot = (a.assigneeBotId && registry.get(a.assigneeBotId, store)) || registry.pickFor(type, store)
    const deps = Array.isArray(a.dependsOn) ? a.dependsOn.filter((id) => pipeline && pipeline.childIds.includes(id)) : []
    const out = await kanban.createIssue(store.ws.id, { title: a.title, description: a.description, taskType: type, parentId: a.parentTaskId, blockedBy: deps, assigneeType: 'bot', assigneeId: bot ? bot.id : null, assignee: bot ? bot.name : null, acceptanceCriteria: a.acceptanceCriteria || criteriaFor(type), labels: ['ai-worker', type], status: deps.length ? 'backlog' : 'todo' })
    if (out.ok && pipeline) {
      await store.mutate((s) => { const p = s.pipelines[a.parentTaskId]; p.childIds.push(out.issueId); p.children.push({ key: out.issueId, id: out.issueId, type }); s.addEvent({ taskId: a.parentTaskId, eventType: 'subtask.created', actorType: 'BOT', payload: { id: out.issueId, type } }) })
      if (!deps.length) await kanban.setStatus(store.ws.id, a.parentTaskId, 'in_progress', { by: 'system' })
      void runtime.tick()
    }
    return out
  }

  /** Tool handed to bot sessions through ctx.pod.registerTool: bots delegate via the ledger. */
  function botSubtaskTool() {
    return toolDef('create_subtask', '在当前 AI Worker流水线下创建子任务并交给其他 Bot 执行（Task Runtime 会按依赖调度）。只能用于看板内的正式任务，不要用聊天委派代替。',
      { parentTaskId: str('父任务 id（可省略：默认当前任务所属流水线）'), title: str('标题'), description: str('说明'), type: str('development/design/review/test'), assigneeBotId: str('可选：Bot id 或名称'), dependsOn: strList('可选：依赖的子任务 id'), acceptanceCriteria: strList('验收标准') },
      ['title', 'description'],
      async (a, exec) => {
        const session = exec && exec.session
        const run = session ? [...stores.all()].flatMap((s) => s.state ? s.state.runs : []).find((r) => r.podTaskId && r.podTaskId === session.taskId) : null
        const parentTaskId = a.parentTaskId || (run && store_pipelineParent(run))
        if (!parentTaskId) return { ok: false, message: '当前会话不属于任何 AI Worker流水线，请提供 parentTaskId' }
        const store = run ? await stores.storeOf(kanban.workspaceOf(run.workspaceId)) : stores.all()[0]
        if (!store) return { ok: false, message: '无法定位工作区' }
        return createSubtask(store, { ...a, parentTaskId })
      })
  }
  function store_pipelineParent(run) {
    for (const s of stores.all()) { if (!s.state) continue; const p = s.pipelineOf(run.taskId); if (p) return p.id }
    return null
  }

  return { mainTools, botExtra: { applies: (session) => !!session && (session.kind === 'task' || session.kind === 'coord' || session.kind === 'front'), create: () => botSubtaskTool() } }
}
