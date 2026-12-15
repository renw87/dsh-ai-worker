# dsh-task-board

Agent 驱动的功能看板（Task Board）插件，面向 DeepSeek Harness（DSH）Web GUI。

把需求从「待立项 → 待执行 → 执行中 → 待验收 → 完成」的管线可视化，并能在看板内直接派发 DSH 子 agent 执行与验收卡片；验收通过后自动把实现分支合并回任务开始前的分支。

## 功能

- **五列看板**：待立项 / 待执行 / 执行中 / 待验收 / 完成，拖拽流转、右键菜单、搜索（`/`）、筛选（`F`）、新建（`C`）、详情编辑
- **Agent 流水线**：executor 在独立 `vk/<id>` worktree 分支实现 → 自动验收 agent（`acceptance`）独立验收 → 通过自动合并回基线分支（逐个串行，防冲突）、打回自动回待执行并重试
- **自动化**：⚙ 自动化面板统一管理 —— 自动执行（间隔轮询 + 并发数 1-10 + 推理模型/强度）与自动验收，参数共享
- **数据视图**：仪表盘（完成度 / 需要关注 / 进行中 / 优先级 / 贡献 / 近 14 天活动 / 标签 / 即将到期 / 进度预测 / 项目总结）、列表、标签管理
- **P3 视图**：甘特图（日/周/月时间轴、今天线、隐藏已完成）、节点模式（规划/开发/API·集成/验收/结果 生命周期节点）
- **可靠性**：状态文件乐观锁 + 跨进程写锁、60 秒健康扫描（执行子代理失活/超时自动打回、验收补派、合并失败重试）、进程重启自动恢复、汇报精简（完整报告落盘 `.dsh/kanban-reports/`，评论只给路径引用）
- **入口**：会话标题行 utilities（Session log 左侧）单个胶囊按钮，样式与 Session log 一致；全屏浮层打开看板

## 安装

```sh
dsh plugin --profile web add github:xuanlanwuta/dsh-task-board
```

安装后重启目标 profile（如 `launchctl kickstart -k gui/$(id -u)/com.deepseek-harness.web` 或等效方式），浏览器强刷（⌘⇧R）。看板入口出现在会话标题行右上角（Session log 左边）。

## 使用

1. 点「任务看板」按钮打开看板 → 左侧选择/创建工作区
2. 「＋ 新建需求」添加议题，拖到待执行
3. 顶部「⚙ 自动化」开启自动执行（含并发数、推理强度/模型）与自动验收
4. executor 独立分支实现 → 自动验收 → 通过自动合并、失败自动打回重试

数据保存在各工作区 `<workspace>/.dsh/kanban-state.json`；完整执行/验收报告在 `<workspace>/.dsh/kanban-reports/`。

## 开发

仓库结构：

```
src/index.js        host 半边（状态 RPC / 工具 / 派发 / 合并 / 健康扫描）
src/client/index.js browser 半边（看板 UI / slots 注入）
build.mjs           构建：src → lib（host 原样拷贝；client 包装为 __ModuleLoader__ 协议）
transform.mjs       仅内部：从本机 docs/ 权威源同步生成 src（依赖本机绝对路径，外部维护请直接改 src/）
cordis.patch.yml    bundle 组合补丁（插入插件行）
```

修改 `src/` 后重建并重启：

```sh
node build.mjs
# 重启目标 profile + 浏览器强刷
```

## 结构说明

- `lib/` 为构建产物，随仓库分发（安装无需构建）
- `exports["./client"]` 为浏览器半边，`dsh.client.platform: "web"`
- 无第三方运行时依赖：host 仅依赖 DSH 组合提供的服务（tools / webServer / fs / timer / subagents / agents / workspaceRegistry / agentDefaultModel / llm / shell）；client 仅使用平台模块表提供的 `react`

## License

MIT
