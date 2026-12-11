"""Static security checks on deploy/docker-compose.yml & docker-bake.hcl + UI /setup bootstrap."""

from __future__ import annotations

import json
import os
import re
import subprocess
from pathlib import Path

import pytest
import yaml
from playwright.sync_api import Browser, expect

from conftest import (
    ADMIN_EMAIL,
    ADMIN_PASSWORD,
    ADMIN_USERNAME,
    COMPOSE_LOCAL_TEST,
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

    def test_local_test_compose_isolated_from_production(self) -> None:
        # 1. Makefile's up-local-test and down-local-test must explicitly isolate project name
        # and browser network so `make down-local-test` (down -v) can never touch production `deploy`.
        clean_env = {
            k: v
            for k, v in os.environ.items()
            if k
            not in (
                "LOCAL_TEST_PROJECT",
                "LOCAL_TEST_BROWSER_NETWORK",
                "DOCKER_BROWSER_NETWORK",
                "COMPOSE_PROJECT_NAME",
            )
        }
        resolved_projects: dict[str, str] = {}
        resolved_networks: dict[str, str] = {}
        for target in ("up-local-test", "down-local-test"):
            proc = subprocess.run(
                ["make", "-n", target],
                cwd=REPO_ROOT,
                env=clean_env,
                capture_output=True,
                text=True,
                check=True,
                timeout=30,
            )
            cmd = proc.stdout
            assert "--env-file /dev/null" in cmd, (
                f"Makefile target '{target}' must pass --env-file /dev/null to avoid reading deploy/.env"
            )
            proj_match = re.search(r"(?:^|\s)(?:-p|--project-name)\s+([^\s\\]+)", cmd)
            assert proj_match is not None, (
                f"Makefile target '{target}' must explicitly set a Compose project name via -p"
            )
            project = proj_match.group(1)
            assert project != "deploy", (
                f"Makefile target '{target}' must NOT use the production 'deploy' project name"
            )
            resolved_projects[target] = project

            net_match = re.search(r"(?:^|\s)DOCKER_BROWSER_NETWORK=([^\s\\]+)", cmd)
            assert net_match is not None, (
                f"Makefile target '{target}' must explicitly set an isolated DOCKER_BROWSER_NETWORK"
            )
            net_name = net_match.group(1)
            assert net_name != "browsed-browser-egress", (
                f"Makefile target '{target}' must NOT use production network 'browsed-browser-egress'"
            )
            resolved_networks[target] = net_name

        assert resolved_projects["up-local-test"] == resolved_projects["down-local-test"], (
            f"up-local-test and down-local-test must target the same isolated project: {resolved_projects}"
        )
        assert resolved_networks["up-local-test"] == resolved_networks["down-local-test"], (
            f"up-local-test and down-local-test must use the same isolated browser network: {resolved_networks}"
        )

        # 2. deploy/docker-compose.local-test.yml must not default browser-egress to browsed-browser-egress.
        raw_local = yaml.safe_load(COMPOSE_LOCAL_TEST.read_text())
        local_net_name = str(
            ((raw_local.get("networks") or {}).get("browser-egress") or {}).get("name") or ""
        )
        assert local_net_name, (
            "deploy/docker-compose.local-test.yml must override networks.browser-egress.name"
        )
        assert "browsed-browser-egress" not in local_net_name, (
            "deploy/docker-compose.local-test.yml must not default browser-egress to "
            f"browsed-browser-egress (got {local_net_name!r})"
        )
        local_console_net = str(
            ((raw_local.get("services") or {}).get("console") or {})
            .get("environment", {})
            .get("DOCKER_BROWSER_NETWORK")
            or ""
        )
        assert local_console_net, (
            "deploy/docker-compose.local-test.yml must override console.environment.DOCKER_BROWSER_NETWORK"
        )
        assert "browsed-browser-egress" not in local_console_net, (
            "deploy/docker-compose.local-test.yml must not default console DOCKER_BROWSER_NETWORK "
            f"to browsed-browser-egress (got {local_console_net!r})"
        )

        # 3. Rendered local-test compose config uses isolated project/volumes/networks.
        proc = subprocess.run(
            [
                "docker",
                "compose",
                "--env-file",
                "/dev/null",
                "-p",
                resolved_projects["up-local-test"],
                "-f",
                str(COMPOSE_PROD),
                "-f",
                str(COMPOSE_LOCAL_TEST),
                "config",
            ],
            env=clean_env,
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        )
        rendered = yaml.safe_load(proc.stdout)
        assert rendered.get("name") == resolved_projects["up-local-test"]
        assert rendered.get("name") != "deploy"

        rendered_console_net = (
            ((rendered.get("services") or {}).get("console") or {})
            .get("environment", {})
            .get("DOCKER_BROWSER_NETWORK")
        )
        assert rendered_console_net == resolved_networks["up-local-test"], (
            f"Rendered console DOCKER_BROWSER_NETWORK ({rendered_console_net!r}) must match "
            f"Makefile isolated network ({resolved_networks['up-local-test']!r})"
        )
        assert rendered_console_net != "browsed-browser-egress"

        for vol_key, vol_cfg in (rendered.get("volumes") or {}).items():
            vol_name = (vol_cfg or {}).get("name") or ""
            assert vol_name.startswith(f"{resolved_projects['up-local-test']}_"), (
                f"Local-test volume '{vol_key}' must be scoped to isolated project (got {vol_name!r})"
            )
            assert not vol_name.startswith("deploy_")

        for net_key, net_cfg in (rendered.get("networks") or {}).items():
            net_name = (net_cfg or {}).get("name") or ""
            assert net_name != "browsed-browser-egress", (
                f"Local-test network '{net_key}' must never collide with 'browsed-browser-egress'"
            )
            assert not net_name.startswith("deploy_"), (
                f"Local-test network '{net_key}' must never collide with 'deploy_' (got {net_name!r})"
            )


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
