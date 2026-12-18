/**
 * 规划流程（父任务 = 需求）：
 *   待认领 ──▶ 主 bot 规划（复述目标 → 反审建议 → 子任务列表）──▶ 待澄清 / 待确认计划
 *   确认 ──▶ 子任务落看板（无依赖→待认领，有依赖→待立项）──▶ 全部完成 ──▶ 父任务完成
 * 主 bot 只做规划，不执行；子任务由各岗位 Bot 执行。
 */
import { disciplineText } from './principles.js'

export const REQUIREMENT_TYPE = 'requirement'
const TYPES = ['design', 'development', 'review', 'test']

/** The brief the lead bot receives for a requirement. */
/** Recent human/AI comments on the issue — answers to clarify questions and corrections must reach the bot. */
export function commentsBlock(issue) {
  // only human notes and bot replies; automated status lines (who: system / ai-worker) are noise here
  const cs = (issue.comments || []).filter((c) => c && c.text && (c.who === 'user' || c.who === 'bot')).slice(-6)
  if (!cs.length) return []
  return ['', '任务评论（含用户补充与澄清回答，优先遵循）：', ...cs.map((c) => '- [' + (c.who || '') + '] ' + String(c.text).slice(0, 400))]
}

export function planBrief({ ws, issue, rules }) {
  return [
    '你是 AI 研发团队的主 bot（规划者）。请为下面这条需求制定执行计划，不要自己动手实现。',
    '',
    '工作区: ' + (ws.title || '') + ' (' + ws.path + ')',
    '需求: [' + issue.id + '] ' + issue.title,
    '需求描述:',
    issue.description || '（无）',
    (issue.acceptanceCriteria || []).length ? '验收标准:\n' + issue.acceptanceCriteria.map((c) => '- ' + c).join('\n') : '',
    ...commentsBlock(issue),
    rules ? '\n团队守则（必须遵守）：\n' + rules : '',
    '',
    ...disciplineText('general').filter((l) => !l.includes('STATUS: stuck')),
    '',
    '规划要求（先判断需求大小，再决定拆不拆、拆多少；流程能短则短）：',
    '1. 先用自己的话复述需求目标（业务终局，而不是步骤）和完成判定。验收标准必须可自动判定（构建通过、测试通过、接口返回符合契约等），不要写“截图”“人工体验”这类依赖登录态或人工操作的项。',
    '2. 若需求缺少关键信息（目标不清、范围不明、无法判定完成），不要猜：在 clarify 里列出需要人回答的问题（一次一个，具体可答）。信息充分时给出更简单/更可靠的实现建议。',
    '3. 按需求大小自适应拆分，宁可少拆不要多拆：',
    '   - 小需求（单功能/单模块、不跨前后端）：只拆 1 个 development 任务（实现并自测），不要拆设计/测试/审核/合并。',
    '   - 中需求：2~3 个任务（实现 + 必要的独立验证）。',
    '   - 大需求（跨前后端/多模块）：才展开多任务，但仍要精简——接口契约直接写进计划说明作为前后端共同约束，不单独拆“契约/设计”任务；实现任务自带自测，不单独拆“联调测试”；实现完成后保留两道独立把关（都不能是作者）：测试工程师独立测试（实际运行、按验收标准核对行为）+ 技术负责人代码审核，二者可并行。前后端实现彼此并行。',
    '4. 交付在任务分支上。不要创建“合并到 master”子任务，也不要让任何 Bot 合并主分支——验收通过后由人发起合并请求（PR）。',
    '5. 每个子任务必须有：标题、说明、岗位类型（development/review/test/design）、可判 Pass/Fail 的验收标准、依赖（其他子任务的 key）。一个子任务一个人一次会话能完成。能并行就并行，别加多余的串行依赖。',
    '5. 报告末尾必须附一个 ```plan 代码块，内容是严格 JSON：',
    '   { "clarify": ["问题1", ...],  // 需要澄清时填，否则为空数组',
    '     "goal": "复述的目标与完成判定",',
    '     "suggestions": ["建议1", ...],',
    '     "subtasks": [ { "key": "api", "title": "...", "description": "...", "type": "design|development|review|test", "stack": "backend|frontend|fullstack|null", "acceptance": ["..."], "dependsOn": ["otherKey"] } ] }',
    '',
    '完整报告写入 ' + (issue.reportPath || '报告目录') + '（Markdown）。汇报（summary）第一行必须是 STATUS: done（有 clarify 问题也算 done），第二行用一句话说明是“需要澄清”还是“计划已就绪”。',
  ].filter((l) => l !== undefined && l !== null).join('\n')
}

