# dsh-ai-worker — DSH AI 员工平台

把 DSH 变成一个由 AI 员工组成的研发团队：你提需求，**主 bot 组建团队、拆分任务、分派给各岗位 Bot 执行**，所有任务、执行过程和交付物都在**一个看板**里管理，任务可以 24×7 运行并在重启后自动恢复。

> 核心原则：**Task 是工作管理单元，Bot 是职责承担者，Run 是实际执行单元。**
> 一个任务 ↔ 一个 dsh-bot 任务 ↔ **一个会话**（再次执行、重启恢复都在原会话里继续）。

## 组成

| 组件 | 作用 | 来源 |
|---|---|---|
| **任务看板** `dsh-task-board` | 唯一的任务账本：五列看板、拖拽、筛选、评论、交付物引用；Bot 任务由 AI Worker 接管执行 | 上游 MIT，扩展 11 处（见 `packages/task-board/PATCHES.md`） |
| **AI Worker** `dsh-ai-worker` | 编排层：Bot 注册表、任务调度与派发、执行记录（Run/Step/Event/Artifact）、租约与重启恢复、会话复用、对话工具 | 自研，Apache-2.0 |
| **dsh-bot**（`packages/pod`） | Bot 身份、记忆、会话、团队协作、看门狗；提供「AI Worker」工作台界面 | 上游 Apache-2.0 源码并入，剔除 AGPL/非商用素材（见 `packages/pod/VENDORING.md`） |

三者打包为**一个组合包**（`dsh-ai-worker-bundle`，即本仓库根目录），安装后侧栏只有一个入口 **「AI Worker」**。

## 界面

- **侧栏「AI Worker」**（天蓝色主题，深浅色自适应）：
  - **团队**：Bot 列表、单聊、群组（含内置的「AI 研发团队」群）、记忆、设置
  - **任务看板**：嵌入中间栏的完整看板（每 3 秒自动刷新）——所有任务的状态、执行记录（每次尝试、Bot、dsh-bot 任务）与交付物都在这里查看；右上角「⚙ 执行设置」配置验收方式、并发、重试、开发门禁与返工上限
- **对话右上角「任务看板」按钮**：在任意会话中打开全屏看板，默认选中**当前会话所属的工作区**（下拉已锁定）。

## 安装

要求：Node ≥ 24、pnpm、DSH ≥ 0.2.1-rc.2 且 < 0.3.0。

```sh
# 1. 克隆仓库
git clone https://github.com/<你的账号>/dsh-ai-worker.git && cd dsh-ai-worker

# 2. 若装过上游 dsh-task-board 或 @aibot_fans/dsh-bot，先移除（同名插件只能装一个）
dsh plugin --profile web remove dsh-task-board
dsh plugin --profile web remove @aibot_fans/dsh-bot

# 3. 构建并以 link: 方式安装本组合包（已内置 dsh-bot，不必单独安装）
pnpm install && pnpm build && pnpm test
dsh plugin --profile web add link:"$(pwd)"

# 4. 重启 web profile，然后关闭并重新打开浏览器标签页
```

验证：侧栏出现「AI Worker」；打开后底部显示「看板已连接」「dsh-bot · N 个 Bot」。首次启动会自动创建 **AI 研发团队**（研发负责人、架构师、开发工程师、代码审核员、测试工程师）。

## 使用

**方式一：把需求交给主 bot 拆分（推荐用于较大需求）** — 在看板「＋ 新建需求」时勾选「作为一个需求交给主 bot 拆分成子任务」，拖到待认领。流程：

1. **规划**：主 bot 先复述目标与完成判定，给出改进建议，再按「可独立验证的交付单元 + 技术栈」拆分子任务（前后端都涉及时：接口契约 → 后端实现 ‖ 前端实现 → 联调测试 → 代码审核）。
2. **待澄清**：需求信息不足时，主 bot 在评论里逐条提问，任务标为受阻；你回答后移回待认领即可重新规划。
3. **待确认**：计划就绪后任务进入待验收，评论里列出目标、建议与子任务；在任务详情点「确认计划」或「重新规划」。
4. **执行**：确认后子任务落回看板，带父任务、依赖、岗位与验收标准——无依赖的进入待认领，有依赖的进入待立项，前置完成后自动放行；子任务全部完成后需求自动完成。

**方式二：直接创建单个任务** — 不勾选需求选项即可；AI Worker 按任务类型自动匹配岗位 Bot（设计→架构师、开发→开发工程师、审核→审核员、测试→测试工程师）。也可在任务详情里手动指定 Bot。

**方式三：交给主 bot 组队（对话）** — 在主对话里对 Super-Worker 说需求（或使用 `ai_worker_submit_requirement` 工具），主 bot 会用「AI 研发团队」建队、拆分子任务并在 dsh-bot 的群组里协调执行。

