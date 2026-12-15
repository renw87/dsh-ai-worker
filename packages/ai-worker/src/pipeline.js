/**
 * 流水线数据层：把需求投喂给主 bot（dsh-bot 的 Super-agent），并读取它建队执行的
 * 任务树用于可视化。主 bot 负责建队、拆计划、派活、验收、汇总——本模块只做
 * 「投喂 + 镜像」，不重复实现那套编排。
 */

export const OWNER = 'owner'

/** 主 bot 的主对话房间（没有则创建）。 */
export function leadRoom(pod) {
  const rooms = pod.rooms
  if (rooms && typeof rooms.ensureLeadRoom === 'function') return rooms.ensureLeadRoom()
  return null
}

/** 以用户身份把研发需求发给主 bot，由它组队执行。返回 { ok, messageId }。 */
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
  return { ok: true, messageId: message.id, roomId: room.id }
}

const ACTIVE = new Set(['queued', 'running', 'waiting', 'review'])

function taskView(t) {
  return {
    id: t.id, rootId: t.rootId, parentId: t.parentId, title: t.title, kind: t.kind,
    status: t.status, stage: t.stage, ownerBotId: t.ownerBotId, level: t.level,
    acceptance: (t.acceptance || []).map((a) => ({ text: a.text, done: a.done })),
    dependsOn: t.dependsOn || [], deliverable: t.deliverable, note: t.note,
    result: t.result ? { summary: t.result.summary, files: t.result.files } : null,
    endedAt: t.endedAt, endReason: t.endReason, createdAt: t.createdAt, updatedAt: t.updatedAt,
  }
}

function botName(pod, botId) {
  if (!botId) return null
  try { return pod.bots.get(botId)?.name || botId } catch (e) { return botId }
}

function pipelineView(pod, root) {
  const tree = pod.tasks.tree(root.id).map((t) => ({ ...taskView(t), ownerName: botName(pod, t.ownerBotId) }))
  const snapshot = (() => { try { return pod.tasks.snapshot(root.id) } catch (e) { return null } })()
  const active = tree.filter((t) => ACTIVE.has(t.status)).length
  const done = tree.filter((t) => t.status === 'done').length
  return {
    id: root.id, title: root.title, status: root.status, stage: root.stage,
    ownerName: botName(pod, root.ownerBotId),
    createdAt: root.createdAt, updatedAt: root.updatedAt,
    children: tree, total: tree.length, done, active,
    question: snapshot?.question ? { title: snapshot.question.title, detail: snapshot.question.detail } : null,
    groupRoomId: snapshot?.groupRoomId || null,
  }
}

/** 列出研发流水线（有子任务或组队的根任务），最新在前。 */
export function listPipelines(pod) {
  const roots = pod.tasks.roots(50).filter((t) => !t.standing)
  return roots.map((root) => pipelineView(pod, root)).filter((p) => p.total > 0 || p.status !== 'done')
}

export function getPipeline(pod, rootId) {
  const root = pod.tasks.get(rootId)
  if (!root) return null
  const view = pipelineView(pod, root)
  // 群聊动态（任务群或主对话的最近消息）
  let messages = []
  try {
    const roomId = view.groupRoomId || root.roomId
    if (roomId && pod.rooms && typeof pod.rooms.messages === 'function') {
      messages = (pod.rooms.messages(roomId, { limit: 30 }) || []).map((m) => ({ id: m.id, author: m.author, kind: m.kind, body: m.body, at: m.createdAt }))
    }
  } catch (e) { /* best effort */ }
  return { ...view, messages }
}
