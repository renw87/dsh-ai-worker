export const inject = ['tools', 'webServer', 'fs', 'timer', 'subagents', 'agents', 'workspaceRegistry', 'agentDefaultModel', 'llm', 'shell']

export function apply(ctx) {
  const fs = ctx.fs
  const timer = ctx.timer
  const subagents = ctx.subagents
  const agents = ctx.agents
  const workspaceRegistry = ctx.workspaceRegistry
  const agentDefaultModel = ctx.agentDefaultModel
  const llm = ctx.llm
  const shell = ctx.shell

    // [ai-worker extension] trimmed seed labels: phase-1..6 were noise for most boards
    const SEED_LABELS = [
      { name: '缺陷', color: '#eb5757' },
      { name: '特性', color: '#bb87fc' },
      { name: '改进', color: '#4ea7fc' },
      { name: 'AI 任务', color: '#1687f8' },
      { name: '前端', color: '#22b889' },
      { name: '后端', color: '#e8833a' },
      { name: '返工', color: '#f34e52' },
    ]
    const MAX_RETRIES = 3
    const DEFAULT_LABEL_COLOR = '#8a94a6'
    // in_progress without any issue update for this long is treated as stuck
    // (5 分钟无进展 → 打回待执行；子代理失活则立即打回，不受此限)
    const STALE_EXEC_MS = 5 * 60 * 1000
    // periodic health scan interval (execution liveness, acceptance re-dispatch,
    // merge retry)
    const HEALTH_SCAN_MS = 60 * 1000


    // [ai-worker extension] shell compatibility: DSH ≥ 0.2.2 executors expose
    // resolve()/execute() (a handle whose result() resolves to ShellRunResult);
    // older ones exposed run(). Normalize both to { exitCode, stdout: { text }, stderr: { text } }.
    async function runShell(shell, request) {
      if (typeof shell.run === 'function') return shell.run(shell.resolve(request))
      const spec = shell.resolve(request)
      const execution = await shell.execute(spec)
      const r = await execution.result()
      const out = r.stdout && typeof r.stdout === 'object' ? r.stdout : { text: String(r.stdout || '') }
      const err = r.stderr && typeof r.stderr === 'object' ? r.stderr : { text: String(r.stderr || '') }
      return { exitCode: r.exitCode === null ? 1 : r.exitCode, signal: r.signal, timedOut: r.timedOut, stdout: out, stderr: err }
    }

    // ---------------- per-workspace store ----------------
    const stores = new Map()

    function emptyState() {
      return {
        version: 1, labels: SEED_LABELS.map(l => ({ ...l })), issues: [], batches: [],
        autoAccept: false, seq: 1,
        autoExec: { enabled: false, intervalSec: 60, model: null, provider: null, effort: null, concurrency: 3 },
      }
    }

    async function loadStore(store) {
      if (!fs) { store.state = emptyState(); return }
      let target = null
      try {
        target = await fs.resolve('.dsh/kanban-state.json', { cwd: store.ws.path })
        const raw = await fs.readText(target)
        let parsed = null
        try {
          parsed = JSON.parse(raw)
        } catch (e) {
          // corrupt JSON: back up the original file, then rebuild an empty board
          await backupStateFile(store, target, raw, 'corrupt-json')
          store.state = emptyState()
          return
        }
        if (parsed && Array.isArray(parsed.issues)) {
          parsed.labels = Array.isArray(parsed.labels) && parsed.labels.length ? parsed.labels : SEED_LABELS.map(l => ({ ...l }))
          // [ai-worker extension] drop retired seed labels that no issue uses any more
          parsed.labels = parsed.labels.filter((l) => !/^phase-\d$/.test(l.name) || parsed.issues.some((i) => (i.labels || []).includes(l.name)))
          for (const seed of SEED_LABELS) if (!parsed.labels.some((l) => l.name === seed.name)) parsed.labels.push({ ...seed })
          parsed.batches = Array.isArray(parsed.batches) ? parsed.batches : []
          parsed.seq = typeof parsed.seq === 'number' ? parsed.seq : 1
          parsed.version = typeof parsed.version === 'number' ? parsed.version : 1
          parsed.autoAccept = !!parsed.autoAccept
          parsed.autoExec = parsed.autoExec && typeof parsed.autoExec === 'object'
            ? parsed.autoExec
            : { enabled: false, intervalSec: 60, model: null, provider: null, effort: null, concurrency: 3 }
          if (typeof parsed.autoExec.intervalSec !== 'number' || parsed.autoExec.intervalSec < 10) parsed.autoExec.intervalSec = 60
          if (typeof parsed.autoExec.concurrency !== 'number' || parsed.autoExec.concurrency < 1 || parsed.autoExec.concurrency > 10) parsed.autoExec.concurrency = 3
          store.state = parsed
          return
        }
        // unexpected shape: back up the original file, then rebuild an empty board
        await backupStateFile(store, target, raw, 'invalid-shape')
      } catch (e) { /* first run or missing file */ }
      store.state = emptyState()
    }

    // keep a recoverable copy of a damaged state file before rebuilding
    async function backupStateFile(store, target, raw, why) {
      try {
        if (!fs || !target) return
        const bak = target + '.bak-' + why + '-' + Date.now().toString(36)
        await fs.writeText(bak, String(raw || ''), undefined, undefined, { mode: 'danger-full-access', workspaceRoot: store.ws.path })
        console.warn('kanban: state file ' + why + ', backed up to ' + bak)
      } catch (e) {
        console.error('kanban: state backup failed', e)
      }
    }

    async function storeOf(workspaceId) {
      if (!workspaceRegistry) return null
      const ws = workspaceRegistry.get(workspaceId)
      if (!ws) return null
      let store = stores.get(workspaceId)
      if (!store) {
        // the store is registered BEFORE its first load finishes; concurrent
        // callers (client polling + refresh) must await the SAME loading
        // promise instead of reading store.state mid-load (TypeError: null.version)
        store = { ws, path: ws.path + '/.dsh/kanban-state.json', state: null, queue: Promise.resolve(), busy: new Set(), acceptBusy: new Set(), autoTimer: null, loading: null, mergeQueue: Promise.resolve() }
        stores.set(workspaceId, store)
        store.loading = loadStore(store).catch(() => {}).finally(() => { store.loading = null })
        await store.loading
        syncAutoTimer(store)
        // resume acceptance on (re)start: in_review issues left over from a
        // previous process would otherwise sit stuck — there is no poll that
        // scans them, only switches/batch-end trigger acceptance passes.
        // Any in-flight acceptance run belonged to the previous process and is
        // invalid now, so clear the marker first to allow re-dispatch.
        if (store.state && store.state.autoAccept) {
          for (const i of store.state.issues) {
            if (i.status === 'in_review' && i.acceptanceSubagentId) i.acceptanceSubagentId = null
          }
          scheduleAcceptancePass(store)
        }
        // resume execution on (re)start: in_progress issues whose subagent no
        // longer exists in this process are zombies (their run died with the
        // old process) and the batch loop only scans todo — send them back to
        // todo so they get re-dispatched. A same-process plugin update keeps
        // its subagents alive in the registry, so those are left untouched.
        let zombie = false
        if (store.state) {
          for (const i of store.state.issues) {
            // [ai-worker extension] bot-executed issues are adopted/resumed by AI Worker after a
            // restart; sending them back to todo here would re-dispatch and open a second session
            if (i.status === 'in_progress' && i.run && i.run.executor === 'bot') continue
            if (i.status === 'in_progress' && i.run && i.run.status === 'running' && (!i.run.subagentId || !agents.get(i.run.subagentId))) {
              i.run = null
              i.status = 'todo'
              addComment(i, 'system', '执行中断（进程重启），已回到待执行')
              logActivity(i, 'status', 'system', 'in_progress', 'todo')
              zombie = true
            }
          }
        }
        if (zombie) scheduleBatch(store)
      } else if (store.loading) {
        await store.loading
      }
      return store
    }

    // serialized mutation: fn(state) must return { commit, ...rest }; commit=true bumps version + persists
    function enqueue(store, fn) {
      const run = store.queue.then(() => fn(store.state), () => fn(store.state))
      store.queue = run.catch(() => {})
      return run
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

    // cross-process write lock for the state file: `mkdir` is atomic, so a
    // second process cannot grab the same lock; stale locks older than 5 min
    // are force-removed so a crashed process cannot wedge persistence.
    // Same-process writes already serialize through store.queue.
    async function withFileLock(ws, fn, maxWaitMs) {
      if (!shell || !ws || !ws.path) return fn()
      const lock = ws.path + '/.dsh/kanban.lock'
      const start = Date.now()
      const wait = maxWaitMs || 8000
      // [ai-worker extension] the state dir may not exist yet on a fresh workspace
      // (mkdir of the lock would fail and the board would never persist)
      try { await runShell(shell, { command: 'mkdir -p ' + JSON.stringify(ws.path + '/.dsh'), timeoutMs: 10000, stdoutMaxBytes: 1024 }) } catch (e) {}
      for (;;) {
        const mk = await runShell(shell, {
          command: `mkdir ${JSON.stringify(lock)} 2>/dev/null && echo $$ > ${JSON.stringify(lock + '/pid')}`,
          timeoutMs: 5000,
          stdoutMaxBytes: 1024,
        })
        if (mk.exitCode === 0) break
        // [ai-worker extension] if the lock dir does not exist, mkdir itself is being denied
        // (sandboxed shell): don't wait out the whole timeout on every write — write without the
        // cross-process lock right away (same-process writes are serialized by store.queue)
        try {
          const probe = await runShell(shell, { command: 'test -d ' + JSON.stringify(lock), timeoutMs: 3000, stdoutMaxBytes: 1024 })
          if (probe.exitCode !== 0) { console.warn('kanban: state file lock cannot be created (sandboxed shell), writing without cross-process lock'); return fn() }
        } catch (e) { return fn() }
        try {
          const age = await runShell(shell, {
            command: `stat -f %m ${JSON.stringify(lock)} 2>/dev/null`,
            timeoutMs: 3000,
            stdoutMaxBytes: 1024,
          })
          const ageSec = parseInt(String((age.stdout && age.stdout.text) || '').trim() || '0', 10)
          if (ageSec && Date.now() - ageSec * 1000 > 5 * 60 * 1000) {
            try {
              await runShell(shell, { command: `rm -rf ${JSON.stringify(lock)}`, timeoutMs: 5000, stdoutMaxBytes: 1024 })
            } catch (e) {}
            continue
          }
        } catch (e) {}
        if (Date.now() - start > wait) {
          // [ai-worker extension] the lock is only a cross-process guard; when the shell
          // cannot create it (sandbox policy, read-only fs) still persist — same-process
          // writes are already serialized through store.queue.
          console.warn('kanban: state file lock unavailable, writing without cross-process lock')
          return fn()
        }
        await sleep(200)
      }
      try {
        return await fn()
      } finally {
        try {
          await runShell(shell, { command: `rm -rf ${JSON.stringify(lock)}`, timeoutMs: 5000, stdoutMaxBytes: 1024 })
        } catch (e) {}
      }
    }

    async function persist(store, baseVersion) {
      if (!fs) return
      try {
        await withFileLock(store.ws, async () => {
          const target = await fs.resolve('.dsh/kanban-state.json', { cwd: store.ws.path })
          // cross-process guard: another process may have committed a newer
          // version while we were queued — adopt it instead of overwriting
          if (typeof baseVersion === 'number') {
            try {
              const raw = await fs.readText(target)
              const parsed = JSON.parse(raw)
              if (parsed && typeof parsed.version === 'number' && parsed.version > baseVersion) {
                store.state = parsed
                console.warn('kanban: state advanced by another process (v' + parsed.version + ' > base v' + baseVersion + '), adopted')
                return
              }
            } catch (e) {}
          }
          // the plugin ctx has no session binding, so the fallback sandbox policy
          // denies writes; pass an explicit full-access policy for the state file
          await writeStateText(store, target, JSON.stringify(store.state, null, 2))
        })
      } catch (e) { console.error('kanban: persist failed', e) }
    }

    // [ai-worker extension] write the state file through fs; if the host's atomic
    // temp-dir rename fails (e.g. temp on another device), fall back to a shell write
    async function writeStateText(store, target, text) {
      try {
        await fs.writeText(target, text, undefined, undefined, { mode: 'danger-full-access', workspaceRoot: store.ws.path })
      } catch (e) {
        if (!shell) throw e
        // fs.resolve() returns a path handle on newer hosts; the shell needs the real path
        const file = store.ws.path + '/.dsh/kanban-state.json'
        const b64 = Buffer.from(String(text), 'utf8').toString('base64')
        const r = await runShell(shell, { command: 'mkdir -p ' + JSON.stringify(store.ws.path + '/.dsh') + ' && printf %s ' + JSON.stringify(b64) + ' | base64 -d > ' + JSON.stringify(file), timeoutMs: 20000, stdoutMaxBytes: 4096 })
        if (r.exitCode !== 0) throw new Error('state write fallback failed: ' + String(r.stderr && r.stderr.text))
      }
    }

    async function mutate(store, fn) {
      if (!store.state) await loadStore(store)
      return enqueue(store, async (state) => {
        const out = await fn(state)
        if (out && out.commit) {
          const base = state.version || 1
          state.version = base + 1
          await persist(store, base)
        }
        return out
      })
    }

    // ---------------- issue helpers ----------------
    function sessionCwd(session) {
  try {
    if (session && session.header && typeof session.header.cwd === 'string' && session.header.cwd) return session.header.cwd
    if (session && session.meta && typeof session.meta.cwd === 'string' && session.meta.cwd) return session.meta.cwd
  } catch (e) {}
  return null
}
    function nextId(state) { return 'k-' + Date.now().toString(36) + '-' + (state.seq++) }
    function findIssue(state, id) { return state.issues.find(i => i.id === id) }
    function logActivity(issue, kind, by, from, to, extra) {
      issue.activity = issue.activity || []
      issue.activity.push(Object.assign({ at: new Date().toISOString(), kind, by }, from !== undefined ? { from } : {}, to !== undefined ? { to } : {}, extra || {}))
      issue.version = (issue.version || 1) + 1
      issue.updatedAt = new Date().toISOString()
    }
    function addComment(issue, who, text) {
      issue.comments = issue.comments || []
      issue.comments.push({ who, at: new Date().toISOString(), text })
      if (who !== 'user') issue.unread = true
      issue.updatedAt = new Date().toISOString()
    }
    function validLabel(state, name) {
      if (!name) return null
      const n = String(name).trim()
      const found = (state.labels || []).find(l => l.name === n)
      if (found) return n
      const color = n.startsWith('phase') ? '#6f7ce8' : DEFAULT_LABEL_COLOR
      state.labels.push({ name: n, color })
      return n
    }
    function issueView(i) {
      return {
        id: i.id, title: i.title, description: i.description || '', status: i.status, priority: i.priority || 'none',
        labels: i.labels || [], dueDate: i.dueDate || null, assignee: i.assignee || null,
        participants: i.participants || [], parentId: i.parentId || null, blockedBy: i.blockedBy || [],
        blocks: i.blocks || [], related: i.related || [], comments: i.comments || [], activity: i.activity || [],
        run: i.run ? { batchId: i.run.batchId || null, subagentId: i.run.subagentId || null, status: i.run.status || 'done' } : null,
        acceptanceSubagentId: i.acceptanceSubagentId || null,
        retries: i.retries || 0, unread: !!i.unread, archivedAt: i.archivedAt || null,
        version: i.version || 1, createdAt: i.createdAt, updatedAt: i.updatedAt,
        lastFailure: i.lastFailure || null, acceptedAt: i.acceptedAt || null,
        // [ai-worker extension] executor identity + workflow metadata
        assigneeType: i.assigneeType || (i.assignee ? 'agent' : null), assigneeId: i.assigneeId || null,
        taskType: i.taskType || null, acceptanceCriteria: i.acceptanceCriteria || null,
      }
    }
    function stateView(store) {
      const s = store.state || emptyState()
      return {
        version: s.version,
        autoAccept: !!s.autoAccept,
        autoExec: s.autoExec || { enabled: false, intervalSec: 60, model: null, provider: null, effort: null, concurrency: 3 },
        labels: s.labels || [],
        statePath: store.path,
        issues: s.issues.map(i => Object.assign(issueView(i), {
          children: s.issues.filter(c => c.parentId === i.id).map(c => c.id),
        })),
        batches: (s.batches || []).map(b => ({ id: b.id, status: b.status, issueIds: (b.issueIds || []).slice(), startedAt: b.startedAt, finishedAt: b.finishedAt })),
      }
    }

    const TRANSITIONS = {
      backlog: ['todo', 'canceled'],
      todo: ['in_progress', 'backlog', 'canceled'],
      in_progress: ['blocked', 'todo', 'canceled'],
      blocked: ['todo', 'canceled'],
      in_review: ['done', 'todo', 'canceled'],
      done: ['todo'],
      canceled: ['backlog'],
    }

    // ---------------- execution engine ----------------
    function pickParent(ws) {
      try {
        const init = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
        if (init) {
          // only use the initiator while it is still LIVE: a disposed agent's ctx
          // is inactive and subagents.start would throw
          // "cannot create effect on inactive context" when it registers effects
          let live = false
          try {
            if (agents && typeof agents.get === 'function' && init.session) {
              live = agents.get(init.session.id) === init
            }
          } catch (e) { live = false }
          if (live) return init
        }
      } catch (e) {}
      if (agents) {
        // 1) any live agent bound to this workspace
        for (const sid of ws.sessionIds) {
          const a = agents.get(sid)
          if (a) return a
        }
        // 2) fallback: any live agent in this process. The executor/acceptance
        // prompt pins the exact workspace path, so the host session only needs
        // to be alive — restart windows or cross-session workspaces can leave
        // the workspace's session list without a live agent (previously the
        // board wrote "没有可用的宿主会话" and left issues stuck).
        if (typeof agents.list === 'function') {
          try {
            const all = agents.list()
            if (all && all.length) return all[0]
          } catch (e) {}
        }
      }
      return null
    }

    function makeSignal() {
      // [ai-worker extension] startActivation requires a genuine AbortSignal (a plain look-alike object is rejected)
      if (typeof AbortController === 'function') { const c = new AbortController(); c.signal.throwIfAborted = c.signal.throwIfAborted || (() => {}); return c.signal }
      return {
        aborted: false,
        throwIfAborted() { if (this.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; throw e } },
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() { return true },
      }
    }

    // [ai-worker extension] subagent dispatch compat: DSH ≥ 0.2.2 exposes startActivation(spec)
    // instead of start('spawn', options). Normalize both to { id, result, dispose, localAgent? }.
    async function startSubagent(opts) {
      if (subagents && typeof subagents.start === 'function') return subagents.start('spawn', opts)
      const { label, prompt, persona, outputSchema, parent, signal, agentOptions } = opts
      const activation = await subagents.startActivation({
        provider: 'spawn',
        label,
        prompt: persona && prompt && prompt[0] && prompt[0].type === 'text'
          ? [{ type: 'text', text: persona + '\n\n' + prompt[0].text }, ...prompt.slice(1)]
          : prompt,
        outputSchema,
        parent,
        signal,
        agentOptions,
        delivery: 'caller',
      })
      return {
        id: activation.childId || activation.name,
        name: activation.name,
        result: activation.result,
        dispose: () => activation.dispose(),
        localAgent: activation.localAgent,
      }
    }

    const EXECUTOR_PERSONA = [
      'You are the executor subagent of an agent-driven feature board. You implement one issue card inside the current workspace directory.',
      'Work completely independently: never ask the user questions, never wait for confirmation. Use the standard tools to inspect and modify the workspace.',
      'Follow the instructions in the delegated task message exactly. When finished, answer with the structured result defined by the requested output schema.',
    ].join('\n')

    const ACCEPT_PERSONA = [
      'You are the acceptance subagent of an agent-driven feature board. You independently verify one issue card against its requirements inside the current workspace directory.',
      'Do not ask the user. Inspect the actual workspace state and run relevant verification commands before judging. Judge only the workspace, never other sessions.',
      'When finished, answer with the structured result defined by the requested output schema: verdict pass or fail, plus a report.',
    ].join('\n')

    function buildExecutorPrompt(issue, ws) {
      return [
        '功能看板执行任务。请在工作区中实现下面的议题。',
        '',
        '工作区: ' + ws.title + ' (' + ws.path + ')',
        '议题: [' + issue.id + '] ' + issue.title,
        '描述: ' + (issue.description || '（无）'),
        '优先级: ' + issue.priority,
        '标签: ' + ((issue.labels || []).join(', ') || '无'),
        '截止日期: ' + (issue.dueDate || '无'),
        '',
        '要求:',
        '1. 若工作区是 git 仓库，优先在独立 worktree 中实现：git worktree add ../' + ws.title + '-vk-' + issue.id + ' -b vk/' + issue.id + '（如失败可退回直接修改）。',
        '2. 实现后运行测试/验证命令，确认通过后再提交。',
        '3. 按输出 schema 返回结构化结果：status=done 表示完成，summary 写明改动内容、验证命令与结果、剩余风险，files 列出变更文件；status=failed 表示失败，reason 写明失败原因。',
        '4. 汇报保持精简：summary/reason 只写要点（对话中勿输出长文或大段命令输出），文件路径引用优先；完整内容按需自行写入工作区 .dsh/kanban-reports/ 下文件并在 summary 中给出路径。',
        '5. 禁止自行合并或修改 master/主分支：只提交并 push 你自己的 vk/<id> 分支；代码合并由看板在验收通过后自动执行（不要执行 git merge/checkout master/git pull 到主分支）。',
        '6. 不要询问用户，自主决策并回报。',
      ].join('\n')
    }

    function buildAcceptancePrompt(issue, ws) {
      const comments = (issue.comments || []).map(c => '- [' + c.who + ' ' + c.at + '] ' + c.text).join('\n')
      return [
        '功能看板验收任务。请对下面议题做独立验收。',
        '',
        '工作区: ' + ws.title + ' (' + ws.path + ')',
        '议题: [' + issue.id + '] ' + issue.title,
        '需求描述: ' + (issue.description || '（无）'),
        '标签: ' + ((issue.labels || []).join(', ') || '无'),
        '',
        '相关记录:',
        comments || '（无）',
        '',
        '要求:',
        '1. 在工作区检查该需求是否真正实现（查看代码与改动），运行相关测试/验证命令。',
        '2. 只依据工作区当前状态独立判断。',
        '3. 按输出 schema 返回结构化结果：verdict=pass 通过；verdict=fail 打回，report 写明测试结果与具体返工点。',
        '4. 汇报保持精简：report 只写结论与返工点，不要输出大段日志或长文；需要完整证据时引用工作区文件路径。',
      ].join('\n')
    }

    // git branch of the main repo right now (null for non-git workspaces)
    async function currentBranch(ws) {
      if (!shell || !ws || !ws.path) return null
      try {
        const r = await runShell(shell, {
          command: `git -C ${JSON.stringify(ws.path)} branch --show-current`,
          timeoutMs: 15000,
          stdoutMaxBytes: 4096,
        })
        if (r.exitCode !== 0) return null
        const b = String((r.stdout && r.stdout.text) || '').trim()
        return b || null
      } catch (e) { return null }
    }

    // write a full report under .dsh/kanban-reports/ and return its relative
    // path — comments carry only a short first line plus this reference, so
    // the conversation stays lean while the full detail stays on disk
    async function saveReport(ws, name, text) {
      if (!ws || !ws.path) return null
      try {
        const dir = ws.path + '/.dsh/kanban-reports'
        if (shell) {
          try {
            await runShell(shell, { command: `mkdir -p ${JSON.stringify(dir)}`, timeoutMs: 10000, stdoutMaxBytes: 4096 })
          } catch (e) {}
        }
        if (!fs) return '.dsh/kanban-reports/' + name
        await fs.writeText(dir + '/' + name, String(text || ''), undefined, undefined, { mode: 'danger-full-access', workspaceRoot: ws.path })
        return '.dsh/kanban-reports/' + name
      } catch (e) { return null }
    }

    // merge the executor's vk/<id> branch back into the branch the task
    // started from, then clean up the worktree and branch. Called after the
    // issue reaches done (automatic or manual acceptance). Merges run ONE at
    // a time per workspace: several acceptance passes finishing together must
    // not race git merge into the same base branch (conflicts/aborted merges).
    async function mergeIssueBranch(store, cur) {
      if (!shell || !cur || !cur.id) return
      const ws = store.ws
      const branch = 'vk/' + cur.id
      const base = cur.baseBranch
      if (!base) return // non-git workspace or no baseline recorded
      const run = store.mergeQueue.then(() => doMerge(store, ws, cur, branch, base))
      store.mergeQueue = run.catch(() => {})
      await run
    }

    async function doMerge(store, ws, cur, branch, base) {
      try {
        const exists = await runShell(shell, {
          command: `git -C ${JSON.stringify(ws.path)} rev-parse --verify --quiet ${JSON.stringify(branch)}`,
          timeoutMs: 15000,
          stdoutMaxBytes: 4096,
        })
        if (exists.exitCode !== 0) return // executor never created the branch
        const r = await runShell(shell, {
          command: `git -C ${JSON.stringify(ws.path)} merge --no-ff -m "看板合并: ${cur.id} 验收通过" ${JSON.stringify(branch)}`,
          timeoutMs: 120000,
          stdoutMaxBytes: 8192,
        })
        if (r.exitCode !== 0) {
          await mutate(store, (s) => {
            const c = findIssue(s, cur.id)
            if (c) addComment(c, 'system', '合并分支 ' + branch + ' → ' + base + ' 失败（可能冲突）: ' + String((r.stderr && r.stderr.text) || '').slice(0, 200))
            c.mergeFails = (c.mergeFails || 0) + 1
            return { commit: true }
          })
          return
        }
        // cleanup: remove the executor worktree and delete the merged branch
        try {
          await runShell(shell, {
            command: `git -C ${JSON.stringify(ws.path)} worktree remove --force ${JSON.stringify('../' + ws.title + '-vk-' + cur.id)}`,
            timeoutMs: 30000,
            stdoutMaxBytes: 4096,
          })
        } catch (e) {}
        try {
          await runShell(shell, {
            command: `git -C ${JSON.stringify(ws.path)} branch -D ${JSON.stringify(branch)}`,
            timeoutMs: 30000,
            stdoutMaxBytes: 4096,
          })
        } catch (e) {}
        await mutate(store, (s) => {
          const c = findIssue(s, cur.id)
          if (c) { addComment(c, 'system', '已合并 ' + branch + ' → ' + base + '（验收通过）'); c.mergeFails = 0 }
          return { commit: true }
        })
      } catch (e) {
        // ignore transient failures; a comment is nice-to-have only
      }
    }

    async function updateBatchStatus(store, batchId) {
      await mutate(store, (s) => {
        const b = (s.batches || []).find(x => x.id === batchId)
        if (!b) return { commit: false }
        const open = s.issues.filter(i => i.run && i.run.batchId === batchId && (i.status === 'in_progress' || i.status === 'todo'))
        if (!open.length) { b.status = 'done'; b.finishedAt = new Date().toISOString() }
        return { commit: true }
      })
    }

    async function runExecutorForIssue(store, issue) {
      const ws = store.ws
      const parent = pickParent(ws)
      if (!parent) {
        await mutate(store, (s) => {
          const cur = findIssue(s, issue.id)
          if (cur && cur.status === 'todo') { cur.status = 'blocked'; addComment(cur, 'system', '没有可用的宿主会话，无法派发执行'); logActivity(cur, 'status', 'system', 'todo', 'blocked') }
          return { commit: true }
        })
        return
      }
      const batch = { id: 'batch-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e4), status: 'running', issueIds: [issue.id], startedAt: new Date().toISOString(), finishedAt: null }
      // record the branch the executor will fork from (git workspaces only),
      // so a later merge-after-acceptance knows where to land
      const baseBranch = await currentBranch(store.ws)
      const claimed = await mutate(store, (s) => {
        const cur = findIssue(s, issue.id)
        if (!cur || cur.status !== 'todo' || cur.archivedAt) return { commit: false }
        s.batches.push(batch)
        cur.status = 'in_progress'
        cur.run = { batchId: batch.id, subagentId: null, status: 'running' }
        cur.baseBranch = baseBranch
        logActivity(cur, 'status', 'system', 'todo', 'in_progress')
        return { commit: true }
      })
      // another executor already claimed this issue while we were waiting:
      // do NOT spawn a duplicate subagent (parallel batch safety)
      if (!claimed || !claimed.commit) return

      let run = null
      try {
        const auto = (store.state && store.state.autoExec) || {}
        run = await startSubagent({
          label: 'executor-' + issue.id,
          prompt: [{ type: 'text', text: buildExecutorPrompt(issue, ws) }],
          persona: EXECUTOR_PERSONA,
          outputSchema: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['done', 'failed'] },
              summary: { type: 'string' },
              reason: { type: 'string' },
              files: { type: 'array', items: { type: 'string' } },
            },
            required: ['status'],
            additionalProperties: false,
          },
          parent,
          signal: makeSignal(),
          ...childModelOptions(store) !== undefined ? { agentOptions: childModelOptions(store) } : {},
        })
      } catch (e) {
        await mutate(store, (s) => {
          const cur = findIssue(s, issue.id)
          if (cur && cur.status === 'in_progress') { cur.status = 'todo'; cur.retries = (cur.retries || 0) + 1; cur.run = { batchId: null, subagentId: null, status: 'failed' }; addComment(cur, 'system', '执行派发失败: ' + String(e)); logActivity(cur, 'status', 'system', 'in_progress', 'todo') }
          return { commit: true }
        })
        await updateBatchStatus(store, batch.id)
        return
      }

      await mutate(store, (s) => {
        const cur = findIssue(s, issue.id)
        if (cur && cur.run) cur.run.subagentId = run.id
        return { commit: true }
      })

      const detachEffort = attachEffort(run, (store.state && store.state.autoExec && store.state.autoExec.effort) || null)

      let result = null
      try { result = await run.result } catch (e) { result = null }
      try { detachEffort() } catch (e) {}
      try { await run.dispose() } catch (e) {}

      const structured = result && result.structured
      const stopReason = result && result.stopReason
      // keep the conversation lean: full summary/reason goes to a report file,
      // the comment carries the first line plus the file reference
      let reportPath = null
      if (structured && (structured.summary || structured.reason)) {
        const title = structured.status === 'done' ? '执行报告' : '执行失败报告'
        const files = (structured.files || []).length ? '\n\n变更文件:\n' + structured.files.map(f => '- ' + f).join('\n') : ''
        reportPath = await saveReport(store.ws, 'executor-' + issue.id + '.md', '## ' + title + ' ' + issue.id + '\n\n' + (structured.summary || '') + (structured.reason ? '\n\n失败原因:\n' + structured.reason : '') + files + '\n')
      }
      const firstLine = (t) => String(t || '').split('\n').map(x => x.trim()).filter(Boolean)[0] || ''
      await mutate(store, (s) => {
        const cur = findIssue(s, issue.id)
        if (!cur) return { commit: false }
        const ok = structured && structured.status === 'done' && (stopReason === 'completed' || stopReason === undefined)
        if (ok) {
          cur.status = 'in_review'
          cur.run = { batchId: batch.id, subagentId: run.id, status: 'done' }
          addComment(cur, 'executor', '完成: ' + firstLine(structured.summary).slice(0, 120) + (reportPath ? '（详见 ' + reportPath + '）' : ''))
          logActivity(cur, 'status', 'executor', 'in_progress', 'in_review')
        } else {
          cur.status = 'todo'
          cur.retries = (cur.retries || 0) + 1
          cur.run = { batchId: null, subagentId: null, status: 'failed' }
          const reason = (structured && structured.reason) || (stopReason === 'aborted' ? '执行被中断' : '执行未返回有效结果')
          addComment(cur, 'executor', '失败: ' + firstLine(reason).slice(0, 160) + (reportPath ? '（详见 ' + reportPath + '）' : ''))
          cur.lastFailure = { reason, at: new Date().toISOString(), from: 'executor' }
          logActivity(cur, 'status', 'executor', 'in_progress', 'todo')
        }
        return { commit: true }
      })
      await updateBatchStatus(store, batch.id)
    }

    async function runBatchLoop(store) {
      if (store.busy.has('batch')) return
      store.busy.add('batch')
      try {
        // independent (unlinked) todo issues run in parallel sub-agents — no
        // conflict: git workspaces isolate each executor in its own worktree;
        // non-git workspaces fall back to sequential to avoid shared-dir clashes
        let isGit = false
        if (fs && store.ws && store.ws.path) {
          try { await fs.resolve('.git', { cwd: store.ws.path }); isGit = true } catch (e) { isGit = false }
        }
        // concurrency is user-configurable per workspace (autoExec.concurrency,
        // default 3); non-git workspaces stay sequential to avoid shared-dir clashes
        const auto = store.state.autoExec || {}
        const limit = isGit ? Math.max(1, Math.min(10, Number(auto.concurrency) || 3)) : 1
        // [ai-worker extension] issues assigned to a bot (assigneeType === 'bot') are
        // executed by the registered external executor (dsh-ai-worker Task Runtime),
        // never by the generic subagent below. The orchestrator owns dependency
        // readiness (parent/child wiring does not exclude them) and performs the
        // claim itself, so a concurrency-limited hand-off leaves the issue in todo.
        for (const issue of store.state.issues) {
          if (issue.assigneeType === 'bot' && issue.status === 'todo' && !issue.archivedAt && !(issue.run && issue.run.status === 'running')) {
            void dispatchToExternalExecutor(store, issue)
          }
        }
        const todo = store.state.issues.filter(i =>
          i.assigneeType !== 'bot' && i.status === 'todo' && !i.archivedAt && (i.retries || 0) < MAX_RETRIES &&
          !(i.run && i.run.status === 'running') &&
          // issues wired to something (blockedBy / parentId) stay serial-safe:
          // blocked ones are skipped entirely, children wait for the parent batch
          !((i.blockedBy || []).length) && !i.parentId)
        const queue = todo.slice()
        const workers = []
        for (let w = 0; w < Math.min(limit, queue.length); w++) {
          workers.push((async () => {
            for (;;) {
              const candidate = queue.shift()
              if (!candidate) break
              await runExecutorForIssue(store, candidate)
            }
          })())
        }
        await Promise.all(workers)
      } catch (e) {
        console.error('kanban: batch loop failed', e)
      } finally {
        store.busy.delete('batch')
      }
      if (store.state.autoAccept) void runAcceptancePass(store).catch((e) => console.error('kanban: acceptance pass failed', e))
    }

    // [ai-worker extension] external executor hook: the orchestrator registers one
    // function and is asked to consider a bot-assigned issue. It returns false (or
    // throws) when it cannot take the issue right now; the issue stays untouched.
    let externalExecutor = null
    async function dispatchToExternalExecutor(store, issue) {
      const key = 'ext:' + issue.id
      if (store.busy.has(key)) return
      store.busy.add(key)
      try {
        const executor = externalExecutor
        if (!executor) {
          await mutate(store, (s) => {
            const cur = findIssue(s, issue.id)
            if (!cur || cur.status !== 'todo' || cur.archivedAt) return { commit: false }
            cur.status = 'blocked'
            addComment(cur, 'system', 'Bot 执行器未就绪（dsh-ai-worker 未加载或 dsh-bot 不可用），已阻塞；安装后重新移到待执行即可')
            logActivity(cur, 'status', 'system', 'todo', 'blocked')
            return { commit: true }
          })
          return
        }
        const taken = await executor({ workspaceId: store.ws.id, issueId: issue.id })
        if (taken === false) return
      } catch (e) {
        console.error('kanban: external executor failed', e)
      } finally {
        store.busy.delete(key)
      }
    }

    function scheduleBatch(store) {
      // timer.timeout registers a fiber effect and throws "cannot create effect
      // on inactive context" when called from an async callback after the
      // plugin fiber settled — fall back to a direct run in that case
      if (timer) {
        try {
          timer.timeout(() => { void runBatchLoop(store) }, 150)
          return
        } catch (e) { /* fall through to direct run */ }
      }
      void runBatchLoop(store)
    }

    // keep the per-workspace auto-exec poll timer in sync with store.state.autoExec
    function syncAutoTimer(store) {
      if (store.autoTimer) {
        try { store.autoTimer() } catch (e) {}
        store.autoTimer = null
      }
      if (!timer || !store.state || !store.state.autoExec || !store.state.autoExec.enabled) return
      const sec = Math.max(10, Number(store.state.autoExec.intervalSec) || 60)
      store.autoTimer = timer.interval(() => {
        if (!store.state || !store.state.autoExec || !store.state.autoExec.enabled) return
        if (store.busy.has('batch')) return
        // poll: dispatch any pending todo issues
        const pending = store.state.issues.some(i => i.status === 'todo' && !i.archivedAt && (i.retries || 0) < MAX_RETRIES && !(i.run && i.run.status === 'running'))
        if (pending) void runBatchLoop(store)
      }, sec * 1000)
    }

    function childModelOptions(store) {
      const auto = (store && store.state && store.state.autoExec) || {}
      const opts = {}
      if (auto.provider) opts.provider = auto.provider
      if (auto.model) opts.model = auto.model
      return Object.keys(opts).length ? opts : undefined
    }

    // inject a fixed reasoningEffort into the live child's request pipeline
    function attachEffort(run, effort) {
      if (!effort || !run || !run.localAgent) return () => {}
      let disposed = false
      let disposer = () => {}
      try {
        disposer = run.localAgent.ctx.on('agent/request', async (_payload, next) => {
          const resolved = await next()
          if (disposed || !resolved || typeof resolved !== 'object') return resolved
          return Object.assign({}, resolved, { reasoningEffort: effort })
        })
      } catch (e) { /* child pipeline unavailable; skip effort */ }
      return () => { disposed = true; try { disposer() } catch (e) {} }
    }

    async function runAcceptanceForIssue(store, id) {
      const issue = findIssue(store.state, id)
      if (!issue) return
      const ws = store.ws
      const parent = pickParent(ws)
      if (!parent) {
        await mutate(store, (s) => { const cur = findIssue(s, id); if (cur) addComment(cur, 'system', '验收派发失败: 没有可用的宿主会话'); return { commit: true } })
        return
      }
      let run = null
      try {
        run = await startSubagent({
          label: 'acceptance-' + id,
          prompt: [{ type: 'text', text: buildAcceptancePrompt(issue, ws) }],
          persona: ACCEPT_PERSONA,
          outputSchema: {
            type: 'object',
            properties: { verdict: { type: 'string', enum: ['pass', 'fail'] }, report: { type: 'string' } },
            required: ['verdict'],
            additionalProperties: false,
          },
          parent,
          signal: makeSignal(),
          ...childModelOptions(store) !== undefined ? { agentOptions: childModelOptions(store) } : {},
        })
      } catch (e) {
        await mutate(store, (s) => { const cur = findIssue(s, id); if (cur) addComment(cur, 'system', '验收派发失败: ' + String(e)); return { commit: true } })
        return
      }
      await mutate(store, (s) => { const cur = findIssue(s, id); if (cur) cur.acceptanceSubagentId = run.id; return { commit: true } })

      const detachEffort = attachEffort(run, (store.state && store.state.autoExec && store.state.autoExec.effort) || null)

      let result = null
      try { result = await run.result } catch (e) { result = null }
      try { detachEffort() } catch (e) {}
      try { await run.dispose() } catch (e) {}
      const structured = result && result.structured
      // keep the conversation lean: full acceptance report to a file, comment
      // carries the first line plus the reference
      const firstLine = (t) => String(t || '').split('\n').map(x => x.trim()).filter(Boolean)[0] || ''
      let acceptReportPath = null
      if (structured && structured.report) {
        acceptReportPath = await saveReport(store.ws, 'acceptance-' + id + '.md', '## 验收报告 ' + id + '\n\n' + structured.report + '\n')
      }
      const out = await mutate(store, (s) => {
        const cur = findIssue(s, id)
        if (!cur || cur.status !== 'in_review') return { commit: false }
        cur.acceptanceSubagentId = null
        if (structured && structured.verdict === 'pass') {
          cur.status = 'done'
          cur.acceptedAt = new Date().toISOString()
          addComment(cur, 'acceptance', '验收通过: ' + firstLine(structured.report).slice(0, 120) + (acceptReportPath ? '（详见 ' + acceptReportPath + '）' : ''))
          logActivity(cur, 'status', 'acceptance', 'in_review', 'done')
        } else {
          cur.status = 'todo'
          cur.retries = (cur.retries || 0) + 1
          cur.run = { batchId: null, subagentId: null, status: 'failed' }
          addComment(cur, 'acceptance', '打回: ' + (firstLine(structured && structured.report).slice(0, 160) || '未通过') + (acceptReportPath ? '（详见 ' + acceptReportPath + '）' : ''))
          cur.lastFailure = { reason: (structured && structured.report) || '验收未通过', at: new Date().toISOString(), from: 'acceptance' }
          logActivity(cur, 'status', 'acceptance', 'in_review', 'todo')
        }
        return { commit: true, passed: !!(structured && structured.verdict === 'pass') }
      })
      if (out && out.passed) {
        const done = findIssue(store.state, id)
        if (done) await mergeIssueBranch(store, done)
      }
      if (store.state.autoAccept) scheduleAcceptancePass(store)
    }

    async function runAcceptancePass(store) {
      const candidates = store.state.issues.filter(i => i.status === 'in_review' && !i.archivedAt && !i.acceptanceSubagentId && !store.acceptBusy.has(i.id))
      for (const issue of candidates) {
        store.acceptBusy.add(issue.id)
        void runAcceptanceForIssue(store, issue.id)
          .catch((e) => console.error('kanban: acceptance dispatch failed', e))
          .finally(() => store.acceptBusy.delete(issue.id))
      }
    }

    function scheduleAcceptancePass(store) {
      // timer.timeout registers a fiber effect and throws "cannot create effect
      // on inactive context" when called from an async callback after the
      // plugin fiber settled — fall back to a direct run in that case
      if (timer) {
        try {
          timer.timeout(() => { void runAcceptancePass(store) }, 300)
          return
        } catch (e) { /* fall through to direct run */ }
      }
      void runAcceptancePass(store)
    }

    // ---------------- periodic health scan ----------------
    // Runs every HEALTH_SCAN_MS and repairs three failure modes that the
    // event-driven triggers miss:
    //  1) in_progress zombies — the subagent is gone (process restart) or idle
    //     (finished without the state being written back), or the issue has
    //     had no update for STALE_EXEC_MS → send back to todo for re-dispatch.
    //  2) in_review whose acceptance subagent died → clear the marker so the
    //     next acceptance pass re-dispatches.
    //  3) done issues whose vk/<id> merge previously failed → retry (bounded).
    async function healthScan(store) {
      if (!store.state) return
      const now = Date.now()
      const staleMs = STALE_EXEC_MS
      const out = await mutate(store, (s) => {
        let touched = false
        for (const i of s.issues) {
          if (i.archivedAt) continue
          if (i.status === 'in_progress' && i.run && i.run.status === 'running') {
            // [ai-worker extension] bot-executed issues are reconciled by dsh-ai-worker
            // (it tracks the dsh-bot task, leases and checkpoints itself)
            if (i.run.executor === 'bot') continue
            let alive = null
            try {
              if (i.run.subagentId) alive = agents.get(i.run.subagentId) || null
            } catch (e) { alive = null }
            const running = !!alive && alive.status === 'running'
            const lastT = i.updatedAt ? new Date(i.updatedAt).getTime() : 0
            const stale = now - lastT > staleMs
            if (!running || stale) {
              const why = alive === null ? '执行子代理已失活' : (alive.status !== 'running' ? '执行子代理已空闲（未正常落盘）' : '执行超过 ' + Math.round(staleMs / 60000) + ' 分钟无进展')
              i.run = null
              i.status = 'todo'
              i.retries = (i.retries || 0) + 1
              addComment(i, 'system', why + '，已回到待执行')
              logActivity(i, 'status', 'system', 'in_progress', 'todo')
              touched = true
            }
          } else if (i.status === 'in_review' && i.acceptanceSubagentId) {
            let dead = false
            try {
              dead = !agents.get(i.acceptanceSubagentId)
            } catch (e) { dead = true }
            if (dead) {
              i.acceptanceSubagentId = null
              touched = true
            }
          }
        }
        return touched ? { commit: true, touched: true } : { commit: false }
      })
      if (out && out.touched) {
        if (store.state.autoAccept) scheduleAcceptancePass(store)
        scheduleBatch(store)
      }
      // bounded merge retry for previously failed automatic merges
      for (const i of store.state.issues) {
        if (i.status === 'done' && i.baseBranch && (i.mergeFails || 0) > 0 && (i.mergeFails || 0) < 3) {
          await mergeIssueBranch(store, i)
        }
      }
    }

    async function healthScanAll() {
      for (const store of stores.values()) {
        try {
          await healthScan(store)
        } catch (e) {
          console.error('kanban: health scan failed', e)
        }
      }
    }

    // ---------------- RPC handlers ----------------
    const handlers = {
      'kanban.getWorkspaces': async (args) => {
        const workspaces = workspaceRegistry ? workspaceRegistry.list().map(w => ({ id: w.id, title: w.title, path: w.path, sessionCount: w.sessionIds.length })) : []
        let defaultWorkspaceId = null
        // [ai-worker extension] the conversation the user has open: the workspace whose sessionIds contain it
        try {
          const sid = args && args.sessionId
          if (sid && workspaceRegistry) {
            const owner = workspaceRegistry.list().find((w) => (w.sessionIds || []).includes(sid))
            if (owner) defaultWorkspaceId = owner.id
          }
        } catch (e) {}
        try {
          // [ai-worker extension] prefer the currently displayed session's cwd (first agent with a cwd);
          // currentInitiator() may be the lead agent's session instead of what the user is looking at
          let cwd = null
          for (const a of (agents && typeof agents.list === 'function' ? agents.list() : [])) { cwd = sessionCwd(a && a.session); if (cwd) break }
          if (!cwd) {
            const init = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
            cwd = sessionCwd(init && init.session)
          }
          if (!defaultWorkspaceId && cwd && workspaceRegistry) {
            const ws = await workspaceRegistry.resolveByPath(cwd)
            if (ws) defaultWorkspaceId = ws.id
          }
        } catch (e) {}
        if (!defaultWorkspaceId && workspaces.length) defaultWorkspaceId = workspaces[0].id
        return { ok: true, workspaces, defaultWorkspaceId }
      },

      'kanban.getState': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '工作区不存在或不可用' }
        return { ok: true, state: stateView(store) }
      },

      'kanban.getDashboard': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '工作区不存在或不可用' }
        const s = store.state
        const issues = s.issues || []
        const pad2 = (n) => String(n).padStart(2, '0')
        const localDate = (iso) => {
          const d = new Date(iso)
          return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
        }
        const now = new Date()
        const today = localDate(now)
        const in7Str = localDate(new Date(now.getTime() + 7 * 86400000))

        // 各状态计数（archived 按归档标记单独计，不占原状态位）
        const totals = { backlog: 0, todo: 0, in_progress: 0, in_review: 0, blocked: 0, done: 0, canceled: 0, archived: 0 }
        for (const i of issues) {
          if (i.archivedAt) totals.archived += 1
          else if (totals[i.status] !== undefined) totals[i.status] += 1
        }

        // 完成度：以「非归档、非取消」议题为交付范围
        const active = issues.filter(i => !i.archivedAt && i.status !== 'canceled')
        const completion = {
          total: active.length,
          done: active.filter(i => i.status === 'done').length,
          percent: active.length ? Math.round(active.filter(i => i.status === 'done').length / active.length * 100) : 0,
        }

        // 优先级分布（键：urgent/high/medium/low/none）
        const priority = {}
        for (const i of issues) {
          if (i.archivedAt) continue
          const p = i.priority || 'none'
          priority[p] = (priority[p] || 0) + 1
        }

        // 标签分布：每标签 { name, color, count }，颜色取自 state.labels 定义
        const labels = (s.labels || []).map(l => {
          let count = 0
          for (const i of issues) { if (!i.archivedAt && (i.labels || []).includes(l.name)) count += 1 }
          return { name: l.name, color: l.color, count }
        })

        // 贡献者：activity.by + comments.who 合并统计，排除 'system'（自动流转噪音），取 top 8
        const contrib = new Map()
        const bump = (who) => { if (!who || who === 'system') return; contrib.set(who, (contrib.get(who) || 0) + 1) }
        for (const i of issues) {
          for (const a of (i.activity || [])) bump(a.by)
          for (const c of (i.comments || [])) bump(c.who)
        }
        const contributors = Array.from(contrib.entries())
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 8)

        // 需要关注：未读 / 阻塞（含具体列表）
        const unreadList = issues.filter(i => !i.archivedAt && i.unread).map(i => ({ id: i.id, title: i.title }))
        const blockedList = issues.filter(i => !i.archivedAt && i.status === 'blocked').map(i => ({ id: i.id, title: i.title }))
        const attention = { unread: unreadList.length, blocked: blockedList.length, unreadList, blockedList }

        // 进行中
        const inProgress = issues.filter(i => !i.archivedAt && i.status === 'in_progress').map(i => ({
          id: i.id, title: i.title, assignee: i.assignee || null,
          run: i.run ? (i.run.status || 'done') : null, priority: i.priority || 'none',
        }))

        // 7 天内到期（排除已完成/取消/归档；dueDate 为 YYYY-MM-DD 字符串，字典序即日期序）
        const dueSoon = issues
          .filter(i => !i.archivedAt && i.status !== 'done' && i.status !== 'canceled' && i.dueDate && i.dueDate >= today && i.dueDate <= in7Str)
          .map(i => ({ id: i.id, title: i.title, dueDate: i.dueDate }))
          .sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0))

        // 近 14 天活动条数（含今天，无活动的天补 0）
        const days = []
        for (let i = 13; i >= 0; i--) days.push({ date: localDate(new Date(now.getTime() - i * 86400000)), count: 0 })
        const byDay = {}
        for (const i of issues) for (const a of (i.activity || [])) {
          const k = localDate(a.at)
          byDay[k] = (byDay[k] || 0) + 1
        }
        for (const d of days) d.count = byDay[d.date] || 0
        const activityByDay = days

        // 有子议题的父议题完成度
        const childrenProgress = issues.filter(i => !i.archivedAt).map(i => {
          const kids = issues.filter(c => c.parentId === i.id && !c.archivedAt)
          if (!kids.length) return null
          const done = kids.filter(c => c.status === 'done').length
          return { id: i.id, title: i.title, done, total: kids.length, percent: Math.round(done / kids.length * 100) }
        }).filter(Boolean)

        // 简单进度预测：近 7 天平均每日完成数 → 剩余交付范围的预计天数（估算法，非严格统计）
        const doneByDay = {}
        for (const i of issues) for (const a of (i.activity || [])) {
          if (a.kind === 'status' && a.to === 'done') { const k = localDate(a.at); doneByDay[k] = (doneByDay[k] || 0) + 1 }
        }
        let doneSum = 0
        for (const d of days.slice(-7)) doneSum += doneByDay[d.date] || 0
        const avgDonePerDay = Math.round(doneSum / 7 * 10) / 10
        const remaining = active.filter(i => i.status !== 'done').length
        const forecast = {
          avgDonePerDay, remaining,
          estDays: avgDonePerDay > 0 ? Math.ceil(remaining / avgDonePerDay) : null,
          note: avgDonePerDay > 0 ? '' : '近 7 天无完成记录，暂无法估算',
        }

        return {
          ok: true,
          dashboard: { totals, completion, priority, labels, contributors, attention, inProgress, dueSoon, activityByDay, childrenProgress, forecast },
        }
      },

      'kanban.createIssue': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const title = args && typeof args.title === 'string' ? args.title.trim() : ''
        if (!title) return { ok: false, message: '标题不能为空' }
        const result = await mutate(store, (s) => {
          const labels = (Array.isArray(args.labels) ? args.labels : []).map(l => validLabel(s, l)).filter(Boolean)
          const issue = {
            id: nextId(s), title, description: (args && typeof args.description === 'string' ? args.description : '') || '',
            status: 'backlog', priority: args && args.priority || 'none', labels,
            dueDate: args && args.dueDate || null, assignee: args && args.assignee || null,
            // [ai-worker extension] who executes: a generic DSH agent (default) or a long-lived bot
            assigneeType: args && args.assigneeType === 'bot' ? 'bot' : (args && args.assigneeType === 'agent' ? 'agent' : null),
            assigneeId: args && typeof args.assigneeId === 'string' ? args.assigneeId : null,
            taskType: args && typeof args.taskType === 'string' ? args.taskType : null,
            acceptanceCriteria: Array.isArray(args && args.acceptanceCriteria) ? args.acceptanceCriteria.slice() : null,
            participants: Array.isArray(args.participants) ? args.participants.slice() : [], parentId: args && args.parentId || null, blockedBy: args && Array.isArray(args.blockedBy) ? args.blockedBy.slice() : [], blocks: [], related: [],
            comments: [], activity: [], retries: 0, unread: false, archivedAt: null, version: 1,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          }
          s.issues.push(issue)
          // [ai-worker extension] the orchestrator creates workflow tasks directly in todo
          if (args && args.status === 'todo' && (issue.blockedBy || []).length === 0) issue.status = 'todo'
          logActivity(issue, 'create', 'user')
          return { commit: true, issueId: issue.id }
        })
        return { ok: true, issueId: result.issueId, message: '已创建议题 ' + result.issueId }
      },

      'kanban.updateIssue': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const id = args && args.id, version = args && args.version
        const patch = args && args.patch
        if (!id || !patch) return { ok: false, message: '参数缺失' }
        const allowed = ['title', 'description', 'priority', 'labels', 'dueDate', 'parentId', 'blockedBy', 'blocks', 'related', 'recurrence', 'unread',
          // [ai-worker extension] executor assignment is editable (assignee is the display name)
          'assignee', 'assigneeType', 'assigneeId',
// [ai-worker extension] task type and acceptance criteria are editable (turn an issue into a requirement, refine criteria)
'taskType', 'acceptanceCriteria']
        return mutate(store, (s) => {
          const cur = findIssue(s, id)
          if (!cur) return { ok: false, message: '议题不存在' }
          if (typeof version === 'number' && cur.version !== version) return { ok: false, conflict: true, message: '该议题已在其他位置更新，看板已重新同步' }
          for (const key of allowed) {
            if (!(key in patch)) continue
            if (key === 'labels') cur.labels = (Array.isArray(patch.labels) ? patch.labels : []).map(l => validLabel(s, l)).filter(Boolean)
            else if (key === 'blockedBy' || key === 'blocks' || key === 'related') cur[key] = Array.isArray(patch[key]) ? patch[key].slice() : []
            else if (key === 'title' && typeof patch.title === 'string') cur.title = patch.title.trim()
            else cur[key] = patch[key]
          }
          const meaningful = Object.keys(patch).some(k => k !== 'labels' && k !== 'unread')
          if (meaningful) logActivity(cur, 'update', 'user')
          return { commit: true, ok: true, version: cur.version, message: '已更新' }
        })
      },

      'kanban.moveIssue': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const id = args && args.id, to = args && args.to, version = args && args.version
        if (!id || !to) return { ok: false, message: '参数缺失' }
        const out = await mutate(store, (s) => {
          const cur = findIssue(s, id)
          if (!cur) return { ok: false, message: '议题不存在' }
          if (typeof version === 'number' && cur.version !== version) return { ok: false, conflict: true, message: '该议题已在其他位置更新，看板已重新同步' }
          const from = cur.status
          if (from === to) return { ok: true, message: '已在' + to }
          const allowed = TRANSITIONS[from] || []
          if (!allowed.includes(to)) return { ok: false, message: '不允许的流转: ' + from + ' → ' + to }
          const note = args.note
          if (to === 'done' && from === 'in_review' && note) addComment(cur, 'user', '验收通过: ' + note)
          if (to === 'todo' && from === 'in_review') {
            if (note) addComment(cur, 'user', '打回: ' + note)
            cur.retries = (cur.retries || 0) + 1
            cur.run = { batchId: null, subagentId: null, status: 'failed' }
          }
          if (to === 'todo' && from === 'done') cur.run = { batchId: null, subagentId: null, status: 'failed' }
          // [ai-worker extension] a leftover 'running' marker would make every dispatcher skip the issue forever
          if (to === 'todo' && cur.run && cur.run.status === 'running') cur.run = null
          if (to === 'done') cur.acceptedAt = new Date().toISOString()
          cur.status = to
          logActivity(cur, 'status', 'user', from, to)
          return { commit: true, ok: true, version: cur.version, message: '已移动到 ' + to }
        })
        if (out.ok && to === 'todo' && store.state.autoAccept !== undefined) scheduleBatch(store)
        if (out.ok && to === 'done') {
          const done = findIssue(store.state, id)
          if (done) await mergeIssueBranch(store, done)
        }
        return out
      },

      'kanban.addComment': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const id = args && args.id, text = args && typeof args.text === 'string' ? args.text.trim() : ''
        if (!id || !text) return { ok: false, message: '参数缺失' }
        const out = await mutate(store, (s) => {
          const cur = findIssue(s, id)
          if (!cur) return { ok: false, message: '议题不存在' }
          addComment(cur, 'user', text)
          return { commit: true, ok: true, version: cur.version, message: '已评论' }
        })
        // [ai-worker extension] a human comment reaches the bot executing the issue (same session)
        if (out && out.ok) {
          try {
            const worker = ctx.get && ctx.get('aiWorker')
            if (worker && worker.runtime && typeof worker.runtime.onIssueComment === 'function') {
              const f = await worker.runtime.onIssueComment(args.workspaceId, id, text)
              if (f && f.delivered) out.message = '已评论，并已转达给正在执行的 Bot'
            }
          } catch (e) { /* forwarding is best effort */ }
        }
        return out
      },

      'kanban.archiveIssue': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const id = args && args.id, version = args && args.version, archived = !!(args && args.archived)
        return mutate(store, (s) => {
          const cur = findIssue(s, id)
          if (!cur) return { ok: false, message: '议题不存在' }
          if (typeof version === 'number' && cur.version !== version) return { ok: false, conflict: true, message: '该议题已在其他位置更新，看板已重新同步' }
          cur.archivedAt = archived ? new Date().toISOString() : null
          logActivity(cur, 'archive', 'user', archived ? 'active' : 'archived', archived ? 'archived' : 'active')
          return { commit: true, ok: true, version: cur.version, message: archived ? '已归档' : '已恢复' }
        })
      },

      'kanban.deleteIssue': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const id = args && args.id, version = args && args.version
        return mutate(store, (s) => {
          const idx = s.issues.findIndex(i => i.id === id)
          if (idx < 0) return { ok: false, message: '议题不存在' }
          const cur = s.issues[idx]
          if (typeof version === 'number' && cur.version !== version) return { ok: false, conflict: true, message: '该议题已在其他位置更新，看板已重新同步' }
          s.issues.splice(idx, 1)
          for (const i of s.issues) {
            i.blockedBy = (i.blockedBy || []).filter(x => x !== id)
            i.blocks = (i.blocks || []).filter(x => x !== id)
            i.related = (i.related || []).filter(x => x !== id)
          }
          return { commit: true, ok: true, message: '已删除' }
        })
      },

      'kanban.setAutoAccept': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const enabled = !!(args && args.enabled)
        await mutate(store, (s) => { s.autoAccept = enabled; return { commit: true } })
        if (enabled) scheduleAcceptancePass(store)
        return { ok: true, message: '自动验收已' + (enabled ? '开启' : '关闭') }
      },

      'kanban.setAutoExec': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const patch = args && args.patch
        if (!patch) return { ok: false, message: '参数缺失' }
        await mutate(store, (s) => {
          s.autoExec = s.autoExec || { enabled: false, intervalSec: 60, model: null, provider: null, effort: null, concurrency: 3 }
          if (patch.enabled !== undefined) s.autoExec.enabled = !!patch.enabled
          if (patch.intervalSec !== undefined) s.autoExec.intervalSec = Math.max(10, Math.min(3600, Number(patch.intervalSec) || 60))
          if (patch.concurrency !== undefined) s.autoExec.concurrency = Math.max(1, Math.min(10, Number(patch.concurrency) || 3))
          if (patch.model !== undefined) s.autoExec.model = patch.model ? String(patch.model) : null
          if (patch.provider !== undefined) s.autoExec.provider = patch.provider ? String(patch.provider) : null
          if (patch.effort !== undefined) s.autoExec.effort = patch.effort ? String(patch.effort) : null
          return { commit: true }
        })
        syncAutoTimer(store)
        if (store.state.autoExec && store.state.autoExec.enabled) {
          // kick off a first pass immediately
          const pending = store.state.issues.some(i => i.status === 'todo' && !i.archivedAt && (i.retries || 0) < MAX_RETRIES && !(i.run && i.run.status === 'running'))
          if (pending) scheduleBatch(store)
        }
        return { ok: true, message: '自动化设置已更新', autoExec: store.state.autoExec }
      },

      'kanban.getModels': async () => {
        try {
          const sel = agentDefaultModel ? agentDefaultModel.currentSelection() : undefined
          const provider = sel ? sel.provider : ''
          let models = []
          if (llm && provider) {
            try { models = await llm.listModels(provider) } catch (e) { models = [] }
          }
          return {
            ok: true,
            current: sel ? { provider: sel.provider, model: sel.model, effort: sel.reasoningEffort || null } : null,
            models: models.map(m => ({ id: m.id, name: m.name })),
          }
        } catch (e) {
          return { ok: false, message: '读取模型列表失败: ' + String(e) }
        }
      },

      'kanban.startBatch': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const candidates = store.state.issues.filter(i => i.status === 'todo' && !i.archivedAt && (i.retries || 0) < MAX_RETRIES && !(i.run && i.run.status === 'running'))
        if (!candidates.length) return { ok: true, message: '没有待执行的议题' }
        scheduleBatch(store)
        return { ok: true, message: '已开始执行批次（' + candidates.length + ' 个议题）' }
      },

      'kanban.accept': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const id = args && args.id, pass = !!(args && args.pass), report = args && typeof args.report === 'string' ? args.report : ''
        return mutate(store, (s) => {
          const cur = findIssue(s, id)
          if (!cur) return { ok: false, message: '议题不存在' }
          if (cur.status !== 'in_review') return { ok: false, message: '议题不在待验收状态' }
          if (pass) {
            cur.status = 'done'
            cur.acceptedAt = new Date().toISOString()
            addComment(cur, 'user', '验收通过: ' + report)
            logActivity(cur, 'status', 'user', 'in_review', 'done')
          } else {
            cur.status = 'todo'
            cur.retries = (cur.retries || 0) + 1
            cur.run = { batchId: null, subagentId: null, status: 'failed' }
            addComment(cur, 'user', '打回: ' + report)
            cur.lastFailure = { reason: report || '用户打回', at: new Date().toISOString(), from: 'user' }
            logActivity(cur, 'status', 'user', 'in_review', 'todo')
          }
          return { commit: true, ok: true, version: cur.version, message: pass ? '验收通过' : '已打回待执行', passed: pass }
        }).then(async (out) => {
          if (out && out.ok && out.passed) {
            const done = findIssue(store.state, id)
            if (done) await mergeIssueBranch(store, done)
          }
          return out
        })
      },

      'kanban.retryIssue': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const id = args && args.id
        if (!id) return { ok: false, message: '参数缺失' }
        const out = await mutate(store, (s) => {
          const cur = findIssue(s, id)
          if (!cur) return { ok: false, message: '议题不存在' }
          if (cur.status === 'in_progress') return { ok: false, message: '议题正在执行中，无法重试' }
          // reset failure state and send back to the todo queue
          cur.retries = 0
          cur.lastFailure = null
          cur.run = null
          if (cur.status !== 'todo') {
            const from = cur.status
            cur.status = 'todo'
            logActivity(cur, 'status', 'user', from, 'todo')
          }
          addComment(cur, 'user', '手动重试，重新加入执行队列')
          return { commit: true, ok: true, version: cur.version, message: '已重置并重新加入待执行' }
        })
        if (out.ok) scheduleBatch(store)
        return out
      },

      'kanban.createWorkspace': async (args) => {
        if (!workspaceRegistry) return { ok: false, message: '工作区服务不可用' }
        const path = args && typeof args.path === 'string' ? args.path.trim() : ''
        if (!path) return { ok: false, message: '路径不能为空' }
        try {
          const ws = await workspaceRegistry.create(path, args.title || undefined)
          return { ok: true, workspace: { id: ws.id, title: ws.title, path: ws.path, sessionCount: ws.sessionIds.length }, message: '已创建工作区 ' + ws.title }
        } catch (e) {
          return { ok: false, message: '创建工作区失败: ' + String(e) }
        }
      },

      'kanban.deleteWorkspace': async (args) => {
        if (!workspaceRegistry) return { ok: false, message: '工作区服务不可用' }
        const id = args && args.id
        const store = stores.get(id)
        if (store && store.state && store.state.issues.length) return { ok: false, message: '仅空项目可以删除。删除后无法恢复。' }
        const done = await workspaceRegistry.delete(id)
        stores.delete(id)
        return { ok: done, message: done ? '已删除工作区' : '工作区不存在' }
      },

      'kanban.addLabel': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const name = args && typeof args.name === 'string' ? args.name.trim() : ''
        if (!name) return { ok: false, message: '标签名不能为空' }
        return mutate(store, (s) => {
          if ((s.labels || []).some(l => l.name === name)) return { ok: false, message: '标签已存在' }
          s.labels.push({ name, color: args.color || DEFAULT_LABEL_COLOR })
          return { commit: true, ok: true, message: '已添加标签 ' + name }
        })
      },

      'kanban.deleteLabel': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const name = args && typeof args.name === 'string' ? args.name.trim() : ''
        if (!name) return { ok: false, message: '标签名不能为空' }
        return mutate(store, (s) => {
          const idx = (s.labels || []).findIndex(l => l.name === name)
          if (idx < 0) return { ok: false, message: '标签不存在' }
          s.labels.splice(idx, 1)
          for (const i of s.issues) {
            i.labels = (i.labels || []).filter(x => x !== name)
          }
          return { commit: true, ok: true, message: '已删除标签 ' + name }
        })
      },

      'kanban.updateLabel': async (args) => {
        const store = await storeOf(args && args.workspaceId)
        if (!store) return { ok: false, message: '请先选择工作区' }
        const name = args && typeof args.name === 'string' ? args.name.trim() : ''
        if (!name) return { ok: false, message: '标签名不能为空' }
        const nextName = args && typeof args.nextName === 'string' ? args.nextName.trim() : null
        const color = args && typeof args.color === 'string' ? args.color.trim() : null
        if (!nextName && !color) return { ok: false, message: '没有要更新的内容（nextName / color 至少给一项）' }
        return mutate(store, (s) => {
          const idx = (s.labels || []).findIndex(l => l.name === name)
          if (idx < 0) return { ok: false, message: '标签不存在' }
          const target = s.labels[idx]
          if (nextName) {
            if (nextName !== name && (s.labels || []).some(l => l.name === nextName)) {
              return { ok: false, message: '标签名「' + nextName + '」已存在' }
            }
            target.name = nextName
            // 同步所有议题的 labels 数组：旧名 → 新名
            for (const i of s.issues) {
              if ((i.labels || []).includes(name)) {
                i.labels = i.labels.map(x => x === name ? nextName : x)
              }
            }
          }
          if (color) {
            if (!/^#[0-9a-fA-F]{3,8}$/.test(color)) return { ok: false, message: '颜色格式不正确，应为 #hex' }
            target.color = color
          }
          return { commit: true, ok: true, message: '已更新标签 ' + name + (nextName ? ' → ' + nextName : '') }
        })
      },
    }

    async function readBody(req, limit) {
      const chunks = []
      let total = 0
      for await (const chunk of req) {
        total += chunk.length
        if (total > limit) throw new Error('body too large')
        chunks.push(chunk)
      }
      return Buffer.concat(chunks).toString('utf8')
    }

    // client RPC channel: POST { method, args } -> JSON response
    ctx.webServer.register({
      kind: 'exact',
      path: '/dsh-task-board',
      handler: async (req, res) => {
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        if (req.method !== 'POST') {
          res.writeHead(405)
          res.end(JSON.stringify({ ok: false, message: 'method not allowed' }))
          return
        }
        let payload = null
        try {
          payload = JSON.parse(await readBody(req, 4 * 1024 * 1024))
        } catch (e) {
          res.writeHead(400)
          res.end(JSON.stringify({ ok: false, message: 'bad request' }))
          return
        }
        const method = payload && payload.method
        const handler = handlers[method]
        if (!handler) {
          res.writeHead(404)
          res.end(JSON.stringify({ ok: false, message: 'unknown method: ' + method }))
          return
        }
        try {
          const out = await handler(payload.args)
          res.writeHead(200)
          res.end(JSON.stringify(out))
        } catch (e) {
          res.writeHead(500)
          res.end(JSON.stringify({ ok: false, message: 'handler error: ' + String(e) }))
        }
      },
    })

    // CSV export (PATCHES.md P12): GET /dsh-task-board/export.csv?workspaceId=<id>
    // Read-only: same store as the RPC channel, never writes the state file.
    const CSV_HEADER = ['id', '标题', '状态', '类型', '负责人', '创建时间']
    function csvQuote(value) {
      const s = value == null ? '' : String(value)
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
    }
    ctx.webServer.register({
      kind: 'exact',
      path: '/dsh-task-board/export.csv',
      handler: async (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET')
          res.setHeader('Content-Type', 'application/json')
          res.writeHead(405)
          res.end(JSON.stringify({ ok: false, message: 'method not allowed' }))
          return
        }
        let workspaceId = ''
        try { workspaceId = (new URL(req.url, 'http://localhost').searchParams.get('workspaceId') || '').trim() } catch (e) { workspaceId = '' }
        const store = workspaceId ? await storeOf(workspaceId) : null
        if (!store || !store.state) {
          res.setHeader('Content-Type', 'application/json')
          res.writeHead(400)
          res.end(JSON.stringify({ ok: false, message: 'invalid workspaceId' }))
          return
        }
        const rows = store.state.issues
          .filter(i => !i.archivedAt)
          .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .map(i => [i.id, i.title, i.status, i.taskType || '', (typeof i.assignee === 'string' && i.assignee) || i.assigneeId || '', i.createdAt])
        const lines = [CSV_HEADER, ...rows].map(r => r.map(csvQuote).join(','))
        res.setHeader('Content-Type', 'text/csv; charset=utf-8')
        res.setHeader('Content-Disposition', 'attachment; filename="issues-' + workspaceId + '.csv"')
        res.writeHead(200)
        res.end(Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8'))
      },
    })

    // ---------------- dynamic tools (main agent) ----------------
    async function toolStore(exec) {
      try {
        // prefer the calling agent's session cwd (exec.agent set by the agent loop)
        const agent = exec && exec.agent
        let cwd = sessionCwd(agent && agent.session)
        if (!cwd) {
          const init = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
          cwd = sessionCwd(init && init.session)
        }
        if (!cwd || !workspaceRegistry) return null
        const ws = await workspaceRegistry.resolveByPath(cwd)
        if (!ws) return null
        return storeOf(ws.id)
      } catch (e) { return null }
    }

    function toolDef(name, description, properties, required, execute) {
      return {
        name, description,
        parameters: { type: 'object', properties, required },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              ok: { type: 'boolean' },
              message: { type: 'string' },
              count: { type: 'number' },
              issues: { type: 'array', items: { type: 'object', additionalProperties: true } },
            },
          },
          render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
        },
        execute,
      }
    }

    const str = (d) => ({ type: 'string', description: d || '' })

    const mainTools = [
      toolDef('kanban_list_issues', '列出当前工作区看板上的议题（id/标题/状态/优先级/标签）。调用前先用它确认任务清单。',
        { status: str('可选：按状态过滤 backlog/todo/in_progress/in_review/blocked/done/canceled'), workspacePath: str('可选：指定工作区路径，默认当前会话工作区') },
        [],
        async (args, exec) => {
          let store = null
          if (args && args.workspacePath && workspaceRegistry) {
            const ws = await workspaceRegistry.resolveByPath(args.workspacePath)
            store = ws ? await storeOf(ws.id) : null
          } else {
            store = await toolStore(exec)
          }
          if (!store) return { ok: false, message: '无法解析工作区（当前会话未绑定工作区？）' }
          const list = store.state.issues.filter(i => !i.archivedAt).filter(i => !args.status || i.status === args.status)
            .map(i => ({ id: i.id, title: i.title, status: i.status, priority: i.priority, labels: i.labels, parentId: i.parentId || null, blockedBy: i.blockedBy || [], retries: i.retries || 0 }))
          return { ok: true, message: JSON.stringify(list), count: list.length, issues: list }
        }),

      toolDef('kanban_create_issue', '在看板上新建一个议题（进入待立项 backlog）。',
        { title: str('议题标题'), description: str('需求描述'), priority: str('优先级 none/urgent/high/medium/low'), labels: { type: 'array', items: { type: 'string' }, description: '标签名列表' }, parentId: str('可选：父议题 id'), workspacePath: str('可选：指定工作区路径，默认当前会话工作区') },
        ['title'],
        async (args, exec) => {
          let store = null
          if (args && args.workspacePath && workspaceRegistry) {
            const ws = await workspaceRegistry.resolveByPath(args.workspacePath)
            store = ws ? await storeOf(ws.id) : null
          } else {
            store = await toolStore(exec)
          }
          if (!store) return { ok: false, message: '无法解析工作区（当前会话未绑定工作区？）' }
          const out = await handlers['kanban.createIssue']({ workspaceId: store.ws.id, title: args.title, description: args.description, priority: args.priority, labels: args.labels, parentId: args.parentId })
          return out
        }),

      toolDef('kanban_update_issue', '更新议题字段（标题/描述/优先级/标签/截止/依赖）。',
        { id: str('议题 id'), title: str('新标题'), description: str('新描述'), priority: str('none/urgent/high/medium/low'), labels: { type: 'array', items: { type: 'string' } }, dueDate: str('ISO 日期或 null'), blocks: { type: 'array', items: { type: 'string' } }, blockedBy: { type: 'array', items: { type: 'string' } }, version: { type: 'number', description: '可选乐观锁版本号，不匹配时返回冲突' } },
        ['id'],
        async (args, exec) => {
          const store = await toolStore(exec)
          if (!store) return { ok: false, message: '无法解析工作区' }
          const patch = {}
          for (const k of ['title', 'description', 'priority', 'labels', 'dueDate', 'blocks', 'blockedBy']) if (k in args) patch[k] = args[k]
          return handlers['kanban.updateIssue']({ workspaceId: store.ws.id, id: args.id, version: args.version, patch })
        }),

      toolDef('kanban_move_issue', '移动议题到目标状态：backlog/todo/in_progress/in_review/blocked/done/canceled。移到 todo 会自动派发执行。',
        { id: str('议题 id'), to: str('目标状态'), note: str('可选备注（验收通过/打回原因等）'), version: { type: 'number', description: '可选乐观锁版本号' } },
        ['id', 'to'],
        async (args, exec) => {
          const store = await toolStore(exec)
          if (!store) return { ok: false, message: '无法解析工作区' }
          return handlers['kanban.moveIssue']({ workspaceId: store.ws.id, id: args.id, to: args.to, note: args.note, version: args.version })
        }),

      toolDef('kanban_start_batch', '开始执行批次：把当前工作区所有待执行（todo）议题派发给 executor 子 agent。',
        {}, [],
        async (_args, exec) => {
          const store = await toolStore(exec)
          if (!store) return { ok: false, message: '无法解析工作区' }
          return handlers['kanban.startBatch']({ workspaceId: store.ws.id })
        }),

      toolDef('kanban_accept', '手动验收通过一张待验收（in_review）议题，进入完成。',
        { id: str('议题 id'), report: str('验收说明') }, ['id'],
        async (args, exec) => {
          const store = await toolStore(exec)
          if (!store) return { ok: false, message: '无法解析工作区' }
          return handlers['kanban.accept']({ workspaceId: store.ws.id, id: args.id, pass: true, report: args.report })
        }),

      toolDef('kanban_reject', '打回一张待验收（in_review）议题到待执行，retries+1 并记录原因。',
        { id: str('议题 id'), reason: str('打回原因') }, ['id', 'reason'],
        async (args, exec) => {
          const store = await toolStore(exec)
          if (!store) return { ok: false, message: '无法解析工作区' }
          return handlers['kanban.accept']({ workspaceId: store.ws.id, id: args.id, pass: false, report: args.reason })
        }),

      toolDef('kanban_delete_issue', '删除看板上的一个议题（不可恢复；会同时解除其他议题对它的依赖）。', // [ai-worker extension]
        { id: str('议题 id'), version: { type: 'number', description: '可选乐观锁版本号' } },
        ['id'],
        async (args, exec) => {
          const store = await toolStore(exec)
          if (!store) return { ok: false, message: '无法解析工作区' }
          return handlers['kanban.deleteIssue']({ workspaceId: store.ws.id, id: args.id, version: args.version })
        }),

      toolDef('kanban_retry_issue', '重置一张失败/受阻议题的重试计数并重新加入待执行队列（立即派发）。',
        { id: str('议题 id') }, ['id'],
        async (args, exec) => {
          const store = await toolStore(exec)
          if (!store) return { ok: false, message: '无法解析工作区' }
          return handlers['kanban.retryIssue']({ workspaceId: store.ws.id, id: args.id })
        }),

      toolDef('kanban_set_auto_accept', '开启/关闭自动验收：开启后进入待验收（in_review）的议题会自动派发 acceptance 子 agent 验收。',
        { enabled: { type: 'boolean', description: '是否开启' } }, ['enabled'],
        async (args, exec) => {
          const store = await toolStore(exec)
          if (!store) return { ok: false, message: '无法解析工作区' }
          return handlers['kanban.setAutoAccept']({ workspaceId: store.ws.id, enabled: args.enabled })
        }),

      toolDef('kanban_list_workspaces', '列出所有工作区（id/标题/路径/会话数）。',
        {}, [],
        async () => {
          const workspaces = workspaceRegistry ? workspaceRegistry.list().map(w => ({ id: w.id, title: w.title, path: w.path, sessionCount: w.sessionIds.length })) : []
          return { ok: true, message: JSON.stringify(workspaces), count: workspaces.length, issues: workspaces }
        }),

      toolDef('kanban_create_workspace', '为已有目录创建工作区（用于跨工作区隔离验证）。',
        { path: str('目录路径'), title: str('可选显示标题') }, ['path'],
        async (args) => {
          return handlers['kanban.createWorkspace']({ path: args.path, title: args.title })
        }),

      toolDef('kanban_delete_workspace', '删除工作区注册（仅空项目可删除；有议题时拒绝）。',
        { id: str('工作区 id') }, ['id'],
        async (args) => {
          return handlers['kanban.deleteWorkspace']({ id: args.id })
        }),

      toolDef('kanban_set_auto_exec', '配置自动化执行：开启后按 intervalSec 秒间隔自动检索并派发工作区待执行（todo）议题；可指定推理模型（model）与推理强度（effort: off/high/max）与并行并发数（concurrency: 1-10，仅 git 工作区生效，非 git 自动串行）。',
        { enabled: { type: 'boolean', description: '是否开启自动化执行' }, intervalSec: { type: 'number', description: '轮询间隔（秒），最小 10' }, model: str('推理模型 id，留空用默认'), effort: str('推理强度 off/high/max，留空用默认'), concurrency: { type: 'number', description: '并行执行上限 1-10，缺省 3' } },
        ['enabled'],
        async (args, exec) => {
          const store = await toolStore(exec)
          if (!store) return { ok: false, message: '无法解析工作区' }
          const patch = { enabled: args.enabled }
          if (args.intervalSec !== undefined) patch.intervalSec = args.intervalSec
          if (args.model !== undefined) patch.model = args.model
          if (args.effort !== undefined) patch.effort = args.effort
          if (args.concurrency !== undefined) patch.concurrency = args.concurrency
          return handlers['kanban.setAutoExec']({ workspaceId: store.ws.id, patch })
        }),

      toolDef('kanban_update_label', '更新标签（改名/改色）。改名会同步所有议题上的标签名。',
        { name: str('当前标签名'), nextName: str('新标签名（可选）'), color: str('新颜色 #hex（可选）'), workspacePath: str('可选：指定工作区路径，默认当前会话工作区') },
        ['name'],
        async (args, exec) => {
          let store = null
          if (args && args.workspacePath && workspaceRegistry) {
            const ws = await workspaceRegistry.resolveByPath(args.workspacePath)
            store = ws ? await storeOf(ws.id) : null
          } else {
            store = await toolStore(exec)
          }
          if (!store) return { ok: false, message: '无法解析工作区（当前会话未绑定工作区？）' }
          const patch = {}
          if (args.nextName !== undefined) patch.nextName = args.nextName
          if (args.color !== undefined) patch.color = args.color
          return handlers['kanban.updateLabel']({ workspaceId: store.ws.id, name: args.name, ...patch })
        }),
    ]

    for (const tool of mainTools) {
      ctx.tools.register(tool)
    }

    // [ai-worker extension] host-side Task Center API consumed by dsh-ai-worker
    // (Task Runtime → Bot Execution Adapter). Task Board stays the single task
    // ledger; the orchestrator only reads/writes issues through this surface.
    const kanbanApi = {
      storeOf, mutate, findIssue, addComment, logActivity, issueView, stateView, saveReport,
      scheduleBatch, scheduleAcceptancePass, currentBranch, handlers, TRANSITIONS, MAX_RETRIES,
      workspaceOf(workspaceId) { return workspaceRegistry ? workspaceRegistry.get(workspaceId) : null },
      listWorkspaces() { return workspaceRegistry ? workspaceRegistry.list() : [] },
      setExternalExecutor(fn) {
        externalExecutor = typeof fn === 'function' ? fn : null
        if (!externalExecutor) return
        // issues parked only because the executor was missing go back to the queue
        for (const store of stores.values()) {
          if (!store.state) continue
          void mutate(store, (s) => {
            for (const i of s.issues) {
              if (i.assigneeType === 'bot' && i.status === 'blocked' && (i.comments || []).some((c) => String(c.text || '').includes('Bot 执行器未就绪'))) {
                i.status = 'todo'
                logActivity(i, 'status', 'system', 'blocked', 'todo')
              }
            }
            return { commit: true }
          }).then(() => scheduleBatch(store))
        }
      },
      get externalExecutor() { return externalExecutor },
      async getIssue(workspaceId, id) {
        const store = await storeOf(workspaceId)
        if (!store || !store.state) return null
        const cur = findIssue(store.state, id)
        return cur ? issueView(cur) : null
      },
      async listIssues(workspaceId, filter) {
        const store = await storeOf(workspaceId)
        if (!store || !store.state) return []
        return store.state.issues.filter((i) => !filter || filter(i)).map(issueView)
      },
      async createIssue(workspaceId, args) {
        return handlers['kanban.createIssue']({ ...args, workspaceId })
      },
      async updateIssue(workspaceId, id, patch, version) {
        return handlers['kanban.updateIssue']({ workspaceId, id, patch, version })
      },
      async moveIssue(workspaceId, id, to, note, version) {
        return handlers['kanban.moveIssue']({ workspaceId, id, to, note, version })
      },
      async comment(workspaceId, id, who, text) {
        const store = await storeOf(workspaceId)
        if (!store) return { ok: false, message: '工作区不存在' }
        return mutate(store, (s) => {
          const cur = findIssue(s, id)
          if (!cur) return { ok: false, message: '议题不存在' }
          addComment(cur, who || 'ai-worker', String(text || ''))
          return { commit: true, ok: true }
        })
      },
      /** Claim a todo bot-assigned issue for execution: in_progress + run.executor='bot'.
       * Returns false when the issue was claimed elsewhere meanwhile (parallel safety). */
      async claimForBot(workspaceId, id, botId, botName) {
        const store = await storeOf(workspaceId)
        if (!store) return { ok: false, message: '工作区不存在' }
        return mutate(store, (s) => {
          const cur = findIssue(s, id)
          if (!cur || cur.status !== 'todo' || cur.archivedAt || (cur.run && cur.run.status === 'running')) return { ok: false, commit: false }
          cur.status = 'in_progress'
          cur.run = { batchId: null, subagentId: null, status: 'running', executor: 'bot', assigneeId: botId || cur.assigneeId || null }
          logActivity(cur, 'status', 'ai-worker', 'todo', 'in_progress')
          addComment(cur, 'ai-worker', '已交给 ' + (botName || botId || 'Bot') + ' 执行')
          return { commit: true, ok: true }
        })
      },
      /** Workflow transition that bypasses the drag-and-drop TRANSITIONS table:
       * the orchestrator may send an issue straight from in_progress to done
       * (reviewed by a bot) or back to todo (rework). Logs activity + comment. */
      async setStatus(workspaceId, id, to, meta) {
        const store = await storeOf(workspaceId)
        if (!store) return { ok: false, message: '工作区不存在' }
        const out = await mutate(store, (s) => {
          const cur = findIssue(s, id)
          if (!cur) return { ok: false, message: '议题不存在' }
          const from = cur.status
          if (from === to) return { ok: true, unchanged: true }
          cur.status = to
          if (meta && meta.resetRun) cur.run = null
          if (to === 'done') cur.acceptedAt = new Date().toISOString()
          if (meta && meta.comment) addComment(cur, (meta && meta.who) || 'ai-worker', meta.comment)
          logActivity(cur, 'status', (meta && meta.by) || 'ai-worker', from, to)
          return { commit: true, ok: true, version: cur.version, from, to }
        })
        if (out && out.ok && to === 'todo') scheduleBatch(store)
        return out
      },
    }
    try {
      if (typeof ctx.provide === 'function') ctx.effect(() => ctx.provide('kanban', kanbanApi), 'kanban: service')
    } catch (e) { console.error('kanban: provide kanban service failed', e) }

    // periodic health scan: registered here (active fiber) so the interval is
    // cleaned up with the plugin; the scan itself repairs zombies/stuck states
    if (timer) {
      try {
        ctx.effect(() => timer.interval(() => { void healthScanAll() }, HEALTH_SCAN_MS))
      } catch (e) { /* scan disabled is better than a fatal load failure */ }
    }
}
