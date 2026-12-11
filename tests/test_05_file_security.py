"""Criterion 5: Symlink escape, special-file, and path traversal hardening in file transfer API."""

from __future__ import annotations

import secrets

import pytest

from helpers.api import ConsoleClient
from helpers.docker_utils import docker_exec, find_browser_container


@pytest.mark.e2e
def test_symlink_escape_and_file_transfer_hardening(
    admin_client: ConsoleClient,
    created_browsers: list[str],
) -> None:
    suffix = secrets.token_hex(3)
    browser = admin_client.create_browser(
        name=f"file-sec-{suffix}",
        files_enabled=True,
        auto_start=True,
        config={"width": 1024, "height": 768, "start_url": "about:blank"},
    )
    bid = browser["id"]
    created_browsers.append(bid)
    admin_client.wait_browser_running(bid)

    cid = find_browser_container(bid)

    # Plant untrusted browser-side filesystem traps inside /data/files.
    docker_exec(
        cid,
        [
            "sh",
            "-c",
            (
                "ln -sf /etc/passwd /data/files/downloads/evil && "
                "ln -sf /etc/hosts /data/files/uploads/evil_up && "
                "mkfifo /data/files/downloads/evil_fifo && "
                "printf 'legit-content' > /data/files/downloads/legit.txt"
            ),
        ],
        check=True,
    )

    # 1. Symlink download MUST be rejected with 403/404 and never leak /etc/passwd.
    resp_dl_evil = admin_client.download_file_raw(bid, "downloads", "evil")
    assert resp_dl_evil.status_code in (403, 404), (
        f"Symlink download /downloads/evil must be rejected, got {resp_dl_evil.status_code}"
    )
    assert "root:" not in resp_dl_evil.text

    # 2. Symlink in uploads MUST be rejected on GET and PUT (cannot overwrite host/container target).
    resp_get_up = admin_client.download_file_raw(bid, "uploads", "evil_up")
    assert resp_get_up.status_code in (403, 404)
    assert "localhost" not in resp_get_up.text

    resp_put_up = admin_client.upload_file_raw(bid, "evil_up", b"overwrite-attempt")
    assert resp_put_up.status_code in (403, 404), (
        f"PUT onto symlink must be rejected, got {resp_put_up.status_code}"
    )

    # 3. Non-regular file (FIFO) MUST be rejected promptly without blocking or 500.
    resp_fifo = admin_client.download_file_raw(bid, "downloads", "evil_fifo")
    assert resp_fifo.status_code in (403, 404), (
        f"FIFO download must be rejected, got {resp_fifo.status_code}"
    )

    # 4. Path traversal & invalid filenames MUST be rejected by filename validation
    # (percent-encoded slashes, backslashes, NUL bytes, and dot-segments).
    for bad_name in (
        "..%2fetc%2fpasswd",
        "%2e%2e%2fetc%2fpasswd",
        "a%2fb",
        "foo%5cbar",
        "%2e%2e%5cetc%5cpasswd",
        "foo%00bar",
    ):
        resp_trav = admin_client.request(
            "GET", f"/api/browsers/{bid}/files/downloads/{bad_name}"
        )
        assert resp_trav.status_code in (400, 403, 404), (
            f"Traversal filename {bad_name!r} returned unexpected {resp_trav.status_code}"
        )
        assert "root:" not in resp_trav.text

    # Also ensure raw wire-level dot-segment uploads/downloads cannot escape or leak files.
    import http.client
    from urllib.parse import urlparse

    parsed = urlparse(admin_client.base_url)
    for method, raw_path in (
        ("PUT", f"/api/browsers/{bid}/files/uploads/.."),
        ("PUT", f"/api/browsers/{bid}/files/uploads/%2e%2e"),
        ("PUT", f"/api/browsers/{bid}/files/uploads/..%2fescaped.txt"),
        ("GET", f"/api/browsers/{bid}/files/downloads/.."),
        ("GET", f"/api/browsers/{bid}/files/downloads/."),
    ):
        conn = http.client.HTTPConnection(parsed.hostname, parsed.port or 80, timeout=10)
        try:
            body = b"escape" if method == "PUT" else None
            conn.request(
                method,
                raw_path,
                body=body,
                headers={"Cookie": admin_client.cookie_header()},
            )
            raw_resp = conn.getresponse()
            raw_body = raw_resp.read().decode("utf-8", errors="replace")
            assert raw_resp.status in (400, 403, 404, 405), (
                f"Raw {method} {raw_path} returned unexpected HTTP {raw_resp.status}: {raw_body[:200]}"
            )
            assert "root:" not in raw_body
        finally:
            conn.close()

    # 5. Listing files still works cleanly and omits symlinks/FIFOs while serving legit regular files.
    listing = admin_client.list_files(bid)
    listed_names = {f["name"] for f in listing["files"]}
    assert "legit.txt" in listed_names
    assert "evil" not in listed_names
    assert "evil_up" not in listed_names
    assert "evil_fifo" not in listed_names

    legit = admin_client.download_file_raw(bid, "downloads", "legit.txt")
    assert legit.status_code == 200
    assert legit.content == b"legit-content"

    # 6. Disabling files_enabled rejects file endpoints with 403 files_disabled.
    admin_client.patch_browser(bid, files_enabled=False)
    disabled_resp = admin_client.list_files_raw(bid)
    assert disabled_resp.status_code == 403
    assert disabled_resp.json()["error"]["code"] == "files_disabled"
