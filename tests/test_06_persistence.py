"""Criterion 6: Chromium profile persistence & stale SingletonLock recovery across restart."""

from __future__ import annotations

import json
import secrets
import time
from pathlib import Path

import pytest
from playwright.sync_api import Browser

from conftest import ADMIN_PASSWORD, ADMIN_USERNAME, StackInfo
from helpers.api import ConsoleClient
from helpers.docker_utils import docker_exec, find_browser_container
from test_03_e2e_ui_and_rfb import _login_ui, _wait_canvas_rendered


@pytest.mark.e2e
def test_profile_persistence_and_clean_recovery_across_restart(
    stack: StackInfo,
    admin_client: ConsoleClient,
    pw_browser: Browser,
    screenshot_dir: Path,
    created_browsers: list[str],
) -> None:
    suffix = secrets.token_hex(3)
    marker = f"browsed-persist-token-{suffix}"

    browser = admin_client.create_browser(
        name=f"persist-{suffix}",
        auto_start=True,
        config={
            "width": 1280,
            "height": 720,
            "start_url": "about:blank",
        },
    )
    bid = browser["id"]
    created_browsers.append(bid)
    admin_client.wait_browser_running(bid)

    cid_before = find_browser_container(bid)

    # Wait briefly for Chromium to initialize its Default profile directory inside /data/profile.
    deadline = time.monotonic() + 25.0
    while time.monotonic() < deadline:
        check = docker_exec(cid_before, ["test", "-d", "/data/profile/Default"])
        if check.returncode == 0:
            break
        time.sleep(0.5)
    assert (
        docker_exec(cid_before, ["test", "-d", "/data/profile/Default"]).returncode == 0
    ), "Chromium did not initialize /data/profile/Default"

    # Persist realistic profile state (Bookmarks JSON + custom cookie/state marker)
    # and plant a simulated stale SingletonLock symlink from a dirty crash.
    bookmarks = {
        "checksum": "",
        "roots": {
            "bookmark_bar": {
                "children": [
                    {
                        "name": f"Persisted-{suffix}",
                        "type": "url",
                        "url": f"https://persisted.example.test/{marker}",
                    }
                ],
                "name": "Bookmarks bar",
                "type": "folder",
            },
            "other": {"children": [], "name": "Other bookmarks", "type": "folder"},
            "synced": {"children": [], "name": "Mobile bookmarks", "type": "folder"},
        },
        "version": 1,
    }
    bookmarks_json = json.dumps(bookmarks)
    docker_exec(
        cid_before,
        [
            "sh",
            "-c",
            (
                f"printf '%s' '{bookmarks_json}' > /data/profile/Default/Bookmarks && "
                f"printf '%s' '{marker}' > /data/profile/Default/.browsed_persist_marker && "
                "ln -sf stale-crashed-host-99999 /data/profile/SingletonLock"
            ),
        ],
        check=True,
    )

    # Restart browser via Console API.
    admin_client.restart_browser(bid)
    admin_client.wait_browser_running(bid)

    cid_after = find_browser_container(bid)

    # 1. Verify persisted profile data survived intact across restart.
    marker_after = docker_exec(
        cid_after, ["cat", "/data/profile/Default/.browsed_persist_marker"], check=True
    )
    assert marker_after.stdout.strip() == marker

    bookmarks_after = docker_exec(
        cid_after, ["cat", "/data/profile/Default/Bookmarks"], check=True
    )
    assert marker in bookmarks_after.stdout

    # 2. Verify Chromium recovered cleanly (not wedged on stale SingletonLock).
    lock_target = docker_exec(
        cid_after,
        ["sh", "-c", "readlink /data/profile/SingletonLock 2>/dev/null || true"],
        check=True,
    )
    assert "stale-crashed-host-99999" not in lock_target.stdout, (
        "Stale SingletonLock was not cleaned on browser restart"
    )

    ps_check = docker_exec(
        cid_after, ["sh", "-c", "ps -ef | grep -i '[c]hromium'"], check=False
    )
    assert ps_check.returncode == 0 and ps_check.stdout.strip(), (
        "Chromium process is not running after restart"
    )

    # 3. Verify live VNC stream renders cleanly in Playwright after restart.
    ctx = pw_browser.new_context(viewport={"width": 1440, "height": 900})
    page = ctx.new_page()
    try:
        _login_ui(page, stack.base_url, ADMIN_USERNAME, ADMIN_PASSWORD)
        page.goto(f"{stack.base_url}/browsers/{bid}", wait_until="networkidle")
        _wait_canvas_rendered(page)
        page.screenshot(path=str(screenshot_dir / "05-after-restart.png"))
    finally:
        ctx.close()
