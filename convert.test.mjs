import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const converter = fileURLToPath(new URL('./convert.mjs', import.meta.url))
const OLD_COMMIT = '1'.repeat(40)
const NEW_COMMIT = '2'.repeat(40)

function gitManifest(version, dshRange) {
  return JSON.stringify({
    name: 'example-git-plugin',
    version,
    description: 'Example Git plugin',
    engines: { dsh: dshRange },
    dsh: { bundle: { patch: './dsh.patch.yml' } },
  })
}

async function gitFixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'market-git-head-test-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const bin = join(cwd, 'bin')
  await mkdir(bin)
  const gitLog = join(cwd, 'git.log')
  const fetchLog = join(cwd, 'fetch.log')
  const git = join(bin, 'git')
  await writeFile(git, [
    '#!/bin/sh',
    'printf "%s\\n" "$*" >> "$FAKE_GIT_LOG"',
    'if [ "$FAKE_GIT_FAIL" = "1" ]; then',
    '  echo "fatal: simulated git failure" >&2',
    '  exit 128',
    'fi',
    'printf "%s\\tHEAD\\n" "$FAKE_GIT_SHA"',
    '',
  ].join('\n'))
  await chmod(git, 0o755)
  const preload = join(cwd, 'fetch-stub.mjs')
  await writeFile(preload, [
    "import { appendFileSync } from 'node:fs'",
    'globalThis.fetch = async (input) => {',
    '  const url = String(input)',
    "  if (process.env.FAKE_FETCH_LOG) appendFileSync(process.env.FAKE_FETCH_LOG, `${url}\\n`)",
    "  if (url.startsWith('https://raw.githubusercontent.com/example/plugin/')) {",
    "    if (!process.env.FAKE_MANIFEST) throw new Error('manifest fetch is not allowed in this step')",
    "    return new Response(process.env.FAKE_MANIFEST, { status: 200, headers: { 'content-type': 'application/json' } })",
    '  }',
    '  throw new Error(`unexpected fetch: ${url}`)',
    '}',
    '',
  ].join('\n'))
  await writeFile(join(cwd, 'source.json'), JSON.stringify({
    plugins: [{
      url: 'https://github.com/example/plugin',
      name: 'Example Git Plugin',
      description: 'Example Git plugin',
      added: '2026-01-01',
    }],
  }))

  async function countLines(file) {
    try {
      return (await readFile(file, 'utf8')).split('\n').filter(Boolean).length
    } catch {
      return 0
    }
  }

  async function run({ sha, manifest, fail = false }) {
    execFileSync(process.execPath, [
      '--import', pathToFileURL(preload).href,
      converter,
      '--input', 'source.json',
      '--output', 'index.json',
      '--report', 'report.json',
      '--cache', '.cache',
      '--retries', '1',
      '--timeout-ms', '2000',
    ], {
      cwd,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_TOKEN: '',
        GH_TOKEN: '',
        FAKE_GIT_SHA: sha,
        FAKE_GIT_FAIL: fail ? '1' : '',
        FAKE_GIT_LOG: gitLog,
        FAKE_FETCH_LOG: fetchLog,
        FAKE_MANIFEST: manifest ?? '',
      },
    })
    const index = JSON.parse(await readFile(join(cwd, 'index.json'), 'utf8'))
    const report = JSON.parse(await readFile(join(cwd, 'report.json'), 'utf8'))
    return {
      report,
      plugin: index.plugins[0],
      gitCalls: await countLines(gitLog),
      fetchCalls: await countLines(fetchLog),
    }
  }

  return { run }
}

test('a changed release asset invalidates only its Git resolution', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'market-cache-test-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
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

test('cached Git resolutions are revalidated against HEAD every run', async t => {
  const { run } = await gitFixture(t)
  const first = await run({ sha: OLD_COMMIT, manifest: gitManifest('0.1.0', '>=0.1.0') })
  assert.equal(first.report.counts.cached, 0)
  assert.equal(first.plugin.versions[0].version, '0.1.0')
  assert.equal(first.plugin.versions[0].source.commit, OLD_COMMIT)
  assert.equal(first.plugin.versions[0].engines.dsh, '>=0.1.0')
  assert.equal(first.gitCalls, 1)
  assert.equal(first.fetchCalls, 1)

  // Same HEAD: reuse the cached resolution without fetching the manifest again.
  const second = await run({ sha: OLD_COMMIT })
  assert.equal(second.report.counts.cached, 1)
  assert.equal(second.plugin.versions[0].version, '0.1.0')
  assert.equal(second.plugin.versions[0].source.commit, OLD_COMMIT)
  assert.equal(second.gitCalls, 2)
  assert.equal(second.fetchCalls, 1)

  // Moved HEAD: replace the cached commit, manifest version and DSH range.
  const third = await run({ sha: NEW_COMMIT, manifest: gitManifest('0.2.0', '>=0.2.0') })
  assert.equal(third.report.counts.cached, 0)
  assert.equal(third.plugin.versions[0].version, '0.2.0')
  assert.equal(third.plugin.versions[0].source.commit, NEW_COMMIT)
  assert.equal(third.plugin.versions[0].engines.dsh, '>=0.2.0')
  assert.equal(third.gitCalls, 3)
  assert.equal(third.fetchCalls, 2)

  // The refreshed resolution is cached against the new commit.
  const fourth = await run({ sha: NEW_COMMIT })
  assert.equal(fourth.report.counts.cached, 1)
  assert.equal(fourth.plugin.versions[0].version, '0.2.0')
  assert.equal(fourth.plugin.versions[0].source.commit, NEW_COMMIT)
  assert.equal(fourth.gitCalls, 4)
  assert.equal(fourth.fetchCalls, 2)
})

test('a failed HEAD check keeps the cached Git resolution for the next rebuild', async t => {
  const { run } = await gitFixture(t)
  await run({ sha: OLD_COMMIT, manifest: gitManifest('0.1.0', '>=0.1.0') })
  const failed = await run({ sha: OLD_COMMIT, fail: true })
  assert.equal(failed.report.counts.cached, 1)
  assert.equal(failed.plugin.versions[0].version, '0.1.0')
  assert.equal(failed.plugin.versions[0].source.commit, OLD_COMMIT)
  assert.equal(failed.fetchCalls, 1)
})
