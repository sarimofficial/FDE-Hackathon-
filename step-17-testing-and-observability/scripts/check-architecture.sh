#!/usr/bin/env bash
# scripts/check-architecture.sh: checks the rules in ARCHITECTURE.md by searching the source.
#
# Run it from anywhere: `bash scripts/check-architecture.sh`. CI runs it on every push.
# It prints every line that breaks a rule as "rule, file:line, the line", and exits 1 if
# any rule is broken. It exits 2 (a failure too, never a pass) if a folder or file it
# needs is missing, a search fails, or a search finds nothing where it must find
# something, because then the check would be measuring nothing.
#
# What it cannot catch (a search reads text, it does not understand code):
# - The driver reached indirectly: a module that re-exports pg, a dynamic import of a name
#   built at run time, or a second database driver whose package name is not listed below.
# - A transaction opened through a variable (const sql = "BEG" + "IN") or by a helper in
#   another package.
# - A KV key or Durable Object name built without the literal "org:" (for example from
#   pieces), or a namespace call whose name comes from a variable set elsewhere.
# - A secret read as env[name], or passed on from an allowed file to another module.
# - A company or user ID that reaches a tool through a schema defined in another file, or
#   under a field name not listed in rule 4 (such as "company").
# - Code inside comments is skipped on purpose; code that only looks like a comment is not.
# - Whether a query is right for the company it runs as. That is what the cross-tenant
#   suite (test/tenancy/) and the data matrix (test/data-matrix.test.ts) prove.
set -uo pipefail
cd "$(dirname "$0")/.."

broken=0
die() {
  echo "check-architecture: $1" >&2
  exit 2
}

# Everything the rules talk about must exist. A missing folder must fail the check, not
# pass it because a search over nothing finds nothing.
for path in src src/tenancy widgets src/tenant.ts src/tenancy/names.ts src/tenancy/router.ts src/index.ts src/auth.ts ARCHITECTURE.md; do
  [ -e "$path" ] || die "$path is missing, so the rules cannot be checked. Failing instead of passing."
done

# search PATTERN PATH...: the matching lines of .ts and .tsx files under PATH, as
# file:line:text, without comment lines. Stops the whole check if grep itself fails.
search() {
  local pattern=$1
  shift
  local out status
  out=$(grep -rHnE --include='*.ts' --include='*.tsx' -e "$pattern" "$@" 2>&1)
  status=$?
  [ "$status" -le 1 ] || die "the search /$pattern/ failed: $out"
  printf '%s\n' "$out" | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|/\*|\*)' | grep -v '^$' || true
}

# outside ALLOWED_REGEX: keeps the lines whose file is not one of the allowed files.
outside() {
  grep -vE "^($1):" || true
}

# must_find RULE TEXT WHAT: a rule whose allowed file no longer shows the thing it guards
# has lost its meaning (or its search is broken), so that fails the check too.
must_find() {
  [ -n "$2" ] || die "$1: the search found no $3 anywhere, so it may be broken. Failing instead of passing."
}

report() {
  local rule=$1 found=$2
  if [ -n "$found" ]; then
    while IFS= read -r line; do
      echo "BROKEN ${rule}: ${line%%:*}:$(echo "$line" | cut -d: -f2): $(echo "$line" | cut -d: -f3- | sed -E 's/^[[:space:]]+//')"
      broken=$((broken + 1))
    done <<< "$found"
  fi
}

# Rule 1: only src/tenant.ts imports the database driver as code, opens a transaction and
# sets the company. Type-only imports are allowed: import type { Client } from "pg", and the inline
# form import("pg").Client (a capital letter after the dot is a type; import("pg").then(...) is code).
driver=$(search "from ['\"](pg|postgres|@neondatabase/serverless)['\"]|require\(['\"]pg['\"]\)|import\(['\"]pg['\"]\)(\.[a-z]|[^.A-Za-z]|$)" src widgets |
  grep -vE '^[^:]+:[0-9]+:[[:space:]]*import[[:space:]]+type[[:space:]]' || true)
must_find "rule 1" "$(echo "$driver" | grep '^src/tenant.ts:' || true)" "driver import in src/tenant.ts"
report "rule 1 (only src/tenant.ts imports the database driver)" "$(echo "$driver" | outside 'src/tenant\.ts')"

transactions=$(search "set_config|['\"\`](BEGIN|COMMIT|ROLLBACK)( READ ONLY)?['\"\`]" src widgets)
must_find "rule 1" "$(echo "$transactions" | grep '^src/tenant.ts:' || true)" "BEGIN or set_config in src/tenant.ts"
report "rule 1 (only src/tenant.ts opens a transaction or calls set_config)" "$(echo "$transactions" | outside 'src/tenant\.ts')"

# Rule 2: KV keys and Durable Object names start with the company and are built only by
# the tenant helpers in src/tenancy/names.ts.
prefixes=$(search "['\"\`]org:" src widgets)
must_find "rule 2" "$(echo "$prefixes" | grep '^src/tenancy/names.ts:' || true)" "\"org:\" name in src/tenancy/names.ts"
report "rule 2 (only src/tenancy/names.ts builds org: names)" "$(echo "$prefixes" | outside 'src/tenancy/names\.ts')"

objects=$(search "(idFromName|getByName)\(" src widgets)
must_find "rule 2" "$objects" "Durable Object lookup"
report "rule 2 (a Durable Object is named only by tenantObjectName or companyObjectName)" \
  "$(echo "$objects" | grep -vE '(idFromName|getByName)\((tenantObjectName|companyObjectName)\(' || true)"

# Rule 3: the secrets are read only where they are used: the sign-in secret and the
# confirmation key in src/index.ts and src/auth.ts, the Hyperdrive bindings (which hold the
# database password) in src/tenancy/router.ts.
secrets=$(search "\b(BETTER_AUTH_SECRET|CONFIRMATION_KEY)\b" src widgets)
must_find "rule 3" "$secrets" "read of BETTER_AUTH_SECRET or CONFIRMATION_KEY"
report "rule 3 (only src/index.ts and src/auth.ts read the secrets)" "$(echo "$secrets" | outside 'src/index\.ts|src/auth\.ts')"

hyperdrive=$(search "\bHYPERDRIVE(_[A-Z]+)?\b" src widgets)
must_find "rule 3" "$(echo "$hyperdrive" | grep '^src/tenancy/router.ts:' || true)" "Hyperdrive binding in src/tenancy/router.ts"
report "rule 3 (only src/tenancy/router.ts reads a Hyperdrive binding)" "$(echo "$hyperdrive" | outside 'src/tenancy/router\.ts')"

# Rule 4: no tool input takes a company or user ID. They come from the verified token only.
# Every file that registers a tool is searched, so a new tool file is covered too.
tool_files=$(grep -rlE --include='*.ts' --include='*.tsx' "registerTool|registerAppTool" src widgets)
status=$?
[ "$status" -eq 0 ] || die "found no file that registers a tool (grep exit $status), so rule 4 would check nothing."
# shellcheck disable=SC2086 # the file list is split on purpose; the paths have no spaces
ids=$(search "\b(org_?[iI]d|orgID|user_?[iI]d|userID|tenant_?[iI]d)[\"']?[[:space:]]*:[[:space:]]*z\." $tool_files)
report "rule 4 (no tool input schema has an orgId or userId field)" "$ids"

if [ "$broken" -gt 0 ]; then
  echo "check-architecture: $broken line(s) break the rules in ARCHITECTURE.md." >&2
  exit 1
fi
echo "check-architecture: all 4 rules in ARCHITECTURE.md hold (src/ and widgets/ searched; tool files: $(echo $tool_files))."
