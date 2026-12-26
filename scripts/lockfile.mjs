// What a lockfile says, before and after, and how to write a manifest back the way it was.
//
// Kept apart from elixir-fix.mjs so it can be tested without npm or composer: these are
// readings of text, not acts.

import { readFileSync, writeFileSync, existsSync } from 'node:fs'

/**
 * Every package in a lockfile with its versions: { name: ['1.2.3', ...] }.
 *
 * npm can carry several copies of one package at different depths, so the value is a list.
 * Workspace links (a key without node_modules/) are the project itself, not a package.
 * composer writes v7.29.0 where an advisory says 7.29.0; the v goes.
 */
export function versionsIn(text, composer) {
  const data = JSON.parse(text)
  const out = {}
  const add = (name, version) => {
    if (!name || !version) return
    const list = (out[name] ||= [])
    if (!list.includes(version)) list.push(version)
  }

  if (composer) {
    for (const p of [...(data.packages ?? []), ...(data['packages-dev'] ?? [])]) {
      add(p.name, String(p.version ?? '').replace(/^v/, ''))
    }
  } else {
    for (const [path, p] of Object.entries(data.packages ?? {})) {
      if (!path.includes('node_modules/')) continue
      add(p.name || path.split('node_modules/').pop(), p.version)
    }
  }

  for (const list of Object.values(out)) list.sort(compare)

  return out
}

/** The same, read from a file; an absent file holds no packages. */
export function versionsInFile(path) {
  if (!existsSync(path)) return {}

  return versionsIn(readFileSync(path, 'utf8'), path.endsWith('composer.lock'))
}

/**
 * Everything that moved between two readings of one lockfile, sorted by name.
 *
 * `breaking` follows semver as Elixir's own judgement does: a different major, or below 1.0
 * a different minor. A package that came or went has no from or no to, and is not called
 * breaking: there is nothing on the other side to break against.
 */
export function moved(before, after, lock) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
  const out = []
  for (const pkg of names) {
    const from = before[pkg] ?? []
    const to = after[pkg] ?? []
    if (from.join(',') === to.join(',')) continue

    out.push({
      pkg,
      lock,
      from: from.join(', ') || null,
      to: to.join(', ') || null,
      breaking: from.length > 0 && to.length > 0 && lines(from).join(',') !== lines(to).join(','),
    })
  }

  return out
}

/** The semver lines a set of versions sits on: '2' for 2.x, '0.18' below 1.0. */
function lines(versions) {
  return [...new Set(versions.map(line))].sort()
}

/** The semver line of one version: '2' for 2.x, '0.18' below 1.0. */
export function line(version) {
  const [major, minor] = String(version).split('.')

  return major === '0' ? `0.${minor ?? '0'}` : major
}

/** Compare two versions without a dependency: -1, 0 or 1. Pre-release tails count as 0. */
export function compare(a, b) {
  const parts = (v) => String(v).split('.').map((n) => parseInt(n, 10) || 0)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0) ? 1 : -1
  }

  return 0
}

/**
 * Write a JSON manifest back in the shape it had: the same indent, and a final newline only
 * if it had one.
 *
 * Writing with a fixed two spaces turned a one-line override into a pull request that
 * showed the whole package.json as changed, on a project that indents with four.
 */
export function writeJsonLike(path, value, original) {
  const indent = original.match(/^([ \t]+)"/m)?.[1] ?? 2
  writeFileSync(path, JSON.stringify(value, null, indent) + (original.endsWith('\n') ? '\n' : ''))
}
