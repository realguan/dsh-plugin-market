import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

test('a changed release asset invalidates only its Git resolution', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'market-cache-test-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const converter = fileURLToPath(new URL('./convert.mjs', import.meta.url))
  async function cached(tarball) {
    // Unsupported hosts produce cacheable skips without any network access.
    const plugins = [
      { url: 'https://example.org/one', npm: null, version: null, tarball },
      { url: 'https://example.org/two' },
    ]
    await writeFile(join(cwd, 'source.json'), JSON.stringify({ plugins }))
    execFileSync(process.execPath, [converter, '--input', 'source.json', '--report', 'report.json'], { cwd })
    return JSON.parse(await readFile(join(cwd, 'report.json'), 'utf8')).counts.cached
  }
  assert.equal(await cached(undefined), 0)
  assert.equal(await cached('https://example.org/one/v1.tgz'), 1)
  assert.equal(await cached('https://example.org/one/v1.tgz'), 2)
  assert.equal(await cached('https://example.org/one/v2.tgz'), 1)
})
