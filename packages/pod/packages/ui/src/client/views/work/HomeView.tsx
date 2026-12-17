import { useCallback, useEffect, useState } from 'react'
import { callWorker, ISSUE_STATUS, RUN_STATUS, when, elapsed } from './api.ts'
import { TaskDrawer } from './TaskDrawer.tsx'

/** 工作台首页：该你处理的事、正在执行的任务、最近交付，以及两个主操作。 */
export function HomeView(props: { readonly onGoBoard: () => void }) {
  const [wsId, setWsId] = useState<string | null>(null)
  const [state, setState] = useState<any>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [req, setReq] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    const w: any = await callWorker('getWorkspaces')
    const id = w.ok ? w.defaultWorkspaceId : null
    setWsId(id)
    if (!id) return
    const r = await callWorker('getState', { workspaceId: id })
    if (r.ok) setState(r.state)
  }, [])
  useEffect(() => { void refresh(); const t = setInterval(() => void refresh(), 5000); return () => clearInterval(t) }, [refresh])

  const issues = (state?.issues || []) as any[]
  const runs = (state?.runs || []) as any[]
  const artifacts = (state?.artifacts || []) as any[]
  const active = runs.filter((r) => ['QUEUED', 'RUNNING', 'WAITING_INPUT', 'WAITING_APPROVAL'].includes(r.status))
  const needsYou = issues.filter((i) => ['blocked', 'in_review'].includes(i.status))
  const recent = runs.filter((r) => ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(r.status)).slice(0, 5)
  const issueOf = (id: string) => issues.find((i) => i.id === id)

  const submitReq = async () => {
    const title = (req.split('\n')[0] || '').slice(0, 40).trim()
    if (!title) { setNotice('先用一句话描述需求'); return }
    setBusy(true)
    const out = await callWorker('submitRequirement', { workspaceId: wsId, title, description: req })
    setBusy(false)
    if (out.ok) { setReq(''); setNotice('已创建需求，Super-Worker 正在规划；计划生成后在工作台「需要你处理」里确认，即自动建群并拆分子任务。'); void refresh() } else setNotice(out.message || '提交失败')
  }

  const Card = ({ id, title, right, sub }: { id: string; title: string; right?: any; sub?: string }) => (
    <button className="pw-card" onClick={() => setOpen(id)}>
      <div className="pw-card-title">{title}</div>
      {sub ? <div className="pw-card-sub" title={sub}>{sub}</div> : null}
      {right ? <div className="pw-card-right">{right}</div> : null}
    </button>
  )

  return (
    <div className="pw-home">
      <div className="pw-page-head">
        <span className="pw-page-title">工作台</span>
        <span className="pw-page-subtitle">AI 员工此刻在做什么，哪里需要你</span>
        <span style={{ flex: 1 }} />
        <button className="pw-btn pw-btn-primary" onClick={props.onGoBoard}>任务看板 →</button>
      </div>
      <div className="pw-home-body">
        <section className="pw-req">
          <textarea rows={2} value={req} onChange={(e) => setReq(e.target.value)} placeholder="把研发需求交给 Super-Worker：它会组建 AI 研发团队（架构 → 开发 → 审核 + 测试）并推进…" />
          <button className="pw-btn pw-btn-primary" disabled={busy} onClick={submitReq}>{busy ? '提交中…' : '交给主 bot 组队'}</button>
        </section>
        {notice ? <p className="pw-notice">{notice}</p> : null}

        <div className="pw-home-grid">
          <section>
            <h3 className="pw-section-title">需要你处理 <span className="pw-count">{needsYou.length}</span></h3>
            {needsYou.length === 0 ? <p className="pw-dim">没有受阻或待验收的任务，一切正常。</p> : needsYou.map((i) => (
              <Card key={i.id} id={i.id} title={i.title} sub={i.comments?.at(-1)?.text || ''}
                right={<span className={'pw-status pw-status-' + i.status}>{ISSUE_STATUS[i.status]}</span>} />
            ))}
          </section>
          <section>
            <h3 className="pw-section-title">正在执行 <span className="pw-count">{active.length}</span></h3>
            {active.length === 0 ? <p className="pw-dim">当前没有执行中的任务。</p> : active.map((r) => (
              <Card key={r.id} id={r.taskId} title={issueOf(r.taskId)?.title || r.taskId}
                sub={(r.botName || 'Bot') + ' · 第 ' + r.attempt + ' 次 · ' + elapsed(r.startedAt)}
                right={<span className="pw-live">{RUN_STATUS[r.status] || r.status}</span>} />
            ))}
          </section>
        </div>

        <section>
          <h3 className="pw-section-title">最近完成</h3>
          {recent.length === 0 ? <p className="pw-dim">还没有完成的执行。</p> : recent.map((r) => (
            <Card key={r.id} id={r.taskId} title={issueOf(r.taskId)?.title || r.taskId}
              sub={(r.botName || '') + (r.error ? ' · ' + r.error : '')}
              right={<span className="pw-dim">{when(r.finishedAt)} · {RUN_STATUS[r.status]}</span>} />
          ))}
        </section>

        {artifacts.length ? (
          <section>
            <h3 className="pw-section-title">最近交付物</h3>
            <div className="pw-artifacts">
              {artifacts.slice(0, 6).map((a) => <div className="pw-artifact" key={a.id || a.uri}><b>{a.name}</b><span className="pw-dim">{a.type} · {a.uri}</span></div>)}
            </div>
          </section>
        ) : null}
      </div>
      {open && wsId ? <TaskDrawer issueId={open} workspaceId={wsId} onClose={() => setOpen(null)} onChanged={() => void refresh()} /> : null}
    </div>
  )
}
