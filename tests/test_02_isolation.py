"""Criterion 2: Pairwise browser isolation between concurrent browser-a and browser-b."""

from __future__ import annotations

import pytest

from conftest import StackInfo
from helpers.api import ConsoleClient
from helpers.docker_utils import (
    container_ips,
    docker_exec,
    docker_inspect,
    filter_app_listeners,
    find_browser_container,
    get_listening_sockets,
    is_non_loopback_address,
    network_inspect,
)


@pytest.mark.e2e
def test_pairwise_browser_isolation(
    stack: StackInfo,
    admin_client: ConsoleClient,
    created_browsers: list[str],
) -> None:
    browser_a = admin_client.create_browser(
        name="browser-a",
        description="Isolation probe source",
        auto_start=True,
        config={"width": 1280, "height": 720, "start_url": "about:blank"},
    )
    created_browsers.append(browser_a["id"])

    browser_b = admin_client.create_browser(
        name="browser-b",
        description="Isolation probe target",
        auto_start=True,
        config={"width": 1280, "height": 720, "start_url": "about:blank"},
    )
    created_browsers.append(browser_b["id"])

    admin_client.wait_browser_running(browser_a["id"])
    admin_client.wait_browser_running(browser_b["id"])

    cid_a = find_browser_container(browser_a["id"])
    cid_b = find_browser_container(browser_b["id"])

    # 1. Verify browser-egress network enforces enable_icc=false.
    net = network_inspect(stack.browser_network)
    net_opts = net.get("Options") or {}
    assert str(net_opts.get("com.docker.network.bridge.enable_icc")).lower() == "false", (
        f"Browser network {stack.browser_network} must have enable_icc=false, got: {net_opts}"
    )

    # 2. Verify both browsers attach ONLY to browser-egress (never console-egress or ingress-egress).
    ips_a = container_ips(cid_a)
    ips_b = container_ips(cid_b)
    ips_console = container_ips(stack.console_container)
    assert list(ips_a.keys()) == [stack.browser_network], (
        f"browser-a attached to unexpected networks: {ips_a}"
    )
    assert list(ips_b.keys()) == [stack.browser_network], (
        f"browser-b attached to unexpected networks: {ips_b}"
    )
    assert stack.browser_network not in ips_console, (
        f"console must NOT attach to browser network {stack.browser_network}"
    )

    ip_b = ips_b[stack.browser_network]
    ip_console = next(iter(ips_console.values()))

    # 3. Verify zero application TCP/UDP listeners in both browser containers
    # (excluding Docker's embedded 127.0.0.11 loopback DNS resolver).
    for label, cid in (("browser-a", cid_a), ("browser-b", cid_b)):
        listeners = get_listening_sockets(cid)
        app_tcp = filter_app_listeners(listeners["tcp"]) + filter_app_listeners(listeners["tcp6"])
        assert app_tcp == [], f"{label} exposes TCP listeners: {app_tcp}"
        non_lo_udp = [
            s
            for s in (*listeners["udp"], *listeners["udp6"])
            if is_non_loopback_address(s["ip"])
        ]
        assert non_lo_udp == [], f"{label} exposes UDP listeners: {non_lo_udp}"

    # 4. Active network probes from browser-a -> browser-b and browser-a -> console must fail.
    probe_b = docker_exec(
        cid_a,
        ["bash", "-c", f"timeout 2 bash -c 'exec 3<>/dev/tcp/{ip_b}/5901' 2>&1"],
    )
    assert probe_b.returncode != 0, (
        f"browser-a unexpectedly connected to browser-b ({ip_b}): {probe_b.stdout}"
    )
    # With enable_icc=false, bridge drops packets before reaching browser-b (timeout exit 124)
    # rather than fast ECONNREFUSED from peer stack.
    assert "Connection refused" not in (probe_b.stdout + probe_b.stderr), (
        f"browser-a received ECONNREFUSED from browser-b ({ip_b}) — enable_icc may not be active! "
        f"output: {probe_b.stdout} {probe_b.stderr}"
    )

    probe_console = docker_exec(
        cid_a,
        ["bash", "-c", f"timeout 2 bash -c 'exec 3<>/dev/tcp/{ip_console}/80' 2>&1"],
    )
    assert probe_console.returncode != 0, (
        f"browser-a unexpectedly connected to console ({ip_console})"
    )

    # 5. Filesystem, mount & credential isolation.
    admin_client.upload_file(browser_b["id"], "only-in-b.txt", b"secret-for-b-only")
    check_cross_file = docker_exec(
        cid_a, ["test", "!", "-e", "/data/files/uploads/only-in-b.txt"]
    )
    assert check_cross_file.returncode == 0, "browser-a must not see browser-b's files"

    for forbidden_path in (
        "/var/lib/netbird",
        "/var/run/docker.sock",
        "/run/console",
        "/run/browsers",
    ):
        check = docker_exec(cid_a, ["test", "!", "-e", forbidden_path])
        assert check.returncode == 0, (
            f"browser-a must not have access to {forbidden_path}"
        )

    mounts_a = docker_inspect(cid_a).get("Mounts") or []
    mounts_a_str = str(mounts_a)
    assert browser_b["id"] not in mounts_a_str, (
        f"browser-a mounts reference browser-b id: {mounts_a}"
    )
