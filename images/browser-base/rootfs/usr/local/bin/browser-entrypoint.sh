#!/usr/bin/env bash
set -euo pipefail

PASSWD_INIT="/run/vnc/.vncpasswd.init"
PASSWD_FILE="/tmp/.vncpasswd"

# Fail-closed VNC password bootstrap:
# /run/vnc/.vncpasswd.init must be a regular (non-symlink) 2-line plaintext file:
#   line 1: interact password (1..8 printable ASCII chars)
#   line 2: view-only password (1..8 printable ASCII chars, distinct from line 1)
if [ -L "${PASSWD_INIT}" ] || [ ! -f "${PASSWD_INIT}" ] || [ ! -r "${PASSWD_INIT}" ]; then
    echo "FATAL: ${PASSWD_INIT} is missing, unreadable, or not a regular file; refusing to start." >&2
    exit 1
fi

init_size="$(wc -c < "${PASSWD_INIT}")"
init_size="${init_size//[[:space:]]/}"
if [ "${init_size}" -le 0 ] || [ "${init_size}" -gt 1024 ]; then
    echo "FATAL: ${PASSWD_INIT} has invalid size (${init_size} bytes); refusing to start." >&2
    exit 1
fi

# Reject embedded NUL bytes before reading into bash variables.
non_nul_size="$(tr -d '\0' < "${PASSWD_INIT}" | wc -c)"
non_nul_size="${non_nul_size//[[:space:]]/}"
if [ "${non_nul_size}" -ne "${init_size}" ]; then
    echo "FATAL: ${PASSWD_INIT} contains NUL bytes; refusing to start." >&2
    exit 1
fi

lines=()
while IFS= read -r line || [ -n "${line}" ]; do
    lines+=("${line}")
done < "${PASSWD_INIT}"

if [ "${#lines[@]}" -ne 2 ]; then
    echo "FATAL: ${PASSWD_INIT} must contain exactly 2 lines (interact + view-only passwords), got ${#lines[@]}." >&2
    exit 1
fi

interact_pw="${lines[0]}"
viewonly_pw="${lines[1]}"

validate_pw() {
    local label="$1"
    local val="$2"
    local LC_ALL=C
    if [[ ! "${val}" =~ ^[[:print:]]{1,8}$ ]]; then
        echo "FATAL: ${label} password must be 1..8 printable ASCII characters." >&2
        exit 1
    fi
}

validate_pw "interact" "${interact_pw}"
validate_pw "view-only" "${viewonly_pw}"

if [ "${interact_pw}" = "${viewonly_pw}" ]; then
    echo "FATAL: interact and view-only VNC passwords must be distinct." >&2
    exit 1
fi

old_umask="$(umask)"
umask 077
tmp_passwd="$(mktemp /tmp/.vncpasswd.XXXXXX)"
cleanup_tmp() {
    rm -f "${tmp_passwd:-}"
}
trap cleanup_tmp EXIT

if ! printf '%s\n%s\n' "${interact_pw}" "${viewonly_pw}" | /usr/bin/vncpasswd -f > "${tmp_passwd}"; then
    echo "FATAL: vncpasswd failed to encode VNC passwords." >&2
    exit 1
fi

passwd_bytes="$(wc -c < "${tmp_passwd}")"
passwd_bytes="${passwd_bytes//[[:space:]]/}"
if [ "${passwd_bytes}" -ne 16 ]; then
    echo "FATAL: expected 16-byte encoded VNC password file (interact + view-only), got ${passwd_bytes} bytes." >&2
    exit 1
fi

chmod 0600 "${tmp_passwd}"
mv -f "${tmp_passwd}" "${PASSWD_FILE}"
trap - EXIT
umask "${old_umask}"

unset interact_pw viewonly_pw lines

if ! rm -f "${PASSWD_INIT}" || [ -e "${PASSWD_INIT}" ] || [ -L "${PASSWD_INIT}" ]; then
    rm -f "${PASSWD_FILE}"
    echo "FATAL: failed to unlink ${PASSWD_INIT}; refusing to start." >&2
    exit 1
fi

# Clean stale lock and socket files from prior runs.
rm -f \
    /tmp/.X*-lock \
    /tmp/.X11-unix/X* \
    /run/vnc/vnc.sock \
    /tmp/supervisor.sock \
    /tmp/supervisord.pid \
    /tmp/dbus-session.sock

# Export normalized runtime defaults for pre-start hooks and supervised processes.
export DISPLAY=":1"
export HOME="/home/browser"
export DBUS_SESSION_BUS_ADDRESS="unix:path=/tmp/dbus-session.sock"
export BROWSER_WIDTH="${BROWSER_WIDTH:-1440}"
export BROWSER_HEIGHT="${BROWSER_HEIGHT:-900}"
export BROWSER_START_URL="${BROWSER_START_URL:-about:blank}"
export BROWSER_LOCALE="${BROWSER_LOCALE:-en-US}"
export TZ="${TZ:-UTC}"

if ! [[ "${BROWSER_WIDTH}" =~ ^[0-9]+$ ]] || [ "${BROWSER_WIDTH}" -lt 320 ] || [ "${BROWSER_WIDTH}" -gt 7680 ]; then
    echo "FATAL: invalid BROWSER_WIDTH='${BROWSER_WIDTH}' (expected integer 320..7680)." >&2
    exit 1
fi
if ! [[ "${BROWSER_HEIGHT}" =~ ^[0-9]+$ ]] || [ "${BROWSER_HEIGHT}" -lt 240 ] || [ "${BROWSER_HEIGHT}" -gt 4320 ]; then
    echo "FATAL: invalid BROWSER_HEIGHT='${BROWSER_HEIGHT}' (expected integer 240..4320)." >&2
    exit 1
fi

# Execute sorted pre-start hooks (fail-closed if any hook fails).
if [ -d /etc/browsed/prestart.d ]; then
    while IFS= read -r hook; do
        [ -n "${hook}" ] || continue
        echo "[browsed] executing pre-start hook: ${hook}"
        if [ -x "${hook}" ]; then
            "${hook}"
        else
            bash "${hook}"
        fi
    done < <(LC_ALL=C find /etc/browsed/prestart.d -maxdepth 1 -type f -name '*.sh' | LC_ALL=C sort)
fi

exec /usr/bin/tini -- /usr/bin/supervisord -n -c /etc/supervisor/supervisord.conf
