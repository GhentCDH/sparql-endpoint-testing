# Findings — sampo-ui query portability across SPARQL engines

Result of running `queries/*.rq` (final-form versions of every sampo-ui server query shape)
against eight engines via `compose.yml` (six triple stores + **two Ontop virtual graphs over
the same mapping**, one backed by SQLite and one by PostgreSQL). Captured 2026-07-01. Re-run with:

```bash
docker compose up -d && ./load-data.sh && node run-tests.mjs
```

## Summary matrix

| Query shape                | Fuseki | Oxigraph | Blazegraph | QLever | Comunica | Virtuoso | Ontop-SQLite | Ontop-PG |
|----------------------------|:------:|:--------:|:----------:|:------:|:--------:|:--------:|:------------:|:--------:|
| count                      | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| resultset-paginated        | ✓ | ✓ | ✓ | ✓ | ✓¹ | ✓ | **✗³** | ✓ |
| facet-values-list          | ✓ | ✓ | ✓ | ✓ | ✓ | **✗²** | **✗³** | **⚠⁶** |
| facet-values-hierarchical  | ✓ | ✓ | ✓ | ✓ | ✓ | **✗²** | **✗³** | **⚠⁶** |
| facet-values-timespan      | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓⁴ | ✓ |
| facet-values-range         | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| instance                   | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | **✗³** | ✓ |
| filter-uri (path + VALUES) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | **✗⁵** | **✗⁵** |
| filter-text-regex          | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | **✗³** | ✓ |
| filter-text-contains       | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | **✗³** | ✓ |
| filter-timespan            | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| filter-integer             | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| filter-text-jena †         | 270 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| filter-spatial †           | 500 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

Legend: **✗²** Virtuoso SP031 optimizer error · **✗³** SQLite-specific failure that PostgreSQL
clears · **✓⁴** runs but returns lossy year-only dates · **✗⁵** Ontop-wide failure (fails on
*both* SQL backends) · **⚠⁶** runs but returns **wrong values** (silent, caught by the
cross-engine check).

The whole "plain SPARQL 1.1" surface of sampo (counts, result sets, all four facet-value
shapes, instance pages, and every non-vendor filter) is portable across Fuseki, Oxigraph,
Blazegraph and QLever with **identical** results. The gaps and caveats:

## 1. Virtuoso rejects the facet-values queries (`✗²`)

Both `facet-values-list` and `facet-values-hierarchical` fail on Virtuoso 7 with:

```
Virtuoso 37000 Error SP031: SPARQL compiler: Internal error:
sparp_gp_deprecate(): equiv replaces filter but under deprecation
```

This is a Virtuoso optimizer limitation triggered by the selected-value pattern sampo
generates inside the counting sub-SELECT:

```sparql
OPTIONAL {
  VALUES ?id { exd:author_001 }
  BIND(true AS ?selected_)
}
```

Every other engine runs it fine. For an "endpoint profile" to support Virtuoso, the
facet-values template would need a restructured selected-value block. Tracked as a
`knownFailures` entry in `queries/manifest.json` so it doesn't mask future regressions.

## 2. `REPLACE(…, "^.*\\/(.+)", …)` is not portable

sampo builds instance-page links with, e.g.:

```js
BIND(CONCAT("/<perspective>/page/", REPLACE(STR(?id), "^.*\\/(.+)", "$1")) AS ?…__dataProviderUrl)
```

The `\\/` in the JS string becomes `\/` on the wire. **All six** engines (Fuseki included)
reject `\/` as an invalid string escape — the slash needs no escaping in SPARQL. The
portable pattern is `"^.*/(.+)"`. `queries/resultset-paginated.rq` uses the fixed form and
carries a note. Worth fixing in the actual perspective configs / `SparqlQueriesGeneral.js`.

## 3. Vendor extensions (`†`) silently no-op instead of erroring

`text:query` and `spatial:withinBox` are Apache Jena extensions. On engines without the
relevant index the operator simply parses as an ordinary IRI predicate, so the query
*succeeds* but matches nothing (count 0). That is arguably worse than an error: a portal
pointed at the wrong engine would show an empty—but not broken—text search.

- `text:query` returns **270 on Fuseki** (the SeCo `secoresearch/fuseki` image ships a Lucene
  text index, and all book labels contain "Book"), and **0** everywhere else.
- `spatial:withinBox` returns **HTTP 500 on Fuseki** (this image has no spatial index) and
  no-ops (0) elsewhere.

Implication for endpoint profiles: the `textFilter`/`spatialFilter` builders in
`server/src/sparql/Filters.js` are the only filter generators that are truly Jena-specific.
sampo already has a `defaultSparql` CONTAINS mode and a `regex` mode for text — both portable
across the triple stores (they pass on all six), though see §5 for Ontop+SQLite.

## 4. Paged result sets are order-sensitive across engines (`✓¹`)

`resultset-paginated` returned a **40-row** page on Comunica vs **39** on the others. Same
data — the `ORDER BY (!BOUND(?orderBy)) ?orderBy` leaves ties unordered, so engines pick a
slightly different first page, and one of Comunica's 10 books has an extra
author/genre UNION row. Not a bug, but a reminder that `ORDER BY` needs a total order if
paging must be reproducible across engines.

