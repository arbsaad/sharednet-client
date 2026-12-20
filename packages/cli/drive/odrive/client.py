"""Client for an Open Drive server: one keep-alive connection, bases tracked per path."""
from __future__ import annotations

import base64
import http.client
import json
import socket
import uuid
from urllib.parse import quote, urlparse


class DriveError(Exception):
    def __init__(self, status: int, body: dict):
        super().__init__(f"{status}: {body.get('error')}")
        self.status = status
        self.body = body


class Drive:
    def __init__(self, url: str = "http://127.0.0.1:7700", author: str = "anon", timeout: float = 120):
        u = urlparse(url)
        self.host, self.port = u.hostname, u.port or 80
        self.author = author
        self.timeout = timeout
        self.bases: dict[str, int] = {}  # path -> the version this client last read or wrote
        self._c = None

    # ------------------------------------------------------------ transport

    def _conn(self):
        if self._c is None:
            self._c = http.client.HTTPConnection(self.host, self.port, timeout=self.timeout)
            self._c.connect()
            self._c.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        return self._c

    def _req(self, method: str, path: str, body: dict | None = None, raw: bool = False):
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        for attempt in (0, 1):
            try:
                c = self._conn()
                c.request(method, path, body=data, headers=headers)
                r = c.getresponse()
                payload = r.read()
                break
            except (http.client.HTTPException, ConnectionError, OSError):
                self.close()
                if attempt:
                    raise
        if r.status >= 400:
            raise DriveError(r.status, json.loads(payload or b"{}"))
        if raw:
            return payload, dict(r.getheaders())
        return json.loads(payload)

    def close(self):
        if self._c is not None:
            self._c.close()
            self._c = None

    # ------------------------------------------------------------ reads

    def get(self, path: str, at: int | None = None) -> bytes | None:
        q = f"/file?path={quote(path)}" + (f"&at={at}" if at is not None else "")
        try:
            data, h = self._req("GET", q, raw=True)
        except DriveError as e:
            if e.status == 404:
                self.bases[path] = 0
                return None
            raise
        if at is None:
            self.bases[path] = int(h.get("X-Seq") or h.get("x-seq"))
        return data

    def blob(self, h: str) -> bytes:
        return self._req("GET", f"/blob/{h}", raw=True)[0]

    def snapshot(self, at: int | None = None) -> dict:
        return self._req("GET", "/snapshot" + (f"?at={at}" if at is not None else ""))

    def changes(self, since: int, wait: float = 0, limit: int = 20000) -> dict:
        return self._req("GET", f"/changes?since={since}&wait={wait}&limit={limit}")

    def history(self, path: str) -> list:
        return self._req("GET", f"/log?path={quote(path)}")["rows"]

    def stat(self) -> dict:
        return self._req("GET", "/stat")

    # ------------------------------------------------------------ writes

    def commit(self, changes: list[dict], atomic: bool = True, opid: str | None = None, note: str | None = None) -> dict:
        """changes: [{path, op, base, data(bytes)}]. Bases default to what this client last saw."""
        wire = []
        for ch in changes:
            w = {"path": ch["path"], "op": ch.get("op", "put")}
            if "x" in ch:
                w["x"] = bool(ch["x"])
            if w["op"] != "append":
                w["base"] = ch["base"] if "base" in ch else self.bases.get(ch["path"], 0)  # unknown = expect absent
            d = ch.get("data")
            if d is not None:
                try:
                    w["text"] = d.decode("utf-8")
                except UnicodeDecodeError:
                    w["b64"] = base64.b64encode(d).decode()
            wire.append(w)
        res = self._req("POST", "/commit", {"author": self.author, "changes": wire, "atomic": atomic,
                                            "opid": opid or uuid.uuid4().hex, "note": note})
        for r in res["results"]:
            self.bases[r["path"]] = r["seq"]
        return res

    def put(self, path: str, data: bytes | str, base: int | None | str = "auto") -> dict:
        if isinstance(data, str):
            data = data.encode()
        ch = {"path": path, "data": data}
        if base != "auto":
            ch["base"] = base
        return self.commit([ch])

    def append(self, path: str, data: bytes | str) -> dict:
        if isinstance(data, str):
            data = data.encode()
        return self.commit([{"path": path, "op": "append", "data": data}])

    def delete(self, path: str) -> dict:
        return self.commit([{"path": path, "op": "del"}])

    def verified(self) -> int:
        return self._req("GET", "/verified")["verified"]

    def set_verified(self, seq: int) -> int:
        return self._req("POST", "/verified", {"seq": seq})["verified"]

    def claim(self, prefix: str, ttl: float = 600) -> dict:
        return self._req("POST", "/claim", {"prefix": prefix, "owner": self.author, "ttl": ttl})

    def release(self, prefix: str) -> dict:
        return self._req("POST", "/release", {"prefix": prefix, "owner": self.author})
