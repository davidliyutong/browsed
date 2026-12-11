#!/usr/bin/env bash
set -euo pipefail

dbus_addr="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/tmp/dbus-session.sock}"
dbus_sock="/tmp/dbus-session.sock"
if [[ "${dbus_addr}" == unix:path=* ]]; then
    dbus_sock="${dbus_addr#unix:path=}"
    dbus_sock="${dbus_sock%%,*}"
fi

for ((i = 0; i < 50; i++)); do
    if [ -S "${dbus_sock}" ]; then
        exit 0
    fi
    sleep 0.1
done

echo "WARNING: timed out waiting for session D-Bus socket (${dbus_sock})." >&2
exit 1