**在对话中下达**（agent 工具）：`ai_worker_create_task`、`ai_worker_list_tasks`、`ai_worker_task_status`、`ai_worker_cancel`、`ai_worker_list_bots`、`ai_worker_submit_requirement`。

**看板状态**

| 状态 | 含义 |
|---|---|
| 待立项 | 等待前置任务完成（依赖未满足） |
| 待执行 | 可执行，调度器会在并发允许时认领 |
| 执行中 | 某个 Bot 正在执行 |
| 受阻 | Bot 在等你回答 / 被看门狗停下 / 失败达上限 / 已取消 |
| 待验收 | 验收方式为「人工」时，交付后等待人工验收 |
| 完成 | 交付完成 |

**执行设置**（任务看板右上角「⚙ 执行设置」）：验收方式（自动/人工）、全局并发、每个 Bot 并发、最大尝试次数、重试退避、**开发门禁命令**（如 `pnpm test`：开发/测试任务汇报完成后由 AI Worker 在任务 worktree 中自动运行，不通过不算完成）、门禁超时、自动返工上限。

## 运行机制

- **调度**：每 10 秒扫描待执行的 Bot 任务，依赖满足且并发允许时认领并派给 dsh-bot；看板的「移到待执行」也会立即触发。
- **一会话一任务**：首次执行创建 dsh-bot 任务；**再次执行复用原任务**（dsh-bot 的 retry 在原会话继续）；重启时**接管**仍在运行的任务并让 dsh-bot 在原会话恢复；执行账本用 Node 原生文件读写，重启后不丢失。
- **可靠性**：租约 + 心跳判断失活（活跃会话视为存活）；失败按退避重试（默认 1/4/8 分钟），达上限后受阻等待人工；dsh-bot 看门狗停止的任务保留原会话并标为受阻，由你决定继续或取消。
- **四层门禁**：
  - 需求门禁：主 bot 的计划必须每个子任务都有可判定的验收标准，且依赖关系无环、子任务 key 不重复，否则自动退回重规划（一次），仍不合格交人工；
  - 设计门禁：接口契约先由架构师产出，作为前后端实现共同的依赖；
  - 开发门禁：客观检查命令（测试/lint），由 AI Worker 在任务 worktree 中执行（没有 worktree 的任务在工作区内执行），结果写入执行记录；未配置命令时开发/测试任务不会直接完成，而是以「未经自动验证」进入待验收；
  - 交付门禁：每个任务完成时生成 **验收报告**（验收项、Bot 验证证据、审核结论、门禁结果、交付物）；验收项只有在门禁通过或独立审核通过时才打勾，否则结论为「未验证」。
- **独立审核**：审核/测试任务检出的是被审任务自己的分支（不是主工作区当前代码）；被审任务的执行 Bot 不能担任审核员，没有其他可用 Bot 时受阻等待人工。
- **自动返工**：代码审核 `VERDICT: fail` 时自动创建「返工」任务（交原开发 Bot，附审核意见）和「复审」任务（依赖返工），有次数上限，超过后交给人工；审核报告没有明确结论时不按通过处理，而是受阻等待人工判断。
- **暂停/继续**：对话中 `ai_worker_pause` 或 RPC `team.pauseRun/resumeRun`，在原会话中暂停或继续，不新建会话。
- **报告契约**：Bot 的完整报告必须包含「验证证据」「决策记录」「未验证项」三节；看板评论引用报告路径。
- **报告契约**：Bot 的完整报告必须包含「验证证据」「决策记录」「未验证项」三节；看板评论引用报告路径。
- **代码隔离**：开发/测试任务在 Pod 工作区内的独立 git worktree（分支 `at/<任务id>`）执行，避免跨工作区写入触发审批卡死；有上游开发任务时，新分支从上游任务分支起步，审核/测试任务检出被审任务的分支；成功后移除 worktree、保留分支。Bot 在 worktree 中可使用 shell（git、安装依赖、构建、测试）——dsh web 对外开放时上游 dsh-bot 默认禁用 shell，本插件为**任务会话**默认开启（团队设置「对外开放时允许任务使用 shell」可关闭）；DSH 自身的沙箱与审批照常生效。
- **交付物**：Bot 汇报写入 `.dsh/ai-worker-reports/`，看板评论引用路径；执行记录、事件、交付物索引保存在 `.dsh/ai-worker-state.json`。
- **执行者规则**：主管（Super-Worker）负责规划与编排，不作为执行者；任务按类型派给岗位 Bot。
- **工程纪律**：内置 Lauren Tan 的 pstack 工程原则（24 条，按岗位写入 Bot 人设与任务说明）：完成判定必须可判 Pass/Fail、交付附真实证据、可逆操作不等人、修根因、独立 worktree。对话中可用 `ai_worker_steer` 按原则名对正在执行的任务一句话纠偏；Bot 真正卡住时汇报 `STATUS: stuck`，任务标为受阻等待人工而不是盲目重试。
- **团队守则 `AGENTS.md`**：位于 Pod 工作区 `ai-worker/AGENTS.md`，自动注入每个 Bot 的任务说明，是团队经验的沉淀处（可手工编辑）。
- **自进化回路**：任务执行失败、审核不通过或卡住时，自动请主 bot 复盘——守则类教训直接追加到 `AGENTS.md`，测试/脚本/人设类只给出建议由你决定；同一条教训出现第二次就应固化为测试、检查脚本或门禁。

