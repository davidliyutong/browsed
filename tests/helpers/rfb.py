"""Async RFB 3.8 binary WebSocket client and Control channel client for tests."""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import struct
import zlib
from dataclasses import dataclass, field
from typing import Any, Coroutine, TypeVar

import websockets
from websockets.exceptions import ConnectionClosed

_T = TypeVar("_T")


def run_async(coro: Coroutine[Any, Any, _T]) -> _T:
    """Run an asyncio coroutine safely even when Playwright's sync API holds a loop on this thread."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()


@dataclass
class RfbInit:
    width: int
    height: int
    bytes_per_pixel: int
    desktop_name: str


@dataclass
class ServerEventSummary:
    framebuffer_updates: int = 0
    desktop_resizes: list[tuple[int, int]] = field(default_factory=list)
    server_cut_texts: list[bytes] = field(default_factory=list)
    close_code: int | None = None


class _ByteStream:
    """Buffered byte reader over a binary WebSocket."""

    def __init__(self, ws: Any) -> None:
        self._ws = ws
        self._buf = bytearray()

    async def read_exact(self, n: int, timeout: float = 10.0) -> bytes:
        deadline = asyncio.get_running_loop().time() + timeout
        while len(self._buf) < n:
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                raise asyncio.TimeoutError(
                    f"Timed out waiting for {n} bytes (have {len(self._buf)})"
                )
            chunk = await asyncio.wait_for(self._ws.recv(), timeout=remaining)
            if isinstance(chunk, str):
                chunk = chunk.encode("latin-1")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out


class RfbWsClient:
    """Minimal RFB 3.8 binary WebSocket client speaking SecurityType=None to console."""

    def __init__(self, url: str, cookie_header: str) -> None:
        self.url = url
        self.cookie_header = cookie_header
        self.ws: Any = None
        self.stream: _ByteStream | None = None
        self.init: RfbInit | None = None

    async def connect(self, timeout: float = 15.0) -> RfbInit:
        self.ws = await websockets.connect(
            self.url,
            additional_headers={"Cookie": self.cookie_header},
            subprotocols=["binary"],
            open_timeout=timeout,
            max_size=32 * 1024 * 1024,
        )
        self.stream = _ByteStream(self.ws)

        # 1. ProtocolVersion handshake
        server_ver = await self.stream.read_exact(12, timeout=timeout)
        if not server_ver.startswith(b"RFB "):
            raise RuntimeError(f"Unexpected RFB server version: {server_ver!r}")
        await self.ws.send(b"RFB 003.008\n")

        # 2. Security types (Console exposes SecurityType=None (1) to browser clients)
        num_types = (await self.stream.read_exact(1, timeout=timeout))[0]
        if num_types == 0:
            reason_len = struct.unpack(
                "!I", await self.stream.read_exact(4, timeout=timeout)
            )[0]
            reason = (await self.stream.read_exact(reason_len, timeout=timeout)).decode(
                "utf-8", errors="replace"
            )
            raise RuntimeError(f"RFB handshake rejected: {reason}")
        sec_types = await self.stream.read_exact(num_types, timeout=timeout)
        if 1 not in sec_types:
            raise RuntimeError(
                f"Expected SecurityType None (1), server offered: {list(sec_types)}"
            )
        await self.ws.send(b"\x01")

        # 3. SecurityResult
        sec_result = struct.unpack(
            "!I", await self.stream.read_exact(4, timeout=timeout)
        )[0]
        if sec_result != 0:
            raise RuntimeError(f"RFB SecurityResult failed: {sec_result}")

        # 4. ClientInit (shared=1)
        await self.ws.send(b"\x01")

        # 5. ServerInit
        header = await self.stream.read_exact(24, timeout=timeout)
        width, height = struct.unpack("!HH", header[0:4])
        bits_per_pixel = header[4]
        name_len = struct.unpack("!I", header[20:24])[0]
        desktop_name = (
            await self.stream.read_exact(name_len, timeout=timeout)
        ).decode("utf-8", errors="replace")

        self.init = RfbInit(
            width=width,
            height=height,
            bytes_per_pixel=max(1, bits_per_pixel // 8),
            desktop_name=desktop_name,
        )
        return self.init

    async def send_set_encodings(self, encodings: list[int]) -> None:
        payload = struct.pack("!BBH", 2, 0, len(encodings)) + b"".join(
            struct.pack("!i", enc) for enc in encodings
        )
        await self.ws.send(payload)

    async def send_fb_update_request(
        self, x: int, y: int, w: int, h: int, *, incremental: bool = False
    ) -> None:
        payload = struct.pack("!BBHHHH", 3, 1 if incremental else 0, x, y, w, h)
        await self.ws.send(payload)

    async def send_key_event(self, keysym: int, *, down: bool) -> None:
        payload = struct.pack("!BBHI", 4, 1 if down else 0, 0, keysym)
        await self.ws.send(payload)

    async def send_pointer_event(
        self, x: int, y: int, *, button_mask: int = 0
    ) -> None:
        payload = struct.pack("!BBHH", 5, button_mask, x, y)
        await self.ws.send(payload)

    async def send_client_cut_text_classic(self, text: str) -> None:
        data = text.encode("latin-1", errors="replace")
        payload = struct.pack("!B3xI", 6, len(data)) + data
        await self.ws.send(payload)

    async def send_client_cut_text_extended(self, text: str) -> None:
        """Craft TigerVNC Extended Clipboard ClientCutText with negative int32 length."""
        utf8_bytes = text.encode("utf-8")
        # Extended Clipboard flags: UTF-8 format (0x01) + Provide action (1 << 26 = 0x04000000)
        flags = 0x04000001
        body = struct.pack("!I", flags) + zlib.compress(
            struct.pack("!I", len(utf8_bytes)) + utf8_bytes
        )
        payload = struct.pack("!B3xi", 6, -len(body)) + body
        await self.ws.send(payload)

    async def send_set_desktop_size(self, width: int, height: int) -> None:
        """Craft RFB SetDesktopSize (message type 251) with one screen."""
        header = struct.pack("!BBHHBB", 251, 0, width, height, 1, 0)
        screen = struct.pack("!IHHHHI", 0, 0, 0, width, height, 0)
        await self.ws.send(header + screen)

    async def send_unknown_opcode(self, opcode: int = 99) -> None:
        await self.ws.send(bytes([opcode, 0, 0, 0]))

    async def pump_server_events(self, duration: float = 1.5) -> ServerEventSummary:
        """Read and decode RFB server->client messages for up to `duration` seconds.

        Assumes the client configured Raw (0) + ExtendedDesktopSize (-308) encodings.
        """
        assert self.stream is not None and self.init is not None
        summary = ServerEventSummary()
        bpp = self.init.bytes_per_pixel
        deadline = asyncio.get_running_loop().time() + duration

        try:
            while True:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    break
                msg_type = (
                    await self.stream.read_exact(1, timeout=remaining)
                )[0]
                if msg_type == 0:  # FramebufferUpdate
                    _pad = await self.stream.read_exact(1, timeout=remaining)
                    num_rects = struct.unpack(
                        "!H", await self.stream.read_exact(2, timeout=remaining)
                    )[0]
                    summary.framebuffer_updates += 1
                    for _ in range(num_rects):
                        rh = await self.stream.read_exact(12, timeout=remaining)
                        _x, _y, rw, rh_px, enc = struct.unpack("!HHHHi", rh)
                        if enc == 0:  # Raw
                            await self.stream.read_exact(
                                rw * rh_px * bpp, timeout=max(remaining, 5.0)
                            )
                        elif enc == -308:  # ExtendedDesktopSize
                            summary.desktop_resizes.append((rw, rh_px))
                            n_screens = (
                                await self.stream.read_exact(1, timeout=remaining)
                            )[0]
                            await self.stream.read_exact(3, timeout=remaining)
                            await self.stream.read_exact(
                                n_screens * 16, timeout=remaining
                            )
                        elif enc == -223:  # DesktopSize
                            summary.desktop_resizes.append((rw, rh_px))
                        elif enc == -239:  # Cursor pseudo-encoding
                            mask_len = ((rw + 7) // 8) * rh_px
                            await self.stream.read_exact(
                                rw * rh_px * bpp + mask_len, timeout=remaining
                            )
                        else:
                            # Unknown encoding payload: drain not possible cleanly, stop reading.
                            return summary
                elif msg_type == 1:  # SetColourMapEntries
                    hdr = await self.stream.read_exact(5, timeout=remaining)
                    n_colors = struct.unpack("!BHH", hdr)[2]
                    await self.stream.read_exact(n_colors * 6, timeout=remaining)
                elif msg_type == 2:  # Bell
                    continue
                elif msg_type == 3:  # ServerCutText (classic or Extended Clipboard)
                    hdr = await self.stream.read_exact(7, timeout=remaining)
                    length = struct.unpack("!3xi", hdr)[0]
                    data = await self.stream.read_exact(abs(length), timeout=remaining)
                    summary.server_cut_texts.append(data)
                elif msg_type == 150:  # EndOfContinuousUpdates
                    continue
                elif msg_type == 248:  # ServerFence
                    hdr = await self.stream.read_exact(8, timeout=remaining)
                    length = hdr[7]
                    await self.stream.read_exact(length, timeout=remaining)
                else:
                    break
        except asyncio.TimeoutError:
            pass
        except ConnectionClosed as exc:
            summary.close_code = exc.rcvd.code if exc.rcvd else None

        return summary

    async def wait_closed(self, timeout: float = 5.0) -> int | None:
        """Wait until the remote peer closes the WebSocket and return the close code."""
        deadline = asyncio.get_running_loop().time() + timeout
        try:
            while True:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    raise asyncio.TimeoutError("WebSocket was not closed before timeout")
                await asyncio.wait_for(self.ws.recv(), timeout=remaining)
        except ConnectionClosed as exc:
            return exc.rcvd.code if exc.rcvd else None

    async def close(self) -> None:
        if self.ws is not None:
            await self.ws.close()


class ControlWsClient:
    """Async JSON WebSocket client for /api/browsers/:id/ws/control."""

    def __init__(self, url: str, cookie_header: str) -> None:
        self.url = url
        self.cookie_header = cookie_header
        self.ws: Any = None

    async def connect(self, timeout: float = 10.0) -> dict[str, Any]:
        self.ws = await websockets.connect(
            self.url,
            additional_headers={"Cookie": self.cookie_header},
            open_timeout=timeout,
        )
        return await self.recv_state(timeout=timeout)

    async def recv_state(self, timeout: float = 5.0) -> dict[str, Any]:
        deadline = asyncio.get_running_loop().time() + timeout
        while True:
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                raise asyncio.TimeoutError("Timed out waiting for control state frame")
            raw = await asyncio.wait_for(self.ws.recv(), timeout=remaining)
            msg = json.loads(raw)
            if msg.get("type") == "state":
                return msg

    async def take_control(self) -> None:
        await self.ws.send(json.dumps({"type": "take_control"}))

    async def release_control(self) -> None:
        await self.ws.send(json.dumps({"type": "release_control"}))

    async def wait_closed(self, timeout: float = 5.0) -> int | None:
        deadline = asyncio.get_running_loop().time() + timeout
        try:
            while True:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    raise asyncio.TimeoutError(
                        "Control WebSocket was not closed before timeout"
                    )
                await asyncio.wait_for(self.ws.recv(), timeout=remaining)
        except ConnectionClosed as exc:
            return exc.rcvd.code if exc.rcvd else None

    async def close(self) -> None:
        if self.ws is not None:
            await self.ws.close()
