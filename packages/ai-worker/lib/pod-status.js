/** Mapping between dsh-bot task status and Task Run status (pure). */
import { RUN_STATUS } from './store.js'

export const POD_TERMINAL = new Set(['done', 'failed', 'cancelled'])

/** dsh-bot TaskStatus → Task Run status. 'review' means the bot delivered and awaits acceptance. */
export function runStatusFromPod(podStatus) {
  switch (podStatus) {
    case 'queued': return RUN_STATUS.QUEUED
    case 'running': return RUN_STATUS.RUNNING
    case 'waiting': return RUN_STATUS.WAITING_INPUT
    case 'paused': return RUN_STATUS.WAITING_INPUT
    case 'review': return RUN_STATUS.WAITING_APPROVAL
    case 'done': return RUN_STATUS.SUCCEEDED
    case 'failed': return RUN_STATUS.FAILED
    case 'stopped':
    case 'cancelled': return RUN_STATUS.CANCELLED
    default: return RUN_STATUS.RUNNING
  }
}

/** Pod finished the work and the result is deliverable to the kanban. */
export function isDelivered(podStatus) {
  return podStatus === 'done' || podStatus === 'review'
}

/** Read the verdict a reviewer bot was asked to put on the first line of its summary.
 *  null = the reviewer gave no verdict: never treated as a pass (the run is then blocked for a human). */
export function parseVerdict(summary) {
  const text = String(summary || '')
  const m = text.match(/VERDICT\s*[:：]\s*(pass|fail)/i) || text.match(/(?:审核|评审|验收)(?:结论)?\s*[:：]?\s*(通过|不通过)/)
  if (m) {
    const v = m[1].toLowerCase()
    if (v === 'pass' || v === '通过') return 'pass'
    if (v === 'fail' || v === '不通过') return 'fail'
  }
  const hasFail = /\bfail(ed)?\b|不通过|未通过|打回/i.test(text)
  const hasPass = /\bpass(ed|es)?\b|通过/i.test(text)
  if (hasFail && !hasPass) return 'fail'
  if (hasPass && !hasFail) return 'pass'
  return null
}

/** First meaningful line of a report, for kanban comments. */
export function firstLine(text, max = 160) {
  const line = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean)[0] || ''
  return line.length > max ? line.slice(0, max) + '…' : line
}

export const ARTIFACT_TYPE_FOR_TASK = Object.freeze({
  design: 'DESIGN_DOC', development: 'CODE_DIFF', review: 'REVIEW_REPORT', test: 'TEST_REPORT', general: 'OTHER',
})

/** "STATUS: stuck" — the bot hit a genuine dead end (missing permission/info/dependency) and stopped on purpose. */
export function isStuck(summary) {
  return /^\s*STATUS:\s*stuck\b/im.test(String(summary || ''))
}
export function stuckReason(summary) {
  const lines = String(summary || '').split('\n').map((l) => l.trim()).filter(Boolean)
  return (lines[1] || lines[0] || '').replace(/^STATUS:\s*stuck\s*[-:：]?\s*/i, '').slice(0, 200)
}
