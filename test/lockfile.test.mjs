// What the runner reads from a lockfile and how it writes a manifest back.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { versionsIn, moved, writeJsonLike } from '../scripts/lockfile.mjs'

const composer = (packages, dev = []) => JSON.stringify({ packages, 'packages-dev': dev })
const npm = (packages) => JSON.stringify({ lockfileVersion: 3, packages })

test('composer versions lose their v, dev packages included', () => {
  const v = versionsIn(composer([{ name: 'laravel/framework', version: 'v13.35.0' }], [{ name: 'phpunit/phpunit', version: '12.1.0' }]), true)
  assert.deepEqual(v, { 'laravel/framework': ['13.35.0'], 'phpunit/phpunit': ['12.1.0'] })
})

test('npm keeps every copy of a package, and skips the root and workspace links', () => {
  const v = versionsIn(npm({
    '': { name: 'site' },
    web: { name: 'web', version: '1.0.0' },
    'node_modules/web': { resolved: 'web', link: true },
    'node_modules/brace-expansion': { version: '5.0.6' },
    'node_modules/minimatch/node_modules/brace-expansion': { version: '2.1.1' },
    'web/node_modules/@scope/pkg': { version: '1.2.3' },
  }), false)
  assert.deepEqual(v, { 'brace-expansion': ['2.1.1', '5.0.6'], '@scope/pkg': ['1.2.3'] })
})

test('what moved beyond the plan is named, and only that', () => {
  const before = versionsIn(composer([
    { name: 'laravel/framework', version: 'v13.35.0' },
    { name: 'brick/math', version: '0.18.0' },
    { name: 'nesbot/carbon', version: '3.13.2' },
    { name: 'symfony/polyfill-php80', version: 'v1.33.0' },
    { name: 'psr/log', version: '3.0.2' },
  ]), true)
  const after = versionsIn(composer([
    { name: 'laravel/framework', version: 'v13.46.0' },
    { name: 'brick/math', version: '1.0.0' },
    { name: 'nesbot/carbon', version: '3.15.2' },
    { name: 'psr/log', version: '3.0.2' },
    { name: 'symfony/clock', version: 'v8.1.0' },
  ]), true)

  assert.deepEqual(moved(before, after, 'composer.lock'), [
    { pkg: 'brick/math', lock: 'composer.lock', from: '0.18.0', to: '1.0.0', breaking: true },
    { pkg: 'laravel/framework', lock: 'composer.lock', from: '13.35.0', to: '13.46.0', breaking: false },
    { pkg: 'nesbot/carbon', lock: 'composer.lock', from: '3.13.2', to: '3.15.2', breaking: false },
    { pkg: 'symfony/clock', lock: 'composer.lock', from: null, to: '8.1.0', breaking: false },
    { pkg: 'symfony/polyfill-php80', lock: 'composer.lock', from: '1.33.0', to: null, breaking: false },
  ])
})

test('below 1.0 a minor is breaking, above it a minor is not', () => {
  const m = (from, to) => moved({ p: [from] }, { p: [to] }, 'package-lock.json')[0].breaking
  assert.equal(m('0.3.23', '0.4.0'), true)
  assert.equal(m('0.3.23', '0.3.29'), false)
  assert.equal(m('2.5.2', '2.6.2'), false)
  assert.equal(m('2.5.2', '3.0.0'), true)
})

test('nothing moved is an empty list', () => {
  const v = versionsIn(npm({ 'node_modules/tar': { version: '7.5.24' } }), false)
  assert.deepEqual(moved(v, v, 'package-lock.json'), [])
})

test('a manifest is written back with its own indent and final newline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lockfile-'))
  const cases = [
    ['four spaces', '{\n    "private": true\n}\n'],
    ['tabs', '{\n\t"private": true\n}\n'],
    ['two spaces, no final newline', '{\n  "private": true\n}'],
  ]
  for (const [name, original] of cases) {
    const path = join(dir, 'package.json')
    const value = { ...JSON.parse(original), overrides: { 'cross-spawn': '7.1.1' } }
    writeJsonLike(path, value, original)
    const written = readFileSync(path, 'utf8')
    const indent = original.match(/^([ \t]+)"/m)[1]

    assert.ok(written.startsWith(`{\n${indent}"private": true,\n${indent}"overrides": {\n${indent}${indent}"cross-spawn"`), name)
    assert.equal(written.endsWith('\n'), original.endsWith('\n'), name)
  }
})
