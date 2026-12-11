#!/usr/bin/env bash
set -euo pipefail

/usr/local/bin/wait-for-x11.sh

xsetroot -display "${DISPLAY:-:1}" -solid "#111318" || true

exec /usr/bin/openbox --config-file /etc/xdg/openbox/rc.xml
