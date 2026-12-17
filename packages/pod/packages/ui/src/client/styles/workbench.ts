/**
 * AI Worker 工作台视觉系统（依据 ui-ux-pro-max 检索：Flat Design + Inter + 天蓝 #0284C7）。
 * 只作用于 .pod-app 内部与 .kb-overlay；全部使用语义 token，浅色/深色自动适配。
 */
export const WORKBENCH_CSS = `
.pod-app {
  --pw-primary: #0284c7; --pw-primary-hover: #0369a1;
  --pw-primary-soft: rgba(2,132,199,.10); --pw-primary-softer: rgba(2,132,199,.06);
  --pw-primary-ring: rgba(2,132,199,.35); --pw-accent-text: #0369a1;
  --pw-surface: #ffffff; --pw-surface-soft: #f4f9fc;
  --pw-border: #e0f0f8; --pw-border-strong: #c8e2ef;
  --pw-text: #0f172a; --pw-text-secondary: #475569; --pw-text-tertiary: #7c8b9a;
  --pw-radius: 10px; --pw-radius-lg: 14px;
  --pw-shadow-card: 0 1px 2px rgba(15,23,42,.04); --pw-shadow-lift: 0 4px 14px -4px rgba(2,132,199,.16);
  --pw-ease: 150ms ease;
  font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  font-feature-settings: 'tnum' 1, 'cv05' 1;
}
.pod-theme-dark.pod-app {
  --pw-primary: #4ea7fc; --pw-primary-hover: #7dc0fd;
  --pw-primary-soft: rgba(78,167,252,.16); --pw-primary-softer: rgba(78,167,252,.09);
  --pw-primary-ring: rgba(78,167,252,.45); --pw-accent-text: #8cc6ff;
  --pw-surface: #1b2336; --pw-surface-soft: #161d2c;
  --pw-border: #2b3752; --pw-border-strong: #3a4a6e;
  --pw-text: #e6edf7; --pw-text-secondary: #94a3b8; --pw-text-tertiary: #64748b;
  --pw-shadow-card: none; --pw-shadow-lift: 0 4px 14px -4px rgba(0,0,0,.5);
}
.pod-app .pod-button-primary, .pod-app .pod-send { background: var(--pw-primary); border-color: var(--pw-primary); color: #fff; border-radius: 8px; font-weight: 600; transition: background var(--pw-ease), border-color var(--pw-ease); }
.pod-app .pod-button-primary:hover:not(:disabled), .pod-app .pod-send:hover:not(:disabled) { background: var(--pw-primary-hover); border-color: var(--pw-primary-hover); color: #fff; }
.pod-app button { transition: background var(--pw-ease), color var(--pw-ease), border-color var(--pw-ease), box-shadow var(--pw-ease); }
.pod-app :focus-visible { outline: 2px solid var(--pw-primary); outline-offset: 1px; }
.pod-app a, .pod-app .pod-link { color: var(--pw-accent-text); }
.pod-app .pod-side { background: var(--pw-surface-soft); border-right: 1px solid var(--pw-border); }
.pod-app .pod-side-top { padding: 4px 4px 14px; margin-bottom: 4px; border-bottom: 1px solid var(--pw-border); }
.pod-app .pod-side-brand { font-size: 15px; font-weight: 700; letter-spacing: -.01em; color: var(--pw-text); white-space: nowrap; }
.pod-app .pod-side-brand .pod-round { background: var(--pw-primary); color: #fff; }
.pod-app .pod-side-top { flex-wrap: wrap; }
.pod-app .pod-side-subtitle { flex: 0 0 100%; margin: 2px 0 0 2px; font-size: 11.5px; font-weight: 400; color: var(--pw-text-tertiary); letter-spacing: .02em; white-space: nowrap; }
.pod-app .pod-side-section { color: var(--pw-text-tertiary); font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; }
.pod-app .pod-side-row { border-radius: 8px; min-height: 38px; transition: background var(--pw-ease), color var(--pw-ease); }
.pod-app .pod-side-row:hover { background: var(--pw-primary-softer); }
.pod-app .pod-side-row-title { color: var(--pw-text-secondary); }
.pod-app .pod-side-item-active, .pod-app .pod-side-item-active:hover { background: var(--pw-primary-soft); box-shadow: inset 2px 0 0 var(--pw-primary); }
.pod-app .pod-side-item-active .pod-side-row-title { color: var(--pw-accent-text); font-weight: 600; }
.pod-app .pod-side-badge { background: var(--pw-primary); color: #fff; border-radius: 999px; font-weight: 600; }
.pod-app .pod-side-bottom { border-top: 1px solid var(--pw-border); }
.pod-app .pod-conn-open { background: var(--pw-primary); }
.pod-app .pw-page-head { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; padding: 14px 20px 12px; border-bottom: 1px solid var(--pw-border); background: var(--pw-surface); }
.pod-app .pw-page-title { font-size: 16px; font-weight: 700; letter-spacing: -.01em; color: var(--pw-text); }
.pod-app .pw-page-subtitle { font-size: 12px; color: var(--pw-text-tertiary); }
.pod-app .pw-page-body { flex: 1; min-height: 0; overflow: hidden; }
.pod-app .kb-inline { --kb-accent: var(--pw-primary); --kb-accent-hover: var(--pw-primary-hover); --kb-accent-soft: var(--pw-primary-soft); }
.kb-overlay { --kb-accent: #0284c7; --kb-accent-hover: #0369a1; --kb-accent-soft: #e8f2ff; }
.pod-app .kb-inline .kb-board, .kb-overlay .kb-board { font-family: Inter, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif; }
.pod-app .kb-inline .kb-col, .kb-overlay .kb-col { background: var(--pw-surface-soft, #f4f9fc); border-radius: 12px; }
.pod-app .kb-inline .kb-col-title, .kb-overlay .kb-col-title { font-size: 12px; font-weight: 700; letter-spacing: .02em; color: var(--pw-text-secondary, #475569); }
.pod-app .kb-inline .kb-card, .kb-overlay .kb-card { background: var(--pw-surface, #fff); border: 1px solid var(--pw-border, #e0f0f8); border-radius: 10px; box-shadow: var(--pw-shadow-card); transition: border-color 150ms ease, box-shadow 150ms ease, transform 150ms ease; }
.pod-app .kb-inline .kb-card:hover, .kb-overlay .kb-card:hover { border-color: var(--pw-border-strong, #c8e2ef); box-shadow: var(--pw-shadow-lift); transform: translateY(-1px); }
.pod-app .kb-inline .kb-card:focus-visible, .kb-overlay .kb-card:focus-visible { outline: 2px solid var(--pw-primary); outline-offset: 1px; }
.pod-app .kb-inline .kb-card-title, .kb-overlay .kb-card-title { font-weight: 600; line-height: 1.45; color: var(--pw-text, #0f172a); }
.pod-app .kb-inline .kb-card-id, .kb-overlay .kb-card-id { color: var(--pw-text-tertiary, #7c8b9a); font-size: 11px; font-variant-numeric: tabular-nums; }
.pod-app .kb-inline .kb-chip, .kb-overlay .kb-chip { border-radius: 6px; font-size: 11px; font-weight: 500; white-space: nowrap; }
.pod-app .kb-inline .kb-btn, .kb-overlay .kb-btn { border-radius: 8px; transition: background 150ms ease, border-color 150ms ease, color 150ms ease; }
.pod-app .kb-inline .kb-btn-primary, .kb-overlay .kb-btn-primary { background: var(--pw-primary, #0284c7); border-color: var(--pw-primary, #0284c7); }
.pod-app .kb-inline .kb-btn-primary:hover:not(:disabled), .kb-overlay .kb-btn-primary:hover:not(:disabled) { background: var(--pw-primary-hover, #0369a1); border-color: var(--pw-primary-hover, #0369a1); }
.pod-app .kb-inline .kb-modal-box, .kb-overlay .kb-modal-box { border-radius: 14px; box-shadow: 0 24px 60px -20px rgba(15,23,42,.35); }
.pod-app .kb-inline .kb-ws-item-active, .kb-overlay .kb-ws-item-active { background: var(--pw-primary-soft); color: var(--pw-accent-text); }
.pod-app .pod-mention, .pod-app .pod-mention-active { color: var(--pw-accent-text); background: var(--pw-primary-soft); }
.pod-app ::selection { background: rgba(2,132,199,.22); }
@media (prefers-reduced-motion: reduce) { .pod-app *, .kb-overlay * { transition: none !important; animation: none !important; } .pod-app .kb-inline .kb-card:hover, .kb-overlay .kb-card:hover { transform: none; } }

/* ---------------- 工作台首页 ---------------- */
.pod-app .pw-home { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--pw-surface-soft); }
.pod-app .pw-home-body { flex: 1; overflow-y: auto; padding: 16px 20px 24px; display: flex; flex-direction: column; gap: 18px; max-width: 1080px; width: 100%; margin: 0 auto; box-sizing: border-box; }
.pod-app .pw-home-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; align-items: start; }
@media (max-width: 900px) { .pod-app .pw-home-grid { grid-template-columns: 1fr; } }
.pod-app .pw-section-title { font-size: 13px; font-weight: 700; color: var(--pw-text); margin: 0 0 8px; display: flex; align-items: center; gap: 8px; }
.pod-app .pw-count { font-size: 11px; font-weight: 600; color: var(--pw-accent-text); background: var(--pw-primary-soft); border-radius: 999px; padding: 1px 8px; }
.pod-app .pw-card { display: block; width: 100%; text-align: left; background: var(--pw-surface); border: 1px solid var(--pw-border); border-radius: var(--pw-radius); box-shadow: var(--pw-shadow-card); padding: 10px 12px; margin-bottom: 8px; cursor: pointer; position: relative; transition: border-color var(--pw-ease), box-shadow var(--pw-ease), transform var(--pw-ease); }
.pod-app .pw-card:hover { border-color: var(--pw-border-strong); box-shadow: var(--pw-shadow-lift); transform: translateY(-1px); }
.pod-app .pw-card:focus-visible { outline: 2px solid var(--pw-primary); outline-offset: 1px; }
.pod-app .pw-card-title { font-size: 13.5px; font-weight: 600; color: var(--pw-text); line-height: 1.45; padding-right: 76px; }
.pod-app .pw-card-sub { margin-top: 4px; font-size: 12px; color: var(--pw-text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pod-app .pw-card-right { position: absolute; top: 10px; right: 12px; font-size: 11px; }
.pod-app .pw-dim { color: var(--pw-text-tertiary); font-size: 12px; }
.pod-app .pw-status { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--pw-primary-soft); color: var(--pw-accent-text); white-space: nowrap; }
.pod-app .pw-status-blocked { background: rgba(220,38,38,.10); color: #dc2626; }
.pod-app .pw-status-in_review { background: rgba(202,138,4,.12); color: #a16207; }
.pod-app .pw-status-done { background: rgba(22,163,74,.12); color: #15803d; }
.pod-app .pw-status-in_progress { background: var(--pw-primary-soft); color: var(--pw-accent-text); }
.pod-app .pw-live { color: var(--pw-accent-text); font-weight: 600; font-size: 11px; }
.pod-app .pw-req { display: flex; gap: 10px; align-items: flex-end; background: var(--pw-surface); border: 1px solid var(--pw-border); border-radius: var(--pw-radius-lg); padding: 12px; box-shadow: var(--pw-shadow-card); }
.pod-app .pw-req textarea { flex: 1; font: inherit; font-size: 13px; line-height: 1.6; resize: vertical; border: 1px solid var(--pw-border); border-radius: 8px; padding: 8px 10px; background: var(--pw-surface-soft); color: var(--pw-text); }
.pod-app .pw-req textarea:focus { outline: 2px solid var(--pw-primary-ring); border-color: var(--pw-primary); }
.pod-app .pw-notice { margin: 0; font-size: 12.5px; color: var(--pw-accent-text); }
.pod-app .pw-btn { font: inherit; font-size: 12.5px; font-weight: 600; padding: 6px 14px; border-radius: 8px; border: 1px solid var(--pw-border-strong); background: var(--pw-surface); color: var(--pw-text-secondary); cursor: pointer; white-space: nowrap; }
.pod-app .pw-btn:hover:not(:disabled) { border-color: var(--pw-primary); color: var(--pw-accent-text); }
.pod-app .pw-btn-primary { background: var(--pw-primary); border-color: var(--pw-primary); color: #fff; }
.pod-app .pw-btn-primary:hover:not(:disabled) { background: var(--pw-primary-hover); border-color: var(--pw-primary-hover); color: #fff; }
.pod-app .pw-btn:disabled { opacity: .6; cursor: default; }
.pod-app .pw-artifacts { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 8px; }
.pod-app .pw-artifact { display: flex; flex-direction: column; gap: 2px; background: var(--pw-surface); border: 1px solid var(--pw-border); border-radius: 8px; padding: 8px 12px; font-size: 12.5px; }

/* ---------------- 任务抽屉 ---------------- */
.pod-app .pw-drawer-mask { position: fixed; inset: 0; z-index: 1100; background: rgba(15,23,42,.35); display: flex; justify-content: flex-end; }
.pod-app .pw-drawer { width: min(560px, 94vw); height: 100%; background: var(--pw-surface); border-left: 1px solid var(--pw-border); box-shadow: -16px 0 48px -24px rgba(15,23,42,.35); display: flex; flex-direction: column; }
.pod-app .pw-drawer-head { display: flex; align-items: flex-start; gap: 12px; padding: 16px 18px 12px; border-bottom: 1px solid var(--pw-border); }
.pod-app .pw-drawer-title { font-size: 16px; font-weight: 700; color: var(--pw-text); line-height: 1.4; }
.pod-app .pw-drawer-meta { display: flex; align-items: center; gap: 10px; margin-top: 6px; font-size: 12px; color: var(--pw-text-secondary); flex-wrap: wrap; }
.pod-app .pw-icon-btn { margin-left: auto; flex: none; width: 28px; height: 28px; border-radius: 8px; border: 0; background: transparent; color: var(--pw-text-tertiary); cursor: pointer; font-size: 14px; }
.pod-app .pw-icon-btn:hover { background: var(--pw-primary-softer); color: var(--pw-text); }
.pod-app .pw-drawer-actions { display: flex; gap: 8px; padding: 10px 18px 0; }
.pod-app .pw-tabs { display: flex; gap: 4px; padding: 10px 18px 0; border-bottom: 1px solid var(--pw-border); }
.pod-app .pw-tab { font: inherit; font-size: 12.5px; font-weight: 600; padding: 6px 12px 8px; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--pw-text-tertiary); cursor: pointer; }
.pod-app .pw-tab-active { color: var(--pw-accent-text); border-bottom-color: var(--pw-primary); }
.pod-app .pw-drawer-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 18px 20px; }
.pod-app .pw-drawer-body h4 { font-size: 12px; font-weight: 700; color: var(--pw-text-secondary); margin: 14px 0 8px; }
.pod-app .pw-desc { font-size: 13px; line-height: 1.7; color: var(--pw-text); white-space: pre-wrap; }
.pod-app .pw-list { margin: 0; padding-left: 18px; font-size: 12.5px; line-height: 1.8; color: var(--pw-text-secondary); }
.pod-app .pw-comment { padding: 8px 0; border-bottom: 1px solid var(--pw-border); }
.pod-app .pw-comment-head { display: flex; gap: 8px; align-items: baseline; font-size: 12px; }
.pod-app .pw-comment-text { margin-top: 3px; font-size: 12.5px; line-height: 1.65; color: var(--pw-text); white-space: pre-wrap; }
.pod-app .pw-run { border: 1px solid var(--pw-border); border-radius: var(--pw-radius); padding: 10px 12px; margin-bottom: 10px; background: var(--pw-surface-soft); }
.pod-app .pw-run-head { display: flex; align-items: center; gap: 8px; font-size: 12.5px; flex-wrap: wrap; }
.pod-app .pw-run-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--pw-text-tertiary); flex: none; }
.pod-app .pw-run-RUNNING { background: var(--pw-primary); }
.pod-app .pw-run-SUCCEEDED { background: #16a34a; }
.pod-app .pw-run-FAILED { background: #dc2626; }
.pod-app .pw-run-WAITING_INPUT { background: #ca8a04; }
.pod-app .pw-summary { margin-top: 6px; font-size: 12px; line-height: 1.6; color: var(--pw-text-secondary); white-space: pre-wrap; }
.pod-app .pw-step { margin-top: 4px; font-size: 12px; color: var(--pw-text-secondary); }
.pod-app .pw-error { color: #dc2626; font-size: 12.5px; margin: 6px 0; }
.pod-app .pw-drawer-form { border-top: 1px solid var(--pw-border); padding: 14px 18px 16px; display: flex; flex-direction: column; gap: 8px; background: var(--pw-surface-soft); }
.pod-app .pw-drawer-form h4 { margin: 0; font-size: 13px; color: var(--pw-text); }
.pod-app .pw-drawer-form textarea, .pod-app .pw-drawer-form select { font: inherit; font-size: 12.5px; border: 1px solid var(--pw-border-strong); border-radius: 8px; padding: 8px 10px; background: var(--pw-surface); color: var(--pw-text); }
.pod-app .pw-check { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--pw-text-secondary); }
.pod-app .pw-form-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }

/* ---------------- 看板可读性（C） ---------------- */
.pod-app .kb-inline .kb-col { border-top: 2px solid transparent; }
.pod-app .kb-inline .kb-col:nth-child(1) { border-top-color: #94a3b8; }
.pod-app .kb-inline .kb-col:nth-child(2) { border-top-color: #6366f1; }
.pod-app .kb-inline .kb-col:nth-child(3) { border-top-color: var(--pw-primary); }
.pod-app .kb-inline .kb-col:nth-child(4) { border-top-color: #ca8a04; }
.pod-app .kb-inline .kb-col:nth-child(5) { border-top-color: #16a34a; }
.pod-app .kb-inline .kb-card { border-left: 3px solid transparent; }
.pod-app .kb-inline .kb-card[data-priority='urgent'], .kb-overlay .kb-card[data-priority='urgent'] { border-left-color: #dc2626; }
.pod-app .kb-inline .kb-card[data-priority='high'], .kb-overlay .kb-card[data-priority='high'] { border-left-color: #ea580c; }
.pod-app .kb-inline .kb-assignee { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--pw-text-secondary); }
.pod-app .kb-inline .kb-avatar { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border-radius: 50%; background: var(--pw-primary-soft); color: var(--pw-accent-text); font-size: 10px; font-weight: 700; flex: none; }
.pod-app .pw-compact .kb-card { padding: 6px 8px !important; }
.pod-app .pw-compact .kb-card-meta { display: none !important; }
.pod-app .pw-compact .kb-card-title { font-size: 12px !important; }
.pod-app .pw-compact .kb-col { padding: 6px !important; }
.pod-app .pw-plan { margin: 10px 18px 0; padding: 10px 12px; border: 1px solid var(--pw-border); border-radius: var(--pw-radius); background: var(--pw-surface-soft); }
.pod-app .pw-plan-head { display: flex; align-items: center; gap: 8px; font-size: 13px; margin-bottom: 6px; flex-wrap: wrap; }
.pod-app .pw-plan .pw-list { margin: 6px 0 0; }
`
