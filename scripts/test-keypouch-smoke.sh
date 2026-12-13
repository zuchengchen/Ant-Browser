#!/usr/bin/env bash
# Isolated additional browser checks against the prebuilt Ant frontend and local Key.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export ANT_ROOT="$PWD" ANT_DIST="$PWD/frontend/dist" GOPROXY=off
KEYPOUCH_DIR="$(cd "${KEYPOUCH_DIR:-../KeyPouch}" && pwd)"
KEY_DESKTOP_VERSION="$(< "$KEYPOUCH_DIR/cmd/keymemo/VERSION")"
root="${DESKTOP_EVIDENCE_ROOT:-${TMPDIR:-/tmp}}"
mkdir -p "$root"
DESKTOP_REPORT="$(mktemp -d "$(cd "$root" && pwd)/key-smoke.XXXXXXXX")"
export KEYPOUCH_DIR KEY_DESKTOP_VERSION DESKTOP_REPORT
echo "$DESKTOP_REPORT"
work="$(mktemp -d -t key-smoke-work.XXXXXXXX)"
trap 'status=$?; echo "$status" > "$DESKTOP_REPORT/exit-code"; rm -rf -- "$work"; exit "$status"' EXIT
export TMPDIR="$work" KEY_DESKTOP_BINARY="$work/keymemo"
go build -C "$KEYPOUCH_DIR" -o "$KEY_DESKTOP_BINARY" ./cmd/keymemo > "$DESKTOP_REPORT/build.log" 2>&1
"$KEY_DESKTOP_BINARY" version | tee "$DESKTOP_REPORT/version.log"
[[ $(< "$DESKTOP_REPORT/version.log") == "keymemo $KEY_DESKTOP_VERSION" ]]
sha256sum "$KEY_DESKTOP_BINARY" "$ANT_DIST/index.html" "$KEYPOUCH_DIR/web/dist/index.html" frontend/dist/assets/*.js scripts/desktop-smoke.mjs backend/internal/keydesk/{smoke,integration}_test.go > "$DESKTOP_REPORT/assets.sha256"
go test -tags desktopintegration -count=1 -list '^TestDesktopSmoke$' ./backend/internal/keydesk > "$DESKTOP_REPORT/discovery.log"
grep -Fx 'TestDesktopSmoke' "$DESKTOP_REPORT/discovery.log"
status=0
go test -tags desktopintegration -count=1 -json -run '^TestDesktopSmoke$' ./backend/internal/keydesk 2> "$DESKTOP_REPORT/go.stderr" | tee "$DESKTOP_REPORT/go.jsonl" || status=$?
echo "$status" > "$DESKTOP_REPORT/go.exit"
cat "$DESKTOP_REPORT/go.stderr" >&2
if ((status != 0)); then exit "$status"; fi
test -s "$DESKTOP_REPORT/TestDesktopSmoke/reopened"
