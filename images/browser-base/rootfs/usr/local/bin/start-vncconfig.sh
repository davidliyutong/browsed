#!/usr/bin/env bash
set -euo pipefail

/usr/local/bin/wait-for-x11.sh

exec /usr/bin/vncconfig -display "${DISPLAY:-:1}" -nowin
