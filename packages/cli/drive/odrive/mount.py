"""Mount a drive as an ordinary folder, for agents that only use a shell.

Two modes.

live (default): inotify sees a file closed after writing (or renamed in, or
deleted) and commits it at once, with the version this folder last had as its
base. If the path moved meanwhile, the server merges; the merged file is
written back here. For shared state: notes, boards, results.

lane: saves stay here until land(). For code. land() looks at every file
(git's list of tracked and not-ignored files when the folder is a git
repository, else a walk), compares each with the version it last had from
the drive, and sends every changed one as one changeset: all land or none do.

Both: drive -> local is a long poll on /changes; a file this folder has not
changed since its last sync is replaced at once (temp file + rename), so
files you are not working on are never behind. A file with local edits is
left alone; it is merged when it is sent. A real conflict leaves conflict
markers in your copy (never in the drive), or the drive's version beside it
(<path>.theirs); your base moves to the drive's head, so the next save or
land goes through. The executable bit travels with the file. .git, .odrive
and files .gitignore ignores never travel.
"""
from __future__ import annotations

import ctypes
import hashlib
import json
import os
import stat as st_
import struct
import subprocess
import threading
import time

from .client import Drive, DriveError

IN_MODIFY, IN_CLOSE_WRITE, IN_MOVED_FROM, IN_MOVED_TO = 0x2, 0x8, 0x40, 0x80
IN_CREATE, IN_DELETE, IN_DELETE_SELF, IN_ISDIR, IN_Q_OVERFLOW = 0x100, 0x200, 0x400, 0x40000000, 0x4000
MASK = IN_CLOSE_WRITE | IN_MOVED_FROM | IN_MOVED_TO | IN_CREATE | IN_DELETE
TMP = ".odrive-tmp"
SKIP_DIRS = {".git", ".odrive"}


def h(data: bytes | None) -> str | None:
    return None if data is None else hashlib.blake2b(data, digest_size=20).hexdigest()


def sig(hash_: str | None, x: bool) -> str | None:
    """A file as the sync compares it: content and the executable bit."""
    return None if hash_ is None else hash_ + ("+x" if x else "")


def ignored(rel: str) -> bool:
    parts = rel.split("/")
    name = parts[-1]
    return (any(p in SKIP_DIRS for p in parts) or name.endswith(TMP) or name.endswith(".theirs")
            or name.endswith(".swp") or name.endswith("~") or name.startswith(".#"))


def _git(root: str, *args: str, input_: bytes | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-c", "safe.directory=*", "-c", "core.quotepath=off", "-C", root, *args],
                          input=input_, capture_output=True)


def is_repo(root: str) -> bool:
    return os.path.isdir(os.path.join(root, ".git"))


def list_files(root: str) -> list[str]:
    """The folder's files that may travel: git's tracked and untracked-not-ignored ones, or every file."""
    if is_repo(root):
        r = _git(root, "ls-files", "-co", "--exclude-standard", "-z")
        if r.returncode == 0:
            return sorted({p for p in r.stdout.decode("utf-8", "surrogateescape").split("\0") if p and not ignored(p)})
    out = []
    for dirpath, dirnames, files in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for f in files:
            rel = os.path.relpath(os.path.join(dirpath, f), root)
            if not ignored(rel):
                out.append(rel)
    return sorted(out)


def git_ignored(root: str, rels: list[str]) -> set[str]:
    if not rels or not is_repo(root):
        return set()
    r = _git(root, "check-ignore", "--stdin", "-z", input_="\0".join(rels).encode() + b"\0")
    return {p for p in r.stdout.decode("utf-8", "surrogateescape").split("\0") if p}


