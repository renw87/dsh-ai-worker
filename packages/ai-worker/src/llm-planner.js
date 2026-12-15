/** LLM-backed planning: a short-lived DSH subagent turns a requirement into a plan; falls back to the static template. */
import { normalizePlan, planPrompt, PLAN_SCHEMA, staticPlan } from './planner.js'

const PLANNER_PERSONA = [
  'You are the Task Planner of an AI engineering team. You decompose one requirement into ordered, verifiable subtasks.',
  'Never ask the user. Answer only with the structured result defined by the output schema.',
].join('\n')

function pickParent(ws, agents) {
  try {
    const init = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
    if (init && agents.get(init.session?.id) === init) return init
  } catch (e) {}
  if (agents) {
    for (const sid of ws.sessionIds || []) { const a = agents.get(sid); if (a) return a }
    if (typeof agents.list === 'function') { try { const all = agents.list(); if (all && all.length) return all[0] } catch (e) {} }
  }
  return null
}

export function createPlanner({ subagents, agents, warn }) {
  return {
    static: staticPlan,
    normalize: normalizePlan,
    async plan({ title, description, type = 'development', store, registry }) {
      const base = { title, description, type }
      const parent = pickParent(store.ws, agents)
      if (!subagents || !parent) return staticPlan(base)
      try {
        const run = await subagents.start('spawn', {
          label: 'ai-worker-planner',
          prompt: [{ type: 'text', text: planPrompt({ title, description, bots: registry.list(store) }) }],
          persona: PLANNER_PERSONA,
          outputSchema: PLAN_SCHEMA,
          parent,
          signal: { aborted: false, throwIfAborted() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true } },
        })
        const result = await Promise.race([run.result, new Promise((r) => setTimeout(() => r(null), 180000))])
        try { await run.dispose() } catch (e) {}
        const structured = result && result.structured
        if (!structured || !Array.isArray(structured.subtasks) || !structured.subtasks.length) return staticPlan(base)
        return normalizePlan(structured, base)
      } catch (e) {
        warn?.('ai-worker: LLM planning failed, using static plan: ' + (e && e.message || e))
        return staticPlan(base)
      }
    },
  }
}
