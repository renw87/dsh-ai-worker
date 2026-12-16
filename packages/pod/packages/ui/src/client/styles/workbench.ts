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
`
