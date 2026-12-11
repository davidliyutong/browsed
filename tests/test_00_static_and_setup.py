"""Static security checks on deploy/docker-compose.yml & docker-bake.hcl + UI /setup bootstrap."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest
import yaml
from playwright.sync_api import Browser, expect

from conftest import (
    ADMIN_EMAIL,
    ADMIN_PASSWORD,
    ADMIN_USERNAME,
    COMPOSE_PROD,
    REPO_ROOT,
    StackInfo,
)
from helpers.api import ConsoleClient


@pytest.mark.static
class TestStaticManifestHardening:
    def test_production_compose_has_zero_ports(self) -> None:
        raw = yaml.safe_load(COMPOSE_PROD.read_text())
        for svc_name, svc in raw.get("services", {}).items():
            assert "ports" not in svc, (
                f"Production compose service '{svc_name}' must NOT declare 'ports:'"
            )

        # Also validate rendered config via `docker compose config`.
        proc = subprocess.run(
            ["docker", "compose", "-f", str(COMPOSE_PROD), "config"],
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        )
        rendered = yaml.safe_load(proc.stdout)
        for svc_name, svc in rendered.get("services", {}).items():
            assert not svc.get("ports"), (
                f"Rendered production compose service '{svc_name}' exposes ports: {svc.get('ports')}"
            )

    def test_production_compose_capabilities_and_networks(self) -> None:
        raw = yaml.safe_load(COMPOSE_PROD.read_text())
        services = raw["services"]
        networks = raw["networks"]

        for svc_name in ("nb-ingress", "console"):
            svc = services[svc_name]
            assert "ALL" in (svc.get("cap_drop") or []), (
                f"{svc_name} must set cap_drop: [ALL]"
            )
            assert "no-new-privileges:true" in (svc.get("security_opt") or []), (
                f"{svc_name} must set security_opt: [no-new-privileges:true]"
            )

        # Credential isolation: console must never mount NetBird state or receive NB_SETUP_KEY.
        console_env = services["console"].get("environment") or {}
        console_vols = " ".join(str(v) for v in (services["console"].get("volumes") or []))
        assert "NB_SETUP_KEY" not in console_env
        assert "browsed-netbird" not in console_vols
        assert "/var/lib/netbird" not in console_vols

        # Network ICC isolation on console-egress and browser-egress.
        for net_name in ("console-egress", "browser-egress"):
            opts = (networks.get(net_name) or {}).get("driver_opts") or {}
            assert str(opts.get("com.docker.network.bridge.enable_icc")).lower() == "false", (
                f"Network '{net_name}' must disable inter-container communication (enable_icc=false)"
            )

    def test_docker_bake_hcl_validates(self) -> None:
        proc = subprocess.run(
            ["docker", "buildx", "bake", "--print", "-f", str(REPO_ROOT / "docker-bake.hcl")],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        )
        plan = json.loads(proc.stdout)
        targets = plan.get("target", {})
        for expected in ("ingress", "console", "browser-base", "browser-chromium"):
            assert expected in targets, f"Missing bake target '{expected}'"
            platforms = targets[expected].get("platforms", [])
            assert "linux/amd64" in platforms and "linux/arm64" in platforms

        chromium_contexts = targets["browser-chromium"].get("contexts", {})
        assert chromium_contexts.get("base-image") == "target:browser-base"


@pytest.mark.e2e
def test_setup_bootstrap_via_playwright_ui(
    stack: StackInfo,
    pw_browser: Browser,
    screenshot_dir: Path,
) -> None:
    """Criterion 3a: Bootstrap the initial admin via the real /setup web UI."""
    anon = ConsoleClient(stack.base_url)
    info = anon.info()
    if not info.get("setup_required"):
        pytest.skip("Stack is already bootstrapped")

    context = pw_browser.new_context(viewport={"width": 1440, "height": 900})
    page = context.new_page()
    try:
        page.goto(f"{stack.base_url}/setup", wait_until="networkidle")
        expect(page.locator("form")).to_be_visible(timeout=15_000)
        page.screenshot(path=str(screenshot_dir / "01-setup.png"))

        # Fill setup form fields resiliently by name/autocomplete/order.
        inputs = page.locator("form input:not([type='hidden'])")
        count = inputs.count()
        assert count >= 3, f"Expected at least 3 setup inputs, found {count}"

        def _fill_matching(selectors: list[str], fallback_idx: int, value: str) -> None:
            for sel in selectors:
                loc = page.locator(sel)
                if loc.count() > 0:
                    loc.first.fill(value)
                    return
            if fallback_idx < count:
                inputs.nth(fallback_idx).fill(value)

        _fill_matching(
            ["input[name='secret']", "input[id*='secret' i]", "input[placeholder*='secret' i]"],
            0,
            stack.bootstrap_secret,
        )
        _fill_matching(
            ["input[name='username']", "input[id*='username' i]", "input[autocomplete='username']"],
            1,
            ADMIN_USERNAME,
        )
        _fill_matching(
            [
                "input[name='password']",
                "input[id*='password' i]",
                "input[type='password']:not([name='secret'])",
            ],
            2,
            ADMIN_PASSWORD,
        )
        _fill_matching(
            ["input[name='email']", "input[type='email']", "input[id*='email' i]"],
            3,
            ADMIN_EMAIL,
        )

        page.locator("form button[type='submit']").first.click()
        page.wait_for_url(lambda url: "/setup" not in url, timeout=20_000)
        page.wait_for_load_state("networkidle")
        expect(page.get_by_text("No browsers available")).to_be_visible(timeout=15_000)
        page.screenshot(path=str(screenshot_dir / "02-post-setup-console.png"))

        # Confirm setup is now permanently closed.
        info_after = anon.info()
        assert info_after["setup_required"] is False
        again = anon.request(
            "POST",
            "/api/setup",
            json={
                "secret": stack.bootstrap_secret,
                "username": "secondadmin",
                "password": "AnotherPassword!2026",
                "email": "second@browsed.test",
            },
        )
        assert again.status_code == 409
        assert again.json()["error"]["code"] == "setup_done"
    finally:
        context.close()
