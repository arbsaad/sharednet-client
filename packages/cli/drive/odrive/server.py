"""Open Drive server: per-path heads under one drive-wide sequence.

Every write is a row (seq, path, blob hash). There is no tree object and no
single head to race for: a write to a path only has to agree with that
path's own head. The drive-wide seq gives every reader a consistent
snapshot ("the drive as of seq N") for free.

The commit lock covers only: check heads, insert rows, move heads.
Merges for paths whose head moved run outside the lock, then the heads
are checked again.
"""
from __future__ import annotations

import base64
import bisect
import hashlib
import json
import os
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from .merge import Conflict, kind_of, merge

SCHEMA = """
CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS rows(
  seq INTEGER PRIMARY KEY, path TEXT NOT NULL, hash TEXT, op TEXT NOT NULL,
  author TEXT, base INTEGER, merged INTEGER NOT NULL DEFAULT 0, ts REAL NOT NULL,
  txn INTEGER NOT NULL, opid TEXT, note TEXT, x INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS claims(prefix TEXT PRIMARY KEY, owner TEXT NOT NULL, until REAL NOT NULL);
"""


def blob_hash(data: bytes) -> str:
    return hashlib.blake2b(data, digest_size=20).hexdigest()


class Refused(Exception):
    def __init__(self, status: int, body: dict):
        super().__init__(body.get("error", "refused"))
        self.status = status
        self.body = body


