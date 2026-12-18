import { disciplineText } from './principles.js'
import { planBrief, commentsBlock } from './plan.js'
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
/**
 * Bot Execution Adapter — the contract from the design doc:
 *   execute({ taskId, botId, prompt, workspaceId, worktreePath, context }) → { runId, sessionId }
 *   getStatus(runId) / cancel(runId) / getResult(runId)
 * implemented on top of dsh-bot's public surface: ctx.pod.createTask / tasks.get /
 * tasks.control. dsh-bot owns the session, persona, memory and watchdog; this
 * adapter only translates a kanban issue into a bot task and reads the outcome.
 */
import { dirname as pathDirname } from 'node:path'
import { RUN_STATUS, ROLE_FOR_TYPE } from './store.js'
import { runStatusFromPod, isDelivered, parseVerdict, firstLine, ARTIFACT_TYPE_FOR_TASK } from './pod-status.js'

const ROLE_LABEL = { design: '技术负责人', development: '全栈开发工程师', review: '技术负责人', test: '测试工程师', general: '团队成员' }

function err(e) { return e instanceof Error ? e.message : String(e) }

/** dsh-bot's own workspace root (bots can read/write here without a sandbox approval). */
export function podWorkspaceRoot(pod) {
  try { return (pod && pod.workspaceRoot) || null } catch (e) { return null }
}
/** Code worktrees live INSIDE the Pod workspace so the bot never writes outside its
 * own sandbox. The branch still belongs to the project repo (git worktree can live anywhere). */
export function worktreePathFor(ws, issue, podRoot) {
  return (podRoot || pathDirname(ws.path)) + '/ai-worker/worktrees/' + issue.id
}
export function reportPathFor(issue, podRoot) {
  return (podRoot || '/tmp') + '/ai-worker/reports/' + issue.id + '.md'
}
export function branchFor(issue) { return 'at/' + issue.id }
/** The task branch a code task must see: the latest non-review upstream task's branch (at/<id>), or null = base HEAD.
 *  Reviews and tests look at the code of the task they check; a dependent development task starts from it. */
export function upstreamBranch(issue, deps) {
  const upstream = (issue.blockedBy || []).map((id) => deps.find((d) => d && d.id === id)).filter((d) => d && (d.taskType || 'general') !== 'review')
  return upstream.length ? branchFor(upstream[upstream.length - 1]) : null
}

/** Team rules live INSIDE the Pod workspace so bots (and the lead's retro) can write them safely. */
export function teamRulesPath(pod) { return (podWorkspaceRoot(pod) || '/tmp') + '/ai-worker/AGENTS.md' }
export const DEFAULT_TEAM_RULES = [
  '# AI 研发团队守则（AGENTS.md）',
  '',
  '所有 Bot 在接到任务时都会读到这份守则。写在这里的是“下次应该怎么做”的规则，不是流水账。',
  '每次任务结束（失败、被纠偏、审核打回）后，主 bot 会把教训追加到这里；同一条教训出现第二次，就应固化为测试、检查脚本或门禁。',
  '',
  '## 通用',
  '- 完成判定必须是可判 Pass/Fail 的检查；交付必须附真实运行证据。',
  '- 可逆操作直接推进；只有不可逆操作才询问。',
  '- 只在自己的任务分支/worktree 上改动；不要修改主工作区。',
  '',
  '## 本项目（由团队在实际工作中补充）',
]
/** Append a lesson / decision to the team rules (keeps a single "## 项目决策记录" section). */
export function appendTeamRules(pod, text) {
  const p = teamRulesPath(pod)
  try {
    readTeamRules(pod)
    const cur = readFileSync(p, 'utf8')
    const m = cur.match(/## 项目决策记录\n/)
    const next = m ? cur.replace(/## 项目决策记录\n/, '## 项目决策记录\n' + text.replace(/^## 项目决策记录\n/, '')) : cur.replace(/\n## 本项目/, text.replace(/^## 项目决策记录\n/, '').replace(/\n$/, '') + '\n\n## 项目决策记录\n' + text.replace(/^## 项目决策记录\n/, '') + '\n\n## 本项目')
    writeFileSync(p, next)
    return true
  } catch (e) { return false }
}

/** Read the team rules (creating the default file on first use). */
/** Append a lesson learned from a correction to the team rules file (read by every task brief). */
export function appendTeamRule(pod, text) {
  const line = '- ' + String(text).replace(/\s+/g, ' ').trim().slice(0, 500)
  if (!line || line === '- ') return false
  const p = teamRulesPath(pod)
  try {
    mkdirSync(dirname(p), { recursive: true })
    const cur = existsSync(p) ? readFileSync(p, 'utf8') : DEFAULT_TEAM_RULES.join('\n') + '\n'
    if (cur.includes(line)) return true
    writeFileSync(p, cur.replace(/\s*$/, '') + '\n' + line + '\n')
    return true
  } catch (e) { return false }
}
export function listTeamRules(pod) {
  return readTeamRules(pod).split('\n').map((l) => l.replace(/^\s*-\s*/, '').trim()).filter((l) => l && !l.startsWith('#'))
}
export function readTeamRules(pod) {
  const p = teamRulesPath(pod)
  try {
    if (!existsSync(p)) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, DEFAULT_TEAM_RULES.join('\n') + '\n') }
    return readFileSync(p, 'utf8').slice(0, 12000)
  } catch (e) { return DEFAULT_TEAM_RULES.join('\n') }
}

