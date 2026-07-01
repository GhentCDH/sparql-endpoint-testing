#!/usr/bin/env node
// Generates the books dataset in two forms from one seeded source:
//   data/data.ttl     — RDF triples (loaded into the 6 triple stores)
//   ontop/data.sql    — the SAME data as a relational schema (Ontop maps it back to RDF)
// It exercises every sampo-ui query shape (list / hierarchical / timespan / range facets,
// plus missing-value paths). Deterministic: a seeded RNG keeps both outputs reproducible.
//
// Run:  node data/generate-data.mjs

import { writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// ---- seeded RNG (mulberry32) -------------------------------------------------
function mulberry32 (seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = mulberry32(42)
const pick = (arr) => arr[Math.floor(rand() * arr.length)]
const chance = (p) => rand() < p

// ---- config ------------------------------------------------------------------
const N_BOOKS = 270
const N_AUTHORS = 30
const PLACES = [
  // label, lat, long  (a few clusters so the spatial/region facet is interesting)
  ['London', 51.5074, -0.1278],
  ['Paris', 48.8566, 2.3522],
  ['Berlin', 52.52, 13.405],
  ['New York', 40.7128, -74.006],
  ['Tokyo', 35.6762, 139.6503],
  ['Helsinki', 60.1699, 24.9384],
  ['Cairo', 30.0444, 31.2357],
  ['Sydney', -33.8688, 151.2093]
]

// Genre hierarchy: [id, label, parentId|null]
const GENRES = [
  ['fiction', 'Fiction', null],
  ['nonfiction', 'Non-fiction', null],
  ['poetry', 'Poetry', null],
  ['scifi', 'Science fiction', 'fiction'],
  ['fantasy', 'Fantasy', 'fiction'],
  ['mystery', 'Mystery', 'fiction'],
  ['romance', 'Romance', 'fiction'],
  ['historical', 'Historical fiction', 'fiction'],
  ['cyberpunk', 'Cyberpunk', 'scifi'],
  ['spaceopera', 'Space opera', 'scifi'],
  ['highfantasy', 'High fantasy', 'fantasy'],
  ['urbanfantasy', 'Urban fantasy', 'fantasy'],
  ['biography', 'Biography', 'nonfiction'],
  ['science', 'Popular science', 'nonfiction'],
  ['history', 'History', 'nonfiction']
]

// ---- helpers -----------------------------------------------------------------
const pad = (n, w = 3) => String(n).padStart(w, '0')
function isoDate (year, month, day) {
  return `${year}-${pad(month, 2)}-${pad(day, 2)}`
}

// ---- emit --------------------------------------------------------------------
const lines = []
lines.push('@prefix ex:   <http://example.org/ontology#> .')
lines.push('@prefix exd:  <http://example.org/data/> .')
lines.push('@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .')
lines.push('@prefix skos: <http://www.w3.org/2004/02/skos/core#> .')
lines.push('@prefix geo:  <http://www.w3.org/2003/01/geo/wgs84_pos#> .')
lines.push('@prefix xsd:  <http://www.w3.org/2001/XMLSchema#> .')
lines.push('')

// Genres
lines.push('# ---- Genres (hierarchical via skos:broader) ----')
for (const [id, label, parent] of GENRES) {
  lines.push(`exd:genre_${id} a ex:Genre ; skos:prefLabel "${label}"${parent ? ` ; skos:broader exd:genre_${parent}` : ''} .`)
}
lines.push('')

// Authors
lines.push('# ---- Authors ----')
for (let i = 1; i <= N_AUTHORS; i++) {
  lines.push(`exd:author_${pad(i)} a ex:Author ; skos:prefLabel "Author ${pad(i)}" .`)
}
lines.push('')

// Places
lines.push('# ---- Places (with WGS84 coordinates) ----')
PLACES.forEach(([label, lat, lng], i) => {
  lines.push(`exd:place_${pad(i + 1)} a ex:Place ; skos:prefLabel "${label}" ; geo:lat "${lat}"^^xsd:decimal ; geo:long "${lng}"^^xsd:decimal .`)
})
lines.push('')

// Books — build the records first (one structure feeds both TTL and SQL), then emit TTL.
// The RNG draw order below is unchanged from the original TTL-only generator, so data.ttl
// stays byte-identical; the captured records are what we additionally turn into SQL.
const genreIds = GENRES.map(g => g[0])
const books = []
let missingAuthor = 0
let missingGenre = 0
for (let i = 1; i <= N_BOOKS; i++) {
  const id = pad(i)
  const label = `Book ${id}`

  // ~90% have an author (uneven distribution: lower author numbers are more frequent)
  let author = null
  if (chance(0.9)) {
    const a = 1 + Math.floor(Math.pow(rand(), 2) * N_AUTHORS) // skew toward 1
    author = pad(Math.min(a, N_AUTHORS))
  } else { missingAuthor++ }

  // ~90% have a genre (any node in the hierarchy; rollup happens via skos:broader)
  let genre = null
  if (chance(0.9)) {
    genre = pick(genreIds)
  } else { missingGenre++ }

  // year + published date (range + date facets)
  const year = 1950 + Math.floor(rand() * 75) // 1950..2024
  const month = 1 + Math.floor(rand() * 12)
  const day = 1 + Math.floor(rand() * 28)
  const published = isoDate(year, month, day)

  // location
  const place = pad(1 + Math.floor(rand() * PLACES.length))

  // timespan (separate resource, like sampo's crm:P4_has_time-span pattern)
  const span = 1 + Math.floor(rand() * 10) // 1..10 year span
  const endYear = Math.min(year + span, 2024)
  const spanBegin = isoDate(year, 1, 1)
  const spanEnd = isoDate(endYear, 12, 31)

  books.push({ id, label, author, genre, year, published, place, spanBegin, spanEnd })
}

lines.push('# ---- Books (the facet class) ----')
for (const b of books) {
  const uri = `exd:book_${b.id}`
  const parts = [`a ex:Book`, `skos:prefLabel "${b.label}"`]
  if (b.author) parts.push(`ex:author exd:author_${b.author}`)
  if (b.genre) parts.push(`ex:genre exd:genre_${b.genre}`)
  parts.push(`ex:year ${b.year}`)
  parts.push(`ex:published "${b.published}"^^xsd:date`)
  parts.push(`ex:location exd:place_${b.place}`)
  lines.push(`${uri} ${parts.join(' ;\n    ')} .`)
  lines.push(`exd:span_${b.id} a ex:Timespan ; ex:begin "${b.spanBegin}"^^xsd:date ; ex:end "${b.spanEnd}"^^xsd:date .`)
  lines.push(`${uri} ex:timespan exd:span_${b.id} .`)
}
lines.push('')

// ---- emit TTL ----------------------------------------------------------------
const here = dirname(fileURLToPath(import.meta.url))
writeFileSync(join(here, 'data.ttl'), lines.join('\n'))

// ---- emit SQL (same data, relational; consumed by Ontop's SQLite/Postgres backends) ----
// One schema, two dialects. The only differences that matter for Ontop:
//   - SQLite has no native DATE type, so date columns are TEXT ISO strings and the mapping
//     forces ^^xsd:date; Postgres uses a real DATE type (which lets MIN/MAX return full dates).
//   - PRAGMA foreign_keys is SQLite-only.
// Everything else — CREATE TABLE ... REFERENCES and the INSERTs — is portable SQL, so both
// files are emitted from the same records and Ontop reproduces byte-identical IRIs/results.
const esc = (s) => String(s).replace(/'/g, "''")

function buildSql (dialect) {
  const isPg = dialect === 'postgres'
  const dateType = isPg ? 'DATE' : 'TEXT'
  const s = []
  s.push(`-- Generated by data/generate-data.mjs — relational form of data.ttl for Ontop (${dialect}).`)
  if (!isPg) s.push('PRAGMA foreign_keys = ON;')
  s.push('')
  s.push('CREATE TABLE authors (id TEXT PRIMARY KEY, label TEXT NOT NULL);')
  s.push('CREATE TABLE genres  (id TEXT PRIMARY KEY, label TEXT NOT NULL, broader TEXT REFERENCES genres(id));')
  s.push('CREATE TABLE places  (id TEXT PRIMARY KEY, label TEXT NOT NULL, lat REAL NOT NULL, long REAL NOT NULL);')
  s.push('CREATE TABLE books (')
  s.push('  id         TEXT PRIMARY KEY,')
  s.push('  label      TEXT NOT NULL,')
  s.push('  author     TEXT REFERENCES authors(id),   -- NULL => missing-value / "Unknown" facet')
  s.push('  genre      TEXT REFERENCES genres(id),    -- NULL => missing-value / "Unknown" facet')
  s.push('  year       INTEGER NOT NULL,')
  s.push(`  published  ${dateType} NOT NULL,                 -- xsd:date in mapping`)
  s.push(`  span_begin ${dateType} NOT NULL,`)
  s.push(`  span_end   ${dateType} NOT NULL,`)
  s.push('  place      TEXT NOT NULL REFERENCES places(id)')
  s.push(');')
  s.push('')
  for (let i = 1; i <= N_AUTHORS; i++) {
    s.push(`INSERT INTO authors VALUES ('${pad(i)}', 'Author ${pad(i)}');`)
  }
  s.push('')
  for (const [id, label, parent] of GENRES) {
    s.push(`INSERT INTO genres VALUES ('${id}', '${esc(label)}', ${parent ? `'${parent}'` : 'NULL'});`)
  }
  s.push('')
  PLACES.forEach(([label, lat, lng], i) => {
    s.push(`INSERT INTO places VALUES ('${pad(i + 1)}', '${esc(label)}', ${lat}, ${lng});`)
  })
  s.push('')
  for (const b of books) {
    const a = b.author ? `'${b.author}'` : 'NULL'
    const g = b.genre ? `'${b.genre}'` : 'NULL'
    s.push(`INSERT INTO books VALUES ('${b.id}', '${esc(b.label)}', ${a}, ${g}, ${b.year}, '${b.published}', '${b.spanBegin}', '${b.spanEnd}', '${b.place}');`)
  }
  s.push('')
  return s.join('\n')
}

const ontopDir = join(here, '..', 'ontop')
mkdirSync(ontopDir, { recursive: true })
writeFileSync(join(ontopDir, 'data.sql'), buildSql('sqlite'))
writeFileSync(join(ontopDir, 'data.pg.sql'), buildSql('postgres'))

console.error(`Wrote data.ttl + ontop/data.sql + ontop/data.pg.sql: ${N_BOOKS} books, ${N_AUTHORS} authors, ${GENRES.length} genres, ${PLACES.length} places.`)
console.error(`  books missing author: ${missingAuthor}, missing genre: ${missingGenre}`)
