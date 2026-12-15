import { Fragment, useCallback, useEffect, useState } from 'react'

/**
 * 流水线视图：主 bot（Super-agent）建队执行的研发任务树。
 * 数据来自 ai-worker 宿主插件的 RPC（/dsh-ai-worker），主 bot 负责建队、拆计划、派活、验收。
 */

const RPC = new URL('dsh-ai-worker', document.baseURI).toString()
async function call(method: string, args?: unknown): Promise<any> {
  const res = await fetch(RPC, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, args: args ?? null }) })
  return res.json()
}

const STATUS: Record<string, string> = { queued: '排队', running: '进行中', waiting: '等你', review: '待验收', done: '完成', failed: '失败', paused: '已暂停', stopped: '已停止', cancelled: '已取消' }
const DOT: Record<string, string> = { queued: '#6f7ce8', running: '#f0bf00', waiting: '#f0bf00', review: '#22b889', done: '#00a558', failed: '#f34e52', paused: '#9aa4b2', stopped: '#9aa4b2', cancelled: '#9aa4b2' }

function useTick(ms: number): number {
  const [n, setN] = useState(0)
  useEffect(() => { const t = setInterval(() => setN((x) => x + 1), ms); return () => clearInterval(t) }, [ms])
  return n
}

export function PipelineView() {
  const tick = useTick(4000)
  const [list, setList] = useState<any[]>([])
  const [sel, setSel] = useState<string | null>(null)
  const [detail, setDetail] = useState<any>(null)
  const [title, setTitle] = useState('')
  const [desc, setDesc] = useState('')
  const [showNew, setShowNew] = useState(false)
  const [notice, setNotice] = useState('')

  const refresh = useCallback(async () => {
    const r = await call('team.listPipelines')
    if (r.ok) {
      setList(r.pipelines)
      if (!sel && r.pipelines.length) setSel(r.pipelines[0].id)
    } else setNotice(r.message || '')
  }, [sel])
  useEffect(() => { void refresh() }, [refresh, tick])
  useEffect(() => {
    if (!sel) { setDetail(null); return }
    let alive = true
    void call('team.getPipeline', { rootId: sel }).then((r) => { if (alive && r.ok) setDetail(r.pipeline) })
    return () => { alive = false }
  }, [sel, tick, list])

  const submit = async () => {
    if (!title.trim()) return
    const r = await call('team.submitRequirement', { title, description: desc })
    setNotice(r.ok ? '已交给主 bot，正在组队执行…' : r.message)
    if (r.ok) { setTitle(''); setDesc(''); setShowNew(false) }
    setTimeout(refresh, 1500)
  }

  const p = detail
  return (
    <div className="atp" style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '14px 20px 12px', borderBottom: '1px solid var(--dsw-alias-border-l1, #ececef)' }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 600 }}>研发流水线</div>
          <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary, #98a1ad)' }}>主 bot 组队执行：设计 → 开发 → 审核 + 测试</div>
        </div>
        <span style={{ flex: 1 }} />
        <button className="atp-btn primary" style={btnPrimary} onClick={() => setShowNew(!showNew)}>＋ 新建研发任务</button>
      </div>
      {notice ? <div style={{ margin: '12px 20px 0', padding: '8px 12px', borderRadius: 6, background: 'rgba(240,191,0,.14)', fontSize: 12.5 }}>{notice}</div> : null}
      {showNew ? (
        <div style={{ margin: '12px 20px 0', padding: 16, border: '1px solid var(--dsw-alias-border-l1, #ececef)', borderRadius: 10 }}>
          <div style={{ display: 'grid', gap: 10 }}>
            <input style={inputStyle} placeholder="需求标题，例如：开发用户权限管理模块" value={title} onChange={(e) => setTitle(e.target.value)} />
            <textarea style={{ ...inputStyle, minHeight: 72, resize: 'vertical' }} placeholder="需求描述：目标、范围、约束、交付物……" value={desc} onChange={(e) => setDesc(e.target.value)} />
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button style={btnStyle} onClick={() => setShowNew(false)}>取消</button>
              <button style={btnPrimary} disabled={!title.trim()} onClick={submit}>交给主 bot 执行</button>
            </div>
          </div>
        </div>
      ) : null}
      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
        <div style={{ width: 320, flex: 'none', borderRight: '1px solid var(--dsw-alias-border-l1, #ececef)', overflow: 'auto', padding: 8 }}>
          {list.length === 0 ? <div style={{ color: 'var(--dsw-alias-label-tertiary,#98a1ad)', textAlign: 'center', padding: 40, fontSize: 13 }}>还没有流水线<br />点右上角「新建研发任务」</div> : null}
          {list.map((it) => (
            <div key={it.id} onClick={() => setSel(it.id)} style={{ padding: '10px 12px', borderRadius: 8, cursor: 'pointer', marginBottom: 2, background: sel === it.id ? 'var(--dsw-alias-bg-layer-2,#f4f5f7)' : 'transparent', boxShadow: sel === it.id ? 'inset 2px 0 0 var(--dsw-alias-brand-primary,#1d222b)' : 'none' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ width: 8, height: 8, borderRadius: '50%', background: DOT[it.status] || '#9aa4b2', flex: 'none' }} />
                <span style={{ flex: 1, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.title}</span>
                <span style={tag}>{STATUS[it.status] || it.status}</span>
              </div>
              <div style={{ marginTop: 4, fontSize: 12, color: 'var(--dsw-alias-label-tertiary,#98a1ad)' }}>{it.done}/{it.total} 完成 · {it.ownerName || '主 bot'}</div>
            </div>
          ))}
        </div>
        <div style={{ flex: 1, minWidth: 0, overflow: 'auto', padding: '20px 24px' }}>
          {p ? (
            <Fragment>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ width: 8, height: 8, borderRadius: '50%', background: DOT[p.status] || '#9aa4b2' }} />
                <h1 style={{ fontSize: 17, fontWeight: 600, margin: 0, flex: 1 }}>{p.title}</h1>
                <span style={tag}>{STATUS[p.status] || p.status}</span>
              </div>
              {p.question ? <div style={{ marginTop: 12, padding: '8px 12px', borderRadius: 6, background: 'rgba(240,191,0,.14)', fontSize: 12.5 }}>主 bot 等你处理：{p.question.title}</div> : null}
              <div style={{ fontSize: 13, fontWeight: 600, margin: '18px 0 8px', color: 'var(--dsw-alias-label-secondary,#5a6472)' }}>子任务（{p.done}/{p.total}）</div>
              <div style={{ border: '1px solid var(--dsw-alias-border-l1,#ececef)', borderRadius: 10, overflow: 'hidden' }}>
                {p.children.map((c: any) => (
                  <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderTop: '1px solid var(--dsw-alias-border-l1,#ececef)' }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: DOT[c.status] || '#9aa4b2', flex: 'none' }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 500 }}>{c.title}</div>
                      <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary,#98a1ad)' }}>{c.ownerName || '未分配'}{c.deliverable ? ' · ' + c.deliverable : ''}</div>
                    </div>
                    <span style={tag}>{STATUS[c.status] || c.status}</span>
                  </div>
                ))}
              </div>
              {p.children.filter((c: any) => c.result && c.result.summary).length ? (
                <Fragment>
                  <div style={{ fontSize: 13, fontWeight: 600, margin: '18px 0 8px', color: 'var(--dsw-alias-label-secondary,#5a6472)' }}>交付物</div>
                  {p.children.filter((c: any) => c.result && c.result.summary).map((c: any) => (
                    <div key={c.id} style={{ marginBottom: 8, padding: '10px 12px', border: '1px solid var(--dsw-alias-border-l1,#ececef)', borderRadius: 8 }}>
                      <div style={{ fontWeight: 500, fontSize: 12.5, marginBottom: 4 }}>{c.title}</div>
                      <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', font: '12px/1.5 ui-monospace,Menlo,monospace', background: 'var(--dsw-alias-bg-layer-2,#f4f5f7)', borderRadius: 6, padding: '8px 10px', margin: 0, maxHeight: 200, overflow: 'auto' }}>{c.result.summary}</pre>
                    </div>
                  ))}
                </Fragment>
              ) : null}
              {p.messages && p.messages.length ? (
                <Fragment>
                  <div style={{ fontSize: 13, fontWeight: 600, margin: '18px 0 8px', color: 'var(--dsw-alias-label-secondary,#5a6472)' }}>团队动态</div>
                  <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-secondary,#5a6472)' }}>
                    {p.messages.slice(0, 12).map((m: any) => <div key={m.id} style={{ padding: '6px 0', borderBottom: '1px solid var(--dsw-alias-border-l1,#ececef)' }}><b>{m.author}</b>：{String(m.body).slice(0, 200)}</div>)}
                  </div>
                </Fragment>
              ) : null}
            </Fragment>
          ) : <div style={{ color: 'var(--dsw-alias-label-tertiary,#98a1ad)', textAlign: 'center', padding: 48 }}>选择左侧流水线查看详情</div>}
        </div>
      </div>
    </div>
  )
}

const tag: any = { fontSize: 11, padding: '1px 7px', borderRadius: 999, background: 'var(--dsw-alias-bg-layer-2,#f4f5f7)', color: 'var(--dsw-alias-label-secondary,#5a6472)', whiteSpace: 'nowrap' }
const btnStyle: any = { height: 28, padding: '0 12px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2,#d5dae1)', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 12.5, cursor: 'pointer' }
const btnPrimary: any = { ...btnStyle, background: 'var(--dsw-alias-button-primary-fill,#1d222b)', borderColor: 'transparent', color: 'var(--dsw-alias-label-primary-inverted,#fff)' }
const inputStyle: any = { padding: '8px 10px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2,#d5dae1)', background: 'var(--dsw-alias-bg-layer-1,#fff)', color: 'inherit', font: 'inherit', fontSize: 13 }
