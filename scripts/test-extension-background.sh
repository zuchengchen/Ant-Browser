#!/usr/bin/env bash
set -euo pipefail
umask 077
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
for tool in bwrap cc chromium dbus-run-session go i3 ip node openssl timeout Xvfb xfwm4 xdotool xprop xvfb-run; do
  command -v "$tool" >/dev/null
done
chrome="$(realpath -e "${ANT_PLUGIN_BACKGROUND_CHROMIUM:-$(command -v chromium)}")"
case "$chrome" in
  /usr/*) ;;
  *) printf 'Chromium must be installed under /usr for the isolated run\n' >&2; exit 2 ;;
esac
report_root="${ANT_PLUGIN_BACKGROUND_EVIDENCE_ROOT:-${XDG_STATE_HOME:-$HOME/.local/state}/ant-browser/extension-background}"
mkdir -p "$report_root"
report="$(mktemp -d "$(realpath -e "$report_root")/run.XXXXXXXX")"
work="$(mktemp -d "$(dirname "$root")/.ant-focus-build.XXXXXXXX")"
finish() {
  local status=$?
  rm -rf -- "$work"
  printf '%s\n' "$status" > "$report/exit-status"
}
trap finish EXIT
printf '%s\n' "$report"
mkdir -p "$work"/{config,data,cache,runtime,tmp}
tools="$root/scripts/test-extension-background"
base="${ANT_PLUGIN_BACKGROUND_BASE_COMMIT:-}"
if [[ -z "$base" ]]; then base="$(git rev-parse HEAD)"; fi
test "${#base}" = 40
{
  printf 'base %s\n' "$base"
  sha256sum VERSION
  find backend/internal/browser/builtinassets/{chatgpt-email-setup,keypouch-gpt,openai-api-keys} -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
  sha256sum backend/app_plugin_background_desktop_linux_test.go scripts/test-extension-background.sh "$tools"/{inside.sh,run.mjs,watch.c}
} > "$report/source.sha256"
cc -std=c11 -Wall -Wextra -Werror "$tools/watch.c" -lX11 -o "$work/watch"
GOTMPDIR="$work/tmp" go test -c -tags webkit2_41 -o "$work/backend.test" ./backend > "$report/build.log" 2>&1
sha256sum "$work/watch" "$work/backend.test" > "$report/binaries.sha256"
GOTMPDIR="$work/tmp" go build -o "$work/test2json" cmd/test2json >> "$report/build.log" 2>&1
env -i PATH=/usr/bin:/bin LANG=C.UTF-8 LC_ALL=C.UTF-8 \
 timeout -k 5s 220s bwrap --unshare-all --new-session --die-with-parent \
 --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
 --proc /proc --dev /dev --tmpfs /tmp --dir /tmp/.X11-unix --tmpfs /run --tmpfs /var --tmpfs /dev/shm \
 --ro-bind-try /etc/X11 /etc/X11 --dir /var/lib/xkb --ro-bind /etc/fonts /etc/fonts \
 --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group --ro-bind /etc/machine-id /etc/machine-id \
 --ro-bind /etc/ld.so.cache /etc/ld.so.cache --ro-bind /etc/ssl /etc/ssl --ro-bind-try /etc/xdg /etc/xdg \
 --bind "$work" /work --ro-bind "$root" /source --bind "$report" /evidence \
 --chdir /source \
 --setenv HOME /work --setenv XDG_RUNTIME_DIR /work/runtime --setenv XDG_CONFIG_HOME /work/config \
 --setenv XDG_DATA_HOME /work/data --setenv XDG_CACHE_HOME /work/cache --setenv GOTMPDIR /work/tmp \
 --setenv XDG_SESSION_TYPE x11 --setenv GDK_BACKEND x11 --setenv LIBGL_ALWAYS_SOFTWARE 1 \
 --setenv __EGL_VENDOR_LIBRARY_FILENAMES /usr/share/glvnd/egl_vendor.d/50_mesa.json \
 --setenv ANT_PLUGIN_BACKGROUND_CHROMIUM "$chrome" --setenv ANT_PLUGIN_BACKGROUND_REPORT /evidence \
 xvfb-run --error-file=/evidence/xvfb.log --server-args='-screen 0 1280x900x24 -nolisten tcp -extension GLX' \
 dbus-run-session -- /bin/bash /source/scripts/test-extension-background/inside.sh \
 > "$report/run.log" 2>&1
node - "$report" <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const root = process.argv[2];
const results = JSON.parse(fs.readFileSync(root + '/results.json'));
const expected = ['calibrate-active-window', 'calibrate-active-tab', 'toolbar-no-switch',
  'second-window-background-verification', 'standalone-password-automation', 'explicit-approval-tab',
  'background-completion', 'background-cancel'];
assert.deepEqual(results.map(result => result.scenario), expected);
assert(results.every(result => result.passed === true && result.observed !== undefined));
for (const [log, test] of [
  ['desktop.jsonl', 'TestPluginBackgroundDesktopFocusCold'],
  ['desktop-i3.jsonl', 'TestPluginBackgroundDesktopI3']
]) {
  const events = fs.readFileSync(root + '/' + log, 'utf8').trim().split('\n').map(JSON.parse);
  assert(!events.some(event => ['skip', 'fail', 'build-fail'].includes(event.Action)));
  for (const action of ['run', 'pass']) {
    assert.equal(events.filter(event => event.Action === action && event.Test === test).length, 1);
  }
  assert.equal(events.filter(event => event.Action === 'pass' && !event.Test).length, 1);
}
JS
