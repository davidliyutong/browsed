"""Criterion 4: Immediate WebSocket revocation (4003 on downgrade/removal, 4004 on stop)."""

from __future__ import annotations

import asyncio
import secrets

import pytest

from conftest import StackInfo
from helpers.api import ConsoleClient
from helpers.rfb import ControlWsClient, RfbWsClient, run_async


@pytest.mark.e2e
def test_immediate_revocation_and_stop_close_codes(
    stack: StackInfo,
    admin_client: ConsoleClient,
    created_browsers: list[str],
) -> None:
    suffix = secrets.token_hex(3)
    username = f"revoke-{suffix}"
    password = "UserPassword!2026"
    user = admin_client.create_user(username, password, role="user")

    browser = admin_client.create_browser(
        name=f"revoke-browser-{suffix}",
        auto_start=True,
        config={"width": 1024, "height": 768, "start_url": "about:blank"},
    )
    bid = browser["id"]
    created_browsers.append(bid)
    admin_client.wait_browser_running(bid)

    admin_client.set_member(bid, user["id"], "operator")

    user_client = ConsoleClient(stack.base_url)
    user_client.login(username, password)

    async def _run_revocation_checks() -> None:
        # ---- Part A: Downgrade operator -> viewer closes live RFB with 4003 ----
        ctrl = ControlWsClient(
            user_client.ws_url(f"/api/browsers/{bid}/ws/control"),
            user_client.cookie_header(),
        )
        rfb = RfbWsClient(
            user_client.ws_url(f"/api/browsers/{bid}/ws/rfb"),
            user_client.cookie_header(),
        )
        try:
            state = await ctrl.connect()
            assert state["role"] == "operator"
            assert state["controller_session_id"] == state["self_session_id"]
            await rfb.connect()

            # Admin downgrades active operator -> viewer.
            admin_client.set_member(bid, user["id"], "viewer")

            rfb_code = await rfb.wait_closed(timeout=5.0)
            assert rfb_code == 4003, (
                f"Expected RFB close code 4003 on role downgrade, got {rfb_code}"
            )
        finally:
            await rfb.close()
            await ctrl.close()

        # ---- Part B: Removing member closes BOTH control and RFB with 4003 ----
        admin_client.set_member(bid, user["id"], "operator")
        ctrl2 = ControlWsClient(
            user_client.ws_url(f"/api/browsers/{bid}/ws/control"),
            user_client.cookie_header(),
        )
        rfb2 = RfbWsClient(
            user_client.ws_url(f"/api/browsers/{bid}/ws/rfb"),
            user_client.cookie_header(),
        )
        try:
            await ctrl2.connect()
            await rfb2.connect()

            admin_client.remove_member(bid, user["id"])

            ctrl_code, rfb_code = await asyncio.gather(
                ctrl2.wait_closed(timeout=5.0),
                rfb2.wait_closed(timeout=5.0),
            )
            assert ctrl_code == 4003, (
                f"Expected control close code 4003 on member removal, got {ctrl_code}"
            )
            assert rfb_code == 4003, (
                f"Expected RFB close code 4003 on member removal, got {rfb_code}"
            )
            assert user_client.get_browser_raw(bid).status_code == 404
        finally:
            await rfb2.close()
            await ctrl2.close()

        # ---- Part C: Stopping browser closes active WS with 4004 ----
        admin_client.set_member(bid, user["id"], "viewer")
        ctrl3 = ControlWsClient(
            user_client.ws_url(f"/api/browsers/{bid}/ws/control"),
            user_client.cookie_header(),
        )
        rfb3 = RfbWsClient(
            user_client.ws_url(f"/api/browsers/{bid}/ws/rfb"),
            user_client.cookie_header(),
        )
        try:
            await ctrl3.connect()
            await rfb3.connect()

            admin_client.stop_browser(bid)

            ctrl_code, rfb_code = await asyncio.gather(
                ctrl3.wait_closed(timeout=10.0),
                rfb3.wait_closed(timeout=10.0),
            )
            assert ctrl_code == 4004, (
                f"Expected control close code 4004 on browser stop, got {ctrl_code}"
            )
            assert rfb_code == 4004, (
                f"Expected RFB close code 4004 on browser stop, got {rfb_code}"
            )
        finally:
            await rfb3.close()
            await ctrl3.close()

    try:
        run_async(_run_revocation_checks())
    finally:
        admin_client.delete_user(user["id"])
