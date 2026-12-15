/** Task Planner: requirement → ordered subtasks with dependencies and acceptance criteria. */
import { TASK_TYPES } from './store.js'

const CRITERIA = {
  design: ['技术方案覆盖需求中的全部功能点', '给出数据模型与接口定义', '说明风险与未决问题'],
  development: ['按技术方案实现功能', '运行相关测试并通过', '只在自己的分支上提交，不合并主分支'],
  review: ['逐条检查代码规范、安全与逻辑缺陷', '输出明确结论：VERDICT: pass 或 VERDICT: fail', 'fail 时列出可执行的返工点'],
  test: ['编写或补充自动化测试', '运行测试并给出结果', '输出测试报告与缺陷清单'],
  general: ['按描述完成任务并给出结果说明'],
}

/** Static template used when LLM planning is off/unavailable (pure). */
export function staticPlan({ title, description, type = 'development' }) {
  const base = { title: title.trim(), description: (description || '').trim() }
  if (type === 'design') {
    return { ...base, summary: '架构设计任务', subtasks: [{ key: 'design', type: 'design', title: '架构设计：' + title, description, dependsOn: [], acceptanceCriteria: CRITERIA.design }] }
  }
  if (type === 'review') {
    return { ...base, summary: '代码审核任务', subtasks: [{ key: 'review', type: 'review', title: '代码审核：' + title, description, dependsOn: [], acceptanceCriteria: CRITERIA.review }] }
  }
  if (type === 'test') {
    return { ...base, summary: '测试任务', subtasks: [{ key: 'test', type: 'test', title: '自动化测试：' + title, description, dependsOn: [], acceptanceCriteria: CRITERIA.test }] }
  }
  return {
    ...base,
    summary: '研发流水线：架构设计 → 开发 → 并行审核与测试',
    subtasks: [
      { key: 'design', type: 'design', title: '架构设计：' + title, description: '输出技术方案、数据模型和接口定义，并拆分开发工作。', dependsOn: [], acceptanceCriteria: CRITERIA.design },
      { key: 'dev', type: 'development', title: '开发实现：' + title, description: '按技术方案实现功能，在独立 worktree 中编码并提交到任务分支。', dependsOn: ['design'], acceptanceCriteria: CRITERIA.development },
      { key: 'review', type: 'review', title: '代码审核：' + title, description: '审核开发分支的代码。', dependsOn: ['dev'], acceptanceCriteria: CRITERIA.review },
      { key: 'test', type: 'test', title: '自动化测试：' + title, description: '在开发分支上补充并运行自动化测试。', dependsOn: ['dev'], acceptanceCriteria: CRITERIA.test },
    ],
  }
}

/** Validate/normalize an LLM-produced plan (pure): known types, unique keys, acyclic deps. */
export function normalizePlan(raw, { title, description }) {
  const out = { title: (raw && raw.title && String(raw.title).trim()) || title.trim(), summary: String((raw && raw.summary) || '').trim(), description: (description || '').trim(), subtasks: [] }
  const list = Array.isArray(raw && raw.subtasks) ? raw.subtasks : []
  const keys = new Set()
  for (let i = 0; i < list.length; i++) {
    const s = list[i] || {}
    const type = TASK_TYPES.includes(s.type) ? s.type : 'general'
    let key = String(s.key || '').trim() || 't' + (i + 1)
    if (keys.has(key)) key = key + '-' + (i + 1)
    keys.add(key)
    out.subtasks.push({
      key, type,
      title: String(s.title || '').trim() || (type + ' 子任务 ' + (i + 1)),
      description: String(s.description || '').trim(),
      assigneeBotId: s.assigneeBotId ? String(s.assigneeBotId) : null,
      acceptanceCriteria: Array.isArray(s.acceptanceCriteria) ? s.acceptanceCriteria.map(String).filter(Boolean) : [...CRITERIA[type]],
      dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn.map(String) : [],
    })
  }
  // drop deps on unknown keys and on self; break cycles by dropping backward edges to later keys
  const order = new Map(out.subtasks.map((s, i) => [s.key, i]))
  for (const s of out.subtasks) {
    s.dependsOn = [...new Set(s.dependsOn)].filter((k) => order.has(k) && k !== s.key && order.get(k) < order.get(s.key))
  }
  return out
}

export function planPrompt({ title, description, bots }) {
  const botLines = bots.map((b) => '- ' + b.id + ' (' + b.name + ' / ' + b.role + '): ' + b.capabilities.join(', ')).join('\n')
  return [
    '你是 AI 研发团队的 Task Planner。请把下面的需求拆解成可并行的子任务计划。',
    '',
    '需求标题: ' + title,
    '需求描述: ' + (description || '（无）'),
    '',
    '可用的 Bot：',
    botLines || '（由系统自动分配）',
    '',
    '规则：',
    '1. 子任务类型只能是 design / development / review / test / general。',
    '2. 研发类需求默认包含：架构设计 → 开发实现 → 代码审核 + 自动化测试（审核与测试都依赖开发）。',
    '3. dependsOn 只能引用本计划中更早出现的子任务 key，不能形成循环。',
    '4. 可用 assigneeBotId 指定 Bot；不确定就留 null，由系统按角色分配。',
    '5. 每个子任务给出 2-4 条可验证的 acceptanceCriteria。',
    '按输出 schema 返回结构化结果，不要输出其他文字。',
  ].join('\n')
}

export const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    summary: { type: 'string' },
    subtasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' }, type: { type: 'string', enum: [...TASK_TYPES] }, title: { type: 'string' }, description: { type: 'string' },
          assigneeBotId: { type: ['string', 'null'] }, acceptanceCriteria: { type: 'array', items: { type: 'string' } }, dependsOn: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'type'],
      },
    },
  },
  required: ['subtasks'],
}

export function criteriaFor(type) { return [...(CRITERIA[type] || CRITERIA.general)] }
