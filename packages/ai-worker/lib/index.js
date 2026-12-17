/**
 * dsh-ai-worker — AI 员工平台编排插件（宿主半边）
 *
 * Task 是工作管理单元（dsh-task-board 看板，唯一账本）· Bot 是职责承担者（dsh-bot）
 * · Agent Run 是实际执行单元（本插件的 Task Runtime）。本插件只做两者之间缺失的
 * 协作与管理层：Bot Registry、Task Planner、Workflow Engine、Bot Execution Adapter、
 * Scheduler / Run Manager / Recovery Manager，以及给 agent 和 bot 用的统一任务工具。
 *
 * 可选依赖：kanban（扩展版 dsh-task-board 提供的 ctx.kanban）、pod（dsh-bot 的 ctx.pod）。
 * 两者缺一时插件仍可加载：看板可用而 dsh-bot 不可用时提示用户安装；反之亦然。
 * 说明：本版 cordis 的 inject 对象是"服务名 → 配置"映射，没有 required/optional 形式，
 * 所以这里只声明 web profile 必备的服务，其余（pod、kanban、shell、subagents、agents）
 * 一律在调用时用 ctx.get() 读取，服务后到（HMR 安装）也能接上。
 */
import { createStoreManager } from './store.js'
import { BotRegistry } from './registry.js'
import { BotExecutionAdapter } from './adapter.js'
import { TaskRuntime } from './runtime.js'
import { createTools } from './tools.js'
import { createRpc } from './rpc.js'
import { registerDevTeamTemplate, ensureDevTeam } from './team-template.js'

export const name = 'dsh-ai-worker'
export const inject = ['webServer', 'fs', 'timer', 'tools', 'workspaceRegistry']

const TICK_MS = 10 * 1000

/** Forward property access to a service that may appear later (HMR install). Functions are bound to the real object. */
function late(ctx, serviceName) {
  return new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then') return undefined
      const real = ctx.get(serviceName)
      if (!real) return undefined
      const value = real[prop]
      return typeof value === 'function' ? (...args) => value.apply(real, args) : value
    },
    has: () => true,
  })
}
const live = (ctx, serviceName) => !!ctx.get(serviceName)

