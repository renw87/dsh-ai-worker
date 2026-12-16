/**
 * Requirement intake: hand a requirement to the lead bot (dsh-bot's Super-Worker), which forms a
 * team (AI 研发团队) and coordinates the work inside dsh-bot. The kanban remains the ledger for
 * single tasks; this is the "give it to the team" path used from the conversation tool.
 */
export const OWNER = 'owner'

export function leadRoom(pod) {
  const rooms = pod && pod.rooms
  if (rooms && typeof rooms.ensureLeadRoom === 'function') return rooms.ensureLeadRoom()
  return null
}

export function submitRequirement(pod, { title, description }) {
  const room = leadRoom(pod)
  if (!room) return { ok: false, message: '主 bot 对话不可用' }
  const body = [
    '请组建 AI 研发团队完成下面的研发需求，按「架构设计 → 开发 → 审核 + 测试」的流程推进：',
    '',
    '需求标题：' + title,
    '',
    '需求描述：',
    description || '（无，按标题理解）',
    '',
    '要求：设计文档、可运行代码、代码审核结论、测试报告都要交付；所有文件写入各自的工作目录（不要写到当前工作区之外）。',
  ].join('\n')
  const message = pod.rooms.post(room.id, { author: OWNER, kind: 'text', body, data: { source: 'ai-worker', title } })
  if (!message) return { ok: false, message: '投递失败' }
  return { ok: true, messageId: message.id, roomId: room.id, message: '已交给主 bot，它会在 dsh-bot 中组建团队并推进；进度见群组与任务看板' }
}
