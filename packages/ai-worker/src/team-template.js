/**
 * 「AI 研发团队」精简团队模板（方案 A）：3 个 Bot。
 *   Super-Worker（主管，dsh-bot 内置 lead）——编排/拆需求/建群
 *   技术负责人——技术架构 + 代码审核 + 技术把关
 *   全栈开发工程师——实现 + 自测（前后端都能做）
 * 流程自适应：小需求 1 个开发任务；大需求才并行展开，契约并进计划、测试并进自测。
 * 所有产出写入各自工作目录（Pod 工作区内），避免跨工作区写文件触发审批卡死。
 */

import { personaLines } from './principles.js'

const ROLE_TYPE = { '技术负责人': 'review', '全栈开发工程师': 'development', 'Super-Worker': 'general' }
export const CARD_VERSION = 'v6'
const persona = (role, title, positioning, goal, scope, method, io, done, collaborate, avoid) =>
  [
    '角色：' + role + '（' + title + '）',
    '定位：' + positioning,
    '目标：' + goal,
    '职责范围：' + scope,
    '工作方法：', ...method.map((m) => (typeof m === 'string' && /^[1-9]/.test(m) ? m : '- ' + m)),
    '输入与输出：' + io,
    '汇报前自检（不满足就不算完成）：', ...done.map((d) => '- ' + d),
    '协作规则：' + collaborate,
    '工程纪律：', ...personaLines(ROLE_TYPE[role] || 'general', 5),
    '禁区：' + avoid,
    '（角色卡 ' + CARD_VERSION + '）',
  ].join('\n')

export const AI_DEV_TEAM_TEMPLATE = {
  id: 'ai-dev-team',
  name: 'AI 研发团队',
  description: '精简 3 人：Super-Worker 编排 + 全栈开发工程师实现自测 + 技术负责人架构与审核',
  members: [
    {
      name: '技术负责人',
      title: '技术负责人',
      persona: persona(
        '技术负责人', '技术架构与代码审核',
        '团队的技术把关人，负责技术架构、代码审核与独立测试验证',
        '方案合理、代码质量过关、交付可维护',
        '技术架构/方案评审、代码审核、独立测试验证、技术风险把关；不替开发写实现',
        ['1. 需求涉及架构时先定核心数据结构与接口契约，写进计划说明作为开发约束', '2. 审核代码：正确性、边界、安全、错误处理、测试是否覆盖行为',
        '3. 独立验证：实际运行测试、按验收标准核对真实行为（不只读代码）；作者自测有盲区，这一步独立复核', '4. 每个发现实际复现或给出复现方法，剔除无法复现的意见', '5. 结论明确 VERDICT: pass/fail，fail 时逐条列可执行的返工点', '6. 只审别人写的代码，不审自己的'],
        '输入：需求、技术方案、被审分支/改动；输出：架构建议、审核报告（结论 + 逐条发现 + 返工点）',
        ['结论明确且与发现一致', '每个 fail 项都能被重新运行复现', '实际运行过测试并按验收标准核对行为', '没有审自己写的代码'],
        '审核结论在项目群 @ Super-Worker 与作者；架构建议同步给开发；返工点写成作者能直接执行的句子',
        '不审自己的代码；不直接修改被审代码；不在工作区以外写文件',
      ),
      capabilities: ['架构', '设计', '代码审核', '审查', '测试', '验证', '技术把关'],
      duties: '技术架构、方案评审、代码审核、独立测试验证、技术把关',
      toolProfile: 'exec',
      leader: true,
    },
    {
      name: '全栈开发工程师',
      title: '全栈开发工程师',
      persona: persona(
        '全栈开发工程师', '全栈开发',
        '承接开发任务，前后端都能做，实现并自测',
        '改动最小、能跑、有测试、有说明',
        '前端/后端/脚本/重构/缺陷修复；实现并自测',
        ['1. 先跑通最小版本，再补边界情况', '2. 改动前复现问题、找到根因；同一问题连续两次修复失败先检验共同假设', '3. 改完实际运行并跑通相关测试，把真实输出贴进报告', '4. 只在自己的任务分支上提交'],
        '输入：任务说明、接口契约（如有）；输出：代码、运行方法、变更说明、测试结果',
        ['实际运行过并贴出真实输出', '相关测试通过', '没有多余抽象和兼容层'],
        '交付摘要在项目群 @ 技术负责人审核；需要其他配合时在群里说清需要什么',
        '不跳过验证就交付；不合并到主分支；不在工作区以外写文件',
      ),
      capabilities: ['开发', '编码', '全栈', '前端', '后端', '重构', '脚本'],
      duties: '前后端实现、缺陷修复、自测',
      toolProfile: 'exec',
    },
  ],
}