## 5. Ontop (VKG) — the SQLite vs. PostgreSQL split (`✗³`, `✓⁴`, `✗⁵`)

Ontop is sampo-ui's usual production backend (`AGENTS.md`), so these two columns are the most
consequential. Ontop answers SPARQL by **rewriting it to SQL** over a relational DB (mapped by
`ontop/input/mapping.obda`, shared by both backends). Running the **same mapping over two DBs**
— SQLite (`ontop/data.sql`) and PostgreSQL (`ontop/data.pg.sql`) — cleanly separates the gaps.
Both are faithful (each returns **270 books** and matches the triple stores on `count`,
`facet-values-range`, `filter-integer`, `filter-timespan`), but they diverge sharply on the rest:

| Query | Ontop-SQLite | Ontop-PG | Cause |
|---|---|---|---|
| `filter-uri` | ✗ `OntopUnsupportedInputQueryException` | ✗ same | **Ontop-wide** (`✗⁵`): no arbitrary-length property paths (`skos:broader*`). Fails on *both* backends. Affects every hierarchical `uriFilter` with `selectAlsoSubconcepts`. |
| `filter-text-contains` | ✗ `UnsupportedOperationException` | ✓ 100 | SQLite dialect doesn't implement `CONTAINS`/`LCASE`; Postgres does. |
| `filter-text-regex` | ✗ `no such function: REGEXP` | ✓ 10 | `REGEX` maps to SQLite's missing `REGEXP`; Postgres has `~`. |
| `instance` | ✗ `syntax error near "UNION"` | ✓ 6 rows | SQLite needs parenthesised compound `SELECT … LIMIT`; Postgres accepts it. |
| `resultset-paginated` | ✗ `parser stack overflow` | ✓ 39 rows | Multi-UNION property block → SQL too deeply nested for SQLite's parser; Postgres handles it. |
| `facet-values-timespan` | ✓⁴ lossy `"1950"^^xsd:date` | ✓ `1950-01-01..2024-12-31` | SQLite stores dates as TEXT (`MIN`/`MAX` truncates to year); the Postgres schema uses a native `DATE` type. |
| `facet-values-list` / `-hierarchical` | ✗ `parser stack overflow` | ⚠⁶ **wrong values** | See §6 — Postgres runs them but Ontop returns wrong counts. |

Two categories matter for "endpoint profiles":
- **Ontop-wide** (`✗⁵`, fail on any backend DB): arbitrary-length paths (`filter-uri`). sampo's
  hierarchical facets lean on these heavily — the biggest hard portability blocker for Ontop.
- **SQLite-specific** (`✗³`, **all cleared by PostgreSQL**): missing `REGEXP`, `UNION`-with-`LIMIT`
  syntax, the parser-stack overflows on large generated SQL, and lossy dates. Confirmed: every
  `✗³` on Ontop-SQLite is a `✓` on Ontop-PG. So "use a stronger SQL backend than SQLite" is not a
  guess — it's demonstrated. The practical takeaway: **don't profile Ontop by its SQLite behaviour**;
  most of what looks broken is the DB, not Ontop.

## 6. Ontop returns a *silently wrong* facet count on PostgreSQL (`⚠⁶`)

The most important finding. `facet-values-list` and `facet-values-hierarchical` **error** on
Ontop-SQLite (parser overflow) but **execute** on Ontop-PG — and return **wrong answers**:

| | true (all 6 triple stores) | Ontop-PG |
|---|---|---|
| `facet-values-list` rows | 31 (30 authors + Unknown) | **2** |
| selected `author_001` count | 56 | **252** |
| `facet-values-hierarchical` rows | 16 | **6** |

Ontop-PG collapses **all 252 authored books into the single selected author's bucket** and drops
the other 29 authors. Root cause: Ontop mistranslates sampo's selected-value block inside the
counting sub-SELECT —

```sparql
OPTIONAL {
  VALUES ?id { exd:author_001 }
  BIND(true AS ?selected_)
}
```

`?id` is already bound (to each author) by the outer `?instance ex:author ?id`. The `VALUES ?id`
inside the `OPTIONAL` should merely *mark* the matching row `?selected_ = true`; instead Ontop's
SQL rewriting **rebinds `?id` to the VALUES constant for every row**, so every authored book is
regrouped under `exd:author_001` (hence count 252 = all authored books, and only 2 output rows:
the selected author + Unknown).

This is worse than a hard failure. Virtuoso **errors** on the same pattern (SP031, §1) and
Ontop-SQLite **errors** (parser overflow) — both loud. Ontop-PG returns a plausible-looking but
**wrong** facet, which a portal would render without complaint. The harness only caught it
because the **cross-engine value-disagreement check** compares Ontop-PG's count against the six
triple stores.

Bottom line for "endpoint profiles": sampo's `OPTIONAL { VALUES ?id … }` selected-value pattern
is the single most problematic construct across engines — it errors on Virtuoso, errors on
Ontop-SQLite, and **silently miscounts on Ontop-PG**. It needs a restructured selected-value
block (e.g. bind the marker without re-introducing `?id` via `VALUES` inside the aggregate) before
sampo's list/hierarchical facets can be trusted on Ontop. Everything else — plain counts, ranges,
integer/date/text filters, result sets, instance pages — works on Ontop-PG and matches the triple
stores exactly.
