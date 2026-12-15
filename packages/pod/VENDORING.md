# dsh-bot 并入说明

来源：[aibot-fans/dsh-bot](https://github.com/aibot-fans/dsh-bot) · Apache-2.0 · 提交 `a9325273b08d98753189e2171bb2146dfe89e0b5 Thu Nov 12 07:52:45 2026 +0800`。

## 并入了什么
`packages/{domain,store,runtime,ui,bundle}` 的源码、测试与构建配置，**原样复制**；构建方式不变（tsdown）。

## 刻意没有并入的部分
| 部分 | 原因 |
|---|---|
| `vendor/comma-computer-use/`（Computer Use 小助手源码，AGPL-3.0） | 本项目商用，不引入 AGPL 代码。dsh-bot 运行时的 computer_use 工具在找不到小助手时会自动不可用。 |
| `packages/runtime/assets/bot-icons/` 原图标（CC BY-NC-SA 4.0，仅非商用） | 替换为自绘的通用 SVG 头像（同名规则 `<kind>.head.svg` / `<kind>.full.svg`）。 |
| `dev/`、`docs/`、`scripts/` | 演示剧本、截图与发版脚本，与运行无关。 |

## 对源码的改动
- **X（推特）集成已整体删除**（运行时 `src/x`、`src/aibot`、X 工具与 API、领域层的 X 规则与账号类型、存储层 aibot 表访问、界面上的 aibot/X 设置页与事件卡片），因为其依赖专有包 aibot-x-post（不允许再发布）。设置项 `aibotEnabled` / `xRules` 随之移除；数据库中已有的 aibot 表保留不再使用。- `packages/runtime/src/api/icons.ts`：图标文件由 `.webp` 改为 `.svg`，Content-Type 改为 `image/svg+xml`。
- **整合为单一「AI Worker」菜单**（`packages/ui`）：
  - `client/index.tsx`：侧栏入口标签 `dsh-bot` → `AI Worker`；
  - `client/views/Shell.tsx`、`views/side/Sidebar.tsx`：新增「流水线」「看板」两个视图及侧栏入口（视图代码在 `views/work/`）；
  - `client/views/work/PipelineView.tsx`：渲染 AI 研发流水线（数据来自 dsh-ai-worker 宿主 RPC）；
  - `client/views/work/BoardView.tsx`：渲染扩展版 task-board 暴露的完整看板组件；
  - `client/styles/theme.ts`：天蓝色主题（仅覆盖 `.pod-app` 内的强调色变量）。

## 仍然作为 npm 依赖引入的第三方
- `aibot-x-post`（读写 X，不开源，允许作为 dsh-bot 的一部分安装运行）、`jq-wasm`（MIT）、ProseMirror 系列（MIT）。许可见 NOTICE。

## 升级上游
1. 覆盖 `packages/dsh-bot/packages/*`（排除上表部分），更新 UPSTREAM_COMMIT。
2. 重新生成 `assets/bot-icons`（见本目录上一级的 README）并重新应用 icons.ts 的改动。
3. 根目录 `pnpm install && pnpm build && pnpm test`。
