"""Pytest fixtures managing the live browsed Docker Compose test stack and Playwright."""

from __future__ import annotations

import os
import secrets
import socket
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

import pytest
import requests
from playwright.sync_api import Browser, Playwright, sync_playwright

from helpers.api import ConsoleClient
from helpers.docker_utils import docker_cmd, find_compose_container

REPO_ROOT = Path(__file__).resolve().parent.parent
COMPOSE_PROD = REPO_ROOT / "deploy" / "docker-compose.yml"
COMPOSE_LOCAL_TEST = REPO_ROOT / "deploy" / "docker-compose.local-test.yml"
DEFAULT_SCREENSHOT_DIR = REPO_ROOT / ".cache" / "e2e-screenshots"

ADMIN_USERNAME = "admin"
ADMIN_PASSWORD = "AdminPassword!2026"
ADMIN_EMAIL = "admin@browsed.test"


@dataclass
class StackInfo:
    base_url: str
    project_name: str
    browser_network: str
    console_container: str
    proxy_container: str
    bootstrap_secret: str
    console_image: str
    browser_image: str
    managed: bool


def _allocate_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _docker_gid() -> str:
    if "DOCKER_GID" in os.environ and os.environ["DOCKER_GID"].strip():
        return os.environ["DOCKER_GID"].strip()
    try:
        return str(os.stat("/var/run/docker.sock").st_gid)
    except OSError:
        return "999"


def _wait_health(base_url: str, timeout: float = 60.0) -> None:
    deadline = time.monotonic() + timeout
    last_err: str = ""
    while time.monotonic() < deadline:
        try:
            resp = requests.get(f"{base_url}/api/health", timeout=3)
            if resp.status_code == 200 and resp.json().get("ok") is True:
                return
            last_err = f"HTTP {resp.status_code}: {resp.text[:200]}"
        except Exception as exc:
            last_err = str(exc)
        time.sleep(0.5)
    raise TimeoutError(
        f"Console health check at {base_url}/api/health did not succeed within {timeout}s "
        f"(last error: {last_err})"
    )


def _cleanup_managed_browsers_on_network(network_name: str) -> None:
    """Remove any dynamically spawned browsed browser containers and their profile volumes."""
    proc = docker_cmd(
        "ps",
        "-a",
        "-q",
        "--filter",
        "label=browsed.managed=true",
        "--filter",
        f"network={network_name}",
        check=False,
    )
    cids = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    volumes: list[str] = []
    for cid in cids:
        bid_proc = docker_cmd(
            "inspect",
            "--format",
            "{{index .Config.Labels \"browsed.browser_id\"}}",
            cid,
            check=False,
        )
        bid = bid_proc.stdout.strip()
        if bid:
            volumes.append(f"browsed-profile-{bid}")
        docker_cmd("rm", "-f", cid, check=False)
    for vol in volumes:
        docker_cmd("volume", "rm", "-f", vol, check=False)
    docker_cmd("network", "rm", network_name, check=False)


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption(
        "--base-url",
        default=os.environ.get("BROWSED_E2E_BASE_URL", ""),
        help="Use an already-running browsed local-test stack instead of starting compose.",
    )
    parser.addoption(
        "--screenshot-dir",
        default=os.environ.get("BROWSED_SCREENSHOT_DIR", str(DEFAULT_SCREENSHOT_DIR)),
        help="Directory where Playwright UI screenshots are saved.",
    )
    parser.addoption(
        "--keep-stack",
        action="store_true",
        default=os.environ.get("BROWSED_KEEP_STACK", "") not in ("", "0", "false"),
        help="Keep the E2E Docker Compose stack running after pytest exits.",
    )


@pytest.fixture(scope="session")
def screenshot_dir(request: pytest.FixtureRequest) -> Path:
    path = Path(request.config.getoption("--screenshot-dir"))
    path.mkdir(parents=True, exist_ok=True)
    return path