export class BotExecutionAdapter {
  constructor({ shell, fs, pod, kanban, log, warn }) {
    this.shell = shell
    this.fs = fs
    this.pod = pod
    this.kanban = kanban
    this.log = log || (() => {})
    this.warn = warn || console.warn
    this.mergeQueue = new Map()
  }

  /** Run a command through whichever shell API this DSH exposes (run() on older hosts, execute() on ≥ 0.2.2). */
  async run(request) {
    const shell = typeof this.shell.run === 'function' ? this.shell : (this.shell.available ? this.shell : null)
    if (!shell) return { exitCode: 1, stdout: { text: '' }, stderr: { text: 'shell unavailable' } }
    try {
      if (typeof shell.run === 'function') return await shell.run(shell.resolve(request))
      const execution = await shell.execute(shell.resolve(request))
      const r = await execution.result()
      return { exitCode: r.exitCode === null ? 1 : r.exitCode, stdout: r.stdout || { text: '' }, stderr: r.stderr || { text: '' } }
    } catch (e) { return { exitCode: 1, stdout: { text: '' }, stderr: { text: err(e) } } }
  }

  podRoot() { return podWorkspaceRoot(this.pod) }

  async git(args, cwd, timeoutMs = 30000) {
    return this.run({ command: 'git ' + args, workdir: cwd, cwd, timeoutMs, stdoutMaxBytes: 16384 })
  }

  async isGit(ws) {
    if (!ws || !ws.path || !this.shell) return false
    const r = await this.git('-C ' + JSON.stringify(ws.path) + ' rev-parse --is-inside-work-tree', ws.path, 10000)
    return r.exitCode === 0 && String(r.stdout.text).trim() === 'true'
  }

  async currentBranch(ws) {
    const r = await this.git('-C ' + JSON.stringify(ws.path) + ' branch --show-current', ws.path, 10000)
    return r.exitCode === 0 ? (String(r.stdout.text).trim() || null) : null
  }

  /** Create (or recreate) an isolated worktree for a code task.
   *  startPoint → new task branch begins at the upstream task's branch (so a dependent task sees its code);
   *  fromBranch → detached checkout of the branch a review/test task looks at. */
  async ensureWorktree(ws, issue, { fromBranch = null, createBranch = true, startPoint = null } = {}) {
    const dir = worktreePathFor(ws, issue, this.podRoot())
    await this.git('-C ' + JSON.stringify(ws.path) + ' worktree remove --force ' + JSON.stringify(dir), ws.path, 30000)
    let r
    if (createBranch) {
      const branch = branchFor(issue)
      const exists = await this.git('-C ' + JSON.stringify(ws.path) + ' rev-parse --verify --quiet ' + JSON.stringify(branch), ws.path, 10000)
      r = exists.exitCode === 0
        ? await this.git('-C ' + JSON.stringify(ws.path) + ' worktree add ' + JSON.stringify(dir) + ' ' + JSON.stringify(branch), ws.path, 60000)
        : await this.git('-C ' + JSON.stringify(ws.path) + ' worktree add -b ' + JSON.stringify(branch) + ' ' + JSON.stringify(dir) + (startPoint ? ' ' + JSON.stringify(startPoint) : ''), ws.path, 60000)
      if (r.exitCode !== 0) throw new Error('创建 worktree 失败: ' + firstLine(r.stderr.text, 300))
      return { path: dir, branch, detached: false }
    }
    r = await this.git('-C ' + JSON.stringify(ws.path) + ' worktree add --detach ' + JSON.stringify(dir) + (fromBranch ? ' ' + JSON.stringify(fromBranch) : ''), ws.path, 60000)
    if (r.exitCode !== 0) throw new Error('创建审核 worktree 失败: ' + firstLine(r.stderr.text, 300))
    return { path: dir, branch: fromBranch, detached: true }
  }

