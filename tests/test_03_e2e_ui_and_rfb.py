"""Criterion 3: Full Playwright UI + API + live @novnc/novnc E2E & raw RFB viewer boundary."""

from __future__ import annotations

import io
import secrets
import time
from pathlib import Path

import pytest
from PIL import Image
from playwright.sync_api import Browser, Page, expect

from conftest import StackInfo
from helpers.api import ConsoleClient
from helpers.docker_utils import docker_exec, find_browser_container
from helpers.rfb import ControlWsClient, RfbWsClient, run_async

# Short offline green test page that the operator types into Chromium's address bar
# to prove interactive operator input works AND viewer RFB injection cannot mutate it.
GREEN_DATA_URL = "data:text/html,<body style=margin:0;background:lime><h1>E2E</h1></body>"


def _login_ui(page: Page, base_url: str, username: str, password: str) -> None:
    page.goto(f"{base_url}/login", wait_until="networkidle")
    expect(page.locator("form")).to_be_visible(timeout=15_000)
    user_input = page.locator(
        "input[name='username'], input[autocomplete='username'], input[type='text']"
    ).first
    pass_input = page.locator("input[name='password'], input[type='password']").first
    user_input.fill(username)
    pass_input.fill(password)
    page.locator("form button[type='submit']").first.click()
    page.wait_for_url(lambda url: "/login" not in url, timeout=20_000)
    page.wait_for_load_state("networkidle")


def _count_lime_pixels(png_bytes: bytes) -> int:
    img = Image.open(io.BytesIO(png_bytes)).convert("RGB").resize((64, 36))
    raw = img.get_flattened_data() if hasattr(img, "get_flattened_data") else img.getdata()
    return sum(1 for r, g, b in raw if g > 200 and r < 80 and b < 80)


def _wait_canvas_rendered(page: Page, timeout: float = 35.0) -> bytes:
    """Wait until the embedded @novnc/novnc <canvas> renders non-trivial Chromium pixels."""
    canvas = page.locator("canvas").first
    expect(canvas).to_be_visible(timeout=20_000)

    deadline = time.monotonic() + timeout
    last_png = b""
    while time.monotonic() < deadline:
        box = canvas.bounding_box()
        if box and box["width"] >= 200 and box["height"] >= 150:
            last_png = canvas.screenshot()
            img = Image.open(io.BytesIO(last_png)).convert("RGB")
            colors = img.getcolors(maxcolors=4096)
            # Chromium chrome (tab bar, omnibox, page area) produces dozens of colors,
            # unlike an uninitialized black/grey VNC canvas.
            if colors is None or len(colors) >= 12:
                return last_png
        time.sleep(0.5)

    raise AssertionError("noVNC <canvas> remained blank/unrendered before timeout")