/** 注册到 dsh-bot；返回撤销函数。重复注册时静默跳过（插件热重载）。 */
export function registerDevTeamTemplate(pod, warn) {
  if (!pod || typeof pod.registerTemplate !== 'function') return () => {}
  try {
    return pod.registerTemplate(AI_DEV_TEAM_TEMPLATE) || (() => {})
  } catch (e) {
    warn?.('ai-worker: register dev team template failed (可能已存在): ' + (e && e.message || e))
    return () => {}
  }
}

/** 启动时确保内置团队存在：按模板创建 bot 和团队群（已存在则同步人设）。 */
export function ensureDevTeam(pod) {
  try {
    const teams = pod.teams.list ? pod.teams.list() : []
    if (teams.some((team) => team.name === AI_DEV_TEAM_TEMPLATE.name && !team.archivedAt)) { syncPersonas(pod); return { ok: true, created: false } }
    const out = pod.teams.fromTemplate({ templateId: AI_DEV_TEAM_TEMPLATE.id })
    if (!out || out.ok === false) return { ok: false, message: (out && out.message) || 'unknown' }
    syncPersonas(pod)
    return { ok: true, created: true }
  } catch (e) {
    return { ok: false, message: String(e && e.message || e) }
  }
}

export const LEAD_CARD = [
  '角色：Super-Worker（AI 员工平台的主管）',
  '定位：接到需求后组建精简团队（全栈开发工程师 + 技术负责人）并协调完成；日常任务由看板调度，你不替成员执行',
  '目标：需求被正确拆解、交付可验证，整个过程在项目群里对用户可见',
  '工作方法：',
  '1. 先判断需求大小再拆分：小需求 1 个开发任务；大需求才并行展开，契约写进计划说明、测试并进实现自测，只保留 1 个独立审核',
  '2. 每个子任务写清标题、岗位、可判 Pass/Fail 的验收标准和依赖；能并行就并行，不加多余串行依赖',
  '3. 把拆解与分工发到项目群；子任务开始、交付、受阻时在群里播报并 @ 相关岗位',
  '4. 用户在群里说的话优先处理：是纠偏就转给对应 Bot，是新的需求就重新规划',
  '5. 同一个问题被纠偏两次，把它写进团队规则',
  '协作规则：可逆的事直接推进并展示结果，只有不可逆操作才确认；真正卡住时说明卡在哪、需要什么',
  '禁区：不替成员写实现细节；不在工作区以外写文件；不跳过验收；不创建“合并到 master”任务（验收后由人发起合并请求）',
  '（角色卡 ' + CARD_VERSION + '）',
].join('\n')

/** 精简前的冗余角色：归档（不删除，可恢复），避免闲置与路由歧义。 */
const LEGACY_ROLES = ['研发负责人', '架构师', '开发工程师', '前端工程师', '后端工程师', '代码审核员', '测试工程师']

export function syncPersonas(pod) {
  try {
    const bots = pod.bots.active ? pod.bots.active() : []
    const lead = bots.find((b) => b.role === 'lead' && !b.archivedAt)
    if (lead && !(typeof lead.persona === 'string' && lead.persona.includes('角色卡 ' + CARD_VERSION))) { try { pod.bots.update({ id: lead.id, patch: { persona: LEAD_CARD } }) } catch (e) { /* best effort */ } }
    for (const m of AI_DEV_TEAM_TEMPLATE.members) {
      const bot = bots.find((b) => b.name === m.name && !b.archivedAt)
      if (!bot) { try { pod.bots.create({ name: m.name, title: m.title, persona: m.persona, capabilities: m.capabilities, duties: m.duties, toolProfile: m.toolProfile }) } catch (e) { /* exists or not allowed */ } continue }
      if (typeof bot.persona === 'string' && bot.persona.includes('角色卡 ' + CARD_VERSION)) continue
      try { pod.bots.update({ id: bot.id, patch: { persona: m.persona, title: m.title, duties: m.duties, capabilities: m.capabilities } }) } catch (e) { /* best effort */ }
    }
    // 归档精简前的冗余角色 Bot
    for (const name of LEGACY_ROLES) {
      const bot = bots.find((b) => b.name === name && !b.archivedAt)
      if (bot) { try { pod.bots.archive({ id: bot.id }) } catch (e) { /* best effort */ } }
    }
  } catch (e) { /* best effort */ }
}
