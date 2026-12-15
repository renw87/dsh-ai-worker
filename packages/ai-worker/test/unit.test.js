import { test } from 'node:test'
import assert from 'node:assert/strict'
import { staticPlan, normalizePlan, criteriaFor } from '../src/planner.js'
import { parseVerdict, runStatusFromPod, firstLine } from '../src/pod-status.js'
import { BotRegistry, scoreBotForRole } from '../src/registry.js'
import { readyIssue, unblockDependents } from '../src/workflow.js'
import { BotExecutionAdapter, worktreePathFor, branchFor } from '../src/adapter.js'
import { WorkspaceStore, DEFAULT_ROLES, RUN_STATUS } from '../src/store.js'

test('staticPlan: development produces design → dev → review + test with acyclic deps', () => {
  const plan = staticPlan({ title: '权限模块', description: 'x' })
  assert.equal(plan.subtasks.length, 4)
  const byKey = Object.fromEntries(plan.subtasks.map((s) => [s.key, s]))
  assert.deepEqual(byKey.dev.dependsOn, ['design'])
  assert.deepEqual(byKey.review.dependsOn, ['dev'])
  assert.deepEqual(byKey.test.dependsOn, ['dev'])
  assert.ok(byKey.design.acceptanceCriteria.length >= 2)
})

test('normalizePlan: drops unknown/self/backward deps, fills criteria, dedupes keys', () => {
  const out = normalizePlan({ subtasks: [
    { key: 'a', type: 'design', title: 'A', dependsOn: ['zz', 'a'] },
    { key: 'a', type: 'weird', title: 'B', dependsOn: ['a', 'c'] },
    { key: 'c', type: 'test', title: 'C', dependsOn: ['a'] },
  ] }, { title: 'T', description: '' })
  assert.equal(out.subtasks.length, 3)
  assert.equal(out.subtasks[1].key, 'a-2')
  assert.equal(out.subtasks[1].type, 'general')
  assert.deepEqual(out.subtasks[0].dependsOn, [])
  assert.deepEqual(out.subtasks[1].dependsOn, ['a']) // 'c' is later → dropped
  assert.deepEqual(out.subtasks[2].dependsOn, ['a'])
  assert.deepEqual(out.subtasks[0].acceptanceCriteria, criteriaFor('design'))
})

test('parseVerdict reads explicit and implicit verdicts', () => {
  assert.equal(parseVerdict('STATUS: done\nVERDICT: fail\n问题很多'), 'fail')
  assert.equal(parseVerdict('VERDICT: pass'), 'pass')
  assert.equal(parseVerdict('审核结论：不通过'), 'fail')
  assert.equal(parseVerdict('代码整体通过，无阻塞问题'), 'pass')
  assert.equal(parseVerdict(''), 'pass')
})

test('runStatusFromPod maps every pod status', () => {
  assert.equal(runStatusFromPod('running'), RUN_STATUS.RUNNING)
  assert.equal(runStatusFromPod('waiting'), RUN_STATUS.WAITING_INPUT)
  assert.equal(runStatusFromPod('review'), RUN_STATUS.WAITING_APPROVAL)
  assert.equal(runStatusFromPod('done'), RUN_STATUS.SUCCEEDED)
  assert.equal(runStatusFromPod('failed'), RUN_STATUS.FAILED)
  assert.equal(runStatusFromPod('cancelled'), RUN_STATUS.CANCELLED)
  assert.equal(firstLine('abc', 2), 'ab…')
})

test('BotRegistry picks bots by pinned id, then keywords, skipping chat-only bots', () => {
  const bots = [
    { id: 'b1', name: '小王', title: '研究员', role: 'member', capabilities: ['调研'], toolProfile: 'talk', archivedAt: null },
    { id: 'b2', name: '架构师小李', title: '架构师', role: 'member', capabilities: ['架构设计'], toolProfile: 'exec', archivedAt: null },
    { id: 'b3', name: '开发小张', title: '开发工程师', role: 'member', capabilities: ['编码', '开发'], toolProfile: 'exec', archivedAt: null },
    { id: 'lead', name: '主管', title: '', role: 'lead', capabilities: [], toolProfile: 'exec', archivedAt: null },
  ]
  const pod = { bots: { active: () => bots, get: (id) => bots.find((b) => b.id === id), resolve: (x) => bots.find((b) => b.id === x || b.name === x), lead: () => bots[3] } }
  const store = { state: { botRoles: JSON.parse(JSON.stringify(DEFAULT_ROLES)) }, maxConcurrencyFor: () => 2 }
  const reg = new BotRegistry({ pod, stores: {} })
  assert.equal(reg.pickFor('design', store).id, 'b2')
  assert.equal(reg.pickFor('development', store).id, 'b3')
  assert.equal(reg.pickFor('review', store).id, 'b2') // no reviewer bot: falls back to the first working (non chat-only) bot
  store.state.botRoles.reviewer.botId = 'b1'
  assert.equal(reg.pickFor('review', store).id, 'b1', 'pinned id wins even for a talk bot (explicit user choice)')
  assert.ok(scoreBotForRole(bots[1], 'architect', store.state.botRoles) > scoreBotForRole(bots[2], 'architect', store.state.botRoles))
})

