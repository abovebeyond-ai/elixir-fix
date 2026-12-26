// De handen van elixir-fix, hier in plaats van op onze eigen machine.
//
// Elixir beslist WAT er moet gebeuren: welke pakketten, naar welke versie, in welke
// lockfile. Dat oordeel is deterministisch en hoort bij de meting. Dit script doet alleen
// het werk, en het draait waar het hoort: in een wegwerp-VM van de repo zelf, met een token
// die GitHub uitdeelt voor deze ene run.
//
// Het verschil is niet cosmetisch. Vroeger draaide `npm install` op de machine met alle
// tokens van de vloot erop, dus één postinstall-script in één afhankelijkheid van één
// klantproject las ze allemaal. Hier bestaat die map niet.

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { versionsInFile, moved, compare, line, writeJsonLike } from './lockfile.mjs'

const plan = JSON.parse(process.env.PLAN || '[]')
if (!plan.length) {
  console.log('geen plan meegegeven, niets te doen')
  process.exit(0)
}

const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

// Twee soorten plan, nooit gemengd. Het eerste soort is pakketten (hieronder). Het tweede,
// sinds 2026-09-13, is bestanden: de kopregels-hand van Elixir zet een middleware in een
// Laravel-project en registreert die, en dat is geen npm-commando maar een paar bestanden
// die geschreven of aangevuld worden. Elixir beslist welke, precies zoals het bij pakketten
// de versies beslist; dit script schrijft ze en laat de tests daarna oordelen.
//
//   { kind: 'meta', branch: 'headers', message: 'Security headers' }
//   { kind: 'file', path: 'app/Http/Middleware/SecurityHeaders.php', content: '<base64>' }
//   { kind: 'file', path: 'bootstrap/providers.php', before: '];', text: '    App\\Providers\\X::class,' }
//
// `content` schrijft of overschrijft het bestand. `before` plus `text` voegt de regel in
// vóór de eerste regel die exact `before` is; staat `text` er al, dan is er niets te doen
// (idempotent), ontbreekt de marker, dan mislukt dat ene item met die reden.
if (plan.some((item) => item.kind === 'file' || item.kind === 'meta')) {
  const meta = plan.find((item) => item.kind === 'meta') || {}
  const applied = []
  const failed = []
  for (const item of plan.filter((i) => i.kind === 'file')) {
    try {
      if (!item.path || item.path.startsWith('/') || item.path.split('/').includes('..')) {
        throw new Error('the path has to be relative and inside the repository')
      }
      if (item.content !== undefined) {
        mkdirSync(dirname(item.path), { recursive: true })
        writeFileSync(item.path, Buffer.from(item.content, 'base64'))
        applied.push({ path: item.path, kind: 'write' })
      } else if (item.before !== undefined && item.text !== undefined) {
        const lines = readFileSync(item.path, 'utf8').split('\n')
        if (lines.some((l) => l === item.text)) {
          applied.push({ path: item.path, kind: 'present' })
          continue
        }
        const at = lines.findIndex((l) => l === item.before)
        if (at === -1) throw new Error(`no line reads exactly ${JSON.stringify(item.before)}`)
        lines.splice(at, 0, item.text)
        writeFileSync(item.path, lines.join('\n'))
        applied.push({ path: item.path, kind: 'insert' })
      } else {
        throw new Error('a file item carries content, or before and text')
      }
    } catch (e) {
      failed.push({ path: item.path, why: String(e.message || e).slice(0, 200) })
    }
  }
  // Niets bewezen tot de tests achteraf groen zijn; dat oordeel velt de workflow, hierna.
  const uitslag = { kind: 'files', meta, applied: applied.filter((a) => a.kind !== 'present'), failed, unproven: [] }
  console.log(JSON.stringify(uitslag, null, 2))
  process.env.GITHUB_OUTPUT &&
    execFileSync('bash', ['-c', `printf '%s\\n' "uitslag<<EOF" ${JSON.stringify(JSON.stringify(uitslag))} "EOF" >> "$GITHUB_OUTPUT"`])
  process.exit(0)
}

const gedaan = []
const mislukt = []
// Every override this run wrote, with what the project had there before: `lock pkg` => value.
const overridden = new Map()

// The reason travels along, because "failed" is no answer. npm opens with a code (ETARGET)
// and says what is wrong on a later line; both go, so nobody has to look the code up.
const reason = (e) => {
  const rows = (e.stderr || e.stdout || String(e)).split('\n').filter((r) => /error|ERR!/i.test(r))
  const said = rows.find((r) => /No matching version|ERESOLVE|could not resolve/i.test(r))

  return [...new Set([rows[0], said])].filter(Boolean).join('; ').slice(0, 200) || String(e).slice(0, 200)
}
let composerLock = false

