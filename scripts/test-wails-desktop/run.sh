#!/usr/bin/env bash
set -euo pipefail
umask 077
base="$(cd "$(dirname "$0")" && pwd)"
bin=$(realpath -e "${1:?provide absolute path of Wails ant-chrome executable}")
runbase="${2:-$base/smoke}"
mkdir -p "$runbase"
out=$(mktemp -d "$runbase/run.XXXXXXXX")
out=$(realpath -e "$out")
printf '%s\n' "$out"
trap 'printf "%s\n" "$?" > "$out/exit-status"' EXIT
mkdir "$out/app" "$out/home" "$out/runtime"
install -m 700 "$bin" "$out/app/ant-chrome"
cmp "$bin" "$out/app/ant-chrome"
cp "${3:-$(dirname "$bin")/../../VERSION}" "$out/version.txt"
sha256sum "$bin" "$out/app/ant-chrome" > "$out/binary.sha256"
cp "$base"/{inside.sh,probe.py} "$out/"
for arg in dbus-run-session xdotool xvfb-run bwrap xfwm4 magick; do command -v "$arg" >/dev/null; done
env -i PATH=/usr/bin:/bin LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=Asia/Shanghai \
 timeout -k 5s 140s bwrap --unshare-all --new-session --die-with-parent \
 --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
 --proc /proc --dev /dev --tmpfs /tmp --dir /tmp/.X11-unix --tmpfs /run --tmpfs /var --tmpfs /dev/shm \
 --ro-bind-try /etc/X11 /etc/X11 --dir /var/lib/xkb --ro-bind /etc/fonts /etc/fonts --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group \
 --ro-bind /etc/ld.so.cache /etc/ld.so.cache --ro-bind /etc/machine-id /etc/machine-id \
 --ro-bind-try /etc/gtk-3.0 /etc/gtk-3.0 --ro-bind-try /etc/xdg /etc/xdg \
 --bind "$out" /project --chdir /project \
 --setenv HOME /project/home --setenv XDG_RUNTIME_DIR /project/runtime \
 --setenv XDG_CONFIG_HOME /project/home/.config --setenv XDG_DATA_HOME /project/home/.local/share \
 --setenv XDG_STATE_HOME /project/home/.local/state --setenv XDG_CACHE_HOME /project/home/.cache \
 --setenv ANT_KEYPOUCH_URL http://127.0.0.1:1 --setenv ANT_BROWSER_DEBUG_STARTUP 1 \
 --setenv XDG_SESSION_TYPE x11 --setenv GTK_IM_MODULE gtk-im-context-simple \
 --setenv GDK_BACKEND x11 --setenv GSETTINGS_BACKEND memory --setenv ATSPI_DBUS_IMPLEMENTATION dbus-daemon \
 --setenv ACCESSIBILITY_ENABLED 1 --setenv WEBKIT_DISABLE_DMABUF_RENDERER 1 \
 --setenv __EGL_VENDOR_LIBRARY_FILENAMES /usr/share/glvnd/egl_vendor.d/50_mesa.json --setenv LIBGL_ALWAYS_SOFTWARE 1 --setenv NO_PROXY '*' \
 xvfb-run --error-file=/project/xvfb.log --server-args="-screen 0 1920x1200x24 -nolisten tcp -extension GLX" dbus-run-session -- /bin/bash /project/inside.sh \
 >"$out/wrapper.log" 2>&1
grep -Fq 'Wails OnShutdown 已触发' "$out/app.log"
grep -Fq 'wails.Run 已退出' "$out/app.log"
cmp "$bin" "$out/app/ant-chrome"
test "$(tail -n 1 "$out/probe.log")" = OK
magick montage "$out"/[01]*.png -tile 3x7 -geometry '390x225+2+2' "$out/overview.png"