/** Extract the ```plan JSON block from a report/summary. Returns null when absent or invalid. */
export function parsePlan(text) {
  const m = String(text || '').match(/```plan\s*\n([\s\S]*?)```/) || String(text || '').match(/\{\s*"clarify"[\s\S]*\}/)
  if (!m) return null
  try {
    const raw = JSON.parse(m[1] || m[0])
    const subtasks = (Array.isArray(raw.subtasks) ? raw.subtasks : []).map((t, i) => ({
      key: String(t.key || 't' + (i + 1)), title: String(t.title || '').trim(), description: String(t.description || ''),
      type: TYPES.includes(t.type) ? t.type : 'development', stack: t.stack || null,
      acceptance: Array.isArray(t.acceptance) ? t.acceptance.map(String).filter(Boolean) : [],
      dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.map(String) : [],
    })).filter((t) => t.title)
    const keys = new Set(subtasks.map((t) => t.key))
    for (const t of subtasks) t.dependsOn = t.dependsOn.filter((k) => keys.has(k) && k !== t.key)
    const clarify = Array.isArray(raw.clarify) ? raw.clarify.map(String).filter(Boolean) : []
    return { clarify, goal: String(raw.goal || ''), suggestions: Array.isArray(raw.suggestions) ? raw.suggestions.map(String) : [], subtasks }
  } catch (e) { return null }
}

/** Comment text summarising a plan for the kanban. */
export function planComment(plan) {
  const lines = []
  if (plan.clarify.length) {
    lines.push('【需要澄清】主 bot 在拆分前需要你回答：')
    plan.clarify.forEach((q, i) => lines.push((i + 1) + '. ' + q))
    lines.push('请在评论中回答，然后把任务移回「待认领」，主 bot 会重新规划。')
    return lines.join('\n')
  }
  lines.push('【计划已就绪，待确认】', '目标：' + (plan.goal || '（未复述）'))
  if (plan.suggestions.length) lines.push('建议：' + plan.suggestions.map((s) => '· ' + s).join(' '))
  lines.push('子任务（' + plan.subtasks.length + '）：')
  for (const t of plan.subtasks) lines.push('- ' + t.title + '  [' + t.type + (t.stack ? '/' + t.stack : '') + ']' + (t.dependsOn.length ? '  依赖 ' + t.dependsOn.join(', ') : ''))
  lines.push('在任务详情中点「确认计划」生成子任务，或点「重新规划」。')
  return lines.join('\n')
}

/** Create the subtasks of a confirmed plan. Returns [{ key, issueId }]. */
export async function materializePlan(kanban, store, issue, plan) {
  const wsId = store.ws.id
  const byKey = {}
  // pass 1: create
  for (const t of plan.subtasks) {
    const out = await kanban.createIssue(wsId, {
      title: t.title, description: (t.description ? t.description + '\n\n' : '') + '所属需求: ' + issue.title,
      taskType: t.type, parentId: issue.id, acceptanceCriteria: t.acceptance.length ? t.acceptance : undefined,
      assigneeType: 'bot', labels: ['AI 任务', ...(t.stack === 'frontend' ? ['前端'] : t.stack === 'backend' ? ['后端'] : [])],
      status: 'backlog',
    })
    if (out && out.ok) byKey[t.key] = out.issueId
  }
  // pass 2: wire dependencies (keys → ids)
  for (const t of plan.subtasks) {
    const id = byKey[t.key]; if (!id) continue
    const deps = t.dependsOn.map((k) => byKey[k]).filter(Boolean)
    if (deps.length) await kanban.updateIssue?.(wsId, id, { blockedBy: deps })
  }
  // pass 3: release the ones without dependencies
  for (const t of plan.subtasks) { const id = byKey[t.key]; if (id && !t.dependsOn.some((k) => byKey[k])) await kanban.setStatus(wsId, id, 'todo', { by: 'system', comment: '计划已确认，开始执行' }) }
  return Object.entries(byKey).map(([key, issueId]) => ({ key, issueId }))
}

