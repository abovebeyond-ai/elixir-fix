// The package plan with an npm that answers like the registry does, without the network:
// a fake npm on PATH refuses the versions named in FAKE_MISSING with ETARGET, and
// otherwise writes every override into the lockfile, as a real install would.
//
// The case behind it: a security run on a static site asked for vite 8.2.5, which npm
// does not know. npm stopped before writing the lockfile, the override stayed in
// package.json, and npm ci failed in the project's CI on the proposed branch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'elixir-fix.mjs')

const fakeNpm = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs')
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const missing = (process.env.FAKE_MISSING || '').split(',').filter(Boolean)
for (const [name, version] of Object.entries(pkg.overrides || {})) {
  if (missing.includes(name + '@' + version)) {
    process.stderr.write('npm error code ETARGET\\nnpm error notarget No matching version found for ' + name + '@' + version + '.\\n')
    process.exit(1)
  }
}
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
for (const [name, version] of Object.entries(pkg.overrides || {})) {
  const entry = lock.packages['node_modules/' + name]
  if (entry) entry.version = version
}
writeFileSync('package-lock.json', JSON.stringify(lock, null, 2) + '\\n')
`

function project() {
  const map = mkdtempSync(join(tmpdir(), 'elixir-fix-npm-'))
  const bin = join(map, '.bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'npm'), fakeNpm)
  chmodSync(join(bin, 'npm'), 0o755)

  const manifest = JSON.stringify({
    name: 'site',
    private: true,
    dependencies: { astro: '^6.0.0' },
    overrides: { sharp: '0.35.5' },
  }, null, 2) + '\n'
  writeFileSync(join(map, 'package.json'), manifest)
  writeFileSync(join(map, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'site' },
      'node_modules/astro': { version: '6.1.0' },
      'node_modules/vite': { version: '8.2.4' },
      'node_modules/ws': { version: '8.21.3' },
    },
  }, null, 2) + '\n')
  return { map, bin, manifest }
}

function draai(plan, { map, bin }, missing) {
  const out = execFileSync('node', [script], {
    cwd: map,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PLAN: JSON.stringify(plan),
      GITHUB_OUTPUT: '',
      FAKE_MISSING: missing,
    },
  })
  return JSON.parse(out.slice(out.indexOf('{')))
}

test('an override npm refuses leaves package.json as it was', () => {
  const p = project()
  const uitslag = draai([{ pkg: 'vite', to: '8.2.5', lock: 'package-lock.json' }], p, 'vite@8.2.5')

  assert.deepEqual(uitslag.applied, [])
  assert.equal(uitslag.failed.length, 1)
  assert.equal(uitslag.failed[0].pkg, 'vite')
  assert.match(uitslag.failed[0].why, /ETARGET/)
  assert.equal(readFileSync(join(p.map, 'package.json'), 'utf8'), p.manifest)
})

test('a refused override does not take the one that worked with it', () => {
  const p = project()
  const uitslag = draai([
    { pkg: 'ws', to: '8.23.0', lock: 'package-lock.json' },
    { pkg: 'vite', to: '8.2.5', lock: 'package-lock.json' },
  ], p, 'vite@8.2.5')

  assert.deepEqual(uitslag.applied.map((a) => a.pkg), ['ws'])
  assert.deepEqual(uitslag.failed.map((f) => f.pkg), ['vite'])

  const pkg = JSON.parse(readFileSync(join(p.map, 'package.json'), 'utf8'))
  assert.deepEqual(pkg.overrides, { sharp: '0.35.5', ws: '8.23.0' })
  const lock = JSON.parse(readFileSync(join(p.map, 'package-lock.json'), 'utf8'))
  assert.equal(lock.packages['node_modules/ws'].version, '8.23.0')
  assert.equal(lock.packages['node_modules/vite'].version, '8.2.4')
})