test('readyIssue / unblockDependents implement FINISH_TO_START', () => {
  const byId = { a: { status: 'done' }, b: { status: 'todo' } }
  assert.equal(readyIssue({ status: 'todo', blockedBy: ['a'] }, byId), true)
  assert.equal(readyIssue({ status: 'todo', blockedBy: ['b'] }, byId), false)
  assert.equal(readyIssue({ status: 'todo', blockedBy: ['a'], run: { status: 'running' } }, byId), false)
  const issues = [{ id: 'x', status: 'backlog', blockedBy: ['a', 'b'] }, { id: 'y', status: 'backlog', blockedBy: ['a'] }]
  assert.deepEqual(unblockDependents(issues, 'a'), ['y'])
  assert.deepEqual(issues[0].blockedBy, ['b'])
})

test('adapter brief pins the worktree, acceptance criteria and the STATUS/VERDICT contract', () => {
  const adapter = new BotExecutionAdapter({ shell: null, fs: null, pod: null, kanban: null })
  const ws = { id: 'w', title: 'proj', path: '/repo/proj' }
  const issue = { id: 'k-1', title: '开发接口', taskType: 'review', description: 'd', acceptanceCriteria: ['安全'], parentId: 'p' }
  assert.equal(worktreePathFor(ws, issue), '/repo/ai-worker/worktrees/k-1') // inside Pod workspace (sandbox-free)
  assert.equal(worktreePathFor(ws, issue, '/home/u/Pod'), '/home/u/Pod/ai-worker/worktrees/k-1')
  assert.equal(branchFor(issue), 'at/k-1')
  const brief = adapter.buildBrief({ ws, issue, bot: { name: '审核员' }, worktree: { path: '/repo/proj-at-k-1', branch: 'at/k-9', detached: true }, upstream: ['方案 → .dsh/ai-worker-reports/k-0.md'] })
  assert.match(brief, /代码审核员（审核员）/)
  assert.match(brief, /\/repo\/proj-at-k-1/)
  assert.match(brief, /只读审核副本/)
  assert.match(brief, /VERDICT: pass 或 VERDICT: fail/)
  assert.match(brief, /STATUS: done 或 STATUS: failed/)
  assert.match(brief, /- 安全/)
  assert.match(brief, /方案 → .dsh\/ai-worker-reports\/k-0.md/)
  const devBrief = adapter.buildBrief({ ws, issue: { ...issue, taskType: 'development' }, bot: { name: 'dev' }, worktree: { path: '/w', branch: 'at/k-1', detached: false } })
  assert.match(devBrief, /任务分支为 at\/k-1/)
})

test('WorkspaceStore tracks runs/attempts/events/artifacts and concurrency', async () => {
  const files = {}
  const store = new WorkspaceStore({ id: 'w', path: '/ws' }, { readText: async (p) => { if (!(p in files)) throw new Error('missing'); return files[p] }, writeText: async (p, t) => { files[p] = t } })
  await store.load()
  await store.mutate((s) => { s.createRun({ taskId: 'k-1', botId: 'b' }); s.createRun({ taskId: 'k-1', botId: 'b' }); s.addArtifact({ taskId: 'k-1', type: 'CODE_DIFF', name: 'n', uri: 'u' }) })
  assert.equal(store.runsOf('k-1').map((r) => r.attempt).join(','), '1,2')
  assert.equal(store.activeRunsByBot('b').length, 2)
  assert.equal(store.maxConcurrencyFor('b'), 2)
  assert.equal(store.artifactsOf('k-1').length, 1)
  await store.mutate((s) => { s.config.botMaxConcurrency.b = 0 })
  assert.equal(store.maxConcurrencyFor('b'), 0)
  const reloaded = new WorkspaceStore({ id: 'w', path: '/ws' }, { readText: async (p) => files[p], writeText: async () => {} })
  await reloaded.load()
  assert.equal(reloaded.state.runs.length, 2)
})
