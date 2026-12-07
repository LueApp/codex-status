"""Desktop client for the installed user's Codex Status service on Linux."""
import http.client
import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import sys
import time

CONFIG = Path.home() / ".config/codex-status/service.env"
# These are the only operations the desktop monitor can perform.
ROUTES = {"/api/usage": "GET", "/api/usage/refresh": "POST", "/api/usage/reset": "POST"}


def local_settings(path=CONFIG):
    # configure-machine.mjs writes single-quoted, one-line env values.
    with open(path, opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW)) as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Codex Status configuration must be private to this user.")
        values = {}
        for line in f:
            key, sep, value = line.strip().partition("=")
            if sep and key in {"PORT", "VIEWER_PASSWORD", "AUTH_MODE", "HOST"}:
                value = value.strip()
                values[key] = value[1:-1] if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'} else value
    port = int(values.get("PORT", 4310))
    if not 1 <= port <= 65535 or values.get("AUTH_MODE", "local") != "local":
        raise ValueError("The widget requires a local Codex Status installation.")
    host = "::1" if values.get("HOST") == "::1" else "127.0.0.1"
    return host, port, values["VIEWER_PASSWORD"]


def proc_address(host, port, family):
    packed = socket.inet_pton(family, host)
    words = (int.from_bytes(packed[i:i + 4], sys.byteorder) for i in range(0, len(packed), 4))
    return "".join(f"{word:08X}" for word in words) + f":{port:04X}"


def verified_peer(sock, pid):
    # Pin this *established connection* to the systemd service before sending
    # credentials. A different process may occupy the loopback port during downtime.
    family = sock.family
    local = proc_address(*sock.getsockname()[:2], family)
    remote = proc_address(*sock.getpeername()[:2], family)
    process = Path("/proc") / str(pid)
    table = process / "net" / ("tcp6" if family == socket.AF_INET6 else "tcp")
    for _ in range(10):
        for line in table.read_text().splitlines()[1:]:
            fields = line.split()
            if fields[1:4] != [remote, local, "01"] or fields[7] != str(os.getuid()):
                continue
            inode = "socket:[" + fields[9] + "]"
            for fd in (process / "fd").iterdir():
                try:
                    if os.readlink(fd) == inode:
                        return True
                except FileNotFoundError:
                    continue
        time.sleep(0.02)
    return False


class StatusClient:
    def __init__(self):
        self.session = ""
        self.base = "http://127.0.0.1:4310"
        self.next_login = 0
        self.pid = 0
        self.connection = None

    def connect(self):
        host, port, password = local_settings()
        self.base = f"http://{'[::1]' if host == '::1' else host}:{port}"
        if self.connection is None or self.connection.sock is None:
            conn = http.client.HTTPConnection(host, port, timeout=5)
            # Require our explicit socket validation on every new connection.
            conn.auto_open = False
            try:
                conn.connect()
                if not self.pid or not verified_peer(conn.sock, self.pid):
                    self.pid = int(subprocess.check_output(
                        ["systemctl", "--user", "show", "codex-status.service", "-p", "MainPID", "--value"],
                        timeout=4, stderr=subprocess.DEVNULL))
                    if self.pid <= 0 or not verified_peer(conn.sock, self.pid):
                        raise ConnectionError("Codex Status is unavailable.")
            except (OSError, ValueError, subprocess.SubprocessError):
                self.pid = 0
                conn.close()
                raise
            self.connection = conn
        return password

    def send(self, method, path, payload=None):
        headers = {"Content-Type": "application/json", "X-Codex-Status": "1", "Origin": self.base}
        if self.session and path != "/api/login":
            headers["Authorization"] = "Bearer " + self.session
        self.connection.request(method, path, None if payload is None else json.dumps(payload), headers)
        response = self.connection.getresponse()
        renewed = response.getheader("X-Codex-Status-Session")
        if renewed and 200 <= response.status < 300:
            self.session = renewed
        data = response.read(2 * 1024 * 1024 + 1)
        if len(data) > 2 * 1024 * 1024:
            raise ValueError("Oversize response")
        return response.status, json.loads(data)

    def request(self, path, body=None):
        try:
            method = ROUTES[path]
            password = self.connect()
            if not self.session:
                if time.monotonic() < self.next_login:
                    return 401, {}
                self.next_login = time.monotonic() + 30
                code, result = self.send("POST", "/api/login", {"password": password})
                if code != 200 or not result.get("session"):
                    return code, {}
                self.session = result["session"]
                self.connect()
            code, result = self.send(method, path, body)
            if code == 401:
                self.session = ""
            if path == "/api/usage" and code == 200:
                # Only the widget fields cross into the graphical process's UI.
                keys = ("serverTime", "accounts", "manualAvailableAt", "paused")
                result = {**{key: result[key] for key in keys},
                          **{key: result["settings"][key] for key in ("lowAllowancePercent", "autoUseResetCredits")}}
            return code, result
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, http.client.HTTPException):
            if self.connection is not None:
                self.connection.close()
            self.connection = None
            return 0, {}