class Inotify:
    def __init__(self):
        self.libc = ctypes.CDLL("libc.so.6", use_errno=True)
        self.fd = self.libc.inotify_init1(os.O_CLOEXEC)
        if self.fd < 0:
            raise OSError(ctypes.get_errno(), "inotify_init1")
        self.wds: dict[int, str] = {}

    def watch(self, path: str):
        wd = self.libc.inotify_add_watch(self.fd, path.encode(), MASK)
        if wd >= 0:
            self.wds[wd] = path

    def read(self):
        buf = os.read(self.fd, 1 << 16)
        i = 0
        while i < len(buf):
            wd, mask, _cookie, n = struct.unpack_from("iIII", buf, i)
            name = buf[i + 16:i + 16 + n].rstrip(b"\0").decode("utf-8", "surrogateescape")
            i += 16 + n
            yield self.wds.get(wd), mask, name


class Mount:
    def __init__(self, url: str, root: str, author: str, log=print, lane: bool = False):
        self.root = os.path.abspath(root)
        self.lane = lane
        self.d = Drive(url, author)
        self.feed = Drive(url, author)
        self.author = author
        self.index: dict[str, tuple[int, str | None]] = {}  # rel path -> (seq, sig) this folder last had from the drive
        self.stats: dict[str, tuple[int, int, int]] = {}  # rel path -> (mtime_ns, size, mode) when it matched the index
        self.held: dict[str, str] = {}  # rel path -> sig of the conflict-marked file we wrote
        self.lock = threading.RLock()
        self.seq = 0
        self.log = log
        self.stop = threading.Event()
        self.events = os.path.join(self.root, ".odrive", "events.ndjson")
        self.dirty: set[str] = set()  # live mode, between an event and its push

    # ------------------------------------------------------------ files

    def _abs(self, rel: str) -> str:
        return os.path.join(self.root, rel)

    def _stat(self, rel: str):
        try:
            s = os.lstat(self._abs(rel))
        except (FileNotFoundError, NotADirectoryError):
            return None
        return s if st_.S_ISREG(s.st_mode) else None

    def _read(self, rel: str) -> bytes | None:
        try:
            with open(self._abs(rel), "rb") as f:
                return f.read()
        except (FileNotFoundError, IsADirectoryError, NotADirectoryError):
            return None

    def _local(self, rel: str) -> tuple[bytes | None, str | None]:
        s = self._stat(rel)
        if s is None:
            return None, None
        data = self._read(rel)
        return data, sig(h(data), bool(s.st_mode & 0o100))

    def _local_sig(self, rel: str) -> str | None:
        """Cheap when the file's stat is what it was when it last matched the index."""
        s = self._stat(rel)
        if s is None:
            return None
        cur = self.index.get(rel)
        if cur and self.stats.get(rel) == (s.st_mtime_ns, s.st_size, s.st_mode):
            return cur[1]
        return self._local(rel)[1]

    def _synced(self, rel: str, seq: int, sg: str | None):
        self.index[rel] = (seq, sg)
        s = self._stat(rel)
        if s is not None:
            self.stats[rel] = (s.st_mtime_ns, s.st_size, s.st_mode)
        else:
            self.stats.pop(rel, None)

    def _write(self, rel: str, data: bytes | None, x: bool = False):
        p = self._abs(rel)
        if data is None:
            try:
                os.unlink(p)
            except FileNotFoundError:
                pass
            return
        os.makedirs(os.path.dirname(p), exist_ok=True)
        tmp = p + TMP
        with open(tmp, "wb") as f:
            f.write(data)
        os.chmod(tmp, 0o755 if x else 0o644)
        os.replace(tmp, p)

    def _note(self, **kw):
        kw["t"] = time.time()
        try:
            with open(self.events, "a") as f:
                f.write(json.dumps(kw) + "\n")
        except OSError:  # the folder is gone (a stopped run, a test's teardown)
            pass

    # ------------------------------------------------------------ start

    def start(self):
        os.makedirs(os.path.join(self.root, ".odrive"), exist_ok=True)
        snap = self.d.snapshot()
        for path, seq, hh, x in snap["files"]:
            if ignored(path):
                continue
            want = sig(hh, x)
            if self._local(path)[1] != want:
                self._write(path, self.d.blob(hh), x)
            self._synced(path, seq, want)
        self.seq = snap["seq"]
        threading.Thread(target=self._pull_loop, daemon=True).start()
        if not self.lane:
            self.ino = Inotify()
            for dirpath, dirnames, _ in os.walk(self.root):
                dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
                self.ino.watch(dirpath)
            for rel in self.changed():  # files here that the drive does not hold yet
                self.push(rel)
            threading.Thread(target=self._push_loop, daemon=True).start()
        threading.Thread(target=self._control_loop, daemon=True).start()
        self.log(f"mounted at {self.root} ({'lane' if self.lane else 'live'}): {len(self.index)} files, seq {self.seq}")

    # ------------------------------------------------------------ what changed here

    def changed(self) -> list[str]:
        """Every file whose content or executable bit differs from what this folder last had from the drive."""
        with self.lock:
            cands = set(list_files(self.root)) | {r for r, v in self.index.items() if v[1] is not None} | set(self.held)
            out = []
            for rel in sorted(cands):
                if ignored(rel):
                    continue
                cur = self.index.get(rel)
                if self._local_sig(rel) != (cur[1] if cur else None):
                    out.append(rel)
            return out

    # ------------------------------------------------------------ drive -> local

    def _pull_loop(self):
        while not self.stop.is_set():
            try:
                ch = self.feed.changes(self.seq, wait=25)
            except Exception as e:  # server restart, network
                self.log(f"feed: {e}")
                time.sleep(0.5)
                continue
            for row in ch["rows"]:
                self.apply(row)
            self.seq = max(self.seq, ch["rows"][-1]["seq"] if ch["rows"] else self.seq)

    def apply(self, row: dict):
        rel = row["path"]
        if ignored(rel):
            return
        with self.lock:
            if rel in self.held:
                return  # the agent is resolving a conflict here
            cur = self.index.get(rel)
            if cur and cur[0] >= row["seq"]:
                return  # our own write, or already newer
            want = sig(row["hash"], row.get("x", False))
            local = self._local_sig(rel)
            clean = (cur is None and local is None) or (cur is not None and local == cur[1])
            if local == want:
                self._synced(rel, row["seq"], want)
            elif clean:
                self._write(rel, self.d.blob(row["hash"]) if row["hash"] else None, row.get("x", False))
                self._synced(rel, row["seq"], want)
            # else: local edits pending; they are merged on this head when they are sent.

    # ------------------------------------------------------------ local -> drive (live)

    def _push_loop(self):
        pending: set[str] = set()
        while not self.stop.is_set():
            for d, mask, name in self.ino.read():
                if mask & IN_Q_OVERFLOW or d is None:
                    continue
                p = os.path.join(d, name)
                rel = os.path.relpath(p, self.root)
                if mask & IN_ISDIR:
                    if mask & (IN_CREATE | IN_MOVED_TO) and not ignored(rel):
                        self.ino.watch(p)
                        for dp, dn, fs in os.walk(p):
                            dn[:] = [x for x in dn if x not in SKIP_DIRS]
                            for sub in dn:
                                self.ino.watch(os.path.join(dp, sub))
                            pending.update(os.path.relpath(os.path.join(dp, f), self.root) for f in fs)
                    continue
                if not ignored(rel) and mask & (IN_CLOSE_WRITE | IN_MOVED_TO | IN_DELETE | IN_MOVED_FROM):
                    pending.add(rel)
            time.sleep(0.005)  # gather a burst (an editor's save is several events) before sending
            skip = git_ignored(self.root, [r for r in pending if r not in self.index])
            for rel in sorted(pending - skip):
                self.push(rel)
            pending.clear()

    def push(self, rel: str):
        with self.lock:
            data, sg = self._local(rel)
            if rel in self.held and self.held[rel] == sg:
                return  # the conflict-marked file itself, not yet resolved
            cur = self.index.get(rel)
            if (cur[1] if cur else None) == sg:
                return  # nothing new (often the echo of our own write)
            ch = {"path": rel, "op": "del" if data is None else "put", "base": cur[0] if cur else 0, "data": data,
                  "x": bool(sg and sg.endswith("+x"))}
            try:
                res = self.d.commit([ch])
            except DriveError as e:
                if e.status != 409:
                    self.log(f"push {rel}: {e}")
                    return
                self._conflicted(e.body)
                return
            self.held.pop(rel, None)
            r = res["results"][0]
            self._took(rel, ch, r)
            self._note(op="push", path=rel, seq=r["seq"], merged=r["merged"])

    def _took(self, rel: str, ch: dict, r: dict):
        """After a write went in: a merged result replaces our copy, unless we changed it again meanwhile."""
        want = sig(r["hash"], r.get("x", False))
        if r["merged"] and want != sig(h(ch["data"]), ch["x"]) and self._read(rel) == ch["data"]:
            self._write(rel, self.d.blob(r["hash"]) if r["hash"] else None, r.get("x", False))
        if self._local(rel)[1] == want:
            self._synced(rel, r["seq"], want)
        else:  # changed again since: the next send has this as its base
            self.index[rel] = (r["seq"], want)
            self.stats.pop(rel, None)

    def _conflicted(self, body: dict):
        if body.get("error") == "claimed":
            self.log(f"{body.get('path')}: claimed by {body.get('owner')}; kept here only")
            self._note(op="claimed", path=body.get("path"), owner=body.get("owner"))
            return
        for c in body["conflicts"]:
            rel = c["path"]
            head_hash = c.get("head_hash")
            head_x = bool(c.get("head_x"))
            if c.get("marked"):
                marked = c["marked"].encode()
                x = bool(self._stat(rel) and self._stat(rel).st_mode & 0o100)
                self._write(rel, marked, x)
                self.held[rel] = sig(h(marked), x)
            elif head_hash and not os.path.exists(os.path.join(self.root, rel)):
                # Deleted here, changed there: the file comes back as they left it, so the deletion lands
                # only if it is made again, knowing what it removes.
                self._write(rel, self.d.blob(head_hash), head_x)
            elif head_hash:
                self._write(rel + ".theirs", self.d.blob(head_hash), head_x)
            self.index[rel] = (c["head"], sig(head_hash, head_x))  # the next send is based on the drive's head
            self.stats.pop(rel, None)
            self._note(op="conflict", path=rel, head=c["head"], detail=c["detail"])
            self.log(f"conflict {rel}: {c['detail']} (resolve and save again)")

    # ------------------------------------------------------------ lanes

    def land(self, note: str = "") -> dict:
        """Send every file changed here as one changeset. All land or none do.
        Files changed on the drive meanwhile are merged one by one on the server."""
        with self.lock:
            changes = []
            for rel in self.changed():
                data, sg = self._local(rel)
                if rel in self.held and (self.held[rel] == sg or b"<<<<<<< head" in (data or b"")):
                    return {"ok": False, "landed": 0, "files": [rel],
                            "error": f"{rel} still has conflict markers; fix it, then land again"}
                cur = self.index.get(rel)
                changes.append({"path": rel, "op": "del" if data is None else "put", "base": cur[0] if cur else 0,
                                "data": data, "x": bool(sg and sg.endswith("+x"))})
            if not changes:
                return {"ok": True, "landed": 0, "files": []}
            try:
                res = self.d.commit(changes, note=note or None)
            except DriveError as e:
                if e.status != 409:
                    return {"ok": False, "landed": 0, "files": [c["path"] for c in changes], "error": str(e)}
                if e.body.get("error") == "claimed":
                    return {"ok": False, "landed": 0, "files": [e.body["path"]],
                            "error": f"{e.body['path']} is claimed by {e.body['owner']}"}
                self._conflicted(e.body)
                return {"ok": False, "landed": 0, "files": [c["path"] for c in e.body["conflicts"]],
                        "conflicts": [{"path": c["path"], "detail": c["detail"]} for c in e.body["conflicts"]],
                        "error": "nothing landed: fix the marked files, then land again"}
            merged = []
            for ch, r in zip(changes, res["results"]):
                if r["merged"]:
                    merged.append(ch["path"])
                self._took(ch["path"], ch, r)
                self.held.pop(ch["path"], None)
            self._note(op="land", txn=res["txn"], seq=res["seq"], paths=[c["path"] for c in changes], merged=merged)
            return {"ok": True, "landed": len(changes), "txn": res["txn"], "seq": res["seq"],
                    "files": [c["path"] for c in changes], "merged": merged}

    def status(self) -> dict:
        return {"lane": self.lane, "seq": self.seq, "dirty": self.changed(), "conflicts": sorted(self.held)}

    def _control_loop(self):
        """`odrive land` / `odrive status` inside the folder talk to this socket."""
        import socket
        path = os.path.join(self.root, ".odrive", "ctl.sock")
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(path)
        srv.listen(8)
        while not self.stop.is_set():
            conn, _ = srv.accept()
            with conn:
                try:
                    req = json.loads(conn.makefile().readline())
                    if req.get("cmd") == "land":
                        out = self.land(req.get("note", ""))
                    elif req.get("cmd") == "status":
                        out = self.status()
                    else:
                        out = {"ok": False, "error": "unknown command"}
                except Exception as e:  # keep serving
                    out = {"ok": False, "error": f"{type(e).__name__}: {e}"}
                conn.sendall((json.dumps(out) + "\n").encode())


