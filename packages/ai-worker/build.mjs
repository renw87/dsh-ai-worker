/**
 * Build for dsh-ai-worker: lib/ mirrors src/ (host half = plain ESM, copied verbatim).
 * The browser half lives in pod-ui (the unified「AI Worker」workbench), so there is no
 * client bundle here. Usage: node build.mjs [--watch]
 */
import { readdirSync, copyFileSync, mkdirSync, watchFile } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))

function build() {
  mkdirSync(join(ROOT, 'lib'), { recursive: true })
  for (const f of readdirSync(join(ROOT, 'src'))) if (f.endsWith('.js')) copyFileSync(join(ROOT, 'src', f), join(ROOT, 'lib', f))
  console.log('[dsh-ai-worker] built lib/')
}

build()
if (process.argv.includes('--watch')) {
  watchFile(join(ROOT, 'src', 'index.js'), { interval: 300 }, () => { try { build() } catch (e) { console.error(e) } })
  console.log('[dsh-ai-worker] watching src/ (Ctrl+C to stop)')
}