@pytest.mark.e2e
def test_full_ui_api_vnc_and_raw_rfb_viewer_enforcement(
    stack: StackInfo,
    admin_client: ConsoleClient,
    pw_browser: Browser,
    screenshot_dir: Path,
    created_browsers: list[str],
) -> None:
    suffix = secrets.token_hex(3)
    op_username = f"op-{suffix}"
    vw_username = f"vw-{suffix}"
    out_username = f"out-{suffix}"
    user_pw = "UserPassword!2026"

    op_user = admin_client.create_user(
        op_username, user_pw, role="user", display_name="Operator Alice"
    )
    vw_user = admin_client.create_user(
        vw_username, user_pw, role="user", display_name="Viewer Bob"
    )
    out_user = admin_client.create_user(
        out_username, user_pw, role="user", display_name="Outsider Carol"
    )

    browser = admin_client.create_browser(
        name=f"e2e-chromium-{suffix}",
        description="Full UI + RFB E2E browser",
        files_enabled=True,
        auto_start=True,
        config={
            "width": 1280,
            "height": 720,
            "allow_dynamic_resize": True,
            "start_url": "about:blank",
        },
    )
    bid = browser["id"]
    created_browsers.append(bid)
    admin_client.wait_browser_running(bid)

    # Grant operator & viewer roles (many-to-many).
    admin_client.set_member(bid, op_user["id"], "operator")
    admin_client.set_member(bid, vw_user["id"], "viewer")

    # Verify non-member receives 404 (never 403) so browser IDs do not leak.
    outsider_client = ConsoleClient(stack.base_url)
    outsider_client.login(out_username, user_pw)
    resp_out = outsider_client.get_browser_raw(bid)
    assert resp_out.status_code == 404
    assert resp_out.json()["error"]["code"] == "not_found"
    assert outsider_client.list_files_raw(bid).status_code == 404

    op_client = ConsoleClient(stack.base_url)
    op_client.login(op_username, user_pw)
    vw_client = ConsoleClient(stack.base_url)
    vw_client.login(vw_username, user_pw)

    # Viewer receives 403 on file transfer endpoints.
    assert vw_client.list_files_raw(bid).status_code == 403
    assert vw_client.upload_file_raw(bid, "nope.txt", b"blocked").status_code == 403

    # ---- Operator Playwright E2E -------------------------------------------
    op_ctx = pw_browser.new_context(viewport={"width": 1440, "height": 900})
    op_page = op_ctx.new_page()
    vw_ctx = pw_browser.new_context(viewport={"width": 1440, "height": 900})
    vw_page = vw_ctx.new_page()

    try:
        _login_ui(op_page, stack.base_url, op_username, user_pw)
        op_page.goto(f"{stack.base_url}/browsers/{bid}", wait_until="networkidle")

        # Direct @novnc/novnc <canvas> integration (NO stock noVNC iframe!).
        assert op_page.locator("iframe").count() == 0, (
            "Workspace must embed @novnc/novnc directly without an <iframe>"
        )
        expect(op_page.get_by_test_id("rfb-stage")).to_be_visible(timeout=20_000)
        _wait_canvas_rendered(op_page)

        # Operator auto-acquires control; verify Release Control -> Take Control handoff in UI.
        release_btn = op_page.get_by_role("button", name="Release Control")
        expect(release_btn).to_be_visible(timeout=15_000)
        op_page.screenshot(path=str(screenshot_dir / "03-operator-workspace.png"))

        release_btn.click()
        take_btn = op_page.get_by_role("button", name="Take Control")
        expect(take_btn).to_be_visible(timeout=10_000)
        take_btn.click()
        expect(op_page.get_by_role("button", name="Release Control")).to_be_visible(
            timeout=10_000
        )

        # Open Clipboard popover and send text to remote browser.
        clip_btn = op_page.get_by_role("button", name="Clipboard")
        if clip_btn.count() > 0:
            clip_btn.first.click()
            clip_area = op_page.locator("textarea").first
            if clip_area.is_visible():
                clip_area.fill("browsed-clipboard-e2e-测试")
                send_btn = op_page.get_by_role("button", name="Send to browser")
                if send_btn.count() > 0:
                    send_btn.first.click()
            op_page.keyboard.press("Escape")

        # Operator clicks into the Chromium canvas, focuses omnibox (Ctrl+L), and navigates
        # to our offline lime-green test page to prove real interactive keyboard control!
        canvas = op_page.locator("canvas").first
        box = canvas.bounding_box()
        assert box is not None
        op_page.mouse.click(box["x"] + box["width"] * 0.5, box["y"] + box["height"] * 0.5)
        time.sleep(0.3)
        op_page.keyboard.press("Control+l")
        time.sleep(0.2)
        op_page.keyboard.type(GREEN_DATA_URL, delay=15)
        op_page.keyboard.press("Enter")

        lime_deadline = time.monotonic() + 15.0
        lime_count = 0
        while time.monotonic() < lime_deadline:
            lime_count = _count_lime_pixels(canvas.screenshot())
            if lime_count >= 100:
                break
            time.sleep(0.4)
        assert lime_count >= 100, (
            f"Operator navigation to lime data: URL did not render on canvas (lime_pixels={lime_count})"
        )
        op_page.screenshot(path=str(screenshot_dir / "03-operator-workspace.png"))

        # Operator file upload & download round-trip (API + container filesystem + headers + UI drawer).
        upload_payload = b"hello from browsed operator e2e\n"
        uploaded = op_client.upload_file(bid, "hello-upload.txt", upload_payload)
        assert uploaded["name"] == "hello-upload.txt"
        assert uploaded["area"] == "uploads"
        assert uploaded["size"] == len(upload_payload)

        cid = find_browser_container(bid)
        cat_upload = docker_exec(
            cid, ["cat", "/data/files/uploads/hello-upload.txt"], check=True
        )
        assert cat_upload.stdout.encode("utf-8") == upload_payload

        # Simulate a browser download in /data/files/downloads and download via Console API.
        download_payload = b"downloaded-from-chromium-container-12345\n"
        docker_exec(
            cid,
            [
                "sh",
                "-c",
                "printf 'downloaded-from-chromium-container-12345\\n' > /data/files/downloads/report.txt",
            ],
            check=True,
        )
        listed = op_client.list_files(bid)
        names = {(f["area"], f["name"]) for f in listed["files"]}
        assert ("uploads", "hello-upload.txt") in names
        assert ("downloads", "report.txt") in names

        # Open Files drawer in UI and verify downloaded file appears.
        files_btn = op_page.get_by_role("button", name="Files")
        expect(files_btn).to_be_visible(timeout=10_000)
        files_btn.click()
        expect(op_page.get_by_text("report.txt")).to_be_visible(timeout=10_000)
        op_page.screenshot(path=str(screenshot_dir / "03b-operator-files-drawer.png"))
        op_page.keyboard.press("Escape")

        dl = op_client.download_file_raw(bid, "downloads", "report.txt")
        assert dl.status_code == 200
        assert dl.content == download_payload
        assert "attachment" in dl.headers.get("Content-Disposition", "").lower()
        assert dl.headers.get("X-Content-Type-Options", "").lower() == "nosniff"
        assert "default-src 'none'" in dl.headers.get("Content-Security-Policy", "").lower()

        # Verify operator Delete file works.
        assert op_client.delete_file_raw(bid, "uploads", "hello-upload.txt").status_code == 204

        # ---- Viewer Playwright E2E -----------------------------------------
        _login_ui(vw_page, stack.base_url, vw_username, user_pw)
        vw_page.goto(f"{stack.base_url}/browsers/{bid}", wait_until="networkidle")
        assert vw_page.locator("iframe").count() == 0
        _wait_canvas_rendered(vw_page)
        expect(vw_page.get_by_text("View-Only")).to_be_visible(timeout=15_000)
        vw_page.screenshot(path=str(screenshot_dir / "04-viewer-readonly.png"))

        # Viewer UI must NOT offer Take Control or Files button to a viewer.
        body_text = vw_page.locator("body").inner_text()
        assert "Take Control" not in body_text and "接管控制" not in body_text, (
            f"Viewer workspace must not show Take Control button; body had: {body_text[:400]}"
        )
        assert vw_page.get_by_role("button", name="Files").count() == 0

        # ---- Raw WebSocket RFB Security Test as Viewer ---------------------
        async def _verify_viewer_rfb_enforcement() -> None:
            ctrl_vw = ControlWsClient(
                vw_client.ws_url(f"/api/browsers/{bid}/ws/control"),
                vw_client.cookie_header(),
            )
            rfb_vw = RfbWsClient(
                vw_client.ws_url(f"/api/browsers/{bid}/ws/rfb"),
                vw_client.cookie_header(),
            )
            try:
                state = await ctrl_vw.connect()
                assert state["role"] == "viewer"
                assert state["controller_session_id"] != state["self_session_id"]

                # Viewer attempting take_control over control channel must not gain control.
                await ctrl_vw.take_control()

                init = await rfb_vw.connect()
                assert init.width >= 640 and init.height >= 480
                orig_w, orig_h = init.width, init.height

                # Request Raw + ExtendedDesktopSize encodings so we can decode cleanly.
                await rfb_vw.send_set_encodings([0, -308])

                # Craft forbidden client->server RFB frames as viewer:
                # 1. KeyEvent (Ctrl+L -> navigate to about:blank, plus plain keys)
                await rfb_vw.send_key_event(0xFFE3, down=True)  # Control_L
                await rfb_vw.send_key_event(ord("l"), down=True)
                await rfb_vw.send_key_event(ord("l"), down=False)
                await rfb_vw.send_key_event(0xFFE3, down=False)
                for ch in "about:blank":
                    await rfb_vw.send_key_event(ord(ch), down=True)
                    await rfb_vw.send_key_event(ord(ch), down=False)
                await rfb_vw.send_key_event(0xFF0D, down=True)  # Return
                await rfb_vw.send_key_event(0xFF0D, down=False)

                # 2. PointerEvent clicks
                await rfb_vw.send_pointer_event(200, 200, button_mask=1)
                await rfb_vw.send_pointer_event(200, 200, button_mask=0)

                # 3. ClientCutText classic & Extended Clipboard (negative int32 length)
                await rfb_vw.send_client_cut_text_classic("viewer-classic-attack")
                await rfb_vw.send_client_cut_text_extended("viewer-extended-攻击")

                # 4. SetDesktopSize attempting to resize to 800x600
                target_w, target_h = (800, 600) if (orig_w, orig_h) != (800, 600) else (1024, 768)
                await rfb_vw.send_set_desktop_size(target_w, target_h)

                # Request a small incremental update and pump responses.
                await rfb_vw.send_fb_update_request(0, 0, 64, 64, incremental=True)
                events = await rfb_vw.pump_server_events(duration=1.5)
                assert events.close_code is None, (
                    f"Viewer RFB closed unexpectedly on gated frames: {events.close_code}"
                )
                assert (target_w, target_h) not in events.desktop_resizes, (
                    f"Viewer SetDesktopSize mutated remote desktop! resizes={events.desktop_resizes}"
                )
                assert events.server_cut_texts == [], (
                    f"Viewer received ServerCutText clipboard leak: {events.server_cut_texts}"
                )

                # Re-verify ServerInit dimensions on a second probe connection.
                rfb_probe = RfbWsClient(
                    vw_client.ws_url(f"/api/browsers/{bid}/ws/rfb"),
                    vw_client.cookie_header(),
                )
                try:
                    probe_init = await rfb_probe.connect()
                    assert (probe_init.width, probe_init.height) == (orig_w, orig_h), (
                        f"Desktop size mutated from {(orig_w, orig_h)} to "
                        f"{(probe_init.width, probe_init.height)}"
                    )
                finally:
                    await rfb_probe.close()

                # 5. Unknown client RFB opcode from non-controlling viewer MUST close with 4008.
                await rfb_vw.send_unknown_opcode(99)
                close_code = await rfb_vw.wait_closed(timeout=5.0)
                assert close_code == 4008, (
                    f"Expected close code 4008 for unknown RFB opcode, got {close_code}"
                )
            finally:
                await rfb_vw.close()
                await ctrl_vw.close()

        run_async(_verify_viewer_rfb_enforcement())

        # Confirm Chromium still displays our vivid lime E2E page (viewer's Ctrl+L / about:blank failed).
        after_png = _wait_canvas_rendered(vw_page)
        lime_after = _count_lime_pixels(after_png)
        assert lime_after >= 100, (
            f"Chromium page appears mutated after viewer RFB injection (lime_pixels={lime_after})"
        )
    finally:
        vw_ctx.close()
        op_ctx.close()
        admin_client.delete_user(op_user["id"])
        admin_client.delete_user(vw_user["id"])
        admin_client.delete_user(out_user["id"])
