#!/usr/bin/env bash
set -euo pipefail
test "$(ip -o link show | cut -d: -f2 | xargs)" = lo
test -z "$(ip route show)"
test -z "$(ip -6 route show default)"
test ! -d /home
printf 'loopback-only; private X11 display %s\n' "$DISPLAY"
if [[ "${1-}" == "i3" ]]; then
  printf 'font pango:monospace 8\nfocus_follows_mouse no\n' > /work/i3.conf
  i3 -c /work/i3.conf >/evidence/i3.log 2>&1 &
  wm=$!
  trap 'kill "$wm" 2>/dev/null || true; wait "$wm" 2>/dev/null || true' EXIT
  for attempt in {1..40}; do
    if xprop -root I3_SOCKET_PATH | grep -q "="; then break; fi
    sleep .1
  done
  cd /source/backend
  ANT_PLUGIN_BACKGROUND_DESKTOP=1 /work/test2json -t -p ant-chrome/backend \
    /work/backend.test -test.run '^TestPluginBackgroundDesktopI3$' -test.v=test2json > /evidence/desktop-i3.jsonl
  exit
fi

xfwm4 --compositor=off >/evidence/wm.log 2>&1 &
wm=$!
trap 'kill "$wm" 2>/dev/null || true; wait "$wm" 2>/dev/null || true' EXIT
node /source/scripts/test-extension-background/run.mjs
(
  cd /source/backend
  ANT_PLUGIN_BACKGROUND_DESKTOP=1 /work/test2json -t -p ant-chrome/backend \
    /work/backend.test -test.run '^TestPluginBackgroundDesktopFocusCold$' -test.v=test2json
) > /evidence/desktop.jsonl

xvfb-run -a --server-num=105 --error-file=/evidence/xvfb-i3.log \
  --server-args='-screen 0 1280x900x24 -nolisten tcp -extension GLX' \
  dbus-run-session -- /bin/bash /source/scripts/test-extension-background/inside.sh i3
