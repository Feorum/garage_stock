#!/usr/bin/env bash
# The local build uses fake settings. All database suites create disposable fixtures.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
mode=${1:-quick}
python_bin=${PYTHON:-python3}
build_dir=${2:-}
scratch=''
trap 'if [[ -n "$scratch" ]]; then rm -rf -- "$scratch"; fi' EXIT

usage() {
  printf 'Usage: npm run check:garage -- [quick|browser|ledger|finance|alfort|db|all] [tested-build-dir]\n' >&2
  exit 2
}

scratch_dir() {
  if [[ -z "$scratch" ]]; then scratch=$(mktemp -d "${TMPDIR:-/tmp}/garage-check.XXXXXX"); fi
}

quick() {
  npm run typecheck
  node --test tests/*.test.mjs
  "$python_bin" tests/test-build-pages.py
  "$python_bin" tests/test-verify-pages.py
}

ledger() {
  local pg_module=tests/ledger-runtime/node_modules/@electric-sql/pglite/dist/index.js
  if [[ ! -f "$pg_module" ]]; then
    echo 'Ledger prerequisites: npm ci --prefix tests/ledger-runtime --ignore-scripts; install requirements-workbooks.txt.' >&2
    return 1
  fi
  "$python_bin" tests/test-workbook-preview.py
  "$python_bin" tests/test-ledger-import.py
  "$python_bin" tests/test-ledger-sql.py
  node tests/run-ledger-tests.mjs --pglite-module "$pg_module"
}

isolated_sql() {
  local suite=$1
  if [[ ! -f tests/ledger-runtime/node_modules/@electric-sql/pglite/dist/index.js ]]; then
    echo "Missing PGlite for $suite. Run npm ci --prefix tests/ledger-runtime --ignore-scripts." >&2
    return 1
  fi
  node "tests/run-$suite-tests.mjs"
}

alfort() {
  node --test tests/existing-sheet-*.test.mjs tests/alfort-*.test.mjs
  isolated_sql alfort
}

browser() {
  scratch_dir
  local chromium=${CHROMIUM:-}
  if [[ -z "$chromium" ]]; then
    chromium=$("$python_bin" -c 'from playwright.sync_api import sync_playwright; p=sync_playwright().start(); print(p.chromium.executable_path); p.stop()') || {
      echo 'Browser prerequisites: install playwright==1.65.2 and run python -m playwright install chromium.' >&2
      return 1
    }
  fi
  if [[ ! -x "$chromium" ]]; then echo "Chromium not found: $chromium" >&2; return 1; fi
  export CHROMIUM="$chromium"
  if [[ -z "$build_dir" ]]; then
    build_dir="$scratch/site"
    SUPABASE_URL='https://ci.example.supabase.co' SUPABASE_PUBLISHABLE_KEY='sb_publishable_ci_checks_only' \
      "$python_bin" scripts/build-pages.py --output "$build_dir"
  fi
  for suite in smoke orders sheets owner-editing owner-creation ledger ledger-reconciliation shift pay order-payroll order-film finance-cutoff workshop order-views owner-widgets; do
    case "$suite" in
      smoke|orders|sheets|owner-editing|ledger)
        "$python_bin" "tests/browser-$suite.py" --directory "$build_dir" --output "$scratch/$suite" --chromium "$chromium" ;;
      *) "$python_bin" "tests/browser-$suite.py" --directory "$build_dir" --chromium "$chromium" ;;
    esac
  done
}

database() {
  if ! command -v docker >/dev/null; then echo 'The full PostgreSQL suite requires Docker and the pinned image (docs/garage-checks.md).' >&2; return 1; fi
  bash tests/run-feedback-tests.sh
  "$python_bin" tests/test-order-photos.py
  if [[ -z "$build_dir" ]]; then
    "$python_bin" tests/test-team-workflow.py --sql-only
  else
    [[ -n "${CHROMIUM:-}" ]] || { echo 'Set CHROMIUM when providing a browser build to db.' >&2; return 1; }
    "$python_bin" tests/test-team-workflow.py --directory "$build_dir" --chromium "$CHROMIUM"
  fi
}
[[ $# -le 2 ]] || usage
if [[ -n "$build_dir" && "$mode" != browser && "$mode" != db ]]; then usage; fi
case "$mode" in
  quick) quick ;;
  ledger) ledger ;;
  finance) isolated_sql finance ;;
  alfort) alfort ;;
  browser) browser ;;
  db) database ;;
  # quick already runs the ALFORT Node tests.
  all) quick; ledger; isolated_sql finance; isolated_sql alfort; browser; database ;;
  *) usage ;;
esac
