"""HTTP API client implementing the docs/API.md v1 contract for tests."""

from __future__ import annotations

import time
from typing import Any
from urllib.parse import quote

import requests


class ApiRequestError(RuntimeError):
    """Raised when an expected-successful API call returns a non-2xx response."""

    def __init__(self, method: str, path: str, response: requests.Response) -> None:
        self.method = method
        self.path = path
        self.response = response
        super().__init__(
            f"{method} {path} failed with HTTP {response.status_code}: {response.text[:500]}"
        )


class ConsoleClient:
    """Cookie-authenticated HTTP client for the browsed Console API."""

    def __init__(self, base_url: str, timeout: float = 30.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.session = requests.Session()

    def _url(self, path: str) -> str:
        return f"{self.base_url}{path}"

    def ws_url(self, path: str) -> str:
        if self.base_url.startswith("https://"):
            return "wss://" + self.base_url.removeprefix("https://") + path
        return "ws://" + self.base_url.removeprefix("http://") + path

    def cookie_header(self) -> str:
        return "; ".join(f"{c.name}={c.value}" for c in self.session.cookies)

    def session_token(self) -> str | None:
        return self.session.cookies.get("browsed_session")

    def request(
        self,
        method: str,
        path: str,
        *,
        expected_status: int | tuple[int, ...] | None = None,
        **kwargs: Any,
    ) -> requests.Response:
        kwargs.setdefault("timeout", self.timeout)
        resp = self.session.request(method, self._url(path), **kwargs)
        if expected_status is not None:
            allowed = (
                (expected_status,)
                if isinstance(expected_status, int)
                else expected_status
            )
            if resp.status_code not in allowed:
                raise ApiRequestError(method, path, resp)
        return resp

    # ---- Meta & Bootstrap --------------------------------------------------

    def health(self) -> dict[str, Any]:
        return self.request("GET", "/api/health", expected_status=200).json()

    def info(self) -> dict[str, Any]:
        return self.request("GET", "/api/info", expected_status=200).json()

    def setup(
        self, secret: str, username: str, password: str, email: str
    ) -> dict[str, Any]:
        return self.request(
            "POST",
            "/api/setup",
            json={
                "secret": secret,
                "username": username,
                "password": password,
                "email": email,
            },
            expected_status=201,
        ).json()

    # ---- Auth --------------------------------------------------------------

    def login(self, username: str, password: str) -> dict[str, Any]:
        return self.request(
            "POST",
            "/api/auth/login",
            json={"username": username, "password": password},
            expected_status=200,
        ).json()

    def logout(self) -> None:
        self.request("POST", "/api/auth/logout", expected_status=204)

    def me(self) -> dict[str, Any]:
        return self.request("GET", "/api/auth/me", expected_status=200).json()

    # ---- Admin Users -------------------------------------------------------

    def create_user(
        self,
        username: str,
        password: str,
        *,
        role: str = "user",
        email: str | None = None,
        display_name: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "username": username,
            "password": password,
            "role": role,
        }
        if email is not None:
            payload["email"] = email
        if display_name is not None:
            payload["display_name"] = display_name
        return self.request(
            "POST", "/api/admin/users", json=payload, expected_status=201
        ).json()["user"]

    def list_users(self, q: str = "") -> list[dict[str, Any]]:
        params = {"q": q} if q else None
        return self.request(
            "GET", "/api/admin/users", params=params, expected_status=200
        ).json()["users"]

    def patch_user(self, user_id: str, **fields: Any) -> dict[str, Any]:
        return self.request(
            "PATCH",
            f"/api/admin/users/{quote(user_id, safe='')}",
            json=fields,
            expected_status=200,
        ).json()["user"]

    def delete_user(self, user_id: str) -> None:
        self.request(
            "DELETE",
            f"/api/admin/users/{quote(user_id, safe='')}",
            expected_status=204,
        )

    # ---- Browsers ----------------------------------------------------------

    def create_browser(self, name: str, **kwargs: Any) -> dict[str, Any]:
        payload = {"name": name, **kwargs}
        return self.request(
            "POST", "/api/browsers", json=payload, expected_status=201
        ).json()["browser"]

    def list_browsers(self) -> list[dict[str, Any]]:
        return self.request("GET", "/api/browsers", expected_status=200).json()[
            "browsers"
        ]

    def get_browser(self, browser_id: str) -> dict[str, Any]:
        return self.request(
            "GET",
            f"/api/browsers/{quote(browser_id, safe='')}",
            expected_status=200,
        ).json()

    def get_browser_raw(self, browser_id: str) -> requests.Response:
        return self.request("GET", f"/api/browsers/{quote(browser_id, safe='')}")

    def patch_browser(self, browser_id: str, **fields: Any) -> dict[str, Any]:
        return self.request(
            "PATCH",
            f"/api/browsers/{quote(browser_id, safe='')}",
            json=fields,
            expected_status=200,
        ).json()["browser"]

    def delete_browser(self, browser_id: str, *, delete_data: bool = True) -> None:
        self.request(
            "DELETE",
            f"/api/browsers/{quote(browser_id, safe='')}",
            params={"delete_data": "1" if delete_data else "0"},
            expected_status=204,
        )

    def start_browser(self, browser_id: str) -> dict[str, Any]:
        return self.request(
            "POST",
            f"/api/browsers/{quote(browser_id, safe='')}/start",
            expected_status=200,
        ).json()["browser"]

    def stop_browser(self, browser_id: str) -> dict[str, Any]:
        return self.request(
            "POST",
            f"/api/browsers/{quote(browser_id, safe='')}/stop",
            expected_status=200,
        ).json()["browser"]

    def restart_browser(self, browser_id: str) -> dict[str, Any]:
        return self.request(
            "POST",
            f"/api/browsers/{quote(browser_id, safe='')}/restart",
            expected_status=200,
        ).json()["browser"]

    def wait_browser_running(
        self, browser_id: str, timeout: float = 45.0
    ) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        last_status = None
        last_error = None
        while time.monotonic() < deadline:
            data = self.get_browser(browser_id)
            browser = data["browser"]
            last_status = browser["status"]
            last_error = browser.get("last_error")
            if last_status == "running":
                return browser
            if last_status == "error":
                raise RuntimeError(
                    f"Browser {browser_id} entered error state: {last_error}"
                )
            time.sleep(0.5)
        raise TimeoutError(
            f"Browser {browser_id} did not reach running within {timeout}s "
            f"(last status={last_status}, last_error={last_error})"
        )

    # ---- Members -----------------------------------------------------------

    def list_members(self, browser_id: str) -> list[dict[str, Any]]:
        return self.request(
            "GET",
            f"/api/browsers/{quote(browser_id, safe='')}/members",
            expected_status=200,
        ).json()["members"]

    def set_member(
        self, browser_id: str, user_id: str, role: str
    ) -> dict[str, Any]:
        return self.request(
            "PUT",
            f"/api/browsers/{quote(browser_id, safe='')}/members/{quote(user_id, safe='')}",
            json={"role": role},
            expected_status=200,
        ).json()["member"]

    def remove_member(self, browser_id: str, user_id: str) -> None:
        self.request(
            "DELETE",
            f"/api/browsers/{quote(browser_id, safe='')}/members/{quote(user_id, safe='')}",
            expected_status=204,
        )

    # ---- Files -------------------------------------------------------------

    def list_files(
        self, browser_id: str, area: str | None = None
    ) -> dict[str, Any]:
        params = {"area": area} if area else None
        return self.request(
            "GET",
            f"/api/browsers/{quote(browser_id, safe='')}/files",
            params=params,
            expected_status=200,
        ).json()

    def list_files_raw(
        self, browser_id: str, area: str | None = None
    ) -> requests.Response:
        params = {"area": area} if area else None
        return self.request(
            "GET",
            f"/api/browsers/{quote(browser_id, safe='')}/files",
            params=params,
        )

    def upload_file(
        self, browser_id: str, name: str, data: bytes
    ) -> dict[str, Any]:
        return self.request(
            "PUT",
            f"/api/browsers/{quote(browser_id, safe='')}/files/uploads/{quote(name, safe='')}",
            data=data,
            headers={"Content-Type": "application/octet-stream"},
            expected_status=201,
        ).json()["file"]

    def upload_file_raw(
        self, browser_id: str, name: str, data: bytes
    ) -> requests.Response:
        return self.request(
            "PUT",
            f"/api/browsers/{quote(browser_id, safe='')}/files/uploads/{quote(name, safe='')}",
            data=data,
            headers={"Content-Type": "application/octet-stream"},
        )

    def download_file_raw(
        self, browser_id: str, area: str, name: str
    ) -> requests.Response:
        return self.request(
            "GET",
            f"/api/browsers/{quote(browser_id, safe='')}/files/{quote(area, safe='')}/{quote(name, safe='')}",
        )

    def delete_file_raw(
        self, browser_id: str, area: str, name: str
    ) -> requests.Response:
        return self.request(
            "DELETE",
            f"/api/browsers/{quote(browser_id, safe='')}/files/{quote(area, safe='')}/{quote(name, safe='')}",
        )