class Store:
    def __init__(self, path: str, sync: str = "NORMAL"):
        self.path = path
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute(f"PRAGMA synchronous={sync}")
        self.db.executescript(SCHEMA)
        self.lock = threading.RLock()
        self.cache: dict[str, bytes] = {}  # head content of append-only paths
        self.cond = threading.Condition(threading.Lock())
        self.local = threading.local()
        # In memory: the row log, each path's versions, heads, recent op ids.
        self.log: list[tuple] = []  # index seq-1 -> (seq, path, hash, op, author, base, merged, ts, txn, x)
        self.versions: dict[str, list[int]] = {}
        self.heads: dict[str, tuple[int, str | None]] = {}
        self.opids: dict[str, dict] = {}
        self.txn = 0
        self.notes: dict[int, str] = {}  # txn -> note given at commit
        for r in self.db.execute("SELECT seq,path,hash,op,author,base,merged,ts,txn,opid,note,x FROM rows ORDER BY seq"):
            self._remember(r[:9] + (r[11],))
            if r[10]:
                self.notes[r[8]] = r[10]
            self.txn = max(self.txn, r[8])
            if r[9]:
                self.opids[r[9]] = {"seq": r[0], "txn": r[8], "replayed": True}

    # ------------------------------------------------------------ reads

    def _reader(self) -> sqlite3.Connection:
        c = getattr(self.local, "db", None)
        if c is None:
            c = sqlite3.connect(self.path, check_same_thread=False)
            self.local.db = c
        return c

    def seq(self) -> int:
        return len(self.log)

    def blob(self, h: str | None) -> bytes | None:
        if h is None:
            return None
        row = self._reader().execute("SELECT data FROM blobs WHERE hash=?", (h,)).fetchone()
        if row is None:  # written by the writer connection but not yet visible to this one
            with self.lock:
                row = self.db.execute("SELECT data FROM blobs WHERE hash=?", (h,)).fetchone()
        return bytes(row[0]) if row else None

    def version_at(self, path: str, at: int | None) -> tuple[int, str | None, bool] | None:
        vs = self.versions.get(path)
        if not vs:
            return None
        if at is None:
            s = vs[-1]
        else:
            i = bisect.bisect_right(vs, at)
            if i == 0:
                return None
            s = vs[i - 1]
        return s, self.log[s - 1][2], bool(self.log[s - 1][9])

    def snapshot(self, at: int | None) -> dict:
        at = self.seq() if at is None else min(at, self.seq())
        files = []
        for path, vs in list(self.versions.items()):
            v = self.version_at(path, at)
            if v and v[1] is not None:
                files.append([path, v[0], v[1], v[2]])
        files.sort()
        return {"seq": at, "files": files}

    def changes(self, since: int, wait: float, limit: int = 20000) -> dict:
        if self.seq() <= since and wait > 0:
            deadline = time.monotonic() + wait
            with self.cond:
                while self.seq() <= since:
                    left = deadline - time.monotonic()
                    if left <= 0:
                        break
                    self.cond.wait(left)
        rows = self.log[since:since + limit]
        return {"seq": self.seq(), "rows": [self._row_json(r) for r in rows]}

    def _row_json(self, r) -> dict:
        out = {"seq": r[0], "path": r[1], "hash": r[2], "op": r[3], "author": r[4],
               "base": r[5], "merged": bool(r[6]), "ts": r[7], "txn": r[8], "x": bool(r[9])}
        if r[8] in self.notes:
            out["note"] = self.notes[r[8]]
        return out

    # ------------------------------------------------------------ verified pointer

    def verified(self) -> int:
        row = self._reader().execute("SELECT value FROM meta WHERE key='verified'").fetchone()
        return int(row[0]) if row else 0

    def set_verified(self, seq: int) -> dict:
        with self.lock:
            cur = self.verified()
            if seq > self.seq():
                raise Refused(400, {"error": f"seq {seq} is past the head {self.seq()}"})
            if seq > cur:
                self.db.execute("INSERT OR REPLACE INTO meta VALUES('verified', ?)", (str(seq),))
                cur = seq
        return {"verified": cur}

    def history(self, path: str) -> list[dict]:
        return [self._row_json(self.log[s - 1]) for s in self.versions.get(path, [])]

    # ------------------------------------------------------------ claims

    def claim(self, prefix: str, owner: str, ttl: float) -> dict:
        now = time.time()
        with self.lock:
            for p, (o, until) in self._claims(now).items():
                if o != owner and (p.startswith(prefix) or prefix.startswith(p)):
                    raise Refused(409, {"error": "claimed", "prefix": p, "owner": o, "until": until})
            self.db.execute("INSERT OR REPLACE INTO claims VALUES(?,?,?)", (prefix, owner, now + ttl))
        return {"prefix": prefix, "owner": owner, "until": now + ttl}

    def release(self, prefix: str, owner: str) -> dict:
        with self.lock:
            self.db.execute("DELETE FROM claims WHERE prefix=? AND owner=?", (prefix, owner))
        return {"released": prefix}

    def _claims(self, now: float) -> dict:
        return {p: (o, u) for p, o, u in self.db.execute("SELECT prefix, owner, until FROM claims") if u > now}

    # ------------------------------------------------------------ writes

    def commit(self, author: str, changes: list[dict], atomic: bool = True, opid: str | None = None,
               note: str | None = None) -> dict:
        """changes: [{path, op: put|del|append, base: seq|0|None, data: bytes}]

        base 0 = "I expect the path absent"; base None = blind write (last writer wins).
        Returns {seq, txn, results:[{path, seq, hash, merged}]}; raises Refused(409) on conflict.
        """
        if opid and opid in self.opids:
            return dict(self.opids[opid], replayed=True)
        blobs = {}
        for ch in changes:
            if ch.get("data") is not None:
                blobs[blob_hash(ch["data"])] = ch["data"]
        merged: dict[int, tuple[int, bytes | None]] = {}  # change index -> (head seq it was merged on, result)
        for attempt in range(4):
            with self.lock:
                plan, pending = self._plan(author, changes, merged, blobs)
                if pending and attempt == 3:
                    # Still racing after three optimistic tries: merge under the lock so this commit lands now.
                    self._merge(changes, pending, merged, blobs)
                    plan, pending = self._plan(author, changes, merged, blobs)
                if not pending:
                    return self._write(author, changes, plan, blobs, opid, note)
            # Outside the lock: merge each moved path against the head we saw, then check again.
            self._merge(changes, pending, merged, blobs)
        raise AssertionError("unreachable")

    def _plan(self, author, changes, merged, blobs):
        """Under self.lock. Which changes can land as they are, and which need a merge first."""
        claims = self._claims(time.time()) if self._has_claims() else {}
        plan, pending = [], []
        for i, ch in enumerate(changes):
            path, op = ch["path"], ch.get("op", "put")
            for p, (o, _u) in claims.items():
                if path.startswith(p) and o != author:
                    raise Refused(409, {"error": "claimed", "path": path, "prefix": p, "owner": o})
            head = self.heads.get(path)
            head_seq = head[0] if head else 0
            if op == "append":
                # Appends never conflict: the tail goes after whatever the head is, decided right here.
                cur = self.cache[path] if path in self.cache else (self.blob(head[1]) if head and head[1] else b"")
                tail = ch["data"]
                if cur and tail and not cur.endswith(b"\n"):
                    cur += b"\n"
                out = cur + tail
                blobs.setdefault(blob_hash(out), out)
                plan.append((i, out, False, self._x(head)))
            elif i in merged and merged[i][0] == head_seq:
                plan.append((i, merged[i][1], True, merged[i][2]))
            elif ch.get("base") is None or ch.get("base") == head_seq:
                plan.append((i, None if op == "del" else ch["data"], False, bool(ch["x"]) if "x" in ch else self._x(head)))
            else:
                pending.append((i, head))
        return plan, pending

    def _x(self, head) -> bool:
        """Is the head version executable."""
        return bool(self.log[head[0] - 1][9]) if head else False

    def _merge(self, changes, pending, merged, blobs):
        conflicts = []
        for i, head in pending:
            ch = changes[i]
            head_seq, head_hash = head if head else (0, None)
            head_bytes = self.blob(head_hash)
            try:
                base_bytes = self._content_at(ch["path"], ch.get("base"))
                mine = None if ch.get("op") == "del" else ch["data"]
                out = merge(ch["path"], base_bytes, head_bytes, mine)
                if out is not None:
                    blobs.setdefault(blob_hash(out), out)
                base = ch.get("base")
                base_x = bool(self.log[base - 1][9]) if base else False
                mine_x = bool(ch["x"]) if "x" in ch else base_x
                merged[i] = (head_seq, out, mine_x if mine_x != base_x else self._x(head))
            except Conflict as c:
                conflicts.append({"path": ch["path"], "base": ch.get("base"), "head": head_seq,
                                  "head_hash": head_hash, "head_x": self._x(head), "detail": c.detail, "kind": kind_of(ch["path"], head_bytes),
                                  "marked": c.marked.decode("utf-8", "replace") if c.marked else None})
        if conflicts:
            raise Refused(409, {"error": "conflict", "conflicts": conflicts})

    def _has_claims(self) -> bool:
        return self.db.execute("SELECT 1 FROM claims LIMIT 1").fetchone() is not None

    def _content_at(self, path: str, base: int | None) -> bytes | None:
        if not base:
            return None
        if base > self.seq() or self.log[base - 1][1] != path:
            raise Conflict(path, f"base {base} is not a version of this path")
        return self.blob(self.log[base - 1][2])

    def _write(self, author, changes, plan, blobs, opid, note=None) -> dict:
        """Under self.lock. One SQLite transaction; heads move after it commits."""
        self.txn += 1
        txn = self.txn
        now = time.time()
        seq = self.seq()
        rows = []
        for n, (i, data, was_merged, x) in enumerate(plan):
            ch = changes[i]
            seq += 1
            h = blob_hash(data) if data is not None else None
            op = "del" if data is None else ("append" if ch.get("op") == "append" else "put")
            rows.append((seq, ch["path"], h, op, author, ch.get("base"), int(was_merged), now, txn,
                         opid if n == 0 else None, note if n == 0 else None, int(bool(x) and data is not None)))
        used = {r[2] for r in rows if r[2]}
        db = self.db
        db.execute("BEGIN")
        try:
            db.executemany("INSERT OR IGNORE INTO blobs VALUES(?,?)", [(h, blobs[h]) for h in used])
            db.executemany("INSERT INTO rows VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", rows)
            db.execute("COMMIT")
        except BaseException:
            db.execute("ROLLBACK")
            self.txn -= 1
            raise
        if note:
            self.notes[txn] = note
        for (i, data, _m, _x), r in zip(plan, rows):
            self._remember(r[:9] + (r[11],))
            if data is None:
                self.cache.pop(r[1], None)
            elif r[3] == "append" or kind_of(r[1]) == "append":
                self.cache[r[1]] = data
        result = {"seq": seq, "txn": txn,
                  "results": [{"path": r[1], "seq": r[0], "hash": r[2], "merged": bool(r[6]), "x": bool(r[11])} for r in rows]}
        if opid:
            self.opids[opid] = result
        with self.cond:
            self.cond.notify_all()
        return result

    def _remember(self, r):
        self.log.append(r)
        assert len(self.log) == r[0], "row log out of order"
        self.versions.setdefault(r[1], []).append(r[0])
        self.heads[r[1]] = (r[0], r[2])