  async branchExists(ws, branch) {
    if (!branch) return false
    const r = await this.git('-C ' + JSON.stringify(ws.path) + ' rev-parse --verify --quiet ' + JSON.stringify(branch), ws.path, 10000)
    return r.exitCode === 0
  }

  removeWorktree(ws, issue) {
    return this.git('-C ' + JSON.stringify(ws.path) + ' worktree remove --force ' + JSON.stringify(worktreePathFor(ws, issue, this.podRoot())), ws.path, 30000)
  }

  /** Merge the task branch into the base branch, one merge at a time per workspace. */
  async mergeBranch(ws, branch, base, issueId) {
    const prev = this.mergeQueue.get(ws.id) || Promise.resolve()
    const run = prev.then(async () => {
      const r = await this.git('-C ' + JSON.stringify(ws.path) + ' merge --no-ff -m ' + JSON.stringify('AI Worker合并: ' + issueId + ' 审核通过') + ' ' + JSON.stringify(branch), ws.path, 120000)
      return r.exitCode === 0 ? { ok: true } : { ok: false, error: firstLine(r.stderr.text, 300) }
    })
    this.mergeQueue.set(ws.id, run.catch(() => {}))
    return run
  }

  /** 发起合并请求：把任务分支推到远端并给出 PR 创建链接；不合并 master（合并由人在 PR 里决定）。 */
  async createMergeRequest(ws, branch) {
    if (!ws || !ws.path || !this.shell) return { ok: false, error: 'shell 不可用' }
    const push = await this.git('-C ' + JSON.stringify(ws.path) + ' push -u origin ' + JSON.stringify(branch), ws.path, 120000)
    if (push.exitCode !== 0) return { ok: false, error: firstLine(push.stderr.text, 300) }
    const rem = await this.git('-C ' + JSON.stringify(ws.path) + ' remote get-url origin', ws.path)
    const m = String(rem.stdout.text || '').trim().match(/github\.com[:/]([^/]+)\/([^/.]+)/)
    const url = m ? 'https://github.com/' + m[1] + '/' + m[2] + '/compare/master...' + encodeURIComponent(branch) + '?expand=1' : null
    return { ok: true, branch, url }
  }

