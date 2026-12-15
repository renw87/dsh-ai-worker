import { useCallback, useEffect, useState } from 'react'

/**
 * 执行动态：AI Worker 的运行监控——正在执行的任务（Bot、开始时间、等待中）、需要你处理的
 * 受阻任务、最近完成的执行与交付物。数据来自 /dsh-ai-worker 的 team.getState。
 */
const RPC = new URL('dsh-ai-worker', document.baseURI).toString()
async function call(method: string, args?: unknown): Promise<any> {
  const res = await fetch(RPC, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, args: args ?? null }) })
  return res.json()
}
const STATUS: Record<string, string> = { QUEUED: '排队中', RUNNING: '执行中', WAITING_INPUT: '等你处理', WAITING_APPROVAL: '待确认', SUCCEEDED: '已完成', FAILED: '失败', CANCELLED: '已取消' }
const ISSUE: Record<string, string> = { backlog: '待立项', todo: '待执行', in_progress: '执行中', in_review: '待验收', blocked: '受阻', done: '完成', canceled: '已取消' }
const DOT: Record<string, string> = { QUEUED: '#6f7ce8', RUNNING: '#1687f8', WAITING_INPUT: '#f0bf00', WAITING_APPROVAL: '#f0bf00', SUCCEEDED: '#22b889', FAILED: '#f34e52', CANCELLED: '#9aa4b2' }
const when = (iso?: string) => (iso || '').replace('T', ' ').slice(5, 16)

function useTick(ms: number): number {
  const [n, setN] = useState(0)
  useEffect(() => { const t = setInterval(() => setN((x) => x + 1), ms); return () => clearInterval(t) }, [ms])
  return n
}

export function ActivityView() {
  const tick = useTick(4000)
  const [state, setState] = useState<any>(null)
  const [notice, setNotice] = useState('')
  const refresh = useCallback(async () => {
    const w = await call('team.getWorkspaces')
    const wsId = w.ok ? w.defaultWorkspaceId : null
    if (!wsId) return
    const r = await call('team.getState', { workspaceId: wsId })
    if (r.ok) setState(r.state); else setNotice(r.message || '')
  }, [])
  useEffect(() => { void refresh() }, [refresh, tick])

  const issues = (state?.issues || []) as any[]
  const runs = (state?.runs || []) as any[]
  const artifacts = (state?.artifacts || []) as any[]
  const active = runs.filter((r) => ['QUEUED', 'RUNNING', 'WAITING_INPUT', 'WAITING_APPROVAL'].includes(r.status))
  const needsYou = issues.filter((i) => i.status === 'blocked')
  const recent = runs.filter((r) => ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(r.status)).slice(0, 12)

  const Section = ({ title, count, children }: { title: string; count?: number; children?: any }) => (
    <div style={{ marginBottom: 18 }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-secondary,#5a6472)', margin: '0 0 8px' }}>{title}{count !== undefined ? '（' + count + '）' : ''}</div>
      {children}
    </div>
  )
  const row = (left: any, right?: any) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', background: 'var(--dsw-alias-bg-layer-1,#fff)', border: '1px solid var(--dsw-alias-border-l1,#ececef)', borderRadius: 8, marginBottom: 6 }}>
      {left}<span style={{ flex: 1 }} />{right}
    </div>
  )
  const tag = (text: string, color?: string) => <span style={{ fontSize: 11, padding: '1px 7px', borderRadius: 999, background: color ? color + '22' : 'var(--dsw-alias-bg-layer-2,#f4f5f7)', color: color || 'var(--dsw-alias-label-secondary,#5a6472)', whiteSpace: 'nowrap' }}>{text}</span>
  const issueOf = (id: string) => issues.find((i) => i.id === id)

  return (
    <div style={{ padding: '20px 24px', overflow: 'auto', height: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 600 }}>执行动态</div>
          <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary,#98a1ad)' }}>AI Worker 正在执行、等待处理和刚刚完成的任务</div>
        </div>
        <span style={{ flex: 1 }} />
        {state ? tag('并发 ' + state.config.globalConcurrency + ' · 重试上限 ' + state.config.maxAttempts) : null}
      </div>
      {notice ? <div style={{ padding: 8, marginBottom: 12, borderRadius: 6, background: 'rgba(240,191,0,.14)', fontSize: 12.5 }}>{notice}</div> : null}

      <Section title="正在执行" count={active.length}>
        {active.length === 0 ? <div style={{ color: 'var(--dsw-alias-label-tertiary,#98a1ad)', fontSize: 12.5, padding: 6 }}>当前没有执行中的任务</div> : active.map((r) => row(
          <><span style={{ width: 8, height: 8, borderRadius: '50%', background: DOT[r.status] || '#9aa4b2', flex: 'none' }} />
            <span style={{ fontWeight: 500 }}>{issueOf(r.taskId)?.title || r.taskId}</span>
            {tag(r.botName || r.botId || 'Bot')}</>,
          <><span style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary,#98a1ad)' }}>{when(r.startedAt)} · 第 {r.attempt} 次</span>{tag(STATUS[r.status] || r.status, DOT[r.status])}</>,
        ))}
      </Section>

      <Section title="需要你处理" count={needsYou.length}>
        {needsYou.length === 0 ? <div style={{ color: 'var(--dsw-alias-label-tertiary,#98a1ad)', fontSize: 12.5, padding: 6 }}>没有受阻的任务</div> : needsYou.map((i) => row(
          <><span style={{ width: 8, height: 8, borderRadius: '50%', background: '#f34e52', flex: 'none' }} /><span style={{ fontWeight: 500 }}>{i.title}</span></>,
          <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary,#5a6472)', maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={i.comments?.at(-1)?.text}>{i.comments?.at(-1)?.text || ''}</span>,
        ))}
      </Section>

      <Section title="最近完成" count={recent.length}>
        {recent.length === 0 ? <div style={{ color: 'var(--dsw-alias-label-tertiary,#98a1ad)', fontSize: 12.5, padding: 6 }}>还没有完成的执行</div> : recent.map((r) => row(
          <><span style={{ width: 8, height: 8, borderRadius: '50%', background: DOT[r.status] || '#9aa4b2', flex: 'none' }} />
            <span style={{ fontWeight: 500 }}>{issueOf(r.taskId)?.title || r.taskId}</span>
            {r.botName ? tag(r.botName) : null}
            {r.error ? <span style={{ fontSize: 12, color: '#f34e52', maxWidth: 300, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.error}>{r.error}</span> : null}</>,
          <><span style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary,#98a1ad)' }}>{when(r.finishedAt)}</span>{tag(STATUS[r.status] || r.status, DOT[r.status])}</>,
        ))}
      </Section>

      <Section title="最近交付物" count={artifacts.length}>
        {artifacts.length === 0 ? <div style={{ color: 'var(--dsw-alias-label-tertiary,#98a1ad)', fontSize: 12.5, padding: 6 }}>暂无交付物</div> : artifacts.slice(0, 10).map((a) => row(
          <><span style={{ fontWeight: 500 }}>{a.name}</span>{tag(a.type)}</>,
          <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary,#98a1ad)' }}>{a.uri}</span>,
        ))}
      </Section>
    </div>
  )
}
