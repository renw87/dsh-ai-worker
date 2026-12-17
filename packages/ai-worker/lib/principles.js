/**
 * 工程原则（源自 Lauren Tan 的 pstack，https://poteto.fyi/pstack/ ，Apache-2.0 开源插件的公开内容）。
 * 用法：按名字一句话纠偏正在执行的 Bot（ai_worker_steer），并按岗位写进 Bot 的人设与任务说明。
 */
export const PRINCIPLES = [
  { key: 'laziness', group: 'core', zh: '懒惰协议', en: 'Laziness Protocol', fix: '优先删除代码，用能解决问题的最小改动，抗拒过度抽象和多余层级。' },
  { key: 'foundational-thinking', group: 'core', zh: '基础数据结构优先', en: 'Foundational Thinking', fix: '写逻辑之前先定核心数据结构与数据形态。' },
  { key: 'first-principles', group: 'core', zh: '第一性原理重构', en: 'Redesign from First Principles', fix: '把新需求当作第一天就存在来整体设计，而不是往旧架构上打补丁。' },
  { key: 'attack-the-premise', group: 'core', zh: '质疑共同前提', en: 'Attack the Premise', fix: '连续两次修复失败时，写下前两次共享的隐含前提并直接检验它，再做下一次修复。' },
  { key: 'subtract-before-add', group: 'core', zh: '先减后加', en: 'Subtract Before You Add', fix: '在堆新功能之前先删掉过时适配器、死代码与历史包袱。' },
  { key: 'minimize-reader-load', group: 'core', zh: '最小化读者心智负担', en: 'Minimize Reader Load', fix: '合并多余中间层与隐蔽状态，减少阅读代码时需要在脑中维护的上下文。' },
  { key: 'outcome-oriented', group: 'core', zh: '结果导向收敛', en: 'Outcome-Oriented Execution', fix: '重写时直接收敛到目标设计，不保留一次性的过渡兼容态。' },
  { key: 'experience-first', group: 'core', zh: '用户体验优先', en: 'Experience First', fix: '把最终用户看到的体验结果置于实现便利性之上。' },
  { key: 'exhaust-design-space', group: 'core', zh: '穷尽设计空间', en: 'Exhaust the Design Space', fix: '没有先例可循时，做出两到三个竞争方案用证据择优，绝不盲接第一版。' },
  { key: 'build-the-lever', group: 'core', zh: '打造杠杆工具', en: 'Build the Lever', fix: '不是两三处显而易见的改动时，先造脚本或验证工具，把确定性步骤交给工具。' },
  { key: 'model-the-domain', group: 'architecture', zh: '领域建模', en: 'Model the Domain', fix: '把反复出现的业务规则编码进单一结构，而不是散落在各处 if/else。' },
  { key: 'boundary-discipline', group: 'architecture', zh: '边界纪律', en: 'Boundary Discipline', fix: '只在系统边界做校验与解析，内部一律信任强类型。' },
  { key: 'type-discipline', group: 'architecture', zh: '类型系统纪律', en: 'Type System Discipline', fix: '通过类型收窄让非法状态在编译期根本无法表示。' },
  { key: 'idempotent', group: 'architecture', zh: '操作幂等', en: 'Make Operations Idempotent', fix: '让重试总能收敛到同一个终态，不怕中断和重跑。' },
  { key: 'migrate-then-delete', group: 'architecture', zh: '迁调用方再删旧 API', en: 'Migrate Callers Then Delete Legacy APIs', fix: '在同一波改动里把所有调用方迁完并彻底删除旧 API，不留半截遗留。' },
  { key: 'separate-before-serializing', group: 'architecture', zh: '先隔离再加锁', en: 'Separate Before Serializing Shared State', fix: '并行任务冲突时，先通过独立 worktree/沙箱消除共享，再考虑加锁。' },
  { key: 'prove-it-works', group: 'verification', zh: '拿真证据证明能跑', en: 'Prove It Works', fix: '验证真实产物（真实命令输出、测试结果、写入后的值），绝不拿“编译通过”当完工证明。' },
  { key: 'fix-root-causes', group: 'verification', zh: '修根因不修表象', en: 'Fix Root Causes', fix: '改代码前必须先复现问题并追踪到根因。' },
  { key: 'verifiable-units', group: 'verification', zh: '拆成可验证小单元', en: 'Sequence Work into Verifiable Units', fix: '每个小改动单元都以一项明确的验证收尾，通过后再进下一步。' },
  { key: 'test-behavior', group: 'verification', zh: '测行为不测实现', en: 'Test Behavior, Not Implementation', fix: '断言用户可观测的外部行为，让内部重构不破坏测试。' },
  { key: 'explain-the-number', group: 'verification', zh: '解释每个数字', en: 'Explain the Number', fix: '报告性能或对比数据前，说清瓶颈是什么、排除了哪些测量偏差。' },
  { key: 'guard-context', group: 'delegation', zh: '守卫上下文窗口', en: 'Guard the Context Window', fix: '大批量文件阅读交给子任务，只把精炼结论带回。' },
  { key: 'never-block-on-human', group: 'delegation', zh: '假设并推进', en: 'Assume and Proceed', fix: '遇到模糊点先做合理假设、在报告里注明、继续推进；可逆操作直接做并展示结果。只有缺关键信息且无法合理假设、或涉及不可逆操作时才停下来问。' },
  { key: 'encode-lessons', group: 'meta', zh: '把教训编码进结构', en: 'Encode Lessons in Structure', fix: '同一条纠偏说第二遍时，把它变成测试、类型约束、检查脚本或文档，而不是再解释一次。' },
]
export const PRINCIPLE_KEYS = PRINCIPLES.map((p) => p.key)
export const principleByKey = (key) => PRINCIPLES.find((p) => p.key === key || p.zh === key || p.en === key)