@pytest.fixture(scope="session")
def stack(request: pytest.FixtureRequest) -> Iterator[StackInfo]:
    """Start an isolated local-test browsed Docker Compose stack for the test session."""
    external_url = request.config.getoption("--base-url").strip()
    bootstrap_secret = os.environ.get(
        "BOOTSTRAP_SECRET", "e2e-bootstrap-secret-9876543210"
    )
    console_image = os.environ.get(
        "BROWSED_CONSOLE_IMAGE", "ghcr.io/davidliyutong/browsed-console:latest"
    )
    browser_image = os.environ.get(
        "DEFAULT_BROWSER_IMAGE", "ghcr.io/davidliyutong/browsed-browser-chromium:latest"
    )

    if external_url:
        project_name = os.environ.get("COMPOSE_PROJECT_NAME", "deploy")
        browser_network = os.environ.get(
            "DOCKER_BROWSER_NETWORK", "browsed-browser-egress"
        )
        _wait_health(external_url)
        yield StackInfo(
            base_url=external_url.rstrip("/"),
            project_name=project_name,
            browser_network=browser_network,
            console_container=find_compose_container(project_name, "console"),
            proxy_container=find_compose_container(project_name, "local-test-proxy"),
            bootstrap_secret=bootstrap_secret,
            console_image=console_image,
            browser_image=browser_image,
            managed=False,
        )
        return

    suffix = secrets.token_hex(4)
    project_name = f"browsed-e2e-{suffix}"
    browser_network = f"browsed-e2e-net-{suffix}"
    port = _allocate_loopback_port()
    base_url = f"http://127.0.0.1:{port}"

    env = os.environ.copy()
    env.update(
        {
            "COMPOSE_PROJECT_NAME": project_name,
            "LOCAL_TEST_PORT": str(port),
            "PUBLIC_URL": base_url,
            "DOCKER_GID": _docker_gid(),
            "BOOTSTRAP_SECRET": bootstrap_secret,
            "APP_SECRET": f"e2e-app-secret-{secrets.token_hex(24)}",
            "DOCKER_BROWSER_NETWORK": browser_network,
            "BROWSED_CONSOLE_IMAGE": console_image,
            "DEFAULT_BROWSER_IMAGE": browser_image,
        }
    )

    compose_base = [
        "docker",
        "compose",
        "-p",
        project_name,
        "-f",
        str(COMPOSE_PROD),
        "-f",
        str(COMPOSE_LOCAL_TEST),
    ]

    try:
        subprocess.run(
            [*compose_base, "up", "-d"],
            env=env,
            check=True,
            capture_output=True,
            text=True,
            timeout=120,
        )
        _wait_health(base_url, timeout=60.0)
        console_cid = find_compose_container(project_name, "console")
        proxy_cid = find_compose_container(project_name, "local-test-proxy")
        yield StackInfo(
            base_url=base_url,
            project_name=project_name,
            browser_network=browser_network,
            console_container=console_cid,
            proxy_container=proxy_cid,
            bootstrap_secret=bootstrap_secret,
            console_image=console_image,
            browser_image=browser_image,
            managed=True,
        )
    except Exception:
        logs = subprocess.run(
            [*compose_base, "logs", "--tail", "100"],
            env=env,
            capture_output=True,
            text=True,
        )
        print("=== COMPOSE LOGS ON FAILURE ===\n" + logs.stdout + logs.stderr)
        raise
    finally:
        if not request.config.getoption("--keep-stack"):
            _cleanup_managed_browsers_on_network(browser_network)
            subprocess.run(
                [*compose_base, "down", "-v", "--remove-orphans"],
                env=env,
                capture_output=True,
                text=True,
                timeout=60,
            )
            docker_cmd("network", "rm", browser_network, check=False)


@pytest.fixture(scope="session")
def pw() -> Iterator[Playwright]:
    with sync_playwright() as p:
        yield p


@pytest.fixture(scope="session")
def pw_browser(pw: Playwright) -> Iterator[Browser]:
    browser = pw.chromium.launch(headless=True)
    yield browser
    browser.close()


@pytest.fixture(scope="session")
def admin_client(stack: StackInfo) -> ConsoleClient:
    """Return an authenticated admin ConsoleClient (bootstrapping via API if needed)."""
    client = ConsoleClient(stack.base_url)
    info = client.info()
    if info.get("setup_required"):
        client.setup(
            secret=stack.bootstrap_secret,
            username=ADMIN_USERNAME,
            password=ADMIN_PASSWORD,
            email=ADMIN_EMAIL,
        )
    else:
        client.login(ADMIN_USERNAME, ADMIN_PASSWORD)
    return client


@pytest.fixture
def created_browsers(admin_client: ConsoleClient) -> Iterator[list[str]]:
    """Track browser IDs created inside a test and remove them cleanly afterward."""
    ids: list[str] = []
    yield ids
    for bid in reversed(ids):
        try:
            admin_client.delete_browser(bid, delete_data=True)
        except Exception:
            pass
