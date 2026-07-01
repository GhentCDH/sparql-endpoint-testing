#!/usr/bin/env node
// Fires every query in queries/ at every engine in compose.yml and prints a
// compatibility matrix. Mimics the server's SparqlApi.js::runSelectQuery exactly:
//   POST, Content-Type application/x-www-form-urlencoded, body "query=<urlencoded>",
//   Accept: application/sparql-results+json.
//
// Exit code: non-zero if any NON-vendor query fails on any engine (an "unexpected"
// failure), so this can later gate CI. Vendor (text:query / spatial) queries are
// expected to fail everywhere here and are shown as "n/a".
//
// Usage: node run-tests.mjs            (all engines, all queries)
//        node run-tests.mjs fuseki     (restrict to one or more engines)

import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const QDIR = join(here, 'queries')

const ENGINES = [
  { id: 'fuseki', url: 'http://localhost:3030/ds/sparql' },
  { id: 'oxigraph', url: 'http://localhost:7878/query' },
  { id: 'blazegraph', url: 'http://localhost:9999/blazegraph/namespace/kb/sparql' },
  { id: 'qlever', url: 'http://localhost:7001/' },
  { id: 'comunica', url: 'http://localhost:3000/sparql' },
  { id: 'virtuoso', url: 'http://localhost:8890/sparql', params: { 'default-graph-uri': 'http://example.org/graph' } },
  { id: 'ontop-sqlite', url: 'http://localhost:8090/sparql' },
  { id: 'ontop-pg', url: 'http://localhost:8091/sparql' }
]

const onlyEngines = process.argv.slice(2)
const engines = onlyEngines.length ? ENGINES.filter(e => onlyEngines.includes(e.id)) : ENGINES

const manifest = JSON.parse(readFileSync(join(QDIR, 'manifest.json'), 'utf8'))
// Allow query files not listed in manifest (treated as non-vendor) for resilience.
const known = new Map(manifest.queries.map(q => [q.file, q]))
const files = readdirSync(QDIR).filter(f => f.endsWith('.rq')).sort()
const queries = files.map(f => ({
  file: f,
  name: (known.get(f)?.name) ?? f.replace(/\.rq$/, ''),
  vendor: known.get(f)?.vendor ?? false,
  knownFailures: known.get(f)?.knownFailures ?? [],
  text: readFileSync(join(QDIR, f), 'utf8')
}))

const TIMEOUT_MS = 30000

async function runOne (engine, query) {
  const body = new URLSearchParams({ query: query.text, ...(engine.params || {}) })
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  const t0 = performance.now()
  try {
    const res = await fetch(engine.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/sparql-results+json'
      },
      body,
      signal: ctrl.signal
    })
    const ms = Math.round(performance.now() - t0)
    const txt = await res.text()
    if (!res.ok) return { ok: false, ms, err: `HTTP ${res.status}`, detail: txt.slice(0, 300) }
    let json
    try { json = JSON.parse(txt) } catch { return { ok: false, ms, err: 'bad-json', detail: txt.slice(0, 300) } }
    const bindings = json?.results?.bindings
    if (!Array.isArray(bindings)) return { ok: false, ms, err: 'no-bindings', detail: txt.slice(0, 300) }
    return { ok: true, ms, rows: bindings.length, scalar: extractScalar(json) }
  } catch (e) {
    const ms = Math.round(performance.now() - t0)
    return { ok: false, ms, err: e.name === 'AbortError' ? 'timeout' : (e.cause?.code || e.message) }
  } finally {
    clearTimeout(timer)
  }
}

// Pull a representative value for cross-engine comparison: ?count, or ?min..?max.
function extractScalar (json) {
  const vars = json.head?.vars || []
  const b = json.results.bindings[0]
  if (!b) return null
  if (vars.includes('count') && b.count) return `=${b.count.value}`
  if (vars.includes('min') || vars.includes('max')) {
    return `${b.min?.value ?? '∅'}..${b.max?.value ?? '∅'}`
  }
  return null
}

