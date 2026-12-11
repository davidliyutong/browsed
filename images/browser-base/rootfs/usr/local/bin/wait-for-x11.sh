#!/usr/bin/env bash
set -euo pipefail

display="${DISPLAY:-:1}"
display_num="${display#:}"
display_num="${display_num%%.*}"
x_sock="/tmp/.X11-unix/X${display_num}"

for ((i = 0; i < 150; i++)); do
    if [ -S "${x_sock}" ] && xset -display "${display}" q >/dev/null 2>&1; then
        exit 0
    fi
    sleep 0.1
done

echo "FATAL: timed out waiting for X11 display ${display} (${x_sock})." >&2
exit 1
