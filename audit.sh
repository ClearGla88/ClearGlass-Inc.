#!/usr/bin/env bash
# Repository audit. Reports may contain source excerpts; keep them private.
set -uo pipefail
umask 077

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  echo "Run this audit from a Git working tree." >&2
  exit 2
}
cd "$ROOT" || exit 2
if [ -n "${AUDIT_OUT:-}" ]; then
  case "$AUDIT_OUT" in /*) OUT="$AUDIT_OUT" ;; *) echo "AUDIT_OUT must be absolute." >&2; exit 2 ;; esac
  mkdir -m 700 -- "$OUT" || exit 2
else
  mkdir -p -- "$ROOT/audit-out" || exit 2
  OUT="$(mktemp -d "$ROOT/audit-out/$(date +%Y%m%d-%H%M%S)-XXXXXX")" || exit 2
fi

SKIPPED=()
FAILED=()
PASSED=()
have() { command -v "$1" >/dev/null 2>&1; }
log() { printf '%s\n' "$*" | tee -a "$OUT/audit.log"; }
skip() { SKIPPED+=("$1"); log "SKIP $1"; }

run() {
  local name="$1" bin="$2" rc
  shift 2
  if ! have "$bin"; then skip "$name ($bin missing)"; return; fi
  if ! have timeout; then skip "$name (timeout missing)"; return; fi
  log "RUN  $name"
  timeout --signal=TERM --kill-after=5s "${AUDIT_TIMEOUT_SECONDS:-300}" "$@" \
    >"$OUT/$name.out" 2>"$OUT/$name.err"
  rc=$?
  printf '%s\n' "$rc" >"$OUT/$name.rc"
  if [ "$rc" -eq 0 ]; then PASSED+=("$name"); else FAILED+=("$name rc=$rc"); fi
}

run_network() {
  if ! have "$2"; then skip "$1 ($2 missing)"; return; fi
  if [ "${AUDIT_NETWORK:-0}" != 1 ]; then
    skip "$1 (network disabled; set AUDIT_NETWORK=1 after review)"
    return
  fi
  run "$@"
}

log "RECON"
git rev-parse --is-shallow-repository >"$OUT/shallow-history.txt"
git ls-files >"$OUT/files.txt"
{
  echo "== language census =="
  git ls-files | sed -n 's/.*\.\([A-Za-z0-9]\+\)$/\1/p' | sort | uniq -c | sort -rn | sed -n '1,30p'
  echo "== manifests =="
  git ls-files | grep -E '(package(-lock)?\.json|requirements.*\.txt|pyproject\.toml|Cargo\.lock|CMakeLists\.txt|Package\.swift|Dockerfile|\.github/workflows/)' || :
} >"$OUT/recon.txt"

HAS_PY="$(git ls-files '*.py' | sed -n '1p')"
HAS_JS="$(git ls-files 'package.json' '*/package.json' | sed -n '1p')"
HAS_TS="$(git ls-files '*.ts' '*.tsx' | sed -n '1p')"
HAS_CPP="$(git ls-files '*.cpp' '*.cc' '*.cxx' '*.c' '*.h' '*.hpp' | sed -n '1p')"
HAS_SWIFT="$(git ls-files '*.swift' | sed -n '1p')"
mapfile -d '' -t DOCKERFILES < <(git ls-files -z '*Dockerfile*')

run_network semgrep semgrep semgrep scan --config p/security-audit --config p/owasp-top-ten \
  --sarif --output "$OUT/semgrep.sarif" --metrics=off .
run gitleaks gitleaks gitleaks detect --source . --log-opts="--all" \
  --report-format sarif --report-path "$OUT/gitleaks.sarif" --redact=100
# TruffleHog JSON can contain raw credentials and its default verifies them remotely.
skip "trufflehog (raw secret output and verification require a separately reviewed redaction pipeline)"
run_network osv-scanner osv-scanner osv-scanner --recursive --format json .
run_network trivy-fs trivy trivy fs --scanners vuln,misconfig,license \
  --format json --output "$OUT/trivy-fs.json" .
run syft-sbom syft syft dir:. -o "cyclonedx-json=$OUT/sbom.cdx.json"
run_network grype grype grype dir:. -o json

