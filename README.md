# SPARQL engine compatibility tests

A self-contained harness that runs **the query shapes sampo-ui's server actually
generates** against several SPARQL engines and reports which engine runs which shape.

It exists to inform the **"SPARQL endpoint profiles"** idea from the Helsinki notes
(`../notes.md`): before sampo can target arbitrary engines, we need to know where its
generated queries lean on plain SPARQL 1.1 vs. vendor extensions (Jena `text:query`,
`spatial:withinBox`). Nothing here touches the app — it's purely diagnostic.

## Engines

| Engine     | Image                               | Endpoint (host)                                  | How data is loaded |
|------------|-------------------------------------|--------------------------------------------------|--------------------|
| Jena Fuseki| `secoresearch/fuseki`               | `http://localhost:3030/ds/sparql`                | HTTP GSP (no auth) |
| Oxigraph   | `ghcr.io/oxigraph/oxigraph`         | `http://localhost:7878/query`                    | HTTP GSP |
| Blazegraph | `nawer/blazegraph`                  | `http://localhost:9999/blazegraph/namespace/kb/sparql` | HTTP POST turtle |
| QLever     | `adfreiburg/qlever`                 | `http://localhost:7001/`                         | index built at startup |
| Comunica   | `comunica/query-sparql`             | `http://localhost:3000/sparql`                   | reads the TTL file directly |
| Virtuoso   | `openlink/virtuoso-opensource-7`    | `http://localhost:8890/sparql`                   | HTTP Graph-CRUD into `http://example.org/graph` |
| Ontop (SQLite)| `ontop/ontop` + `postgres`-less SQLite | `http://localhost:8090/sparql`             | **none** — virtual graph over a SQLite DB via `.obda` mapping |
| Ontop (Postgres)| `ontop/ontop` + `postgres:16`     | `http://localhost:8091/sparql`                   | **none** — virtual graph over a PostgreSQL DB via the **same** `.obda` mapping |

## Run

```bash
cd sparql-engine-tests
node data/generate-data.mjs      # (re)generate data/data.ttl — already committed
docker compose up -d             # start all engines (first run pulls images + builds SQLite/QLever)
./load-data.sh                   # wait for readiness, load data, print Book counts
node run-tests.mjs               # fire every query at every engine → matrix
docker compose down -v           # tear down + drop volumes
```

`node run-tests.mjs fuseki oxigraph` restricts to named engines.

## What gets tested

`data/data.ttl` is a generic "books" dataset (~270 `ex:Book` instances, ~30 authors, a
3-level genre hierarchy via `skos:broader`, integer years, `xsd:date` publish dates +
begin/end timespans, geo-located places, and ~10% of books deliberately missing
author/genre to exercise the "Unknown" / `FILTER NOT EXISTS` branches).

`data/generate-data.mjs` emits the dataset three ways from one seeded source: `data/data.ttl`
(RDF, loaded into the six triple stores), `ontop/data.sql` (the **same** data as a relational
schema for SQLite) and `ontop/data.pg.sql` (the same for PostgreSQL — identical apart from a
native `DATE` type and no `PRAGMA`). **Ontop** then serves a SPARQL endpoint over each
relational DB by mapping the tables back to RDF (`ontop/input/mapping.obda`, shared by both) —
the IRI templates use the same local-names as the TTL, so Ontop yields identical IRIs and
results compare directly. This is the configuration sampo most often runs in production
(`AGENTS.md`: "Ontop, Fuseki").

Running **two Ontop backends over one mapping** is deliberate: it separates the SPARQL→SQL
gaps that are **Ontop-wide** (fail on any DB) from those that are merely **SQLite-specific**
(a stronger DB clears them) — and, as it turns out, exposes a case where Ontop returns a
*silently wrong* answer regardless of backend (see findings §5–6).

`queries/*.rq` are **final-form** versions of each sampo query template (placeholders
resolved against the books model). See `queries/manifest.json` for the mapping back to the
template names in `server/src/sparql/SparqlQueriesGeneral.js` / `Filters.js`:

