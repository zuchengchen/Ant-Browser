#!/usr/bin/env bash
# Run after installing both projects' pinned dependencies and building both UIs.
# Everything persistent lives in a fresh evidence directory. Vaults and keys are
# temporary. No configured KeyPouch host, credentials or profile are used.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export ANT_ROOT="$PWD"
export ANT_DIST="$PWD/frontend/dist"
KEYPOUCH_DIR="$(cd "${KEYPOUCH_DIR:-../KeyPouch}" && pwd)"
root="${DESKTOP_EVIDENCE_ROOT:-${TMPDIR:-/tmp}}"
mkdir -p "$root"
DESKTOP_REPORT="$(mktemp -d "$(cd "$root" && pwd)/key-desktop.XXXXXXXX")"
export DESKTOP_REPORT KEYPOUCH_DIR
export GOPROXY=off
echo "桌面联调证据目录 $DESKTOP_REPORT"
work="$(mktemp -d -t key-desktop-work.XXXXXXXX)"
finish() {
  local code=$?
  trap - EXIT
  echo "$code" > "$DESKTOP_REPORT/exit-code"
  rm -rf -- "$work"
  exit "$code"
}
trap finish EXIT
export KEY_DESKTOP_BINARY="$work/keymemo"
export TMPDIR="$work" GOTMPDIR="$work"

run_step() {
  local label=$1
  shift
  local code=0
  "$@" > "$DESKTOP_REPORT/$label.log" 2>&1 || code=$?
  echo "$code" > "$DESKTOP_REPORT/$label.exit"
  cat "$DESKTOP_REPORT/$label.log"
  return "$code"
}

for path in "$ANT_DIST/index.html" "$KEYPOUCH_DIR/web/dist/index.html" "$KEYPOUCH_DIR/cmd/keymemo/VERSION" "$ANT_ROOT/VERSION"; do
  if [[ ! -s "$path" ]]; then
    echo "缺少构建文件 $path，请先运行两仓前端构建" >&2
    exit 2
  fi
done
KEY_DESKTOP_VERSION="$(< "$KEYPOUCH_DIR/cmd/keymemo/VERSION")"
export KEY_DESKTOP_VERSION
run_step key-build go build -C "$KEYPOUCH_DIR" -o "$KEY_DESKTOP_BINARY" ./cmd/keymemo
run_step key-version "$KEY_DESKTOP_BINARY" version
[[ $(< "$DESKTOP_REPORT/key-version.log") == "keymemo $KEY_DESKTOP_VERSION" ]]
run_step assets sha256sum "$KEY_DESKTOP_BINARY" "$ANT_DIST/index.html" "$KEYPOUCH_DIR/web/dist/index.html" scripts/desktop-ui.mjs
run_step versions cat VERSION "$KEYPOUCH_DIR/cmd/keymemo/VERSION"
run_step key-selfcheck "$KEY_DESKTOP_BINARY" selfcheck

# Classify by structured terminal events. stdout may contain failure-like text,
# escaped JSON strings and continuation lines belonging to passing tests.
cat > "$work/check.mjs" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const [file, ...tests] = process.argv.slice(2)
const events = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
assert.ok(tests.length)
if (file.endsWith('/probe-fail.jsonl')) {
  assert.ok(events.some(e => e.Test === 'TestFailure' && e.Action === 'fail'))
}
for (const ev of events) if (['skip', 'fail', 'build-fail'].includes(ev.Action)) process.exit(3)
for (const name of [undefined, ...tests]) {
  assert.equal(events.filter(e => e.Action === 'pass' && e.Test === name).length, 1)
  if (name) assert.equal(events.filter(e => e.Action === 'run' && e.Test === name).length, 1)
}
assert.equal(events.filter(e => e.Action === 'run').length, tests.length)
JS
cat > "$work/probe_test.go" <<'GO'
package probe
import "testing"
func TestOK(t *testing.T) { t.Log("FAIL\n--- FAIL: TestOK\n{\"Action\":\"fail\"} \\n\t" + string(make([]byte, 6000))) }
func TestFailure(t *testing.T) { t.Errorf("PASS\n--- PASS: TestFailure\n{\"Action\":\"pass\"}") }
GO
go test -count=1 -json -run '^TestOK$' "$work/probe_test.go" > "$DESKTOP_REPORT/probe-pass.jsonl"
node "$work/check.mjs" "$DESKTOP_REPORT/probe-pass.jsonl" TestOK
if go test -count=1 -json -run '^TestFailure$' "$work/probe_test.go" > "$DESKTOP_REPORT/probe-fail.jsonl"; then
  echo '校准失败，预期的失败样本通过了' >&2
  exit 2
fi
probe=0
node "$work/check.mjs" "$DESKTOP_REPORT/probe-fail.jsonl" TestFailure || probe=$?
if [[ $probe != 3 ]]; then
  echo '校准失败，检查程序未正确识别测试失败' >&2
  exit 2
fi
echo 'PASS 联调报告校准'

suites=(Browser Offline MofaRecordInfo PluginWriteback Config Mailboxes Conflicts Interrupted Security Recovery)
expected=(TestDesktopIntegration)
for suite in "${suites[@]}"; do expected+=("TestDesktopIntegration/$suite"); done
printf '%s\n' "${expected[@]}" | tee "$DESKTOP_REPORT/expected.txt"
export GOFLAGS="-tags=desktopintegration"
run_step discovery go test -count=1 -list '^TestDesktopIntegration' ./backend/internal/keydesk
grep -Fx 'TestDesktopIntegration' "$DESKTOP_REPORT/discovery.log" > /dev/null
status=0
go test -count=1 -json -run '^TestDesktopIntegration' ./backend/internal/keydesk 2>"$DESKTOP_REPORT/go.stderr" | tee "$DESKTOP_REPORT/go.jsonl" || status=$?
echo "$status" > "$DESKTOP_REPORT/go.exit"
cat "$DESKTOP_REPORT/go.stderr" >&2
if ((status != 0)); then exit "$status"; fi
node "$work/check.mjs" "$DESKTOP_REPORT/go.jsonl" "${expected[@]}"
echo "PASS 联调完成，证据目录 $DESKTOP_REPORT"
