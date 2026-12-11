"""Docker inspection, exec, and /proc/net listener utilities for hardening tests."""

from __future__ import annotations

import ipaddress
import json
import subprocess
from typing import Any


def docker_cmd(
    *args: str, check: bool = True, timeout: float = 30.0
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["docker", *args],
        capture_output=True,
        text=True,
        check=check,
        timeout=timeout,
    )


def docker_inspect(ref: str) -> dict[str, Any]:
    proc = docker_cmd("inspect", ref)
    items = json.loads(proc.stdout)
    if not items:
        raise RuntimeError(f"docker inspect returned empty result for {ref}")
    return items[0]


def network_inspect(name: str) -> dict[str, Any]:
    proc = docker_cmd("network", "inspect", name)
    items = json.loads(proc.stdout)
    if not items:
        raise RuntimeError(f"docker network inspect returned empty result for {name}")
    return items[0]


def docker_exec(
    container: str,
    cmd: list[str],
    *,
    user: str | None = None,
    check: bool = False,
    timeout: float = 20.0,
) -> subprocess.CompletedProcess[str]:
    args = ["exec"]
    if user is not None:
        args.extend(["-u", user])
    args.append(container)
    args.extend(cmd)
    return docker_cmd(*args, check=check, timeout=timeout)


def find_compose_container(project_name: str, service: str) -> str:
    proc = docker_cmd(
        "ps",
        "-q",
        "--filter",
        f"label=com.docker.compose.project={project_name}",
        "--filter",
        f"label=com.docker.compose.service={service}",
    )
    ids = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    if not ids:
        raise RuntimeError(
            f"No running container found for compose project={project_name} service={service}"
        )
    return ids[0]


def find_browser_container(browser_id: str) -> str:
    proc = docker_cmd(
        "ps",
        "-a",
        "-q",
        "--filter",
        "label=browsed.managed=true",
        "--filter",
        f"label=browsed.browser_id={browser_id}",
    )
    ids = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    if not ids:
        raise RuntimeError(
            f"No Docker container found with browsed.managed=true and browsed.browser_id={browser_id}"
        )
    return ids[0]


def container_ips(container: str) -> dict[str, str]:
    info = docker_inspect(container)
    nets = info.get("NetworkSettings", {}).get("Networks", {})
    return {
        name: net.get("IPAddress", "")
        for name, net in nets.items()
        if net.get("IPAddress")
    }


def _decode_proc_ipv4(hex_ip: str) -> str:
    raw = bytes.fromhex(hex_ip)
    # /proc/net/tcp stores IPv4 in little-endian host byte order on x86_64/arm64 Linux.
    return str(ipaddress.IPv4Address(raw[::-1]))


def _decode_proc_ipv6(hex_ip: str) -> str:
    # /proc/net/tcp6 stores four 32-bit words in host little-endian byte order.
    raw = bytes.fromhex(hex_ip)
    be = b"".join(raw[i : i + 4][::-1] for i in range(0, 16, 4))
    return str(ipaddress.IPv6Address(be))


def _parse_proc_table(text: str, *, ipv6: bool, target_states: set[str]) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    lines = text.splitlines()
    for line in lines[1:]:
        parts = line.split()
        if len(parts) < 4:
            continue
        local_addr, _, state = parts[1], parts[2], parts[3].upper()
        if state not in target_states:
            continue
        hex_ip, hex_port = local_addr.split(":")
        ip = _decode_proc_ipv6(hex_ip) if ipv6 else _decode_proc_ipv4(hex_ip)
        port = int(hex_port, 16)
        entries.append({"ip": ip, "port": port, "state": state})
    return entries


def get_listening_sockets(container: str) -> dict[str, list[dict[str, Any]]]:
    """Read /proc/net/{tcp,tcp6,udp,udp6} inside a container and list listening/bound sockets."""
    script = (
        "for f in /proc/net/tcp /proc/net/tcp6 /proc/net/udp /proc/net/udp6; do "
        "echo \"=== $f ===\"; cat \"$f\" 2>/dev/null || true; done"
    )
    proc = docker_exec(container, ["sh", "-c", script], check=True)
    sections: dict[str, list[str]] = {}
    current: str | None = None
    for line in proc.stdout.splitlines():
        if line.startswith("=== ") and line.endswith(" ==="):
            current = line[4:-4]
            sections[current] = []
        elif current is not None:
            sections[current].append(line)

    return {
        "tcp": _parse_proc_table(
            "\n".join(sections.get("/proc/net/tcp", [])),
            ipv6=False,
            target_states={"0A"},  # TCP_LISTEN
        ),
        "tcp6": _parse_proc_table(
            "\n".join(sections.get("/proc/net/tcp6", [])),
            ipv6=True,
            target_states={"0A"},  # TCP_LISTEN
        ),
        "udp": _parse_proc_table(
            "\n".join(sections.get("/proc/net/udp", [])),
            ipv6=False,
            target_states={"07"},  # UDP bound / listening
        ),
        "udp6": _parse_proc_table(
            "\n".join(sections.get("/proc/net/udp6", [])),
            ipv6=True,
            target_states={"07"},  # UDP bound / listening
        ),
    }


def is_non_loopback_address(ip_str: str) -> bool:
    """Return True if an IP binds eth0 or all interfaces (0.0.0.0 / ::)."""
    addr = ipaddress.ip_address(ip_str)
    return not addr.is_loopback


def filter_app_listeners(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Filter out Docker's own embedded user-defined bridge DNS resolver (127.0.0.11).

    Keeps all other loopback (127.0.0.1, ::1), wildcard (0.0.0.0, ::), and eth0 sockets
    so any application-bound TCP/UDP listener is strictly caught.
    """
    return [e for e in entries if e["ip"] != "127.0.0.11"]