// Per lockfile, niet per project: een repo met workspaces heeft er meerdere, en een
// override in de root doet niets voor een boom die een niveau lager hangt.
const perLock = {}
for (const item of plan) (perLock[item.lock] ||= []).push(item)

// Every version in every lockfile we are about to touch, so the result can say what moved
// beyond the plan. `composer require -W` on laravel/framework brings along whatever the
// framework depends on, and a pull request that names five packages while fifty-eight
// moved asks the reviewer to trust what they cannot see.
const before = Object.fromEntries(Object.keys(perLock).map((lock) => [lock, versionsInFile(join(process.cwd(), lock))]))

for (const [lock, items] of Object.entries(perLock)) {
  const dir = dirname(lock) === '.' ? process.cwd() : join(process.cwd(), dirname(lock))
  const composer = lock.endsWith('composer.lock')
  composerLock = composerLock || composer
  const manifestNaam = composer ? 'composer.json' : 'package.json'
  const manifest = JSON.parse(readFileSync(join(dir, manifestNaam), 'utf8'))

  // Which versions of this package does the tree carry? An override moves EVERY copy, so
  // that is the question to ask first. Read by package name, not by the tail of the path:
  // until December 2026 @module-federation/vite 1.x counted as a second major of vite, and
  // a critical fix in vite was refused over a package that is not vite.
  const versiesVan = (pkg) => versionsInFile(join(process.cwd(), lock))[pkg] ?? []

  // The packages npm already updated line by line in this lockfile; see below.
  const perLine = new Map()
  for (const item of items) {
    // Direct installeren, transitief overriden. Een transitief pakket als directe
    // afhankelijkheid bijzetten liegt over wat het project gebruikt, lang nadat het lek
    // vergeten is.
    const velden = composer
      ? ['require', 'require-dev']
      : ['dependencies', 'devDependencies', 'optionalDependencies']
    const direct = velden.some((sleutel) => manifest[sleutel]?.[item.pkg])

    // Several majors of one package: an override would put them all on one version, and the
    // other line gets a silent downgrade. That is how brace-expansion broke a build: 5.x went
    // back to 2.x, and its consumers expect an export that is not there.
    //
    // Until December 2026 such a package was left to a person, and three projects asked for
    // semver every day while nothing moved, although every line had its own patch release.
    // `npm update` moves each copy inside the range its own parent names, so no line can
    // cross a major, and it needs no override. One call moves all lines, so it runs once per
    // package; the read-back judges each line on its own.
    if (!composer && !direct && new Set(versiesVan(item.pkg).map(line)).size > 1) {
      if (!perLine.has(item.pkg)) {
        try {
          run('npm', ['update', '--no-audit', '--no-fund', item.pkg], dir)
          perLine.set(item.pkg, null)
        } catch (e) {
          perLine.set(item.pkg, reason(e))
          mislukt.push({ pkg: item.pkg, lock: item.lock, why: reason(e) })
        }
      }
      if (perLine.get(item.pkg) === null) gedaan.push({ ...item, direct, perLine: true })
      continue
    }

    // An override that npm refuses must not stay behind. npm stops on ETARGET before it
    // writes the lockfile, so the branch carried a package.json pinning a version that
    // does not exist next to an untouched lockfile: npm ci failed in the project's CI,
    // while the judge here ran on the node_modules that were already installed.
    let restore = null
    try {
      if (composer) {
        // -W is geen doordrukken maar een ruimere zoekruimte: zonder weigert composer met
        // "fixed to X by a partial update". Composer kent geen overrides, dus een
        // transitief pakket wordt bijgewerkt en niet gepind.
        //
        // lockOnly (the maintenance hand, December 2026): the manifest already allows the
        // newer version, so update inside the project's own constraint instead of raising
        // its floor with require. The read-back below says when the constraint stops short.
        run('composer', direct && !item.lockOnly
          ? ['require', '-W', '--no-interaction', `${item.pkg}:^${item.to}`]
          : ['update', '-W', '--no-interaction', item.pkg], dir)
      } else if (direct && item.lockOnly) {
        // Within the range package.json already names: only the lockfile moves, and npm may
        // land on a release newer than the plan's, which the read-back accepts.
        run('npm', ['update', '--no-audit', '--no-fund', item.pkg], dir)
      } else if (direct) {
        run('npm', ['install', '--no-audit', '--no-fund', `${item.pkg}@${item.to}`], dir)
      } else {
        const pkgPath = join(dir, 'package.json')
        const original = readFileSync(pkgPath, 'utf8')
        const pkg = JSON.parse(original)
        const pinned = pkg.overrides?.[item.pkg]
        pkg.overrides = { ...(pkg.overrides || {}), [item.pkg]: item.to }
        writeJsonLike(pkgPath, pkg, original)
        restore = () => writeFileSync(pkgPath, original)
        run('npm', ['install', '--no-audit', '--no-fund'], dir)
        // What the project itself had pinned, for the revert of an override that proves nothing.
        const key = `${lock} ${item.pkg}`
        if (!overridden.has(key)) overridden.set(key, pinned)
      }
      gedaan.push({ ...item, direct })
    } catch (e) {
      restore?.()
      mislukt.push({ pkg: item.pkg, lock: item.lock, why: reason(e) })
    }
  }
}