  /** Compose the brief handed to the bot (pure; exported for tests). */
  buildBrief({ ws, issue, bot, worktree, upstream = [], rules, rework = null }) {
    const type = issue.taskType || 'general'
    const role = ROLE_LABEL[type] || ROLE_LABEL.general
    const lines = [
      '你是 AI 研发团队中的' + role + '（' + bot.name + '）。请完成下面这项看板任务。',
      '',
      '工作区: ' + (ws.title || '') + ' (' + ws.path + ')',
      '任务: [' + issue.id + '] ' + issue.title,
      issue.parentId ? '父任务: ' + issue.parentId : '',
      '任务类型: ' + type,
      '',
      '任务说明:',
      issue.description || '（无）',
      '',
      '验收标准:',
      ...((issue.acceptanceCriteria || []).length ? issue.acceptanceCriteria : ['完成任务并说明结果']).map((c) => '- ' + c),
    ]
    if (worktree) {
      lines.push('', '工作目录（重要）: ' + worktree.path,
        worktree.detached ? '这是从分支 ' + worktree.branch + ' 检出的只读审核副本，不要提交修改。' : '这是为本次任务创建的独立 git worktree，任务分支为 ' + worktree.branch + '，请只在该分支上提交。',
        '你的会话默认目录不是代码仓库：所有命令请使用 git -C ' + worktree.path + ' 或先 cd ' + worktree.path + '；文件路径请写绝对路径。不要修改主工作区 ' + ws.path + '，尤其不要在主工作区执行 git commit / git push：所有提交只能发生在任务分支 ' + worktree.branch + ' 上（先 cd 到 worktree 再执行 git）。',
      worktree.detached ? '' : '这是新检出的 worktree，没有安装依赖：需要构建或运行测试时先在該目录执行依赖安装（Node 项目通常为 pnpm install --frozen-lockfile 或 npm ci），安装失败时把它写进「未验证项」。')
    } else if (type === 'development' || type === 'test') {
      // no git worktree (not a git workspace, or isolation off): code is still changed, inside the workspace itself
      lines.push('', '工作目录: ' + ws.path + '（本工作区没有可用的 git worktree 隔离：直接在工作区内修改；若它是 git 仓库，只提交到本任务分支，不要提交到主分支；不要修改工作区以外的文件）')
    } else {
      lines.push('', '工作目录: ' + ws.path + '（本任务不涉及代码修改）')
    }
    if (rules && rules.trim()) lines.push('', '团队守则（必须遵守，是团队积累的经验）:', rules.trim())
    if (upstream.length) {
      lines.push('', '上游交付物（请先阅读）:')
      for (const u of upstream) lines.push('- ' + u)
    }
    lines.push('',
      ...commentsBlock(issue),
      ...(rework ? ['打回重做（重要）：上次交付不符合要求，请在原上下文基础上修正，不要从头重做。', '上次的问题：' + rework.reason + (rework.reportUri ? '（上次报告：' + rework.reportUri + '）' : ''), ''] : []),
      ...(rework ? ['打回重做（重要）：上次交付不符合要求，请在原上下文基础上修正，不要从头重做。', '上次的问题：' + rework.reason + (rework.reportUri ? '（上次报告：' + rework.reportUri + '）' : ''), ''] : []),
      ...disciplineText(type),
      '',
      '要求:',
      '1. 独立完成，不要向用户提问；无法继续时说明原因并以 STATUS: failed 或 STATUS: stuck 结束。',
      '2. 完整报告写入 ' + reportPathFor(issue, this.podRoot()) + '（Markdown，该目录在你的工作区内，可直接写入），必须包含三节：「## 验证证据」（实际运行的命令与输出摘要）、「## 决策记录」（关键取舍及理由）、「## 未验证项」；汇报里只写要点和该文件路径。',
      '3. 汇报（summary）第一行必须是 STATUS: done、STATUS: failed 或 STATUS: stuck。')
    if (type === 'review') lines.push('4. 第二行必须是 VERDICT: pass 或 VERDICT: fail；fail 时逐条列出可执行的返工点。只保留能被重新运行复现证实的问题，并写明忽略了哪些意见及原因。')
    lines.push((type === 'review' ? '5' : '4') + '. 禁止合并到主分支/master，禁止 push 到受保护分支。')
    return lines.filter((l) => l !== '').join('\n')
  }

  leadProfile(store) {
    try { const lead = this.pod.bots.lead(); return { id: lead.id, name: lead.name, botRole: 'lead', role: 'lead', capabilities: lead.capabilities || [], toolProfile: 'exec', enabled: true, persona: lead.persona } } catch (e) { return null }
  }
  reportPathFor(issue) { return reportPathFor(issue, this.podRoot()) }

  /** Planning run for a requirement (parent issue): the lead bot produces a plan, not code. */
  async executePlan({ store, issue, bot }) {
    const ws = store.ws
    const reportPath = reportPathFor(issue, this.podRoot())
    const prompt = planBrief({ ws, issue: { ...issue, reportPath }, rules: readTeamRules(this.pod) })
    const out = this.pod.createTask({ bot: bot.id, title: '[' + issue.id + '] 规划: ' + issue.title, brief: prompt, source: { kind: 'user' }, priority: issue.priority || 'none' })
    return Promise.resolve(out).then((r) => ({ podTaskId: r.podTaskId || (r.value && r.value.id) || (r.task && r.task.id), prompt }))
  }

