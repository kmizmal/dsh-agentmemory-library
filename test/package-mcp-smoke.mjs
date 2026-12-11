/** Ordinary stdio client against source or an installed tarball. No external services. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, existsSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'

export async function smoke(packageRoot = resolve(import.meta.dirname, '..')) {
  const versions = ['2025-06-18', '2025-03-26', '2024-11-05']
  const work = mkdtempSync(join(tmpdir(), 'aml-stdio-'))
  const expected = ['list','publish','read','replace','search','status','write'].map(s => 'library_' + s)
  try {
    for (const version of versions) {
      const library = join(work, version)
      mkdirSync(library)
      writeFileSync(join(library, '第一篇.md'), '# One\n\nblueberry fixture\n')
      const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:AGENTMEMORY|DSH|XDG|NODE_OPTIONS)/i.test(k)))
      Object.assign(childEnv, { HOME: work, USERPROFILE: work, DSH_HOME: work, DSH_AGENTS_HOME: work,
        AGENTMEMORY_MODE: 'local', AGENTMEMORY_LOCAL_ROOT: library, AGENTMEMORY_ROOT: work })
      const child = spawn(process.execPath, [join(packageRoot, 'mcp','server.mjs')], {
        cwd: work, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      })
      const exits = once(child, 'close')
      // Drain logs, never copy vendor or credential strings into a public report.
      child.stderr.resume()
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      let id = 0
      const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg })+'\n')
      const watchdog = setTimeout(() => child.kill(), 20_000)
      try {
        const call = async (method, params = {}) => {
          send({ method, params, id: ++id })
          const next = await lines.next()
          assert.equal(next.done, false, 'stdio closed before reply')
          const msg = JSON.parse(next.value)
          assert.equal(msg.id, id)
          assert.equal(msg.error, undefined, 'unexpected protocol error')
          return msg.result
        }
        const tool = async (name, args = {}) => {
          const r = await call('tools/call', { name: 'library_' + name, arguments: args })
          const payload = JSON.parse(r.content[0].text)
          assert.equal(r.isError, false, 'tool failed: '+name+' '+(payload.code ?? ''))
          if (version === versions[0]) assert.deepEqual(r.structuredContent, payload)
          else assert.equal(Object.hasOwn(r, 'structuredContent'), false)
          return payload
        }
        const init = await call('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'release-check', version: '1' } })
        assert.equal(init.protocolVersion, version)
        send({method:'notifications/initialized'})
        assert.deepEqual(await call('ping'), {})
        const list = await call('tools/list')
        assert.deepEqual(list.tools.map(t => t.name).sort(), expected)
        assert.ok(list.tools.every(t => t.inputSchema.additionalProperties === false))
        assert.equal((await tool('status')).root, library)
        assert.equal((await tool('list')).entries[0].path, '第一篇.md')
        assert.equal((await tool('search', {query:'blueberry',limit:1})).hits[0].path,'第一篇.md')
        assert.match((await tool('read', {path:'第一篇.md'})).content, /blueberry/)
        const note='普通笔记.md'
        assert.equal((await tool('write',{path:note, content:'# Hello\n\napple\n', mode:'create', publish:true})).publish.ok, true)
        assert.ok(existsSync(join(library,'_index.json')) && !existsSync(join(work,'_index.json')))
        assert.equal((await tool('replace',{path:note, oldString:'apple',newString:'peach',all:false,count:1})).changed, true)
        assert.match(readFileSync(join(library,note),'utf8'), /peach/)
        assert.equal((await tool('publish',{check:true, noVerify:true})).exitCode, 0)
        assert.equal((await tool('publish')).exitCode, 0)
        assert.ok(existsSync(join(library,'_索引.md')) && !existsSync(join(work,'_索引.md')))
      } finally {
        child.stdin.end()
        await exits
        clearTimeout(watchdog)
      }
    }
    console.log('MCP packaged-entry smoke: 3 negotiated versions; 7/7 tools each; selected-root publish and text compatibility passed.')
  } finally { rmSync(work, {recursive:true,force:true}) }
}
