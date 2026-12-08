#!/usr/bin/env node
// Keep the scheduler local: only render corpus and rebuild the disk index.
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

if (process.argv.length !== 2) {
  console.error('This scheduler takes no arguments; use archive-memsearch.mjs --check for a preview.')
  process.exitCode = 2
} else {
  function stage(file, args) {
    console.log(`[${new Date().toISOString()}] ${file} ${args.join(' ')}`)
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args], {stdio:'inherit'})
    if (result.error) console.error(result.error.message)
    return result.status ?? 1
  }
  const archive = stage('archive-memsearch.mjs', [])
  // Build an index of already archived files even when today's archive fails.
  const index = stage('sync.mjs', ['--index'])
  console.log(`archive=${archive} index=${index}`)
  process.exitCode = index || archive
}
