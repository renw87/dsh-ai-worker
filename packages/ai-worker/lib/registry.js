/**
 * Bot Registry: reads dsh-bot bots through the public ctx.pod.bots surface and
 * presents them as BotProfile records. It never touches dsh-bot's database.
 */
import { ROLE_FOR_TYPE, TASK_TYPES } from './store.js'

export function toProfile(bot, store) {
  if (!bot) return null
  return {
    id: bot.id,
    name: bot.name,
    role: bot.title || (bot.role === 'lead' ? '负责人' : '成员'),
    botRole: bot.role,
    description: bot.card?.duties || '',
    capabilities: [...(bot.capabilities || [])],
    toolProfile: bot.toolProfile,
    permissionProfile: bot.toolProfile,
    enabled: !bot.archivedAt,
    maxConcurrency: store ? store.maxConcurrencyFor(bot.id) : undefined,
    model: bot.model || null,
  }
}

function textOf(bot) {
  return [bot.name, bot.title, ...(bot.capabilities || []), bot.persona || '', bot.card?.duties || ''].join(' ').toLowerCase()
}

/** Score how well a bot matches a role (pinned id wins; then keyword hits). */
export function scoreBotForRole(bot, roleKey, roles) {
  const role = roles[roleKey] || {}
  if (role.botId && role.botId === bot.id) return 1000
  if (role.botId && role.botId !== bot.id) return -1 // role pinned to another bot
  const hay = textOf(bot)
  let score = 0
  for (const k of role.keywords || []) if (k && hay.includes(String(k).toLowerCase())) score += 10
  if (roleKey === 'lead' && bot.role === 'lead') score += 5
  if (bot.toolProfile === 'talk') score -= 5 // chat-only bots cannot do work
  return score
}

export class BotRegistry {
  constructor({ pod, stores }) {
    this.pod = pod
    this.stores = stores
  }

  available() { return !!(this.pod && this.pod.bots && typeof this.pod.bots.active === 'function') }

  list(store) {
    if (!this.available()) return []
    try { return this.pod.bots.active().map((b) => toProfile(b, store)).filter(Boolean) } catch (e) { return [] }
  }

  get(id, store) {
    if (!id || !this.available()) return null
    try { return toProfile(this.pod.bots.get(id) || this.pod.bots.resolve(id), store) } catch (e) { return null }
  }

  resolve(nameOrId, store) {
    if (!nameOrId || !this.available()) return null
    try { return toProfile(this.pod.bots.resolve(nameOrId), store) } catch (e) { return null }
  }

  /** Pick the best enabled bot for a task type using the workspace role mapping. */
  pickFor(taskType, store, { exclude = [] } = {}) {
    const roleKey = ROLE_FOR_TYPE[TASK_TYPES.includes(taskType) ? taskType : 'general'] || 'developer'
    const roles = store.state.botRoles
    const pinned = roles[roleKey] && roles[roleKey].botId
    if (pinned) {
      const bot = this.get(pinned, store)
      if (bot && bot.enabled) return bot
    }
    let best = null, bestScore = 0
    for (const bot of this.list(store)) {
      if (!bot.enabled || exclude.includes(bot.id)) continue
      const score = scoreBotForRole({ ...bot, persona: '' }, roleKey, roles)
      if (score > bestScore) { best = bot; bestScore = score }
    }
    if (!best) {
      // fall back to any working bot (non chat-only), preferring members
      best = this.list(store).find((b) => b.enabled && b.toolProfile !== 'talk' && !exclude.includes(b.id)) || null
    }
    return best
  }

  lead(store) {
    if (!this.available()) return null
    try { return toProfile(this.pod.bots.lead(), store) } catch (e) { return null }
  }
}