- result-set & counts: `count`, `resultset-paginated`
- facet values: `facet-values-list`, `facet-values-hierarchical`, `facet-values-timespan`, `facet-values-range`
- detail page: `instance`
- filters: `filter-uri`, `filter-text-regex`, `filter-text-contains`, `filter-timespan`, `filter-integer`
- **vendor-only** (`†`): `filter-text-jena` (Jena `text:query`), `filter-spatial`
  (Jena `spatial:withinBox`). These only do real work on a Jena instance with the matching
  index; on other engines the operator parses as an ordinary IRI predicate and silently
  matches nothing (see findings below).

## Reading the matrix

- `✓ =N` / `✓ a..b` / `✓ Nr` — query ran; shows the `?count`, the `min..max`, or the row count.
- `† …` — a vendor-only query. Shows the value it returned; `† ✗` means the engine errored
  on the extension. Never counts as a failure.
- `⚠ gap (…)` — a portable query that an engine is **known** not to run, documented via
  `knownFailures` in `manifest.json`. Reported but does **not** fail the run.
- `✗ <reason>` — an **undocumented** failure (a regression). The runner exits non-zero.
- `⚠ cross-engine value disagreements` — engines returned **different** counts/rows for the
  same portable query — the most interesting signal (a genuine semantic difference, or
  ordering nondeterminism on a paged query).

The harness POSTs exactly like the server (`SparqlApi.js`): form-urlencoded `query=…`,
`Accept: application/sparql-results+json`. Virtuoso additionally gets
`default-graph-uri=http://example.org/graph` (transport detail; query text is identical
across engines).

## Findings (from a clean run, see `FINDINGS.md`)

All core query shapes run identically on Fuseki, Oxigraph, Blazegraph, QLever and Comunica.
Notable gaps the harness surfaced (full write-up in `FINDINGS.md`):

1. **Virtuoso can't run the facet-values queries** (list & hierarchical): Virtuoso 7 throws
   `SP031 … sparp_gp_deprecate` on the `OPTIONAL { VALUES ?id … BIND(true AS ?selected_) }`
   selected-value pattern inside the aggregate sub-SELECT. Documented as a known gap.
2. **sampo's `REPLACE(…, "^.*\\/(.+)", …)`** sends `\/`, which **every** strict SPARQL 1.1
   parser rejects as a bad string escape. The portable form drops the backslash
   (`"^.*/(.+)"`); see the note in `queries/resultset-paginated.rq`.
3. **`text:query` only works on Jena** — the SeCo Fuseki image ships a text index, so it
   returns 270; every other engine returns 0 (the predicate no-ops). `spatial:withinBox`
   500s on Jena (no spatial index) and no-ops elsewhere.
4. **Page ordering is engine-dependent**: the paginated query's `ORDER BY` ties are broken
   differently, so Comunica returns a 40-row page vs 39 elsewhere — same data, different page.
5. **Ontop over SQLite vs. PostgreSQL** — running the same mapping on two DBs splits the gaps:
   - **Ontop-wide** (fail on *both* backends): arbitrary-length property paths (`skos:broader*`),
     so `filter-uri` and sampo's hierarchical `uriFilter` don't translate on any DB.
   - **SQLite-specific** (SQLite errors, **Postgres clears them all**): `filter-text-regex`,
     `filter-text-contains`, `instance`, and `resultset-paginated` — SQLite lacks `REGEXP`,
     rejects `UNION`+`LIMIT`, and overflows its parser on the big nested SQL; Postgres runs them
     and matches the triple stores. `facet-values-timespan` is lossy on SQLite (year-only dates)
     but correct on Postgres thanks to its native `DATE` type.
6. **Ontop returns a *silently wrong* facet count** (both backends, wherever it executes): the
   `facet-values-list`/`-hierarchical` queries **error** on SQLite but **run on Postgres and
   return the wrong numbers** (2 rows instead of 31; the selected author's count is 252 — every
   authored book — instead of 56). Ontop mistranslates sampo's selected-value block
   `OPTIONAL { VALUES ?id {…} BIND(true AS ?selected_) }`, rebinding `?id` to the VALUES constant
   for all rows. This is the highest-value finding for "endpoint profiles": on sampo's usual
   backend a core facet query doesn't just fail loudly, it can return plausible-looking wrong
   counts. The harness catches it via the cross-engine value-disagreement check.