# ---------------------------------------------------------------- HTTP

def _decode(ch: dict) -> dict:
    out = {"path": ch["path"].lstrip("/"), "op": ch.get("op", "put"), "base": ch.get("base")}
    if "x" in ch:
        out["x"] = bool(ch["x"])
    if "text" in ch:
        out["data"] = ch["text"].encode("utf-8")
    elif "b64" in ch:
        out["data"] = base64.b64decode(ch["b64"])
    elif out["op"] != "del":
        raise Refused(400, {"error": f"no content for {out['path']}"})
    return out


def make_handler(store: Store):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        disable_nagle_algorithm = True  # else headers and body as two writes wait ~40 ms on delayed ACK

        def log_message(self, *a):
            pass

        def _send(self, status: int, body, ctype="application/json", headers=None):
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            for k, v in (headers or {}).items():
                self.send_header(k, str(v))
            self._headers_buffer.append(b"\r\n")
            self._headers_buffer.append(data)  # headers and body in one write
            self.flush_headers()

        def _json(self) -> dict:
            n = int(self.headers.get("Content-Length") or 0)
            return json.loads(self.rfile.read(n) or b"{}")

        def do_GET(self):
            u = urlparse(self.path)
            q = {k: v[-1] for k, v in parse_qs(u.query).items()}
            try:
                if u.path == "/changes":
                    return self._send(200, store.changes(int(q.get("since", 0)), float(q.get("wait", 0)),
                                                         int(q.get("limit", 20000))))
                if u.path.startswith("/blob/"):
                    b = store.blob(u.path[6:])
                    return self._send(200, b, "application/octet-stream") if b is not None else self._send(404, {"error": "no blob"})
                if u.path == "/file":
                    v = store.version_at(q["path"].lstrip("/"), int(q["at"]) if "at" in q else None)
                    if not v or v[1] is None:
                        return self._send(404, {"error": "no file"}, headers={"X-Seq": v[0] if v else 0})
                    return self._send(200, store.blob(v[1]), "application/octet-stream",
                                      {"X-Seq": v[0], "X-Hash": v[1], "X-Exec": int(v[2])})
                if u.path == "/snapshot":
                    return self._send(200, store.snapshot(int(q["at"]) if "at" in q else None))
                if u.path == "/log":
                    return self._send(200, {"rows": store.history(q["path"].lstrip("/"))})
                if u.path == "/stat":
                    return self._send(200, {"seq": store.seq(), "paths": len(store.heads), "txn": store.txn,
                                            "verified": store.verified()})
                if u.path == "/verified":
                    return self._send(200, {"verified": store.verified()})
                self._send(404, {"error": "no such endpoint"})
            except Refused as r:
                self._send(r.status, r.body)

        def do_POST(self):
            u = urlparse(self.path)
            try:
                body = self._json()
                if u.path == "/commit":
                    changes = [_decode(c) for c in body["changes"]]
                    return self._send(200, store.commit(body.get("author", "?"), changes,
                                                        body.get("atomic", True), body.get("opid"), body.get("note")))
                if u.path == "/verified":
                    return self._send(200, store.set_verified(int(body["seq"])))
                if u.path == "/claim":
                    return self._send(200, store.claim(body["prefix"].lstrip("/"), body["owner"], float(body.get("ttl", 600))))
                if u.path == "/release":
                    return self._send(200, store.release(body["prefix"].lstrip("/"), body["owner"]))
                self._send(404, {"error": "no such endpoint"})
            except Refused as r:
                self._send(r.status, r.body)
            except (KeyError, ValueError) as e:
                self._send(400, {"error": f"bad request: {e}"})

    return H


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 1024


def serve(db: str, host: str = "127.0.0.1", port: int = 7700, sync: str = "NORMAL", ready=None):
    store = Store(db, sync)
    httpd = Server((host, port), make_handler(store))
    if ready:
        ready(httpd)
    try:
        httpd.serve_forever(poll_interval=0.2)
    finally:
        httpd.server_close()


if __name__ == "__main__":
    import argparse

    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=os.environ.get("ODRIVE_DB", "drive.db"))
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=7700)
    ap.add_argument("--sync", default="NORMAL", choices=["OFF", "NORMAL", "FULL"])
    a = ap.parse_args()
    serve(a.db, a.host, a.port, a.sync)