  async execute({ store, issue, bot, rework = null }) {
    const ws = store.ws
    const cfg = store.config()
    const type = issue.taskType || 'general'
    // upstream tasks first: their artifacts are handed over as text, their branch is where the code lives
    const deps = []
    for (const depId of issue.blockedBy || []) {
      const dep = await this.kanban.getIssue(ws.id, depId)
      if (dep) deps.push(dep)
    }
    const upstreamBranchName = upstreamBranch(issue, deps)
    let worktree = null
    const git = cfg.isolatedWorktrees ? await this.isGit(ws) : false
    if (git && type === 'development') worktree = await this.ensureWorktree(ws, issue, { createBranch: true, startPoint: upstreamBranchName })
    else if (git && (type === 'test' || type === 'review')) {
      // review/test the task's own branch, not whatever the main workspace has checked out
      const from = upstreamBranchName && await this.branchExists(ws, upstreamBranchName) ? upstreamBranchName : null
      worktree = await this.ensureWorktree(ws, issue, { createBranch: false, fromBranch: from })
    }

    const upstream = []
    for (const dep of deps) {
      for (const a of store.artifactsOf(dep.id)) upstream.push(a.name + ' → ' + a.uri)
      for (const c of dep.comments || []) if (c.who === 'ai-worker' || c.who === 'bot') upstream.push('[' + dep.id + '] ' + c.text)
    }
    const brief = this.buildBrief({ ws, issue, bot, worktree, upstream, rules: readTeamRules(this.pod), rework })
    const deliverable = type === 'design' ? '技术设计文档（Markdown）' : type === 'review' ? '审核报告与结论' : type === 'test' ? '测试报告' : '代码提交（任务分支）与实现说明'

    const res = await this.pod.createTask({
      bot: bot.id, title: '[' + issue.id + '] ' + issue.title, brief,
      acceptance: (issue.acceptanceCriteria || []).length ? issue.acceptanceCriteria : ['按任务说明完成并提交报告'],
      deliverable,
    })
    if (!res || !res.ok) throw new Error('dsh-bot 拒绝任务: ' + ((res && res.message) || 'unknown'))
    return { podTaskId: res.value.id, worktreePath: worktree ? worktree.path : null, branch: worktree ? worktree.branch : null, prompt: brief }
  }

  getStatus(run) {
    const t = this.pod.tasks.get(run.podTaskId)
    if (!t) return { status: RUN_STATUS.FAILED, podStatus: null, missing: true }
    return { status: runStatusFromPod(t.status), podStatus: t.status, podTask: t }
  }

  cancel(run, reason) {
    // trace every cancel to stderr so wrongful stops can be attributed (pm2 error log)
    try { console.error('[ai-worker] cancel pod task', run && run.podTaskId, '| reason:', reason, '| caller:', (new Error().stack || '').split('\n')[2]?.trim()) } catch (e) {}
    try { this.pod.tasks.control(run.podTaskId, 'cancel', 'ai-worker', reason || '用户取消') ; return true } catch (e) { this.warn('ai-worker: cancel failed ' + err(e)); return false }
  }

  /** Accept a delivered ('review') pod task so dsh-bot's own ledger closes it. */
  accept(run, note) {
    try { this.pod.tasks.control(run.podTaskId, 'accept', 'ai-worker', note || 'AI Worker已接收交付') } catch (e) { /* non-fatal */ }
  }

  getResult(podTask) {
    const r = (podTask && podTask.result) || {}
    return {
      summary: r.summary || '', files: [...(r.files || [])], assumptions: [...(r.assumptions || [])],
      unverified: [...(r.unverified || [])], verdict: podTask && (podTask.status === 'done' || podTask.status === 'review') ? parseVerdict(r.summary) : null,
    }
  }

  artifactType(type) { return ARTIFACT_TYPE_FOR_TASK[type] || 'OTHER' }

  async writeReport(ws, name, text) {
    const dir = ws.path + '/.dsh/ai-worker-reports'
    try {
      await this.run({ command: 'mkdir -p ' + JSON.stringify(dir), workdir: ws.path, cwd: ws.path, timeoutMs: 10000, stdoutMaxBytes: 4096 })
      if (!this.fs) return null
      await this.fs.writeText(dir + '/' + name, String(text || ''), undefined, undefined, { mode: 'danger-full-access', workspaceRoot: ws.path })
      return '.dsh/ai-worker-reports/' + name
    } catch (e) { this.warn('ai-worker: write report failed ' + err(e)); return null }
  }

  reportText(issue, run, result) {
    return [
      '# ' + issue.title + ' — 执行报告',
      '',
      '- 任务: ' + issue.id, '- 执行: ' + run.id + '（第 ' + run.attempt + ' 次）', '- Bot: ' + run.botId, '- 分支: ' + (run.branch || '（无）'), '- 时间: ' + run.finishedAt,
      '', '## 汇报', result.summary || '（无）',
      result.files.length ? '\n## 文件\n' + result.files.map((f) => '- ' + f).join('\n') : '',
      result.assumptions.length ? '\n## 前提\n' + result.assumptions.map((f) => '- ' + f).join('\n') : '',
      result.unverified.length ? '\n## 未验证\n' + result.unverified.map((f) => '- ' + f).join('\n') : '',
      '', '## 汇报原文（dsh-bot 任务 ' + run.podTaskId + '）',
    ].join('\n')
  }
}
export { runStatusFromPod, isDelivered, firstLine, parseVerdict }
