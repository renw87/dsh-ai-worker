import { useCallback, useEffect, useState } from 'react'
import { callWorker, ISSUE_STATUS, RUN_STATUS, when, elapsed } from './api.ts'
import { useApp } from '../../state/app.ts'

type Props = { readonly issueId: string; readonly workspaceId: string; readonly onClose: () => void; readonly onChanged?: () => void }
type Tab = 'overview' | 'runs' | 'artifacts'

/** 任务抽屉：概览（状态/验收/评论）、执行时间线、交付物，以及「纠偏」「打回重做」。 */
export function TaskDrawer({ issueId, workspaceId, onClose, onChanged }: Props) {
  const app = useApp()
  const [tab, setTab] = useState<Tab>('overview')
  const [data, setData] = useState<any>(null)
  const [error, setError] = useState('')
  const [mode, setMode] = useState<null | 'steer' | 'rework'>(null)
  const [text, setText] = useState('')
  const [principle, setPrinciple] = useState('')
  const [principles, setPrinciples] = useState<any[]>([])
  const [saveRule, setSaveRule] = useState(false)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    const r = await callWorker('getTaskDetail', { workspaceId, issueId })
    if (r.ok) setData(r); else setError(r.message || '加载失败')
  }, [issueId, workspaceId])
  useEffect(() => { void refresh() }, [refresh])
  useEffect(() => { callWorker('getPrinciples').then((r: any) => setPrinciples(r.principles || [])).catch(() => {}) }, [])
  useEffect(() => { const h = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h) }, [onClose])

  const issue = data?.issue
  const runs = (data?.runs || []) as any[]
  const artifacts = (data?.artifacts || []) as any[]
  const running = issue && issue.status === 'in_progress' && issue.run?.status === 'running'
  const finished = issue && ['done', 'blocked', 'in_review'].includes(issue.status)
  const isBot = issue?.assigneeType === 'bot'

  const submit = async () => {
    if (!text.trim()) { setError('请写一句具体要求'); return }
    setBusy(true)
    const out = mode === 'steer'
      ? await callWorker('steer', { workspaceId, issueId, principle: principle || null, text, saveRule })
      : await callWorker('rework', { workspaceId, issueId, reason: text, principle: principle || null, saveRule })
    setBusy(false)
    if (out.ok) { setMode(null); setText(''); setError(''); await refresh(); onChanged?.() } else setError(out.message || '操作失败')
  }

  return (
    <div className="pw-drawer-mask" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <aside className="pw-drawer" role="dialog" aria-label="任务详情">
        <header className="pw-drawer-head">
          <div style={{ minWidth: 0 }}>
            <div className="pw-drawer-title">{issue?.title || issueId}</div>
            <div className="pw-drawer-meta">
              <span className={'pw-status pw-status-' + (issue?.status || 'todo')}>{ISSUE_STATUS[issue?.status] || issue?.status}</span>
              {issue?.assignee ? <span>{issue.assignee}</span> : null}
              <span className="pw-dim">{issueId}</span>
            </div>
          </div>
          <button className="pw-icon-btn" aria-label="关闭" onClick={onClose}>✕</button>
        </header>
        <div className="pw-drawer-actions">
          {data?.projectRoomId ? <button className="pw-btn" onClick={() => { onClose(); app.openRoom(data.projectRoomId) }}>打开项目群</button> : null}
        </div>
        {isBot && (running || finished) ? (
          <div className="pw-drawer-actions">
            {running ? <button className="pw-btn" onClick={() => { setMode('steer'); setError('') }}>纠偏</button> : null}
            {finished ? <button className="pw-btn" onClick={() => { setMode('rework'); setError('') }}>打回重做</button> : null}
            {issue?.status === 'blocked' ? <button className="pw-btn" title="核心交付已完成、仅附加验证无法执行时，由你判定完成" onClick={async () => { if (!window.confirm('人工验收通过？未完成的验证项将被视为已接受。')) return; const out = await callWorker('acceptManually', { workspaceId, issueId, note: '人工验收通过' }); setError(out.ok ? '' : out.message || '操作失败'); await refresh(); onChanged?.() }}>人工验收通过</button> : null}
            {issue?.status === 'done' ? <button className="pw-btn" title="把任务分支推到远端并生成 PR 链接，由你在 PR 里决定是否合并（不自动并 master）" onClick={async () => { const out = await callWorker('createMergeRequest', { workspaceId, issueId }); if (out.ok && out.url) { window.open(out.url, '_blank'); setError('') } else setError(out.message || '发起合并请求失败'); await refresh(); onChanged?.() }}>发起合并请求</button> : null}
          </div>
        ) : null}
        {issue?.taskType === 'requirement' && data?.plan ? (
          <div className="pw-plan">
            <div className="pw-plan-head">
              <b>计划</b>
              {data.plan.clarify?.length ? <span className="pw-status pw-status-blocked">待澄清</span> : !data.plan.confirmedAt ? <span className="pw-status pw-status-in_review">待确认</span> : <span className="pw-status pw-status-done">已确认</span>}
              <span style={{ flex: 1 }} />
              {!data.plan.confirmedAt && issue.status === 'in_review' ? <button className="pw-btn pw-btn-primary" disabled={busy} onClick={async () => { setBusy(true); const out = await callWorker('confirmPlan', { workspaceId, issueId }); setBusy(false); setError(out.ok ? '' : out.message || '确认失败'); await refresh(); onChanged?.() }}>确认计划，生成子任务并建群</button> : null}
              {!data.plan.confirmedAt || issue.status === 'blocked' ? <button className="pw-btn" disabled={busy} onClick={async () => { setBusy(true); const out = await callWorker('replan', { workspaceId, issueId }); setBusy(false); setError(out.ok ? '' : out.message || '操作失败'); await refresh(); onChanged?.() }}>重新规划</button> : null}
            </div>
            {data.plan.summary ? <p className="pw-desc">{data.plan.summary}</p> : null}
            {data.plan.clarify?.length ? <div className="pw-error">需要你澄清：{data.plan.clarify.join('；')}（在评论里回答后把任务移回待执行）</div> : null}
            <ol className="pw-list">
              {(data.plan.subtasks || []).map((s: any, i: number) => <li key={i}>{s.title} <span className="pw-dim">[{s.type}{s.stack ? '/' + s.stack : ''}]{s.dependsOn?.length ? ' · 依赖 ' + s.dependsOn.join(',') : ''}</span></li>)}
            </ol>
            {data.children?.length ? <p className="pw-dim">已生成 {data.children.length} 个子任务，在「任务看板」中查看执行状态。</p> : null}
          </div>
        ) : null}
        <nav className="pw-tabs">
          {([['overview', '概览'], ['runs', '执行记录'], ['artifacts', '交付物']] as const).map(([k, label]) => (
            <button key={k} className={'pw-tab' + (tab === k ? ' pw-tab-active' : '')} onClick={() => setTab(k)}>{label}{k === 'runs' && runs.length ? ' ' + runs.length : k === 'artifacts' && artifacts.length ? ' ' + artifacts.length : ''}</button>
          ))}
        </nav>
        <div className="pw-drawer-body">
          {error ? <p className="pw-error">{error}</p> : null}
          {tab === 'overview' && issue ? (
            <>
              {issue.description ? <p className="pw-desc">{issue.description}</p> : null}
              {(issue.acceptanceCriteria || []).length ? (
                <section><h4>验收标准</h4><ul className="pw-list">{(issue.acceptanceCriteria as string[]).map((c, i) => <li key={i}>{c}</li>)}</ul></section>
              ) : null}
              <section><h4>评论（{issue.comments?.length || 0}）</h4>
                {(issue.comments || []).length === 0 ? <p className="pw-dim">还没有评论；写评论会转达给正在执行的 Bot。</p> :
                  (issue.comments as any[]).slice().reverse().map((c, i) => (
                    <div className="pw-comment" key={i}><div className="pw-comment-head"><b>{c.who}</b><span className="pw-dim">{when(c.at)}</span></div><div className="pw-comment-text">{c.text}</div></div>
                  ))}
              </section>
            </>
          ) : null}
          {tab === 'runs' ? (
            runs.length === 0 ? <p className="pw-dim">还没有执行记录</p> : runs.map((r) => (
              <div className="pw-run" key={r.id}>
                <div className="pw-run-head">
                  <span className={'pw-run-dot pw-run-' + r.status} />
                  <b>第 {r.attempt} 次 · {r.botName || r.botId}</b>
                  <span className="pw-dim">{RUN_STATUS[r.status] || r.status}</span>
                  <span className="pw-dim" style={{ marginLeft: 'auto' }}>{when(r.startedAt)}{r.finishedAt ? ' → ' + when(r.finishedAt) : '（进行中 ' + elapsed(r.startedAt) + '）'}</span>
                </div>
                {r.error ? <div className="pw-error">{r.error}</div> : null}
                {r.result?.summary ? <div className="pw-summary">{r.result.summary}</div> : null}
                {(r.steps || []).map((s: any, i: number) => <div className="pw-step" key={i}><span className="pw-dim">{s.status === 'done' ? '✓' : '·'}</span> {s.name}</div>)}
              </div>
            ))
          ) : null}
          {tab === 'artifacts' ? (
            artifacts.length === 0 ? <p className="pw-dim">暂无交付物</p> : artifacts.map((a) => (
              <div className="pw-artifact" key={a.id || a.uri}><b>{a.name}</b><span className="pw-dim">{a.type} · {a.uri}</span></div>
            ))
          ) : null}
        </div>
        {mode ? (
          <div className="pw-drawer-form">
            <h4>{mode === 'steer' ? '纠偏：发送到正在执行的 Bot' : '打回重做：在原会话里重做'}</h4>
            <textarea rows={3} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={mode === 'steer' ? '例如：先复现再修，修完贴出真实测试输出' : '例如：没有处理空值；期望所有接口对 null 入参返回 400'} />
            <select value={principle} onChange={(e) => setPrinciple(e.target.value)}>
              <option value="">不附工程原则</option>
              {principles.map((p) => <option key={p.key} value={p.key}>{p.zh}</option>)}
            </select>
            <label className="pw-check"><input type="checkbox" checked={saveRule} onChange={(e) => setSaveRule(e.target.checked)} />同时保存为团队规则</label>
            <div className="pw-form-actions">
              <button className="pw-btn" disabled={busy} onClick={() => setMode(null)}>取消</button>
              <button className="pw-btn pw-btn-primary" disabled={busy} onClick={submit}>{busy ? '发送中…' : mode === 'steer' ? '发送纠偏' : '打回并重新执行'}</button>
            </div>
          </div>
        ) : null}
      </aside>
    </div>
  )
}