function cell (q, eid, r) {
  // Vendor queries use Jena text:/spatial: extensions. On engines without the index the
  // operator parses as an ordinary IRI predicate, so the query RUNS but matches nothing
  // (count 0 / 0 rows) — the filter silently no-ops instead of erroring. We show the value
  // so a real result (>0, e.g. on an indexed Jena) would stand out.
  if (q.vendor) return r.ok ? `† ${r.scalar ?? r.rows + 'r'}` : `† ✗ ${r.err}`
  if (r.ok) return `✓ ${r.scalar ?? r.rows + 'r'}`
  if (q.knownFailures.includes(eid)) return `⚠ gap (${r.err})`  // documented engine limitation
  return `✗ ${r.err}`                                            // unexpected regression
}

const pad = (s, w) => String(s).padEnd(w)

;(async () => {
  console.log(`\nRunning ${queries.length} queries × ${engines.length} engines ` +
    `(${engines.map(e => e.id).join(', ')})\n`)

  const results = {} // results[query.name][engine.id] = r
  for (const q of queries) {
    results[q.name] = {}
    for (const e of engines) {
      results[q.name][e.id] = await runOne(e, q)
    }
  }

  // ---- matrix ----
  const nameW = Math.max(...queries.map(q => q.name.length + (q.vendor ? 2 : 0)), 'QUERY'.length) + 2
  const allCells = queries.flatMap(q => engines.map(e => cell(q, e.id, results[q.name][e.id])))
  const colW = Math.min(Math.max(...allCells.map(c => c.length), ...engines.map(e => e.id.length)) + 2, 26)
  let header = pad('QUERY', nameW) + engines.map(e => pad(e.id, colW)).join('')
  console.log(header)
  console.log('-'.repeat(header.length))
  for (const q of queries) {
    let line = pad(q.name + (q.vendor ? ' †' : ''), nameW)
    line += engines.map(e => pad(cell(q, e.id, results[q.name][e.id]), colW)).join('')
    console.log(line)
  }
  console.log('\n  ✓ = ok (=count or min..max, else N rows)   ✗ = unexpected failure')
  console.log('  † vendor-only (Jena text:query / spatial:withinBox): parses as a plain IRI')
  console.log('    predicate where unsupported, so it runs but matches nothing (value 0) —')
  console.log('    the filter silently no-ops. A real indexed Jena would return > 0.\n')

  // ---- cross-engine value disagreements (non-vendor, all-ok rows) ----
  const disagreements = []
  for (const q of queries) {
    if (q.vendor) continue
    const oks = engines.map(e => results[q.name][e.id]).filter(r => r.ok)
    if (oks.length < 2) continue
    const key = r => r.scalar ?? `${r.rows}r`
    const uniq = new Set(oks.map(key))
    if (uniq.size > 1) {
      disagreements.push(`  ${q.name}: ` +
        engines.filter(e => results[q.name][e.id].ok)
          .map(e => `${e.id}=${key(results[q.name][e.id])}`).join('  '))
    }
  }
  if (disagreements.length) {
    console.log('⚠ cross-engine value disagreements (investigate — may be a real semantic gap):')
    disagreements.forEach(d => console.log(d))
    console.log('')
  }

  // ---- known gaps vs unexpected failures ----
  const gaps = []
  const failures = []
  for (const q of queries) {
    if (q.vendor) continue
    for (const e of engines) {
      const r = results[q.name][e.id]
      if (r.ok) continue
      if (q.knownFailures.includes(e.id)) gaps.push({ q: q.name, e: e.id, r })
      else failures.push({ q: q.name, e: e.id, r })
    }
  }
  if (gaps.length) {
    console.log('⚠ known engine gaps (documented in manifest.json; not a regression):')
    for (const g of gaps) {
      console.log(`  ${g.e} / ${g.q}: ${g.r.err}${g.r.detail ? ' — ' + g.r.detail.replace(/\s+/g, ' ').slice(0, 140) : ''}`)
    }
    console.log('')
  }
  if (failures.length) {
    console.log('✗ UNEXPECTED failures (regressions — investigate):')
    for (const f of failures) {
      console.log(`  ${f.e} / ${f.q}: ${f.r.err}${f.r.detail ? ' — ' + f.r.detail.replace(/\s+/g, ' ').slice(0, 160) : ''}`)
    }
    console.log('')
    process.exitCode = 1
  } else {
    console.log('✓ no unexpected failures (all portable queries ran, or failed only where documented).\n')
  }
})()
