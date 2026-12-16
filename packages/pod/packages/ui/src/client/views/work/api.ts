/** AI Worker RPC（工作台 / 任务抽屉 / 纠偏共用） */
export async function callWorker<T = any>(method: string, args?: unknown): Promise<T> {
  const res = await fetch(new URL('dsh-ai-worker', document.baseURI).toString(), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'team.' + method, args: args ?? {} }),
  })
  return res.json()
}
export const ISSUE_STATUS: Record<string, string> = { backlog: '待立项', todo: '待执行', in_progress: '执行中', in_review: '待验收', blocked: '受阻', done: '完成', canceled: '已取消' }
export const RUN_STATUS: Record<string, string> = { QUEUED: '排队中', RUNNING: '执行中', WAITING_INPUT: '等你处理', WAITING_APPROVAL: '待确认', SUCCEEDED: '已完成', FAILED: '失败', CANCELLED: '已取消' }
export const when = (iso?: string | null) => (iso || '').replace('T', ' ').slice(5, 16)
export function elapsed(start?: string | null): string {
  if (!start) return ''
  const sec = Math.max(0, Math.floor((Date.now() - new Date(start).getTime()) / 1000))
  return sec < 60 ? sec + ' 秒' : sec < 3600 ? Math.floor(sec / 60) + ' 分钟' : Math.floor(sec / 3600) + ' 小时 ' + Math.floor((sec % 3600) / 60) + ' 分'
}
