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
export function planBrief({ ws, issue, rules }) {
  return [
    '你是 AI 研发团队的主 bot（规划者）。请为下面这条需求制定执行计划，不要自己动手实现。',
    '',
    '工作区: ' + (ws.title || '') + ' (' + ws.path + ')',
    '需求: [' + issue.id + '] ' + issue.title,
    '需求描述:',
    issue.description || '（无）',
    (issue.acceptanceCriteria || []).length ? '验收标准:\n' + issue.acceptanceCriteria.map((c) => '- ' + c).join('\n') : '',
    rules ? '\n团队守则（必须遵守）：\n' + rules : '',
    '',
    ...disciplineText('general').filter((l) => !l.includes('STATUS: stuck')),
    '',
    '规划要求：',
    '1. 先用自己的话复述需求目标（业务终局，而不是步骤）和完成判定。',
    '2. 若需求缺少关键信息（目标不清、范围不明、无法判定完成），不要猜：在报告里列出需要人回答的问题（一次一个，具体可答）。',
    '3. 信息充分时，给出对需求/实现路径的改进建议（更简单或更可靠的方案）。',
    '4. 拆分子任务：按「可独立验证的交付单元 + 技术栈」拆分。前后端都涉及时固定为：接口契约（架构师）→ 后端实现 ‖ 前端实现（都依赖契约，彼此并行）→ 联调测试 → 代码审核。每个子任务必须有：标题、说明、岗位类型（design/development/review/test）、验收标准（可判 Pass/Fail）、依赖（其他子任务的 key）。一个子任务 1 个人能在一次会话里完成。',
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
