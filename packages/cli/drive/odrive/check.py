"""Checks trail the landings instead of gating them.

Landings go live at once. A checker builds the newest head and runs a
command on it. Pass: the drive's "verified" pointer moves to that head (every
landing since the last pass is verified by one run, however many there were).
Fail: bisect over the landings since the last pass, revert the first one
that breaks the check (as a new landing, merged per file like any other),
and post the reason to checks/log.ndjson, which every mount receives.

Cost: one run per batch when all is well; about log2(batch) more when one
landing is bad. Nobody waits for a check to land.
"""
from __future__ import annotations

import json
import os
import subprocess
import time

from .client import Drive, DriveError

CHECK_LOG = "checks/log.ndjson"


class Checker:
    def __init__(self, url: str, workdir: str, cmd: str, name: str = "checker", timeout: float = 600, log=print):
        self.d = Drive(url, name)
        self.workdir = os.path.abspath(workdir)
        self.cmd = cmd
        self.timeout = timeout
        self.log = log
        self.have: dict[str, str] = {}  # path -> hash in workdir
        self.runs = 0
        os.makedirs(self.workdir, exist_ok=True)

    # ------------------------------------------------------------ build a snapshot

    def materialize(self, seq: int):
        files = {p: (hh, x) for p, _s, hh, x in self.d.snapshot(seq)["files"] if not p.startswith("checks/")}
        for p in list(self.have):
            if p not in files:
                try:
                    os.unlink(os.path.join(self.workdir, p))
                except FileNotFoundError:
                    pass
                del self.have[p]
        for p, (hh, x) in files.items():
            if self.have.get(p) != (hh, x):
                full = os.path.join(self.workdir, p)
                os.makedirs(os.path.dirname(full), exist_ok=True)
                with open(full, "wb") as f:
                    f.write(self.d.blob(hh))
                os.chmod(full, 0o755 if x else 0o644)
                self.have[p] = (hh, x)

    def passes(self, seq: int) -> tuple[bool, str]:
        self.materialize(seq)
        self.runs += 1
        try:
            r = subprocess.run(self.cmd, shell=True, cwd=self.workdir, capture_output=True, text=True, timeout=self.timeout)
        except subprocess.TimeoutExpired:
            return False, f"timed out after {self.timeout:.0f} s"
        return r.returncode == 0, (r.stdout + r.stderr)[-2000:]

    # ------------------------------------------------------------ one round

    def landings_since(self, seq: int) -> list[dict]:
        """[{txn, first, last, author, note, paths}] for each landing after seq, oldest first."""
        out: dict[int, dict] = {}
        for r in self.d.changes(seq)["rows"]:
            if r["path"].startswith("checks/"):
                continue
            t = out.setdefault(r["txn"], {"txn": r["txn"], "first": r["seq"], "last": r["seq"], "author": r["author"],
                                          "note": r.get("note"), "paths": []})
            t["last"] = r["seq"]
            t["paths"].append(r["path"])
        return sorted(out.values(), key=lambda t: t["first"])

    def step(self) -> dict | None:
        """Check the head once. Returns what happened, or None if there was nothing new."""
        verified, head = self.d.verified(), self.d.stat()["seq"]
        if head <= verified:
            return None
        landings = self.landings_since(verified)
        if verified and not landings:  # only the check log moved
            self.d.set_verified(head)
            return None
        ok, output = self.passes(head)
        if ok:
            self.d.set_verified(head)
            return {"verified": head}
        if verified == 0:
            # No passing point yet: nothing to bisect against. Wait for a head that passes.
            return {"failing": head, "output": output}
        lo, hi = 0, len(landings) - 1  # the head (after landings[hi]) fails; the verified point passes
        while lo < hi:
            mid = (lo + hi) // 2
            if self.passes(landings[mid]["last"])[0]:
                lo = mid + 1
            else:
                hi = mid
        bad = landings[lo]
        before = bad["first"] - 1
        _ok, why = self.passes(bad["last"])
        reverted = self.revert(bad, before)
        entry = {"t": time.time(), "txn": bad["txn"], "author": bad["author"], "note": bad["note"],
                 "paths": bad["paths"], "reverted": reverted, "output": why[-600:], "checker_runs": self.runs}
        self.d.append(CHECK_LOG, json.dumps(entry) + "\n")
        self.log(f"landing {bad['txn']} by {bad['author']} breaks the check; reverted: {reverted}")
        return {"bad": bad["txn"], "reverted": reverted}

    def revert(self, bad: dict, before: int) -> bool:
        """Put each path the landing touched back to its version before it, merged over later edits."""
        changes = []
        for p in dict.fromkeys(bad["paths"]):
            old = self.d.get(p, at=before) if before > 0 else None
            if old is None and self.d.get(p, at=bad["last"]) is None:
                continue
            # Three-way on the server, like git revert: base = the bad version, mine = the one
            # before it, head = now. Later edits by others to other lines stay.
            changes.append({"path": p, "op": "del" if old is None else "put", "data": old,
                            "base": self._seq_of(p, bad["last"])})
        try:
            self.d.commit(changes, note=f"revert landing {bad['txn']} by {bad['author']}: check failed")
            return True
        except DriveError as e:
            self.log(f"revert of landing {bad['txn']} needs a person or agent: {e.body}")
            return False

    def _seq_of(self, path: str, at: int) -> int:
        for r in reversed(self.d.history(path)):
            if r["seq"] <= at:
                return r["seq"]
        return 0

    def run_forever(self):
        since = self.d.stat()["seq"]
        while True:
            res = self.step()
            if res:
                self.log(json.dumps(res))
                continue
            since = self.d.changes(since, wait=25)["seq"]