/** Plan gate: a plan is executable only when every subtask can be verified and the
 *  dependency graph can actually run (unique keys, no cycles). Returns problem strings. */
export function validatePlan(plan) {
  const problems = []
  if (!plan.subtasks.length) problems.push('没有任何子任务')
  if (plan.subtasks.length > 12) problems.push('子任务超过 12 个，请按阶段拆分')
  for (const t of plan.subtasks) if (!t.acceptance.length) problems.push('子任务「' + t.title + '」缺少可判定的验收标准')
  const keys = plan.subtasks.map((t) => t.key)
  for (const k of new Set(keys.filter((k, i) => keys.indexOf(k) !== i))) problems.push('子任务 key 重复：' + k)
  const byKey = Object.fromEntries(plan.subtasks.map((t) => [t.key, t]))
  const inCycle = (k, state) => {
    if (state[k] === 1) return true
    if (state[k] === 2) return false
    state[k] = 1
    const hit = (byKey[k]?.dependsOn || []).some((d) => inCycle(d, state))
    state[k] = 2
    return hit
  }
  // one fresh walk per subtask so every node of a cycle is named, not just the first one visited
  const cyclic = plan.subtasks.filter((t) => inCycle(t.key, {})).map((t) => t.key)
  if (cyclic.length) problems.push('子任务存在循环依赖：' + cyclic.join(' ↔ '))
  return problems
}

/** A decision-log entry appended to the team rules when a plan is confirmed. */
export function decisionEntry(issue, plan) {
  return ['- [' + new Date().toISOString().slice(0, 10) + '] 需求「' + issue.title + '」：' + (plan.goal || ''), ...plan.suggestions.map((s) => '  - 建议：' + s)].join('\n')
}

/** Acceptance report (Markdown) for a finished task. A criterion is ticked only when something
 *  other than the bot's own word backs it: a passing gate or a passing independent review. */
export function acceptanceReport({ issue, run, result, review, gate, artifacts }) {
  const section = (name) => { const m = String(result?.summary || '').match(new RegExp('##\\s*' + name + '[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s|$)')); return m ? m[1].trim() : null }
  const gatePass = !!gate && gate.exitCode === 0
  const reviewPass = !!review && /VERDICT\s*[:：]\s*pass|通过/i.test(review) && !/VERDICT\s*[:：]\s*fail|\bfail|不通过/i.test(review)
  const verified = gatePass || reviewPass
  const gateRan = !!gate && gate.exitCode !== null
  const lines = ['# 验收报告 · ' + issue.title, '', '- 任务: ' + issue.id + '  · 岗位: ' + (run.botName || run.botId) + '  · 第 ' + run.attempt + ' 次执行', '- 时间: ' + new Date().toISOString(), '', '## 验收标准', ...(issue.acceptanceCriteria || []).map((c) => '- ' + (verified ? '[x]' : '[ ]') + ' ' + c + (verified ? '（有验证证据）' : '（仅由 Bot 汇报覆盖，未独立验证）')), '', '## Bot 汇报', String(result?.summary || '').split('\n').slice(0, 8).join('\n'), '']
  const ev = section('验证证据'); lines.push('## 验证证据', ev || '（报告未提供）', '')
  lines.push('## 开发门禁（AI Worker 自动执行）', gatePass ? '通过（' + (gate.command || '') + '）' : gateRan ? '未通过（exit ' + gate.exitCode + '）\n\n' + '```' + '\n' + String(gate.output || '').slice(-1500) + '\n' + '```' : '未执行（' + ((gate && gate.unverified) || '未配置验证命令，可在工作区设置 verifyCommand 启用') + '）', '')
  const conclusion = gateRan && !gatePass ? '不通过' : verified ? '通过（' + (gatePass ? '自动门禁通过' : '独立审核通过') + '）' : '未验证（Bot 已交付，但没有门禁或独立审核证据，需人工确认）'
  lines.push('## 审核结论', review || '（本任务不涉及）', '', '## 交付物', ...(artifacts || []).map((a) => '- ' + a.name + ' → ' + a.uri), '', '## 结论', conclusion)
  return lines.join('\n') + '\n'
}
