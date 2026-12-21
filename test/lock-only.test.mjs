// A lock-only plan moves the lockfile and leaves the manifest as the project wrote it.
//
// The maintenance hand (December 2026) proposes patch and minor updates every week. Those
// versions sit inside the ranges the project already names, so `composer require` (which
// raises the floor in composer.json) and `npm install pkg@x` (which rewrites the range in
// package.json) changed more than the update needed. Fake composer and npm on PATH log the
// command they got and write the lockfile the way the real ones would.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'elixir-fix.mjs')

// npm: `update <pkg>` takes FAKE_LATEST (the newest release in range); `install <pkg>@<v>`
// writes v and the caret range into package.json, as npm does.
const fakeNpm = `#!/usr/bin/env node
const { readFileSync, writeFileSync, appendFileSync } = require('node:fs')
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'))
appendFileSync(process.env.FAKE_LOG, 'npm ' + args.join(' ') + '\\n')
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
if (args[0] === 'update') {
  lock.packages['node_modules/' + args[1]].version = process.env.FAKE_LATEST
} else if (args[0] === 'install' && args[1]) {
  const at = args[1].lastIndexOf('@')
  const name = args[1].slice(0, at), version = args[1].slice(at + 1)
  lock.packages['node_modules/' + name].version = version
  pkg.dependencies[name] = '^' + version
  writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\\n')
}
writeFileSync('package-lock.json', JSON.stringify(lock, null, 2) + '\\n')
`

// composer: `update -W <pkg>` takes FAKE_LATEST; `require -W <pkg>:^<v>` also writes the
// new floor into composer.json.
const fakeComposer = `#!/usr/bin/env node
const { readFileSync, writeFileSync, appendFileSync } = require('node:fs')
const args = process.argv.slice(2).filter((a) => !a.startsWith('-'))
appendFileSync(process.env.FAKE_LOG, 'composer ' + args.join(' ') + '\\n')
const lock = JSON.parse(readFileSync('composer.lock', 'utf8'))
const manifest = JSON.parse(readFileSync('composer.json', 'utf8'))
const [verb, target] = args
const name = target.split(':')[0]
const version = verb === 'require' ? target.split(':^')[1] : process.env.FAKE_LATEST
for (const p of lock.packages) if (p.name === name) p.version = 'v' + version
if (verb === 'require') {
  manifest.require[name] = '^' + version
  writeFileSync('composer.json', JSON.stringify(manifest, null, 4) + '\\n')
}
writeFileSync('composer.lock', JSON.stringify(lock, null, 4) + '\\n')
`

function project() {
  const map = mkdtempSync(join(tmpdir(), 'elixir-fix-lock-only-'))
  const bin = join(map, '.bin')
  mkdirSync(bin)
  for (const [name, body] of [['npm', fakeNpm], ['composer', fakeComposer]]) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  const packageJson = JSON.stringify({ name: 'site', private: true, dependencies: { astro: '^7.3.0' } }, null, 2) + '\n'
  writeFileSync(join(map, 'package.json'), packageJson)
  writeFileSync(join(map, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: { '': { name: 'site' }, 'node_modules/astro': { version: '7.3.2' } },
  }, null, 2) + '\n')
  const composerJson = JSON.stringify({ require: { php: '^8.5', 'laravel/framework': '^13.40' } }, null, 4) + '\n'
  writeFileSync(join(map, 'composer.json'), composerJson)
  writeFileSync(join(map, 'composer.lock'), JSON.stringify({
    packages: [{ name: 'laravel/framework', version: 'v13.40.0' }],
    'packages-dev': [],
  }, null, 4) + '\n')
  return { map, bin, packageJson, composerJson, log: join(map, 'log.txt') }
}

function draai(plan, p, latest) {
  writeFileSync(p.log, '')
  const out = execFileSync('node', [script], {
    cwd: p.map,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${p.bin}:${process.env.PATH}`, PLAN: JSON.stringify(plan), GITHUB_OUTPUT: '', FAKE_LOG: p.log, FAKE_LATEST: latest },
  })
  return { uitslag: JSON.parse(out.slice(out.indexOf('{'))), log: readFileSync(p.log, 'utf8') }
}

test('a lock-only composer line updates inside the constraint and leaves composer.json alone', () => {
  const p = project()
  const { uitslag, log } = draai([{ pkg: 'laravel/framework', to: '13.48.0', lock: 'composer.lock', lockOnly: true }], p, '13.48.0')

  assert.match(log, /^composer update laravel\/framework$/m)
  assert.doesNotMatch(log, /require/)
  assert.deepEqual(uitslag.applied.map((a) => a.pkg), ['laravel/framework'])
  assert.equal(readFileSync(join(p.map, 'composer.json'), 'utf8'), p.composerJson)
})

test('a lock-only npm line updates in range, accepts a newer release, and leaves package.json alone', () => {
  const p = project()
  const { uitslag, log } = draai([{ pkg: 'astro', to: '7.5.1', lock: 'package-lock.json', lockOnly: true }], p, '7.5.2')

  assert.match(log, /^npm update astro$/m)
  assert.deepEqual(uitslag.applied.map((a) => a.pkg), ['astro'])
  assert.deepEqual(uitslag.unproven, [])
  assert.equal(readFileSync(join(p.map, 'package.json'), 'utf8'), p.packageJson)
})

test('a constraint that stops short of the target is named, not claimed', () => {
  const p = project()
  const { uitslag } = draai([{ pkg: 'astro', to: '7.5.1', lock: 'package-lock.json', lockOnly: true }], p, '7.4.0')

  assert.deepEqual(uitslag.applied, [])
  assert.equal(uitslag.unproven[0].pkg, 'astro')
  assert.match(uitslag.unproven[0].why, /7\.4\.0/)
})

test('a plan without the flag still requires, as the security hand expects', () => {
  const p = project()
  const { log } = draai([
    { pkg: 'laravel/framework', to: '13.48.0', lock: 'composer.lock' },
    { pkg: 'astro', to: '7.5.1', lock: 'package-lock.json' },
  ], p, 'unused')

  assert.match(log, /^composer require laravel\/framework:\^13\.48\.0$/m)
  assert.match(log, /^npm install astro@7\.5\.1$/m)
})