// Bewijzen, niet beweren: de lockfile teruglezen. Staat de oude versie er nog, dan telt de
// update niet, hoe vrolijk het commando ook deed.
const blijft = []
const unproven = new Set()
for (const item of gedaan) {
  if (!existsSync(item.lock)) continue
  const versies = versionsInFile(item.lock)[item.pkg] ?? []

  // Bij composer telt "minstens zo nieuw": require ^7.29 mag 7.29.4 opleveren, en dat is
  // geen mislukking maar precies de bedoeling van een caret. A lock-only npm update is
  // judged the same way, on the copy the project itself depends on (the top level): npm
  // update takes the newest release in range, and a nested copy of another major is not
  // what the plan was about.
  const topLevel = !item.lock.endsWith('composer.lock') && item.lockOnly
    ? JSON.parse(readFileSync(item.lock, 'utf8')).packages?.[`node_modules/${item.pkg}`]?.version
    : null
  const goed = item.lock.endsWith('composer.lock')
    ? versies.every((v) => compare(v, item.to) >= 0)
    : item.lockOnly
      ? topLevel != null && compare(topLevel, item.to) >= 0
      : item.perLine
        // The copies on this line only. A line that is gone carries nothing vulnerable.
        ? versies.filter((v) => line(v) === line(item.to)).every((v) => compare(v, item.to) >= 0)
        : versies.includes(item.to)

  if (versies.length && !goed) {
    unproven.add(item)
    blijft.push({ pkg: item.pkg, lock: item.lock, why: `the lockfile carries ${versies.join(', ')}, not ${item.to}` })
  }
}

// Wat niet bewezen is, hoort ook niet in de wijziging te blijven staan.
//
// Een override die niets uithaalt, verandert wel package.json. Zo ontstond bij cides een
// voorstel met nul pakketten: de tak droeg een regel die niets deed, en de uitslag zei
// terecht dat er niets bewezen was. Nu draaien we die regels terug en installeren opnieuw,
// zodat wat overblijft precies is wat werkt.
if (blijft.length && !composerLock) {
  for (const [lock, items] of Object.entries(perLock)) {
    const dir = dirname(lock) === '.' ? process.cwd() : join(process.cwd(), dirname(lock))
    const pkgPath = join(dir, 'package.json')
    if (!existsSync(pkgPath)) continue

    const original = readFileSync(pkgPath, 'utf8')
    const pkg = JSON.parse(original)
    let geraakt = false
    // Only what this run pinned, and back to what the project had there.
    for (const item of unproven) {
      const key = `${lock} ${item.pkg}`
      if (item.lock !== lock || !overridden.has(key)) continue
      if (overridden.get(key) === undefined) delete pkg.overrides[item.pkg]
      else pkg.overrides[item.pkg] = overridden.get(key)
      geraakt = true
    }
    if (!geraakt) continue

    if (!Object.keys(pkg.overrides).length) delete pkg.overrides
    writeJsonLike(pkgPath, pkg, original)
    try {
      run('npm', ['install', '--no-audit', '--no-fund'], dir)
    } catch {
      // Lukt het opnieuw installeren niet, dan staat de tak er nog met een regel die niets
      // doet. Dat is zichtbaar in de uitslag, en zichtbaar is beter dan stil.
    }
  }
}

const uitslag = {
  // Per line of the plan, not per name: one semver line or one lockfile that stayed behind
  // does not take back the ones that moved.
  applied: gedaan.filter((g) => !unproven.has(g)),
  failed: mislukt,
  unproven: blijft,
  // Read after any revert above, so it is what the branch will carry.
  moved: Object.entries(before).flatMap(([lock, versions]) =>
    moved(versions, versionsInFile(join(process.cwd(), lock)), lock)),
}

console.log(JSON.stringify(uitslag, null, 2))
process.env.GITHUB_OUTPUT &&
  execFileSync('bash', ['-c', `printf '%s\\n' "uitslag<<EOF" ${JSON.stringify(JSON.stringify(uitslag))} "EOF" >> "$GITHUB_OUTPUT"`])
