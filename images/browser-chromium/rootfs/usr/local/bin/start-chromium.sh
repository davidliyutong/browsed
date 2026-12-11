#!/usr/bin/env bash
set -euo pipefail

/usr/local/bin/wait-for-x11.sh
/usr/local/bin/wait-for-dbus.sh || true

# Clean stale singleton locks before relaunching (handles in-container autorestart after crashes).
rm -f \
    /data/profile/SingletonLock \
    /data/profile/SingletonSocket \
    /data/profile/SingletonCookie

args=(
    --user-data-dir=/data/profile
    --start-maximized
    --no-first-run
    --no-default-browser-check
    --disable-background-networking
    --disable-component-update
    --disable-sync
    --password-store=basic
    "--window-position=0,0"
    "--window-size=${BROWSER_WIDTH:-1440},${BROWSER_HEIGHT:-900}"
)

if [ -n "${BROWSER_LOCALE:-}" ]; then
    args+=("--lang=${BROWSER_LOCALE}")
fi

if [ "${CHROMIUM_SANDBOX:-false}" != "true" ]; then
    args+=(--no-sandbox)
fi

exec /usr/bin/chromium "${args[@]}"
