import * as React from 'react'

/**
 * 按需加载扩展版 task-board 的客户端包并激活它（当前 DSH 外壳不会主动激活这类
 * 传统 __ModuleLoader__ 包）。激活后它会：注册对话标题行的「任务看板」按钮与全屏浮层，
 * 并在 window 上暴露 __AI_WORKER_BOARD__ / __AI_WORKER_BOARD_OPEN__ / __AI_WORKER_BOARD_STORE__。
 *
 * 包地址来自启动清单，必须按页面 baseURI 解析（站点可能部署在 /dsh/ 这样的前缀下，
 * 用根路径会拿到 nginx 的 404 HTML → "Unexpected token '<'"）。
 */
let loading: Promise<boolean> | null = null

// plain-interval timer for the self-loaded board (no host timer service in this bundle)
const timer = {
  interval: (fn: () => void, ms: number) => { const t = setInterval(fn, ms); return () => clearInterval(t) },
  timeout: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); return () => clearTimeout(t) },
}

export function ensureKanban(slots: unknown, workspaces?: unknown, uiWorkspace?: unknown): Promise<boolean> {
  const w = window as any
  if (w.__AI_WORKER_BOARD__) return Promise.resolve(true)
  if (loading) return loading
  loading = (async () => {
    const entry = ((w.__DSH_BOOT__ || {}).entries || []).find((e: any) => e.id === 'dsh-task-board')
    if (!entry) throw new Error('启动清单里没有 dsh-task-board')
    const url = new URL(entry.url, document.baseURI).toString()
    const res = await fetch(url)
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const code = await res.text()
    if (!/^s*(window.)?__ModuleLoader__/.test(code) && code.trimStart().startsWith('<')) throw new Error('拿到的不是脚本（HTML）: ' + url)
    let captured: any
    const saved = w.__ModuleLoader__
    w.__ModuleLoader__ = { load: (m: any) => { captured = m }, create: saved?.create, mode: saved?.mode, pendingQueue: saved?.pendingQueue }
    try { new Function(code)() } finally { w.__ModuleLoader__ = saved }
    if (!captured) throw new Error('看板包没有注册模块')
    const mod = captured.factory((name: string) => (name === 'react' ? React : undefined))
    mod.apply({ get: (n: string) => (n === 'slots' ? slots : n === 'workspaces' ? workspaces : n === 'uiWorkspace' ? uiWorkspace : n === 'timer' ? timer : undefined), slots, workspaces, uiWorkspace, effect: (fn: () => unknown) => fn() })
    if (!w.__AI_WORKER_BOARD__) throw new Error('看板包激活后未暴露组件')
    return true
  })().catch((e) => { loading = null; throw e })
  return loading
}

export function openKanban(): void {
  try { (window as any).__AI_WORKER_BOARD_OPEN__?.(true) } catch { /* ignore */ }
}
