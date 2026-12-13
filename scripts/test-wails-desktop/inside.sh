set -euo pipefail
test "$ANT_KEYPOUCH_URL" = http://127.0.0.1:1
test "$(ip -o link show | wc -l)" = 1
test "$(ip -o link show | cut -d: -f2 | xargs)" = lo
test -z "$(ip route show)"
test -z "$(ip -6 route show default)"
test ! -d /home
{
 ip -br addr
 printf 'HOME=%s\nXDG_CONFIG_HOME=%s\nDISPLAY=%s\nANT_KEYPOUCH_URL=%s\n' "$HOME" "$XDG_CONFIG_HOME" "$DISPLAY" "$ANT_KEYPOUCH_URL"
} > /project/namespace.log
xfwm4 --compositor=off >/project/wm.log 2>&1 &
wm=$!
sleep .6
/project/app/ant-chrome > /project/app.log 2>&1 &
pid=$!
trap 'kill "$pid" "$wm" 2>/dev/null || true' EXIT
python3 -u /project/probe.py "$pid" > /project/probe.log 2>&1
wait "$pid"
trap - EXIT
kill "$wm" 2>/dev/null || true
