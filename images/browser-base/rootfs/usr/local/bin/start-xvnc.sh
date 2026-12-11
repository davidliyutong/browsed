#!/usr/bin/env bash
set -euo pipefail

rm -f /tmp/.X1-lock /tmp/.X11-unix/X1 /run/vnc/vnc.sock

width="${BROWSER_WIDTH:-1440}"
height="${BROWSER_HEIGHT:-900}"

# Ensure group-read/write bits requested by -rfbunixmode 0660 are not stripped by umask.
umask 0007

exec /usr/bin/Xvnc :1 \
    -rfbunixpath /run/vnc/vnc.sock \
    -rfbunixmode 0660 \
    -rfbport -1 \
    -nolisten tcp \
    -geometry "${width}x${height}" \
    -depth 24 \
    -AlwaysShared=1 \
    -AcceptSetDesktopSize=1 \
    -SecurityTypes VncAuth \
    -PasswordFile /tmp/.vncpasswd \
    -desktop browsed
