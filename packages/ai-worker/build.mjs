/**
 * Build for dsh-ai-worker: lib/ mirrors src/ (host half = plain ESM, copied verbatim),
 * and src/client/index.js is wrapped in the window.__ModuleLoader__ protocol the
 * web shell uses for browser halves (same approach as dsh-task-board).
 * Usage: node build.mjs [--watch]
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ID = 'dsh-ai-worker'

function build() {
  mkdirSync(join(ROOT, 'lib'), { recursive: true })
  for (const f of readdirSync(join(ROOT, 'src'))) {
    if (f.endsWith('.js')) copyFileSync(join(ROOT, 'src', f), join(ROOT, 'lib', f))
  }
  const clientSource = readFileSync(join(ROOT, 'src', 'client', 'index.js'), 'utf8')
  writeFileSync(join(ROOT, 'lib', 'client.js'), [
    'window.__ModuleLoader__.load({',
    '\tid: ' + JSON.stringify(PLUGIN_ID) + ',',
    '\tfactory: (require) => {',
    '\t\tvar module = { exports: {} };',
    '\t\tvar exports = module.exports;',
    ...clientSource.split('\n').map((line) => '\t\t' + line),
    '\t\treturn module.exports;',
    '\t}',
    '})',
    '',
  ].join('\n'))
  console.log('[dsh-ai-worker] built lib/')
}

build()
if (process.argv.includes('--watch')) {
  const { watchFile } = await import('node:fs')
  for (const f of ['src/index.js', 'src/client/index.js']) watchFile(join(ROOT, f), { interval: 300 }, () => { try { build() } catch (e) { console.error(e) } })
  console.log('[dsh-ai-worker] watching src/')
}
