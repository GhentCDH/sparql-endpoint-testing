#!/usr/bin/env bash
# Loads data/data.ttl into each running SPARQL engine, then reports the Book count
# each engine returns. Idempotent-ish: re-running re-POSTs the data (engines may
# accumulate duplicates on some stores — run `docker compose down -v` for a clean slate).
set -uo pipefail
cd "$(dirname "$0")"

TTL="data/data.ttl"
GRAPH="http://example.org/graph"

green() { printf '\033[32m%s\033[0m\n' "$*"; }
red()   { printf '\033[31m%s\033[0m\n' "$*"; }
info()  { printf '\033[36m%s\033[0m\n' "$*"; }

# wait_for <name> <url>  — poll until HTTP responds (any status < 500-ish is "up")
wait_for() {
  local name="$1" url="$2" tries=60
  printf 'waiting for %-11s' "$name"
  for ((i=0; i<tries; i++)); do
    if curl -s -o /dev/null --max-time 3 "$url"; then printf ' up\n'; return 0; fi
    printf '.'; sleep 2
  done
  printf '\n'; red "  $name did not come up at $url"; return 1
}

# count_books <name> <endpoint> [extra curl args...] — run the count query, print ?count
count_books() {
  local name="$1" endpoint="$2"; shift 2
  local q='PREFIX ex: <http://example.org/ontology#> SELECT (COUNT(DISTINCT ?id) AS ?count) WHERE { ?id a ex:Book }'
  local out
  out=$(curl -s --max-time 15 "$@" \
    -H 'Accept: application/sparql-results+json' \
    --data-urlencode "query=$q" "$endpoint" 2>/dev/null)
  local n
  n=$(printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(j.results.bindings[0].count.value)}catch(e){console.log("ERR")}})' 2>/dev/null)
  if [[ "$n" == "ERR" || -z "$n" ]]; then
    red   "  $name books = ERROR"; printf '    %s\n' "$(printf '%s' "$out" | head -c 200)"
  else
    green "  $name books = $n"
  fi
}

info "== waiting for endpoints =="
wait_for fuseki     "http://localhost:3030/\$/ping"
wait_for oxigraph   "http://localhost:7878/"
wait_for blazegraph "http://localhost:9999/blazegraph/"
wait_for qlever     "http://localhost:7001/"
wait_for comunica   "http://localhost:3000/sparql"
wait_for virtuoso   "http://localhost:8890/sparql"
wait_for ontop-sqlite "http://localhost:8090/sparql"
wait_for ontop-pg   "http://localhost:8091/sparql"

info "== loading $TTL =="

# Fuseki (secoresearch) — Graph Store Protocol. The secoresearch dataset uses a UNION
# default graph, so triples written to the real default graph are invisible to queries;
# load into a named graph and the union-default query sees them.
echo "  fuseki..."
curl -s -o /dev/null -w '    HTTP %{http_code}\n' \
  -X POST -H 'Content-Type: text/turtle' --data-binary "@$TTL" \
  "http://localhost:3030/ds/data?graph=$GRAPH"

# Oxigraph — Graph Store Protocol, default graph
echo "  oxigraph..."
curl -s -o /dev/null -w '    HTTP %{http_code}\n' \
  -X POST -H 'Content-Type: text/turtle' --data-binary "@$TTL" \
  "http://localhost:7878/store?default"

# Blazegraph — POST turtle to the SPARQL endpoint (default graph)
echo "  blazegraph..."
curl -s -o /dev/null -w '    HTTP %{http_code}\n' \
  -X POST -H 'Content-Type: text/turtle' --data-binary "@$TTL" \
  "http://localhost:9999/blazegraph/namespace/kb/sparql"

# QLever — already indexed at container build; nothing to load.
echo "  qlever... (indexed at startup, no load)"

# Comunica — queries the file directly; nothing to load.
echo "  comunica... (reads file directly, no load)"

# Ontop — virtual graphs over SQLite / PostgreSQL; the DBs are built by the sqlite-init
# container and the postgres init script. No load.
echo "  ontop-sqlite... (virtual VKG over SQLite, no load)"
echo "  ontop-pg...     (virtual VKG over PostgreSQL, no load)"

# Virtuoso — SPARQL Graph CRUD with digest auth, into a named graph
echo "  virtuoso..."
curl -s -o /dev/null -w '    HTTP %{http_code}\n' --digest -u dba:dba \
  -X POST -H 'Content-Type: text/turtle' --data-binary "@$TTL" \
  "http://localhost:8890/sparql-graph-crud-auth?graph-uri=$GRAPH"

info "== verifying Book counts =="
count_books fuseki     "http://localhost:3030/ds/sparql"
count_books oxigraph   "http://localhost:7878/query"
count_books blazegraph "http://localhost:9999/blazegraph/namespace/kb/sparql"
count_books qlever     "http://localhost:7001/"
count_books comunica   "http://localhost:3000/sparql"
count_books virtuoso   "http://localhost:8890/sparql" --data-urlencode "default-graph-uri=$GRAPH"
count_books ontop-sqlite "http://localhost:8090/sparql"
count_books ontop-pg   "http://localhost:8091/sparql"

green "done."
