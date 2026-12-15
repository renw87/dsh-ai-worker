# DSH AI 员工平台（dsh-task-board × dsh-bot × dsh-ai-worker）

一个组合包装齐三部分：**dsh-task-board**（任务账本，扩展版）、**dsh-bot**（AI 员工运行时，源码并入）、**dsh-ai-worker**（我们自研的编排层）。编排层补上两者之间缺失的协作与管理能力：
任务规划、Bot 选择与委派、独立 worktree 执行、审核/测试/返工闭环、执行记录与交付物、24×7 调度与故障恢复。

> 核心原则：**Task 是工作管理单元，Bot 是职责承担者，Agent Run 是实际执行单元。** 三者分别由
> dsh-task-board（issue）、dsh-bot（Bot）、本插件的 Task Runtime（TaskRun）承担，互不混用。

## 目录结构

```
.
├── package.json / pnpm-workspace.yaml / cordis.patch.yml   组合包 dsh-ai-worker-bundle
├── packages/
│   ├── task-board/      dsh-task-board 扩展版（MIT，上游原样 + 8 处小改动，见 PATCHES.md）
│   ├── dsh-bot/         aibot-fans/dsh-bot 源码并入（Apache-2.0；剔除 AGPL 与非商用素材，见 VENDORING.md）
│   └── ai-team/         编排插件 dsh-ai-worker（Apache-2.0，自研）
│       ├── src/index.js        宿主入口（cordis 插件：inject/apply）
│       ├── src/store.js        TaskRun / TaskStep / TaskEvent / Artifact / 流水线 / 配置
│       ├── src/registry.js     Bot Registry（读取 ctx.pod.bots → BotProfile，按角色匹配）
│       ├── src/planner.js      Task Planner（静态模板 + 校验规整）
│       ├── src/llm-planner.js  LLM 拆解需求（DSH 子代理，失败回退模板）
│       ├── src/workflow.js     Workflow Engine（父/子任务、FINISH_TO_START 依赖、返工）
│       ├── src/adapter.js      Bot Execution Adapter（worktree + ctx.pod.createTask）
│       ├── src/runtime.js      Task Runtime（Scheduler / Worker / Run Manager / Recovery）
│       ├── src/tools.js        主会话工具 ai_worker_* 与 Bot 会话工具 create_subtask
│       ├── src/rpc.js          浏览器半边的 RPC（/dsh-ai-worker）
│       ├── src/client/index.js 浏览器半边（AI Worker面板）
│       └── test/               单元测试 + 端到端冒烟测试
```

## 架构

```
Task Center（dsh-task-board 扩展版，唯一任务账本：issue = Task）
        │ ctx.kanban（读写议题、claim、状态流转、外部执行器钩子）
        ▼
dsh-ai-worker 编排插件
  Task Planner ──► Workflow Engine ──► Bot Registry
                                        │ 按角色选择 Bot（架构师/开发/审核/测试）
                                        ▼
                   Task Runtime：Scheduler → Worker（并发/租约）→ Run Manager → Recovery
                                        │ Bot Execution Adapter
                                        │   execute / getStatus / cancel / getResult
                                        ▼
                   Bot Runtime（dsh-bot：ctx.pod）—— Bot 身份、记忆、会话、看门狗
                                        │ 独立 git worktree（at/<任务id>）+ Shell + 工具
                                        ▼
                   结果回传 Task Runtime → 看板状态 / 评论 / 交付物 → 解锁下游任务
```

模块边界与设计文档一致：看板负责展示与账本，编排层负责规划分配，Task Runtime 负责调度/运行/恢复，
dsh-bot 负责 Bot 人设与记忆，DSH 负责 Agent 执行循环。

## 安装

要求：Node ≥ 24、pnpm、DSH ≥ 0.2.1-rc.2 且 < 0.3.0。组合包已内置 dsh-bot，**不需要**单独安装它。