/** Principles most relevant per task type (written into personas and briefs). */
const BY_TYPE = {
  design: ['foundational-thinking', 'model-the-domain', 'boundary-discipline', 'type-discipline', 'exhaust-design-space', 'idempotent'],
  development: ['laziness', 'foundational-thinking', 'fix-root-causes', 'attack-the-premise', 'verifiable-units', 'subtract-before-add', 'migrate-then-delete', 'build-the-lever'],
  review: ['prove-it-works', 'test-behavior', 'fix-root-causes', 'explain-the-number', 'minimize-reader-load'],
  test: ['test-behavior', 'prove-it-works', 'verifiable-units', 'explain-the-number', 'build-the-lever'],
  general: ['laziness', 'verifiable-units', 'prove-it-works'],
}
export const principlesFor = (type) => (BY_TYPE[type] || BY_TYPE.general).map((k) => principleByKey(k)).filter(Boolean)

/** One-line list for a persona: "- 名字：纠偏句" */
export const personaLines = (type, max = 5) => principlesFor(type).slice(0, max).map((p) => '- ' + p.zh + '：' + p.fix)

/** The discipline block every bot receives with its task brief. */
export function disciplineText(type) {
  return [
    '工程纪律（必须遵守）：',
    '- 完成判定：Done 必须是能明确判 Pass/Fail 的检查；交付时附真实证据（实际运行的命令与输出、测试结果、写入后的值），“编译通过/看起来对”不算完成。',
    '- 假设并推进：需求/细节有模糊点时，不要停下来问——选一个最合理的假设，在报告「决策记录」里写明假设与理由，然后继续做。可逆操作直接做并展示结果。',
    '- 只有两种情况才停下来问人：① 缺少关键信息且无法做出合理假设；② 涉及不可逆操作（删除数据、推送受保护分支、花费金钱）。其余一律自行推进。',
    '- 先复现、再修根因；同一问题连续两次修复失败时，先写下前两次共享的假设并直接检验它。',
    '- 用能解决问题的最小改动，优先删除代码，抗拒过度抽象。',
    ...principlesFor(type).slice(0, 3).map((p) => '- ' + p.zh + '：' + p.fix),
    '- STATUS: stuck 是最后手段：先穷尽合理假设与替代做法，确认真的无法推进（缺关键权限/信息、外部依赖不可用）才用；第二行写清卡在哪、已试过什么、需要什么。不要一遇到不确定就 stuck。',
    '- 核心交付完成后，如果某个附加验证（如打开页面截图）因环境限制做不了，不要把任务判为失败：把原因写进「未验证项」，以 STATUS: done 交付。',
  ]
}
