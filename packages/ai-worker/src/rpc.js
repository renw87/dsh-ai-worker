/** HTTP RPC surface for the browser half: POST { method, args } → JSON. */
import { TASK_TYPES, DEFAULT_CONFIG, DEFAULT_ROLES } from './store.js'
import { criteriaFor } from './tools.js'
import { PRINCIPLES } from './principles.js'
import { appendTeamRule, listTeamRules } from './adapter.js'

export function createRpc({ stores, kanban, pod, registry, runtime, workspaceRegistry, agents }) {
  function sessionCwd() {
    try {
      const init = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
      const s = init && init.session
      return (s && ((s.header && s.header.cwd) || (s.meta && s.meta.cwd))) || null
    } catch (e) { return null }
  }

  async function storeOf(workspaceId) {
    if (!workspaceRegistry || !stores) return null
    let ws = workspaceId ? workspaceRegistry.get(workspaceId) : null
    if (!ws) {
      const cwd = sessionCwd()
      if (cwd) { try { ws = await workspaceRegistry.resolveByPath(cwd) } catch (e) { ws = null } }
      if (!ws) ws = workspaceRegistry.list()[0]
    }
    return ws ? stores.storeOf(ws) : null
  }

  async function snapshot(store) {
    const wsId = store.ws.id
    const issues = kanban ? await kanban.listIssues(wsId, (i) => (i.labels || []).includes('AI 任务') || i.assigneeType === 'bot') : []
    return {
      workspace: { id: wsId, title: store.ws.title, path: store.ws.path },
      issues,
      runs: store.state.runs.filter((r) => r.taskId && issues.some((i) => i.id === r.taskId)).slice(-300).reverse(),
      events: store.state.events.slice(-300).reverse(),
      artifacts: store.state.artifacts.slice(-300).reverse(),
      config: store.state.config,
      botRoles: store.state.botRoles,
      bots: registry.list(store),
    }
  }

  const handlers = {
    // 主 bot 原生编排：投喂需求给 Super-Worker，由它建队执行
    'team.submitRequirement': async (args) => {
      if (!registry.available()) return { ok: false, message: 'dsh-bot 不可用' }
      const title = String((args && args.title) || '').trim()
      if (!title) return { ok: false, message: '标题不能为空' }
      const store = await storeOf(args && args.workspaceId)
      if (!store || !kanban) return { ok: false, message: '看板不可用' }
      // 需求进入看板：规划 → 门禁 → 确认计划 → 建群拆子任务
      const out = await kanban.createIssue(store.ws.id, { title, description: String((args && args.description) || ''), taskType: 'requirement', assigneeType: 'bot', labels: ['AI 任务'], status: 'todo', priority: 'high' })
      if (out.ok) void runtime.tick()
      return out.ok ? { ...out, message: '已创建需求，Super-Worker 正在规划；计划生成后在任务详情中确认即可建群拆分' } : out
    },
    'team.getWorkspaces': async () => {
      const workspaces = workspaceRegistry ? workspaceRegistry.list().map((w) => ({ id: w.id, title: w.title, path: w.path })) : []
      let defaultWorkspaceId = null
      const cwd = sessionCwd()
      if (cwd && workspaceRegistry) { try { const ws = await workspaceRegistry.resolveByPath(cwd); if (ws) defaultWorkspaceId = ws.id } catch (e) {} }
      if (!defaultWorkspaceId && workspaces.length) defaultWorkspaceId = workspaces[0].id
      return { ok: true, workspaces, defaultWorkspaceId }
    },

    'team.getPrinciples': async () => ({ ok: true, principles: PRINCIPLES.map((p) => ({ key: p.key, zh: p.zh, en: p.en, fix: p.fix })) }),
    'team.getStatus': async () => ({
      ok: true,
      kanban: !!kanban, pod: registry.available(), runtimeReady: runtime.ready(), lastTickAt: runtime.lastTickAt,
      bots: registry.available() ? registry.list(null).length : 0,
    }),

    'team.getState': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store) return { ok: false, message: '没有可用的工作区' }
      return { ok: true, state: await snapshot(store) }
    },

    'team.createTask': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store) return { ok: false, message: '没有可用的工作区' }
      if (!kanban) return { ok: false, message: '任务看板扩展（dsh-task-board）未加载' }
      const title = String((args && args.title) || '').trim()
      if (!title) return { ok: false, message: '标题不能为空' }
      const description = String((args && args.description) || '')
      const type = TASK_TYPES.includes(args.type) ? args.type : 'development'
      const store2 = store
      // hand the requirement to the lead bot: it forms a team and coordinates the subtasks
      if (args.mode === 'pipeline') {
        // 统一路径：需求进看板（规划 → 门禁 → 确认 → 建群拆子任务），而不是只在主 bot 对话里说一句
        const out = await kanban.createIssue(store2.ws.id, { title, description, taskType: 'requirement', assigneeType: 'bot', labels: ['AI 任务'], status: 'todo', priority: args.priority || 'high' })
        if (out.ok) void runtime.tick()
        return out
      }
      const bot = (args.assigneeBotId && registry.get(args.assigneeBotId, store2)) || registry.pickFor(type, store2)
      if (!bot && registry.available()) return { ok: false, message: '没有匹配的 Bot，请先指定 Bot 或调整角色映射' }
      const out = await kanban.createIssue(store2.ws.id, {
        title, description, type, taskType: type, priority: args.priority || 'high',
        assigneeType: bot ? 'bot' : 'agent', assigneeId: bot ? bot.id : null, assignee: bot ? bot.name : (args.assignee || null),
        acceptanceCriteria: Array.isArray(args.acceptanceCriteria) ? args.acceptanceCriteria : undefined,
        blockedBy: Array.isArray(args.blockedBy) ? args.blockedBy.slice() : [],
        labels: ['AI 任务'], status: 'todo',
      })
      if (out.ok) { void runtime.tick(); return { ...out, issueId: out.issueId, bot: bot ? { id: bot.id, name: bot.name } : null } }
      return out
    },

    'team.assignBot': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store || !kanban) return { ok: false, message: '看板不可用' }
      const bot = registry.get(args.botId, store) || registry.resolve(args.botId, store)
      if (!bot) return { ok: false, message: 'Bot 不存在' }
      const out = await kanban.updateIssue(store.ws.id, args.issueId, { assigneeType: 'bot', assigneeId: bot.id, assignee: bot.name })
      if (out.ok) void runtime.tick()
      return out
    },

    'team.confirmPlan': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store) return { ok: false, message: '工作区不存在' }
      return runtime.confirmPlan(store, args.issueId)
    },
    'team.replan': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store) return { ok: false, message: '工作区不存在' }
      return runtime.replan(store, args.issueId)
    },
    'team.pauseRun': async (args) => { const store = await storeOf(args && args.workspaceId); if (!store) return { ok: false, message: '工作区不存在' }; return runtime.pauseRun(store, args.issueId, false) },
    'team.resumeRun': async (args) => { const store = await storeOf(args && args.workspaceId); if (!store) return { ok: false, message: '工作区不存在' }; return runtime.pauseRun(store, args.issueId, true) },
    'team.cancelRun': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store) return { ok: false, message: '看板不可用' }
      return runtime.cancelRun(store, args.issueId, args.reason || '用户取消')
    },

    'team.retryIssue': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store || !kanban) return { ok: false, message: '看板不可用' }
      const issue = await kanban.getIssue(store.ws.id, args.issueId)
      if (!issue) return { ok: false, message: '任务不存在' }
      await store.mutate((s) => { for (const r of s.runsOf(issue.id)) if (r.status === 'FAILED' || r.status === 'CANCELLED') r.status = 'CANCELLED' })
      const out = await kanban.setStatus(store.ws.id, issue.id, 'todo', { by: 'user', resetRun: true, comment: '手动重试，重新加入执行队列' })
      if (out.ok) void runtime.tick()
      return out
    },

    'team.createMergeRequest': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store || !kanban) return { ok: false, message: '看板不可用' }
      const issue = await kanban.getIssue(store.ws.id, args.issueId)
      if (!issue) return { ok: false, message: '任务不存在' }
      return runtime.createMergeRequest(store, issue)
    },
    'team.acceptManually': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store || !kanban) return { ok: false, message: '看板不可用' }
      const issue = await kanban.getIssue(store.ws.id, args.issueId)
      if (!issue) return { ok: false, message: '任务不存在' }
      return runtime.acceptManually(store, issue, args.note || '')
    },
    'team.steer': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store) return { ok: false, message: '工作区不可用' }
      if (args.saveRule && args.text) appendTeamRule(pod, args.text)
      return runtime.steer(store, args.issueId, { principle: args.principle || null, text: args.text || '' })
    },
    'team.rework': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store || !kanban) return { ok: false, message: '看板不可用' }
      const issue = await kanban.getIssue(store.ws.id, args.issueId)
      if (!issue) return { ok: false, message: '任务不存在' }
      if (args.saveRule && args.reason) appendTeamRule(pod, args.reason)
      return runtime.rework(store, issue, { reason: args.reason, principle: args.principle || null })
    },
    'team.listRules': async () => ({ ok: true, rules: listTeamRules(pod) }),
    'team.addRule': async (args) => {
      if (!args || !args.text || !String(args.text).trim()) return { ok: false, message: '规则内容为空' }
      return appendTeamRule(pod, args.text) ? { ok: true, message: '已加入团队规则', rules: listTeamRules(pod) } : { ok: false, message: '写入规则文件失败' }
    },
    'team.setConfig': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store) return { ok: false, message: '没有可用的工作区' }
      const patch = (args && args.patch) || {}
      await store.mutate((s) => {
        for (const k of Object.keys(DEFAULT_CONFIG)) {
          if (!(k in patch)) continue
          if (k === 'botMaxConcurrency') s.config.botMaxConcurrency = { ...s.config.botMaxConcurrency, ...(patch[k] || {}) }
          else s.config[k] = patch[k]
        }
        s.addEvent({ eventType: 'config.updated', actorType: 'USER', payload: patch })
      })
      return { ok: true, config: store.config() }
    },

    'team.setBotRole': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store) return { ok: false, message: '没有可用的工作区' }
      const role = args.role
      if (!DEFAULT_ROLES[role]) return { ok: false, message: '未知角色' }
      await store.mutate((s) => {
        s.botRoles[role] = { ...(s.botRoles[role] || {}), ...(args.botId !== undefined ? { botId: args.botId } : {}), ...(Array.isArray(args.keywords) ? { keywords: args.keywords } : {}) }
        s.addEvent({ eventType: 'roles.updated', actorType: 'USER', payload: { role } })
      })
      return { ok: true, botRoles: store.state.botRoles, mapping: Object.fromEntries(Object.keys(DEFAULT_ROLES).map((r) => [r, (registry.pickFor(r === 'lead' ? 'general' : r, store) || {}).name || null])) }
    },

    'team.getTaskDetail': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store || !kanban) return { ok: false, message: '看板不可用' }
      const issue = await kanban.getIssue(store.ws.id, args.issueId)
      if (!issue) return { ok: false, message: '任务不存在' }
      const plans = store.state.plans || {}
      let projectRoomId = plans[issue.id]?.roomId || null
      if (!projectRoomId && issue.parentId) projectRoomId = plans[issue.parentId]?.roomId || null
      const plan = plans[issue.id] || null
      const children = issue.taskType === 'requirement' ? await kanban.listIssues(store.ws.id, (c) => c.parentId === issue.id && !c.archivedAt) : []
      return { ok: true, issue, runs: store.runsOf(issue.id).reverse(), artifacts: store.artifactsOf(issue.id), events: store.state.events.filter((e) => e.taskId === issue.id).slice(-200).reverse(), projectRoomId, plan, children }
    },

    'team.openBotTask': async (args) => {
      const store = await storeOf(args && args.workspaceId)
      if (!store) return { ok: false, message: '没有可用的工作区' }
      const run = store.state.runs.find((r) => r.id === args.runId)
      if (!run || !run.podTaskId || !pod) return { ok: false, message: '没有对应的 dsh-bot 任务' }
      const t = pod.tasks.get(run.podTaskId)
      const sessions = pod.registry ? pod.registry.forTask(run.podTaskId) : []
      return { ok: true, podTask: t ? { id: t.id, status: t.status, sessionId: sessions[0]?.id || null } : null }
    },
  }

  async function handle(req, res) {
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    if (req.method !== 'POST') { res.writeHead(405); res.end(JSON.stringify({ ok: false, message: 'method not allowed' })); return }
    let payload = null
    try {
      const chunks = []; let total = 0
      for await (const chunk of req) { total += chunk.length; if (total > 4 * 1024 * 1024) throw new Error('body too large'); chunks.push(chunk) }
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch (e) { res.writeHead(400); res.end(JSON.stringify({ ok: false, message: 'bad request' })); return }
    const handler = handlers[payload && payload.method]
    if (!handler) { res.writeHead(404); res.end(JSON.stringify({ ok: false, message: 'unknown method: ' + (payload && payload.method) })); return }
    try { const out = await handler(payload.args); res.writeHead(200); res.end(JSON.stringify(out)) } catch (e) { res.writeHead(500); res.end(JSON.stringify({ ok: false, message: 'handler error: ' + String(e && e.message || e) })) }
  }

  return { handlers, handle }
}
