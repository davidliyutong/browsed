#!/usr/bin/env bash
set -euo pipefail

PROFILE_DIR="/data/profile"

# Clean stale Chromium singleton lock files so persistent profiles recover cleanly across restarts.
rm -f \
    "${PROFILE_DIR}/SingletonLock" \
    "${PROFILE_DIR}/SingletonSocket" \
    "${PROFILE_DIR}/SingletonCookie"

# Ensure expected directories exist if writable.
mkdir -p "${PROFILE_DIR}" /data/files/downloads /data/files/uploads 2>/dev/null || true

# Render Chromium Managed Policy atomically using Python for safe JSON serialization.
python3 - <<'PY'
import json
import os
import tempfile

policy_dir = "/etc/chromium/policies/managed"
policy_path = os.path.join(policy_dir, "browsed.json")
start_url = os.environ.get("BROWSER_START_URL", "about:blank").strip() or "about:blank"

policy = {
    "DownloadDirectory": "/data/files/downloads",
    "PromptForDownload": False,
    "DefaultBrowserSettingEnabled": False,
    "MetricsReportingEnabled": False,
    "BackgroundModeEnabled": False,
    "EnableMediaRouter": False,
    "HomepageLocation": start_url,
    "HomepageIsNewTabPage": False,
    "RestoreOnStartup": 4,
    "RestoreOnStartupURLs": [start_url],
}

fd, tmp_path = tempfile.mkstemp(prefix=".browsed.", suffix=".json", dir=policy_dir)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(policy, f, indent=2)
        f.write("\n")
    os.chmod(tmp_path, 0o644)
    os.replace(tmp_path, policy_path)
except Exception:
    if os.path.exists(tmp_path):
        os.unlink(tmp_path)
    raise
PY