def control(cmd: str, start: str = ".", **kw) -> dict:
    """Find the mount this folder is in and ask its daemon."""
    import socket
    d = os.path.abspath(start)
    while True:
        sock = os.path.join(d, ".odrive", "ctl.sock")
        if os.path.exists(sock):
            break
        if d == os.path.dirname(d):
            raise SystemExit("not inside an odrive mount")
        d = os.path.dirname(d)
    c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    c.connect(sock)
    c.sendall((json.dumps(dict(kw, cmd=cmd)) + "\n").encode())
    return json.loads(c.makefile().readline())


def seed(url: str, root: str, author: str) -> dict:
    """Put a folder's files (git's tracked and not-ignored ones) into the drive, as blind writes."""
    d = Drive(url, author, timeout=600)
    files = list_files(root)
    n = 0
    for i in range(0, len(files), 2000):
        changes = []
        for rel in files[i:i + 2000]:
            p = os.path.join(root, rel)
            s = os.lstat(p)
            if not st_.S_ISREG(s.st_mode):
                continue
            changes.append({"path": rel, "data": open(p, "rb").read(), "base": None, "x": bool(s.st_mode & 0o100)})
        if changes:
            d.commit(changes, note="seed")
            n += len(changes)
    return {"seeded": n, "seq": d.stat()["seq"]}


