"""Criterion 1: Zero eth0 listening sockets and zero host ports on console & browser containers."""

from __future__ import annotations

import pytest

from conftest import StackInfo
from helpers.api import ConsoleClient
from helpers.docker_utils import (
    docker_exec,
    docker_inspect,
    filter_app_listeners,
    find_browser_container,
    get_listening_sockets,
    is_non_loopback_address,
)


@pytest.mark.e2e
class TestZeroNetworkExposure:
    def test_console_zero_tcp_udp_listeners_and_zero_ports(
        self, stack: StackInfo
    ) -> None:
        info = docker_inspect(stack.console_container)
        host_cfg = info["HostConfig"]
        net_cfg = info["NetworkSettings"]

        # Zero published host ports on console.
        published = {
            k: v for k, v in (net_cfg.get("Ports") or {}).items() if v
        }
        assert not published, f"console must publish zero host ports, found: {published}"
        assert "ALL" in (host_cfg.get("CapDrop") or []), "console must drop ALL caps"
        assert "no-new-privileges:true" in (host_cfg.get("SecurityOpt") or [])

        # Strictly UDS-only: zero application TCP/UDP listening sockets inside console
        # (excluding Docker's embedded 127.0.0.11 DNS resolver on user-defined bridge).
        listeners = get_listening_sockets(stack.console_container)
        app_tcp = filter_app_listeners(listeners["tcp"])
        app_tcp6 = filter_app_listeners(listeners["tcp6"])
        assert app_tcp == [], f"console has TCP IPv4 listeners: {app_tcp}"
        assert app_tcp6 == [], f"console has TCP IPv6 listeners: {app_tcp6}"
        non_lo_udp = [
            s
            for s in (*listeners["udp"], *listeners["udp6"])
            if is_non_loopback_address(s["ip"])
        ]
        assert non_lo_udp == [], (
            f"console has non-loopback UDP listeners: {non_lo_udp}"
        )

    def test_browser_container_zero_listeners_and_hardened_spec(
        self,
        stack: StackInfo,
        admin_client: ConsoleClient,
        created_browsers: list[str],
    ) -> None:
        browser = admin_client.create_browser(
            name="hardening-net-check",
            description="Criterion 1 network listener verification",
            auto_start=True,
            config={
                "width": 1280,
                "height": 720,
                "start_url": "about:blank",
            },
        )
        created_browsers.append(browser["id"])
        admin_client.wait_browser_running(browser["id"])

        cid = find_browser_container(browser["id"])
        info = docker_inspect(cid)
        labels = info["Config"].get("Labels") or {}
        host_cfg = info["HostConfig"]
        net_cfg = info["NetworkSettings"]

        # Label-scoped Docker management invariants.
        assert labels.get("browsed.managed") == "true"
        assert labels.get("browsed.browser_id") == browser["id"]

        # Hardening invariants: zero host ports, cap_drop ALL, no-new-privileges, non-root.
        published = {
            k: v for k, v in (net_cfg.get("Ports") or {}).items() if v
        }
        assert not published, f"browser container must publish zero host ports: {published}"
        assert "ALL" in (host_cfg.get("CapDrop") or []), "browser must drop ALL caps"
        assert "no-new-privileges:true" in (host_cfg.get("SecurityOpt") or [])

        uid_check = docker_exec(cid, ["id", "-u"], check=True)
        assert uid_check.stdout.strip() != "0", "browser container must not run as root"

        # Bootstrap secret consumed & unlinked, UDS socket present.
        init_check = docker_exec(cid, ["test", "!", "-e", "/run/vnc/.vncpasswd.init"])
        assert init_check.returncode == 0, ".vncpasswd.init must be unlinked after startup"
        sock_check = docker_exec(cid, ["test", "-S", "/run/vnc/vnc.sock"])
        assert sock_check.returncode == 0, "/run/vnc/vnc.sock Unix socket must exist"

        # Zero application TCP listening sockets (Xvnc uses -rfbunixpath -rfbport -1 -nolisten tcp).
        listeners = get_listening_sockets(cid)
        app_tcp = filter_app_listeners(listeners["tcp"])
        app_tcp6 = filter_app_listeners(listeners["tcp6"])
        assert app_tcp == [], f"browser container has TCP IPv4 listeners: {app_tcp}"
        assert app_tcp6 == [], f"browser container has TCP IPv6 listeners: {app_tcp6}"
        # Zero UDP listeners on eth0 / wildcard.
        non_lo_udp = [
            s
            for s in (*listeners["udp"], *listeners["udp6"])
            if is_non_loopback_address(s["ip"])
        ]
        assert non_lo_udp == [], (
            f"browser container has non-loopback UDP listeners: {non_lo_udp}"
        )