```sh
# 1. 如果之前装过上游 dsh-task-board 或 @aibot_fans/dsh-bot，先移除（同名插件只能装一个）
dsh plugin --profile web remove dsh-task-board
dsh plugin --profile web remove @aibot_fans/dsh-bot

# 2. 构建并以 link: 方式安装本组合包
pnpm install && pnpm build && pnpm test
dsh plugin --profile web add link:/绝对路径/dsh-task&bot

# 3. 重启 web profile，浏览器强刷
```

验证：侧栏出现「AI Worker」和 dsh-bot 入口，会话标题行出现「任务看板」按钮；AI Worker页面顶部显示「看板已连接」「dsh-bot · N 个 Bot」。
首次使用请在 dsh-bot 面板创建几个 Bot（名称/角色带「架构师 / 开发 / 审核 / 测试」即可被自动匹配）。

### 关于 dsh-bot 的并入方式
dsh-bot 源码按固定提交复制到 `packages/dsh-bot/`（Apache-2.0），**业务代码未改动**，便于以后整体覆盖升级。因为本项目商用：
- 未并入 AGPL-3.0 的 Computer Use 小助手（运行时该功能自动不可用）；
- 把仅限非商用的鲸鱼娘图标替换为自绘的通用 SVG 头像。
详见 `packages/dsh-bot/VENDORING.md`。

## 使用

### 面板
1. 点侧栏「AI Worker」→ 选择工作区 → 「＋ 新建任务」。页面使用 DSH 原生设计令牌，深浅色自动适配。
2. 模式选「流水线」：自动创建父任务 + 子任务（架构设计 → 开发 → 代码审核 + 自动化测试），也可用 LLM 规划子任务。
3. 子任务按依赖顺序自动交给对应 Bot；右侧可查看每次执行（Bot、分支、dsh-bot 任务、步骤、汇报）、事件与交付物。
4. ⚙ 设置：验收方式（自动/人工）、全局与单 Bot 并发、最大尝试、返工上限、审核通过后是否自动合并、角色映射。

### 在对话里下任务（主会话工具）
- `ai_worker_create_pipeline`：拆解需求并创建流水线
- `ai_worker_create_task` / `ai_worker_create_subtask`：单个任务 / 父任务下加子任务（统一入口 `create_subtask`）
- `ai_worker_list_bots`、`ai_worker_list_tasks`、`ai_worker_task_status`、`ai_worker_cancel`

### Bot 委派
Bot 会话里注册了 `create_subtask` 工具：Bot 可以把工作交给其他 Bot，但任务先进入看板账本，再由 Task Runtime 调度；
Bot 无法绕过账本创建"正式"任务。Bot 之间的即时协作仍可用 dsh-bot 自身的能力。

## 执行流程与状态映射

| 看板状态 | 含义 |
|---|---|
| backlog | 等待前置任务（blockedBy 未完成） |
| todo | 可执行，等待调度（并发/依赖就绪后 claim） |
| in_progress | 某个 Bot 正在执行（run.executor = bot） |
| blocked | Bot 等待你的输入（在 dsh-bot 任务对话里回答后自动恢复）、失败达上限、或被取消 |
| in_review | 验收方式为"人工"时，开发/设计任务交付后等待人工验收 |
| done | 交付完成；所有子任务完成后父任务自动完成 |

dsh-bot 任务状态 → TaskRun：queued→QUEUED，running→RUNNING，waiting/paused→WAITING_INPUT，review→WAITING_APPROVAL（视为已交付），
done→SUCCEEDED，failed→FAILED，stopped/cancelled→CANCELLED。

审核 Bot 的汇报约定：第一行 `STATUS: done|failed`，第二行 `VERDICT: pass|fail`。fail 时自动创建返工任务 + 复审任务（上限 `maxReworks`）。

