# dsh-task-board 扩展说明（相对上游的改动）

上游：[xuanlanwuta/dsh-task-board](https://github.com/xuanlanwuta/dsh-task-board) · MIT License ·
基线提交 `23b40cc4ec74ac5221ceb9b2bf05587ad2a5272f`（见同目录 UPSTREAM_COMMIT）。

本目录是上游源码的**原样副本 + 一组小而明确的扩展**，目的是让 dsh-ai-worker（Task Runtime → Bot Execution Adapter）
能把任务交给指定的 dsh-bot Bot 执行，而看板仍然是唯一的任务账本。浏览器半边（src/client/index.js）未改动。

## 设计原则

- Task 是工作管理单元：议题仍是看板里的 issue，状态机、持久化、健康扫描全部沿用上游。
- 不引入第二套任务表：编排插件通过这里暴露的 `ctx.kanban` 服务读写 issue。
- 向后兼容：没有安装 dsh-ai-worker 时，行为与上游一致；`assigneeType` 缺省即通用 Agent 执行。

## 改动清单（全部在 src/index.js，均带 `[ai-worker extension]` 注释）

| # | 位置 | 改动 |
|---|------|------|
| P1 | `issueView` | 议题视图新增 `assigneeType` / `assigneeId` / `taskType` / `acceptanceCriteria` |
| P2 | `kanban.createIssue` | 接受 `assigneeType`(`agent`\|`bot`)、`assigneeId`、`taskType`、`acceptanceCriteria`、`blockedBy`；`status: 'todo'` 可直接进入待执行 |
| P3 | `kanban.updateIssue` | 允许更新 `assignee` / `assigneeType` / `assigneeId` |
| P4 | `runBatchLoop` | `assigneeType === 'bot'` 的议题不再交给通用 executor，而是调用外部执行器钩子；由编排插件自己决定何时 claim（并发受限时议题留在 todo）。父子/依赖关系不再阻止它们进入调度（依赖由编排插件管理）。没有注册执行器时议题转为 blocked 并评论提示。 |
| P5 | `healthScan` | `run.executor === 'bot'` 的执行中议题跳过"子代理失活"检查（dsh-ai-worker 自己做租约/恢复） |
| P8 | `withFileLock` / `persist` | **稳健性修复**：① 建锁前先 `mkdir -p <ws>/.dsh`（全新工作区首次持久化时目录不存在会导致锁超时、状态丢失）；② shell 无法建锁时退化为无锁写入（同进程已由 store.queue 串行化）；③ `fs.writeText` 原子写失败（如临时目录跨设备 EXDEV）时回退为 shell 写入 |
| P7 | `runShell()` 辅助函数 | **兼容性修复**：DSH ≥ 0.2.2 的 shell 执行器只有 `resolve()/execute()`（返回句柄，`result()` 解析为 ShellRunResult），上游使用的 `shell.run()` 已不存在，会导致状态文件无法落盘。所有 shell 调用改经 `runShell()`，两种接口都归一化为 `{ exitCode, stdout, stderr }` |
| P9 | `src/client/index.js` 的 `call()` | **兼容性修复**：RPC 地址由根路径 `/dsh-task-board` 改为相对 `document.baseURI` 解析，否则在带路径前缀的部署（如 `https://host/dsh/`）下请求会打到不存在的地址 |
| P11 | `src/client/index.js` 样式 | 主题改为天蓝色：`--kb-accent/-hover/-soft` 默认值改为 `#1687f8/#0f6fe0/#e8f2ff`；左侧工作区选中边框与主按钮阴影由写死的橘红 `rgba(255,114,54,…)` 改为基于 `--kb-accent` 的 `color-mix`，使主题覆盖全局生效 |
| P10 | `src/client/index.js` 末尾 | 额外把完整看板组件 `Board` 挂到 `window.__AI_WORKER_BOARD__`，供「AI Worker」工作台（pod-ui）的看板视图复用；**原有的标题行按钮与浮层入口保留不变** |
| P6 | 文件末尾 | `ctx.provide('kanban', api)`：暴露 `storeOf / mutate / getIssue / listIssues / createIssue / updateIssue / moveIssue / setStatus / claimForBot / comment / setExternalExecutor / workspaceOf / listWorkspaces` 等 |
| P12 | `ctx.webServer.register({ kind: 'exact', path: '/dsh-task-board/export.csv' })` | **CSV 导出**：GET 按工作区把未归档议题导出为 CSV 文件，详见下文「P12 导出接口契约」；只读，不改状态文件 |

### P12 导出接口契约

**路由**：`GET /dsh-task-board/export.csv?workspaceId=<id>`，`kind: 'exact'`，与现有 RPC 通道（`POST /dsh-task-board`）并列注册在 `ctx.webServer.register`。只读：通过 `storeOf(workspaceId)` 取状态，不写 `.dsh/kanban-state.json`。

**成功响应（200）** 响应头：

| 头 | 值 |
|---|---|
| `Content-Type` | `text/csv; charset=utf-8` |
| `Content-Disposition` | `attachment; filename="issues-<workspaceId>.csv"`（`<workspaceId>` 原样填入请求中的值） |
| `Cache-Control` | `no-store` |

正文 = `U+FEFF` BOM + 表头 + 每条未归档任务一行（`archivedAt` 为 null 的 issue）。

- 表头固定为 `id,标题,状态,类型,负责人,创建时间`，列顺序不可变。
- 列取值：

  | 列 | 取值 |
  |---|---|
  | id | `issue.id` |
  | 标题 | `issue.title` |
  | 状态 | `issue.status` 原始键（`backlog` / `todo` / `in_progress` / `in_review` / `blocked` / `done` / `canceled`），不做中文映射 |
  | 类型 | `issue.taskType`，为 null 时输出空串 |
  | 负责人 | `issue.assignee` 为非空字符串时取之，否则取 `issue.assigneeId`（都为空则空串） |
  | 创建时间 | `issue.createdAt` 原样（ISO 8601 字符串） |

- 行序：按 `createdAt` 升序；`createdAt` 相同按 `id` 升序，保证输出稳定。
- 编码：UTF-8；字段含 `"`、`,`、`\r`、`\n` 时按 RFC 4180 用双引号包裹并把内部 `"` 写成两个 `"`，否则不加引号；行尾统一 `\r\n`，表头与最后一行之后也有 `\r\n`。
- 无任务：正文 = BOM + 表头 + `\r\n`，不含数据行。

**错误响应**（`Content-Type: application/json`，`Cache-Control: no-store`，正文沿用 RPC 通道的 `{ ok: false, message }` 形态）：

| 情况 | 状态码 | 正文 |
|---|---|---|
| `workspaceId` 缺失，或 `workspaceRegistry.get(workspaceId)` 取不到工作区 | 400 | `{"ok":false,"message":"invalid workspaceId"}` |
| 请求方法不是 GET（含 HEAD、POST） | 405，并带 `Allow: GET` | `{"ok":false,"message":"method not allowed"}` |

**实现提示**：`workspaceId` 用 `new URL(req.url, 'http://localhost').searchParams.get('workspaceId')` 读取并 `trim()`；解析 `req.url` 抛错按 400 处理。浏览器侧下载链接按 P9 的规则相对 `document.baseURI` 解析（`new URL('dsh-task-board/export.csv?…', document.baseURI)`），以兼容带路径前缀的部署。

## 升级上游时

1. 用新版本覆盖 `src/`、`build.mjs`、`package.json`（保留本包的 name/version/description）。
2. 搜索 `[ai-worker extension]`，按上表重新应用 6 处改动。
3. 运行根目录 `pnpm test`（端到端冒烟测试会加载本插件的宿主半边）。
