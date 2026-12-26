// One package on several majors in one tree, and a scoped package that shares its tail.
//
// The case behind it: three projects asked for semver every day in December 2026 and nothing
// moved. The tree carried 5.x, 6.x and 7.x, each with its own patch release, and the hand
// refused because one override would move them all. In the same tree @module-federation/vite
// 1.x counted as a second major of vite, so a critical fix in vite was refused as well.
//
// The fake npm answers `update <pkg>` the way the real one does: every copy moves to the
// newest release on its own line (FAKE_NEWEST), and `install` writes the overrides.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'elixir-fix.mjs')

const fakeNpm = `#!/usr/bin/env node
const { readFileSync, writeFileSync, appendFileSync } = require('node:fs')
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'))
appendFileSync(process.env.FAKE_LOG, 'npm ' + args.join(' ') + '\\n')
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
const name = (path) => path.split('node_modules/').pop()
if (args[0] === 'update') {
  const newest = JSON.parse(process.env.FAKE_NEWEST)
  for (const [path, p] of Object.entries(lock.packages)) {
    if (name(path) === args[1]) p.version = newest[p.version.split('.')[0]] ?? p.version
  }
} else {
  const missing = process.env.FAKE_MISSING
  for (const [pkg, version] of Object.entries(JSON.parse(readFileSync('package.json', 'utf8')).overrides || {})) {
    if (pkg + '@' + version === missing) {
      process.stderr.write('npm error code ETARGET\\nnpm error notarget No matching version found for ' + missing + '.\\n')
      process.exit(1)
    }
    if (process.env.FAKE_STUCK === pkg) continue
    for (const [path, p] of Object.entries(lock.packages)) if (path.includes('node_modules/') && name(path) === pkg) p.version = version
  }
}
writeFileSync('package-lock.json', JSON.stringify(lock, null, 2) + '\\n')
`

function run(plan, { newest = {}, overrides, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'elixir-fix-lines-'))
  const bin = join(dir, '.bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'npm'), fakeNpm)
  chmodSync(join(bin, 'npm'), 0o755)
  const manifest = JSON.stringify({ name: 'site', private: true, dependencies: { sanity: '^6.0.0' }, ...(overrides ? { overrides } : {}) }, null, 2) + '\n'
  writeFileSync(join(dir, 'package.json'), manifest)
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'site' },
      'node_modules/@module-federation/vite': { version: '1.21.0' },
      'node_modules/vite': { version: '8.2.4' },
      'node_modules/semver': { version: '6.3.1' },
      'node_modules/a/node_modules/semver': { version: '5.7.2' },
      'node_modules/b/node_modules/semver': { version: '7.8.5' },
    },
  }, null, 2) + '\n')
  const log = join(dir, 'log.txt')
  writeFileSync(log, '')
  const out = execFileSync('node', [script], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PLAN: JSON.stringify(plan), GITHUB_OUTPUT: '', FAKE_LOG: log, FAKE_NEWEST: JSON.stringify(newest), ...env },
  })
  return {
    result: JSON.parse(out.slice(out.indexOf('{'))),
    log: readFileSync(log, 'utf8'),
    manifest,
    after: readFileSync(join(dir, 'package.json'), 'utf8'),
  }
}

const lock = 'package-lock.json'
const semver = ['6.3.2', '5.7.3', '7.8.6'].map((to) => ({ pkg: 'semver', to, lock }))

test('every major moves on its own line, in one npm update, without an override', () => {
  const { result, log, manifest, after } = run(semver, { newest: { 5: '5.7.3', 6: '6.3.2', 7: '7.8.6' } })

  assert.deepEqual(result.applied.map((a) => a.to), ['6.3.2', '5.7.3', '7.8.6'])
  assert.deepEqual(result.failed, [])
  assert.equal(log, 'npm update semver\n')
  assert.equal(after, manifest)
  assert.equal(result.moved[0].breaking, false)
})

test('a line that stays behind is named, and does not take back the lines that moved', () => {
  const { result } = run(semver, { newest: { 5: '5.7.2', 6: '6.3.2', 7: '7.9.0' } })

  assert.deepEqual(result.applied.map((a) => a.to), ['6.3.2', '7.8.6'])
  assert.equal(result.unproven.length, 1)
  assert.match(result.unproven[0].why, /not 5\.7\.3/)
})

test('a scoped package with the same tail is not another major', () => {
  const { result, after } = run([{ pkg: 'vite', to: '8.2.6', lock }])

  assert.deepEqual(result.applied.map((a) => a.pkg), ['vite'])
  assert.deepEqual(result.failed, [])
  assert.deepEqual(JSON.parse(after).overrides, { vite: '8.2.6' })
})

test('a version npm does not have is said in words, not only as a code', () => {
  const { result } = run([{ pkg: 'vite', to: '8.2.5', lock }], { env: { FAKE_MISSING: 'vite@8.2.5' } })

  assert.match(result.failed[0].why, /ETARGET.*No matching version found for vite@8\.2\.5/)
})

test('an override that proves nothing goes back to what the project had pinned', () => {
  const { result, manifest, after } = run([{ pkg: 'vite', to: '8.2.6', lock }], { overrides: { vite: '8.2.4' }, env: { FAKE_STUCK: 'vite' } })

  assert.deepEqual(result.applied, [])
  assert.equal(after, manifest)
})