## 目录结构

```
.
├── package.json / pnpm-workspace.yaml / cordis.patch.yml   组合包（插入看板、AI Worker、pod 三组插件行）
├── packages/
│   ├── task-board/   任务看板（上游扩展版）
│   ├── ai-worker/    编排插件（宿主）：store / registry / runtime / adapter / team-template / tools / rpc
│   └── pod/          dsh-bot 源码并入（domain / store / runtime / ui）
└── README.md
```

## 开发

```sh
pnpm build        # 构建三个包到 lib/
pnpm test         # 单元测试 + 端到端冒烟（真实宿主代码 + 模拟 dsh-bot）
# 修改后重启 web profile，并重新打开浏览器标签页
```

- 看板改动清单：`packages/task-board/PATCHES.md`；dsh-bot 改动与剔除项：`packages/pod/VENDORING.md`。
- 升级上游：覆盖对应 `src/`，按文档重新应用扩展点，运行 `pnpm test`。

## 开源与许可

本项目以 **Apache License 2.0** 开源（见 `LICENSE`），欢迎提交 Issue 与 PR。

仓库 `dsh-ai-worker` 是一个 pnpm 工作区：根目录是组合包 `dsh-ai-worker-bundle`（只含插件行配置），
`packages/ai-worker` 是同名插件 `dsh-ai-worker`（宿主），`packages/task-board` 与 `packages/pod` 是并入的两个上游项目。

**致谢** — 本项目站在两个开源项目之上，特此致谢：

| 项目 | 许可证 | 在本仓库中的位置 | 我们的改动 |
|---|---|---|---|
| [xuanlanwuta/dsh-task-board](https://github.com/xuanlanwuta/dsh-task-board) | MIT | `packages/task-board/` | 11 处扩展（执行者字段、外部执行器钩子、宿主服务、看板嵌入模式、天蓝主题、删除/菜单体验、兼容性修复），清单见 `PATCHES.md` |
| [aibot-fans/dsh-bot](https://github.com/aibot-fans/dsh-bot) | Apache-2.0 | `packages/pod/` | 并入为「AI Worker」工作台（侧栏入口、看板视图、天蓝主题）；**剔除** X（推特）集成及其专有依赖、AGPL 的 Computer Use、非商用的鲸鱼娘图标；记录见 `VENDORING.md` |

随 dsh-bot 分发的第三方组件（jq-wasm、ProseMirror 等，均为 MIT）及其许可见 `packages/pod/NOTICE.upstream`；本项目的整体声明见 `NOTICE`。本仓库不包含任何非 MIT/Apache-2.0 许可的代码。

## 已知限制

- 交给主 bot 组队的路径依赖模型完成拆分与协调，进度主要在 dsh-bot 的群组中查看；单任务路径更可控。
- 审核结论依赖 Bot 汇报 `VERDICT: pass|fail`（有自然语言回退解析）；没有明确结论的审核不会按通过处理。
- 规划质量依赖主 bot 的模型；计划门禁只做结构校验（验收标准、依赖无环、key 不重复），需求是否被完整覆盖仍由你在「待确认」时把关。
- 开发门禁需要在执行设置中配置命令（默认未配置，此时开发/测试任务以「未经自动验证」进入待验收），且任务 worktree 需能独立安装依赖才能运行测试。
- 设计门禁目前只体现为“接口契约先行”的拆分规则，尚无独立的架构评审任务。
- 规划质量依赖主 bot 的模型；计划门禁（自动校验每个子任务是否有可判定的验收标准）尚未实现，目前由你在「待确认」时把关。
- 项目级验证脚本（Bot 汇报后由 AI Worker 自动运行检查）尚未实现，是下一步回报最高的项。
- 审核通过后默认不自动合并到基线分支。
- 阶段四能力（主动发现待办、例行检查、多岗位扩展）尚未实现。