## 可靠性
- 每个 TaskRun 有唯一 id、租约（`leaseSec`）与心跳；dsh-bot 任务有进展即续租。
- 进程重启后 1.5 秒内执行恢复扫描：进行中的 Run 重新对账 dsh-bot 任务状态；终态写回只对"活动 Run"生效，不会重复应用。
- 超过一个租约无进展的 Run 记为失败并按 `maxAttempts` 重试；dsh-bot 自身仍负责其会话级恢复。
- 交付物（设计文档 / 代码差异 / 审核报告 / 测试报告）写入 `<工作区>/.dsh/ai-worker-reports/`，数据库只保存引用。

## 数据位置
- 任务：`<工作区>/.dsh/kanban-state.json`（上游看板，未改格式，仅新增字段）
- 执行记录/事件/交付物/配置：`<工作区>/.dsh/ai-worker-state.json`
- 报告：`<工作区>/.dsh/ai-worker-reports/`
- 代码任务 worktree：`<工作区同级目录>/<工作区名>-at-<任务id>`，分支 `at/<任务id>`（成功后移除 worktree，保留分支）

## 与设计文档的对应

| 设计项 | 实现 |
|---|---|
| 统一 Assignee（assigneeType/assigneeId） | task-board P1–P3 |
| Bot Registry / 自动选 Bot | registry.js（按角色关键词或固定映射） |
| Task Center 唯一账本、委派先入账本 | task-board P4/P6 + tools.js `create_subtask` |
| Bot 执行适配器接口 | adapter.js（execute/getStatus/cancel/getResult） |
| Bot 身份与任务 Session 分离、每任务独立 worktree | adapter.ensureWorktree + dsh-bot 每任务独立会话 |
| 并发三层（全局 / 单 Bot） | runtime.capacityFor + 面板设置 |
| 七个核心实体 | Task/Dependency = 看板 issue；BotProfile = registry；TaskRun/Step/Event/Artifact = store.js |
| 研发流程（设计→开发→审核+测试→返工→交付） | workflow.js + runtime.finishRun（返工闭环、人工验收边界） |
| 24×7 调度与恢复（租约、检查点、幂等写回） | runtime.js tick/reconcile/finishRun |
| 阶段四：主动工作、Routine、多岗位 | 未实现（预留：Bot 记忆由 dsh-bot 承担，可在此基础上增加例程） |

## 已验证范围
- 单元测试 + 端到端冒烟（mock dsh-bot）：设计→开发→审核+测试→交付、返工闭环、重试上限、等待输入/恢复/取消、租约失活判定。
- 在隔离的 DSH_HOME 中用 **DSH 0.2.2-rc.5 真实加载**：两个宿主插件激活、RPC 可用、看板状态落盘、无 dsh-bot 时 Bot 任务转为受阻并提示。
- 真实加载过程中修正了三处只在真实宿主上才会暴露的兼容性问题：cordis `inject` 不支持 `{required, optional}`（改为数组 + `ctx.get()`）；DSH ≥ 0.2.2 的 shell 执行器只有 `resolve()/execute()`（上游的 `shell.run()` 已不存在，上游原版在新版 DSH 上状态无法落盘）；全新工作区首次持久化时 `.dsh/` 不存在导致建锁失败。
- **未验证**：与真实 dsh-bot + 模型的完整闭环（隔离环境无模型凭据）。首次安装后请先跑一个简单需求确认四个接口：Bot 会话创建、指定 Bot 执行、结果回传、多任务并发。

## 已知限制
- dsh-bot 的任务会话固定在 Pod 工作区（`~/Pod`），本插件通过 brief 指定 worktree 的绝对路径来隔离代码任务；不修改 dsh-bot。
- 审核结论依赖 Bot 遵循 `VERDICT:` 汇报约定（有自然语言回退解析）。
- 审核通过后默认**不**自动合并到基线分支（可在设置中开启）；不向生产环境发布。
- 测试在非 git 工作区退化为无 worktree 执行。

## 许可证
- 自研代码（packages/ai-worker、根组合包）：Apache-2.0
- packages/task-board：MIT 上游的扩展副本（保留原 LICENSE）
- packages/dsh-bot：Apache-2.0 上游的源码副本；已剔除 AGPL 与非商用素材，第三方声明见其 NOTICE