export function apply(ctx, rawConfig) {
  const fs = ctx.fs
  const timer = ctx.timer
  // services that may be absent (or arrive later): read them at call time, never at apply time
  const service = (name) => (name === 'kanban' || name === 'pod' ? late(ctx, name) : ctx.get(name))
  const logger = ctx.logger || console
  const log = (...a) => logger.info?.('[dsh-ai-worker]', ...a)
  const warn = (...a) => logger.warn?.('[dsh-ai-worker]', ...a)
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}

  const pod = service('pod')
  const kanban = service('kanban')
  // the shell service itself (may be absent): resolve()/execute() on DSH ≥ 0.2.2, run() on older hosts
  const shell = { get available() { return !!ctx.get('shell') }, resolve: (o) => ctx.get('shell').resolve(o), run: (...a) => ctx.get('shell').run(...a), execute: (...a) => ctx.get('shell').execute(...a) }
  const stores = createStoreManager({ fs, shell, warn })
  const registry = new BotRegistry({ pod, stores })
  const adapter = new BotExecutionAdapter({ shell, fs, pod, kanban, log, warn })
  // development gate: run a shell command inside the task worktree (objective evidence)
  const verify = async (cwd, command, timeoutSec) => {
    const sh = ctx.get('shell'); if (!sh) throw new Error('shell 不可用')
    const request = { command, cwd, timeoutMs: Math.max(30, timeoutSec) * 1000, stdoutMaxBytes: 20000, stderrMaxBytes: 20000 }
    const r = typeof sh.run === 'function' ? await sh.run(request) : await sh.execute(sh.resolve(request))
    return { exitCode: r.exitCode, output: String(r.stdout?.text || '') + String(r.stderr?.text || '') }
  }
  const runtime = new TaskRuntime({ stores, kanban, pod, registry, adapter, verify, log, warn, workspaceRegistry: ctx.workspaceRegistry })

  // ---- RPC for the browser half ----
  const rpc = createRpc({ stores, kanban, pod, registry, runtime, workspaceRegistry: ctx.workspaceRegistry, agents: { get list() { return ctx.get('agents')?.list?.() || [] }, get currentInitiator() { return ctx.get('agents')?.currentInitiator?.() } } })
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/dsh-ai-worker', handler: rpc.handle }), 'ai-worker: rpc')

  // ---- tools for the main agent ----
  const tools = createTools({ runtime, registry, stores, kanban, pod, workspaceRegistry: ctx.workspaceRegistry, agents: { get list() { return ctx.get('agents')?.list?.() || [] }, get currentInitiator() { return ctx.get('agents')?.currentInitiator?.() } } })
  for (const tool of tools) { try { ctx.effect(() => ctx.tools.register(tool), 'ai-worker: tool ' + tool.name) } catch (e) { warn('register tool failed', tool.name, e) } }

  // ---- bind to kanban executor hook + dsh-bot extra tool (idempotent, retried until both exist) ----
  let boundKanban = false
  let unbindTemplate = null
  let unbindToolFailures = null
  let devTeamEnsured = false
  function bindServices() {
    if (!boundKanban && live(ctx, 'kanban')) {
      try {
        // callable executor + onComment: human comments on an executing task reach its bot session
        const executor = (req) => runtime.consider(req.workspaceId, req.issueId)
        executor.onComment = (workspaceId, issueId, text) => runtime.onIssueComment(workspaceId, issueId, text)
        kanban.setExternalExecutor(executor)
        boundKanban = true
        log('已接入任务看板执行器钩子')
      } catch (e) { warn('bind kanban failed', e) }
    }
    if (!unbindTemplate && live(ctx, 'pod')) { unbindTemplate = registerDevTeamTemplate(pod, warn) }
    // 终端/工具失败只做观察记录
    if (!unbindToolFailures && typeof pod.onToolResult === 'function') { unbindToolFailures = pod.onToolResult((info) => void runtime.onToolResult(info)) }
    // make the built-in bots + team group visible in the sidebar (created once)
    if (!devTeamEnsured && live(ctx, 'pod') && pod.teams && typeof pod.teams.fromTemplate === 'function') {
      const out = ensureDevTeam(pod)
      devTeamEnsured = out.ok
      if (out.ok) log(out.created ? '已创建内置「AI 研发团队」（5 个岗位 Bot + 团队群）' : '内置「AI 研发团队」已存在')
      else warn('创建内置研发团队失败: ' + out.message)
    }
  }
  bindServices()
  ctx.effect(() => () => { try { unbindTemplate?.(); unbindToolFailures?.() } catch (e) {} }, 'ai-worker: team template')

  // ---- scheduler ----
  const intervalMs = Math.max(3, Number(config.schedulerIntervalSec) || 10) * 1000
  ctx.effect(() => timer.interval(() => { bindServices(); void runtime.tick() }, intervalMs), 'ai-worker: scheduler')
  // Recovery Manager: right after start, reconcile runs left active by the previous process.
  ctx.effect(() => {
    const t = setTimeout(() => { bindServices(); void runtime.tick() }, 1500)
    t.unref?.()
    return () => clearTimeout(t)
  }, 'ai-worker: startup recovery')

  // make the runtime reachable to other plugins / tests
  try { ctx.effect(() => ctx.provide('aiWorker', { runtime, registry, stores, rpc: rpc.handlers }), 'ai-worker: service') } catch (e) { /* non-fatal */ }

  log('已启动：' + (live(ctx, 'kanban') ? '看板已连接' : '等待扩展版 dsh-task-board') + '，' + (live(ctx, 'pod') ? 'dsh-bot 已连接' : '等待 dsh-bot'))
}

export { TaskRuntime, BotExecutionAdapter, BotRegistry, createStoreManager }
