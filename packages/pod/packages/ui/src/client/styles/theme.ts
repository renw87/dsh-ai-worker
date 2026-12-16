import { WORKBENCH_CSS } from './workbench.ts'
/** 「AI Worker」主题：以天蓝色为主色。只作用于 .pod-app 内部，不影响 DSH 其他页面。 */
export const THEME_CSS = WORKBENCH_CSS + `
.pod-app {
  --dsw-alias-brand-primary: #1687f8;
  --dsw-alias-brand-primary-invert: #ffffff;
  --dsw-alias-brand-text: #ffffff;
  --dsw-alias-button-primary-fill: #1687f8;
  --dsw-alias-link: #1687f8;
  --pod-info: #1687f8;
  --pod-working: #1687f8;
  --pod-owner-bubble: #1687f8;
  --pod-mention: #1687f8;
  --pod-line: var(--dsw-alias-border-l2);
}
/* 主按钮、发送按钮 */
.pod-app .pod-button-primary { background: #1687f8; color: #fff; border-color: #1687f8; }
.pod-app .pod-button-primary:hover:not(:disabled) { background: #0f6fe0; color: #fff; border-color: #0f6fe0; }
.pod-app .pod-send { background: #1687f8; color: #fff; border-color: #1687f8; }
.pod-app .pod-send:hover:not(:disabled) { background: #0f6fe0; border-color: #0f6fe0; }
/* 侧栏：选中的 bot / 群聊、底部导航、未读徽标 */
.pod-app .pod-side-item-active { background: rgba(22, 135, 248, .12); color: #0f6fe0; }
.pod-app .pod-side-item-active .pod-side-row-title { color: #0f6fe0; font-weight: 600; }
.pod-app .pod-side-row:hover, .pod-app .pod-side-item:hover { background: rgba(22, 135, 248, .08); }
.pod-app .pod-side-badge { background: #1687f8; color: #fff; }
.pod-app .pod-conn-open { background: #1687f8; }
/* 链接、@提及、选中的标签页/筛选片、文本选区 */
.pod-app a, .pod-app .pod-link { color: #1687f8; }
.pod-app .pod-mention, .pod-app .pod-mention-active { color: #0f6fe0; background: rgba(22, 135, 248, .12); }
.pod-app .pod-nav-tab-active, .pod-app .pod-chip-active { background: rgba(22, 135, 248, .12); color: #0f6fe0; }
.pod-app ::selection { background: rgba(22, 135, 248, .25); }
.pod-app :focus-visible { outline-color: #1687f8; }
/* 深色模式用稍亮的天蓝 */
.pod-theme-dark.pod-app { --dsw-alias-brand-primary: #4ea7fc; --dsw-alias-link: #4ea7fc; --pod-info: #4ea7fc; --pod-working: #4ea7fc; }
.pod-theme-dark.pod-app .pod-side-item-active { background: rgba(78, 167, 252, .18); color: #8cc6ff; }
.pod-theme-dark.pod-app .pod-side-item-active .pod-side-row-title { color: #8cc6ff; }
/* 侧栏品牌名：AI Worker 一行显示，不换行 */
.pod-app .pod-side-brand { white-space: nowrap; font-size: 14px; }
/* 设置弹窗：硬性限制在视口内，任何内部内容都不能把它撑宽 */
.pod-app .pod-settings, .pod-settings { width: min(960px, calc(100vw - 32px)) !important; max-width: calc(100vw - 32px) !important; box-sizing: border-box; }
.pod-settings > * { min-width: 0; }
.pod-settings-nav { flex: none; width: 190px; max-width: 40%; }
.pod-settings-body { flex: 1 1 0; min-width: 0; max-width: 100%; overflow-x: hidden; overflow-y: auto; }
.pod-settings-section { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.pod-settings-row { flex-wrap: wrap; }
.pod-settings-row > * { min-width: 0; max-width: 100%; }
.pod-settings-control .pod-input:not(.pod-input-number):not(.pod-input-time) { max-width: 100%; box-sizing: border-box; }
/* 嵌入中间栏的看板（inline 模式）：不 fixed、不遮罩、填满中间栏 */
.pod-app .kb-inline { display: flex; align-items: stretch; justify-content: stretch; width: 100%; height: 100%; min-height: 0; padding: 0; background: transparent; }
.pod-app .kb-inline .kb-board { width: 100%; max-width: none; height: 100%; min-height: 0; border: 0; border-radius: 0; box-shadow: none; background: var(--kb-bg); }
/* 嵌入的看板浮层也跟随天蓝 */
.kb-overlay { --kb-accent: #1687f8; --kb-accent-hover: #0f6fe0; --kb-accent-soft: #e8f2ff; }
`
