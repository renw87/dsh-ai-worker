import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseVerdict, runStatusFromPod, firstLine } from '../src/pod-status.js'
import { BotRegistry, scoreBotForRole } from '../src/registry.js'
import { BotExecutionAdapter, worktreePathFor, branchFor } from '../src/adapter.js'
import { WorkspaceStore, DEFAULT_ROLES, RUN_STATUS } from '../src/store.js'

test('parseVerdict reads explicit and implicit verdicts; no verdict is never a pass', () => {
  assert.equal(parseVerdict('STATUS: done\nVERDICT: fail\n问题很多'), 'fail')
  assert.equal(parseVerdict('VERDICT: pass'), 'pass')
  assert.equal(parseVerdict('审核结论：不通过'), 'fail')
  assert.equal(parseVerdict('代码整体通过，无阻塞问题'), 'pass')
  assert.equal(parseVerdict(''), null)
  assert.equal(parseVerdict('STATUS: done\n我看完了，没什么特别要说的。'), null)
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

test('adapter brief pins the worktree, acceptance criteria and the STATUS/VERDICT contract', () => {
  const adapter = new BotExecutionAdapter({ shell: null, fs: null, pod: null, kanban: null })
  const ws = { id: 'w', title: 'proj', path: '/repo/proj' }
  const issue = { id: 'k-1', title: '开发接口', taskType: 'review', description: 'd', acceptanceCriteria: ['安全'], parentId: 'p' }
  assert.equal(worktreePathFor(ws, issue), '/repo/ai-worker/worktrees/k-1') // inside Pod workspace (sandbox-free)
  assert.equal(worktreePathFor(ws, issue, '/home/u/Pod'), '/home/u/Pod/ai-worker/worktrees/k-1')
  assert.equal(branchFor(issue), 'at/k-1')
  const brief = adapter.buildBrief({ ws, issue, bot: { name: '审核员' }, worktree: { path: '/repo/proj-at-k-1', branch: 'at/k-9', detached: true }, upstream: ['方案 → .dsh/ai-worker-reports/k-0.md'] })
  assert.match(brief, /技术负责人（审核员）/)
  assert.match(brief, /\/repo\/proj-at-k-1/)
  assert.match(brief, /只读审核副本/)
  assert.match(brief, /VERDICT: pass 或 VERDICT: fail/)
  assert.match(brief, /STATUS: done、STATUS: failed 或 STATUS: stuck/)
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

import { PRINCIPLES, principleByKey, principlesFor, disciplineText } from '../src/principles.js'
import { isStuck, stuckReason } from '../src/pod-status.js'
test('principles: 24 unique keys, lookup by key/zh/en, every task type has a discipline block', () => {
  assert.equal(PRINCIPLES.length, 24)
  assert.equal(new Set(PRINCIPLES.map((p) => p.key)).size, 24)
  assert.equal(principleByKey('prove-it-works').zh, '拿真证据证明能跑')
  assert.equal(principleByKey('懒惰协议').key, 'laziness')
  assert.equal(principleByKey('Fix Root Causes').key, 'fix-root-causes')
  for (const t of ['design', 'development', 'review', 'test', 'general']) {
    assert.ok(principlesFor(t).length >= 3, t)
    const d = disciplineText(t)
    assert.ok(d.some((l) => l.includes('Pass/Fail')) && d.some((l) => l.includes('STATUS: stuck')))
  }
})
test('isStuck reads the escape hatch and extracts the reason', () => {
  assert.equal(isStuck('STATUS: stuck\n缺少数据库凭据'), true)
  assert.equal(isStuck('STATUS: failed\nx'), false)
  assert.equal(stuckReason('STATUS: stuck\n缺少数据库凭据，需要提供'), '缺少数据库凭据，需要提供')
})

import { upstreamBranch } from '../src/adapter.js'
import { validatePlan, acceptanceReport } from '../src/plan.js'

test('a review/test task looks at the reviewed task branch; a dependent dev task starts from its upstream branch', () => {
  const api = { id: 'k-api', taskType: 'development' }, review = { id: 'k-rv', taskType: 'review' }, ui = { id: 'k-ui', taskType: 'development' }
  assert.equal(upstreamBranch({ id: 'k-rv2', blockedBy: ['k-api'] }, [api]), 'at/k-api')
  assert.equal(upstreamBranch({ id: 'k-ui', blockedBy: ['k-api', 'k-rv'] }, [api, review]), 'at/k-api', 'reviews are not code upstream')
  assert.equal(upstreamBranch({ id: 'k-x', blockedBy: ['missing'] }, [api]), null)
  assert.equal(upstreamBranch({ id: 'k-y' }, []), null)
})

test('plan gate rejects cycles, duplicate keys and unverifiable subtasks', () => {
  const t = (key, dependsOn, acceptance = ['可判定']) => ({ key, title: key.toUpperCase(), description: '', type: 'development', stack: null, acceptance, dependsOn })
  assert.deepEqual(validatePlan({ subtasks: [t('a', ['b']), t('b', ['a'])] }), ['子任务存在循环依赖：a ↔ b'])
  assert.ok(validatePlan({ subtasks: [t('a', []), t('a', ['a'])] }).some((p) => p.includes('key 重复')))
  assert.ok(validatePlan({ subtasks: [t('a', [], [])] }).some((p) => p.includes('缺少可判定的验收标准')))
  assert.deepEqual(validatePlan({ subtasks: [t('a', []), t('b', ['a'])] }), [])
})

test('acceptance report ticks criteria only when a gate or an independent review backs them', () => {
  const issue = { id: 'k-1', title: 'T', acceptanceCriteria: ['测试通过'] }
  const run = { botName: 'dev', attempt: 1 }
  const unverified = acceptanceReport({ issue, run, result: { summary: 'STATUS: done' }, review: null, gate: { command: null, exitCode: null, unverified: '未配置验证命令' }, artifacts: [] })
  assert.match(unverified, /- \[ \] 测试通过（仅由 Bot 汇报覆盖/)
  assert.match(unverified, /## 结论\n未验证/)
  const gated = acceptanceReport({ issue, run, result: { summary: 'STATUS: done' }, review: null, gate: { command: 'pnpm test', exitCode: 0 }, artifacts: [] })
  assert.match(gated, /- \[x\] 测试通过（有验证证据）/)
  assert.match(gated, /## 结论\n通过（自动门禁通过）/)
  const reviewed = acceptanceReport({ issue, run, result: { summary: '' }, review: '审核：VERDICT: pass', gate: null, artifacts: [] })
  assert.match(reviewed, /通过（独立审核通过）/)
  const failed = acceptanceReport({ issue, run, result: { summary: '' }, review: null, gate: { command: 'pnpm test', exitCode: 1, output: 'FAIL' }, artifacts: [] })
  assert.match(failed, /## 结论\n不通过/)
})

test('a corrupt ledger falls back to the .bak copy instead of silently starting empty', async () => {
  const files = { '/ws/.dsh/ai-worker-state.json': '{"runs":[{"id":"broken"', '/ws/.dsh/ai-worker-state.json.bak': JSON.stringify({ version: 1, seq: 3, runs: [{ id: 'run-ok', taskId: 'k-1', status: 'SUCCEEDED', attempt: 1 }], events: [], artifacts: [], plans: {}, config: {}, botRoles: {} }) }
  const warnings = []
  const io = {
    readText: async (p) => { if (!(p in files)) throw new Error('missing'); return files[p] },
    rename: (a, b) => { files[b] = files[a]; delete files[a] },
    warn: (m) => warnings.push(m),
  }
  const store = new WorkspaceStore({ id: 'w', path: '/ws' }, io)
  await store.load()
  assert.deepEqual(store.runsOf('k-1').map((r) => r.id), ['run-ok'], 'runs restored from .bak')
  assert.ok(Object.keys(files).some((p) => p.includes('.corrupt-')), 'bad file kept for forensics')
  assert.ok(warnings.some((m) => m.includes('unreadable')) && warnings.some((m) => m.includes('restored')))
  // without a .bak the store is empty but the corruption is still reported
  delete files['/ws/.dsh/ai-worker-state.json.bak']
  files['/ws/.dsh/ai-worker-state.json'] = '{bad'
  const store2 = new WorkspaceStore({ id: 'w', path: '/ws' }, io)
  await store2.load()
  assert.equal(store2.state.runs.length, 0)
})
