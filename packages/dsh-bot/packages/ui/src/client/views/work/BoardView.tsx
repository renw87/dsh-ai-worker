import { useEffect, useState } from 'react'
import { ensureKanban, openKanban } from './kanban.ts'

/**
 * 看板视图：激活扩展版 task-board 的完整看板（五列、拖拽、右键、仪表盘、甘特图）。
 * 看板以全屏浮层形式出现（由其 apply 注册到 shell.overlay）；本组件只负责打开它，
 * 用户在看板里点关闭后给出重新打开的入口。
 */
export function BoardView(props: { readonly slots?: unknown }) {
  const [ready, setReady] = useState<boolean | null>(null)
  const [isOpen, setIsOpen] = useState<boolean | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    let unsubscribe: (() => void) | null = null
    void ensureKanban(props.slots).then(() => {
      if (!alive) return
      setReady(true)
      const store = (window as any).__AI_TEAM_BOARD_STORE__
      const sync = () => { if (alive) setIsOpen(!!store.open) }
      sync()
      store.listeners?.add(sync)
      unsubscribe = () => store.listeners?.delete(sync)
      openKanban()
    }).catch((e) => { if (alive) { setError(String(e && e.message || e)); setReady(false) } })
    return () => { alive = false; unsubscribe?.() }
  }, [props.slots])

  const hint = (text: string) => <div style={{ padding: 48, textAlign: 'center', color: 'var(--dsw-alias-label-tertiary,#98a1ad)' }}>{text}</div>
  if (ready === null) return hint('看板加载中…')
  if (!ready) return hint('看板加载失败：' + (error || '未知错误'))
  if (isOpen === false) {
    return (
      <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <button style={{ height: 30, padding: '0 14px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2,#d5dae1)', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer' }} onClick={openKanban}>重新打开看板</button>
      </div>
    )
  }
  return null
}