def export(url: str, root: str, author: str = "export") -> dict:
    """Make a folder hold the drive's head: files written where they differ, paths the drive deleted removed.
    Anything the drive never held (.git, ignored build output) is left as it is."""
    d = Drive(url, author, timeout=600)
    snap = d.snapshot()
    head = {p: (hh, x) for p, _s, hh, x in snap["files"]}
    ever, since = set(), 0
    while since < snap["seq"]:
        ch = d.changes(since)
        if not ch["rows"]:
            break
        ever.update(r["path"] for r in ch["rows"])
        since = ch["rows"][-1]["seq"]
    m = Mount.__new__(Mount)
    m.root, m.index, m.stats = os.path.abspath(root), {}, {}
    wrote = removed = 0
    for rel, (hh, x) in head.items():
        if ignored(rel):
            continue
        if m._local(rel)[1] != sig(hh, x):
            m._write(rel, d.blob(hh), x)
            wrote += 1
    for rel in ever - set(head):
        if not ignored(rel) and m._stat(rel) is not None:
            m._write(rel, None)
            removed += 1
    return {"seq": snap["seq"], "files": len(head), "wrote": wrote, "removed": removed}


def mount(url: str, root: str, author: str, lane: bool = False):
    m = Mount(url, root, author, lane=lane)
    m.start()
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        m.stop.set()