if [ -n "$HAS_PY" ]; then
  run bandit bandit bandit -r . -x ./node_modules,./.venv,./tests -f json -o "$OUT/bandit.json"
  run ruff ruff ruff check --no-cache . --output-format json
  run ruff-gate ruff ruff check --no-cache --select E9,F .
  run mypy mypy mypy --strict --ignore-missing-imports .
  run_network pip-audit pip-audit pip-audit -r requirements.txt -f json
  run vulture vulture vulture . --min-confidence 80
  run pytest pytest env PYTHONDONTWRITEBYTECODE=1 COVERAGE_FILE="$OUT/coverage.data" \
    pytest -q -p no:cacheprovider --cov=. --cov-report="json:$OUT/py-cov.json"
fi

if [ -n "$HAS_JS" ]; then
  run_network npm-audit npm npm audit --package-lock-only --json
  run eslint ./node_modules/.bin/eslint ./node_modules/.bin/eslint . -f json
  if [ -n "$HAS_TS" ]; then
    run tsc ./node_modules/.bin/tsc ./node_modules/.bin/tsc --noEmit --strict
  fi
  run npm-test npm npm test --silent
fi

if [ -n "$HAS_CPP" ]; then
  run cppcheck cppcheck cppcheck --enable=all --inconclusive --std=c++20 \
    --xml --xml-version=2 --suppress=missingIncludeSystem -q .
  if [ -f compile_commands.json ]; then
    mapfile -d '' -t CPPFILES < <(git ls-files -z '*.cpp' '*.cc')
    if [ "${#CPPFILES[@]}" -gt 0 ]; then
      run clang-tidy clang-tidy clang-tidy -p . \
        --checks='bugprone-*,cert-*,clang-analyzer-*,concurrency-*,cppcoreguidelines-*,performance-*,security-*' \
        "${CPPFILES[@]}"
    fi
  fi
  if [ -f CMakeLists.txt ]; then
    for san in address,undefined thread; do
      build="$OUT/build-${san//,/_}"
      run "cmake-$san" cmake cmake -S . -B "$build" -DCMAKE_BUILD_TYPE=Debug \
        -DCMAKE_C_FLAGS="-fsanitize=$san -fno-omit-frame-pointer -g" \
        -DCMAKE_CXX_FLAGS="-fsanitize=$san -fno-omit-frame-pointer -g" \
        -DCMAKE_EXE_LINKER_FLAGS="-fsanitize=$san"
      if [ "$(cat "$OUT/cmake-$san.rc" 2>/dev/null)" = 0 ]; then
        run "build-$san" cmake cmake --build "$build" -j2
        if [ "$(cat "$OUT/build-$san.rc" 2>/dev/null)" = 0 ]; then
          run "ctest-$san" ctest ctest --test-dir "$build" --output-on-failure
        fi
      fi
    done
  fi
fi

if [ -n "$HAS_SWIFT" ]; then
  run swiftlint swiftlint swiftlint lint --reporter json
  if [ -f Package.swift ]; then run swift-test swift swift test --sanitize=address; fi
fi

if [ -f Cargo.lock ]; then
  run cargo-test cargo env CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$OUT/cargo-target}" cargo test --locked --offline
  run_network cargo-audit cargo-audit cargo audit
fi
run checkov checkov checkov -d . --quiet -o json
if [ "${#DOCKERFILES[@]}" -gt 0 ]; then run hadolint hadolint hadolint -f json "${DOCKERFILES[@]}"; fi
run actionlint actionlint actionlint
run zizmor zizmor zizmor --offline .github/workflows

# Locations only: matched source lines can contain credentials.
{
  git grep -nE '\beval\(|\bexec\(|os\.system|subprocess\..*shell=True|pickle\.loads?|yaml\.load\(|child_process|innerHTML|dangerouslySetInnerHTML|new Function\(' -- . || :
  git grep -nE '\b(strcpy|strcat|sprintf|gets|system|popen)\s*\(' -- '*.c' '*.cc' '*.cpp' '*.h' '*.hpp' || :
  git grep -nE 'verify\s*=\s*False|rejectUnauthorized\s*:\s*false|InsecureSkipVerify|MD5|SHA1|\bDES\b|Math\.random|\brand\(\)' || :
} | sed -n 's/^\([^:]*:[0-9]*\):.*/\1/p' >"$OUT/dangerous-pattern-locations.txt"

{
  echo "Output dir: $OUT"
  echo "History shallow: $(cat "$OUT/shallow-history.txt")"
  echo "Passed:"; printf '  - %s\n' "${PASSED[@]:-none}"
  echo "Skipped:"; printf '  - %s\n' "${SKIPPED[@]:-none}"
  echo "Nonzero exits:"; printf '  - %s\n' "${FAILED[@]:-none}"
} | tee "$OUT/SUMMARY.txt"

if [ "${#FAILED[@]}" -gt 0 ]; then exit 1; fi
