import { useEffect, useState } from 'react'
import { ensureKanban } from './kanban.ts'

/**
 * 看板视图：把扩展版 task-board 的完整看板**嵌入**「AI Worker」中间栏（inline 模式），
 * 保留上游全部功能（五列、拖拽、右键、仪表盘、甘特图），不弹全屏浮层。
 * 对话标题行的「任务看板」按钮仍然打开全屏浮层版本，互不影响。
 */
export function BoardView(props: { readonly slots?: unknown; readonly workspaces?: unknown; readonly uiWorkspace?: unknown }) {
  const [ready, setReady] = useState<boolean | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [Comp, setComp] = useState<any>(null)
  const [compact, setCompact] = useState(false)

  useEffect(() => {
    let alive = true
    void ensureKanban(props.slots, props.workspaces, props.uiWorkspace).then(() => {
      if (!alive) return
      setReady(true)
      const B = (window as any).__AI_WORKER_BOARD__
      if (B) setComp(() => B)
    }).catch((e) => { if (alive) { setError(String(e && e.message || e)); setReady(false) } })
    return () => { alive = false }
  }, [props.slots])

  if (ready === null) return <div style={{ padding: 48, textAlign: 'center', color: 'var(--dsw-alias-label-tertiary,#98a1ad)' }}>看板加载中…</div>
  if (!ready) return <div style={{ padding: 48, textAlign: 'center', color: 'var(--dsw-alias-label-tertiary,#98a1ad)' }}>看板加载失败：{error || '未知错误'}</div>
  if (!Comp) return <div style={{ padding: 48, textAlign: 'center', color: 'var(--dsw-alias-label-tertiary,#98a1ad)' }}>看板组件未就绪</div>
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div className="pw-page-head">
        <span className="pw-page-title">任务看板</span>
        <span className="pw-page-subtitle">AI 员工的任务、执行与交付 · 点开任务可纠偏或打回重做</span>
        <span style={{ flex: 1 }} />
        <button className="pw-btn" onClick={() => setCompact((v) => !v)}>{compact ? '宽松视图' : '紧凑视图'}</button>
      </div>
      <div className={'pw-page-body' + (compact ? ' pw-compact' : '')}><Comp inline /></div>
    </div>
  )
}
