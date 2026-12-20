"""Per-file three-way merges, chosen by the kind of file.

A write names the version it started from (its base). When the path has
moved on since then, the server merges base -> head and base -> mine here,
one file at a time. Nothing outside that one file is involved, which is
the whole difference from a git rebase.

Kinds:
  append  logs and record streams: the new tail goes after the head's tail.
          Never conflicts.
  json    key by key: a key changed on one side only takes that side.
  text    line hunks: hunks on separate lines all apply.
  binary  no merge: a moved head is a conflict.
"""
from __future__ import annotations

import fnmatch
import json
from difflib import SequenceMatcher

APPEND_GLOBS = ("*.log", "*.ndjson", "*.jsonl", "log/*", "logs/*", "*/log/*", "*/logs/*")


def kind_of(path: str, data: bytes | None = None) -> str:
    name = path.lower()
    if any(fnmatch.fnmatch(name, g) for g in APPEND_GLOBS):
        return "append"
    if name.endswith(".json"):
        return "json"
    if data is not None and b"\0" in data[:8192]:
        return "binary"
    return "text"


class Conflict(Exception):
    def __init__(self, path: str, detail: str, marked: bytes | None = None):
        super().__init__(f"{path}: {detail}")
        self.path = path
        self.detail = detail
        self.marked = marked  # text with conflict markers, when there is one


# ---------------------------------------------------------------- append

def merge_append(path: str, base: bytes, head: bytes, mine: bytes) -> bytes:
    """mine = base + tail: put the tail after head. Anything else is a rewrite."""
    if mine.startswith(base):
        tail = mine[len(base):]
        if tail and head and not head.endswith(b"\n") and not tail.startswith(b"\n"):
            head += b"\n"
        return head + tail
    raise Conflict(path, "append-only file was rewritten, not appended to")


# ---------------------------------------------------------------- text

def _hunks(base: list, other: list, side: str):
    sm = SequenceMatcher(None, base, other, autojunk=False)
    return [(i1, i2, other[j1:j2], side) for tag, i1, i2, j1, j2 in sm.get_opcodes() if tag != "equal"]


def _overlap(x, y) -> bool:
    """x starts at or before y. Overlapping base lines, or two edits at one spot."""
    if x[1] > y[0]:
        return True
    if x[0] == y[0] and (x[0] == x[1] or y[0] == y[1]):
        return True
    return False


def _apply(base: list, start: int, end: int, hunks) -> list:
    out, pos = [], start
    for i1, i2, repl, _ in sorted(hunks, key=lambda h: (h[0], h[1])):
        out.extend(base[pos:i1])
        out.extend(repl)
        pos = i2
    out.extend(base[pos:end])
    return out


def merge3_lines(base: list, a: list, b: list):
    """Returns (merged lines, number of conflicting regions)."""
    if a == b or b == base:
        return list(a), 0
    if a == base:
        return list(b), 0
    allh = sorted(_hunks(base, a, "a") + _hunks(base, b, "b"), key=lambda h: (h[0], h[1]))
    out, pos, conflicts, i = [], 0, 0, 0
    while i < len(allh):
        cluster = [allh[i]]
        start, end = allh[i][0], allh[i][1]
        j = i + 1
        while j < len(allh) and any(_overlap(c, allh[j]) for c in cluster):
            cluster.append(allh[j])
            end = max(end, allh[j][1])
            j += 1
        out.extend(base[pos:start])
        sides = {h[3] for h in cluster}
        if len(sides) == 1:
            out.extend(_apply(base, start, end, cluster))
        else:
            va = _apply(base, start, end, [h for h in cluster if h[3] == "a"])
            vb = _apply(base, start, end, [h for h in cluster if h[3] == "b"])
            if va == vb:
                out.extend(va)
            else:
                conflicts += 1
                out.append("<<<<<<< head\n")
                out.extend(_nl(va))
                out.append("=======\n")
                out.extend(_nl(vb))
                out.append(">>>>>>> mine\n")
        pos = end
        i = j
    out.extend(base[pos:])
    return out, conflicts


def _nl(lines: list) -> list:
    if lines and not lines[-1].endswith("\n"):
        return lines[:-1] + [lines[-1] + "\n"]
    return lines


def merge_text(path: str, base: bytes, head: bytes, mine: bytes) -> bytes:
    try:
        lb, lh, lm = (x.decode("utf-8").splitlines(keepends=True) for x in (base, head, mine))
    except UnicodeDecodeError:
        raise Conflict(path, "not utf-8 text")
    merged, n = merge3_lines(lb, lh, lm)
    out = "".join(merged).encode("utf-8")
    if n:
        raise Conflict(path, f"{n} overlapping edit(s)", marked=out)
    return out


# ---------------------------------------------------------------- json

_MISSING = object()


def _merge_value(base, head, mine, where: str):
    if head == mine or mine == base:
        return head
    if head == base:
        return mine
    if isinstance(base, dict) and isinstance(head, dict) and isinstance(mine, dict):
        out = {}
        keys = list(head.keys()) + [k for k in mine.keys() if k not in head]
        for k in keys:
            v = _merge_value(base.get(k, _MISSING), head.get(k, _MISSING), mine.get(k, _MISSING), f"{where}/{k}")
            if v is not _MISSING:
                out[k] = v
        return out
    if base is _MISSING and isinstance(head, dict) and isinstance(mine, dict):
        return _merge_value({}, head, mine, where)
    raise Conflict(where or "/", "both sides changed this value")


def merge_json(path: str, base: bytes, head: bytes, mine: bytes) -> bytes:
    try:
        jb = json.loads(base) if base.strip() else {}
        jh, jm = json.loads(head), json.loads(mine)
    except ValueError:
        return merge_text(path, base, head, mine)
    try:
        merged = _merge_value(jb, jh, jm, "")
    except Conflict as c:
        raise Conflict(path, f"key {c.path}: {c.detail}")
    indent = 2 if b"\n" in mine.strip() else None
    return (json.dumps(merged, indent=indent, ensure_ascii=False) + ("\n" if mine.endswith(b"\n") else "")).encode()


# ---------------------------------------------------------------- entry

def merge(path: str, base: bytes | None, head: bytes | None, mine: bytes | None) -> bytes | None:
    """Three-way merge of one file. None = file absent (deleted or never made)."""
    if head == mine:
        return head
    if head == base:
        return mine
    if mine == base:
        return head
    if mine is None or head is None:
        raise Conflict(path, "deleted on one side, changed on the other")
    k = kind_of(path, head)
    b = base or b""
    if k == "append":
        return merge_append(path, b, head, mine)
    if k == "json":
        return merge_json(path, b, head, mine)
    if k == "binary":
        raise Conflict(path, "binary file changed on both sides")
    return merge_text(path, b, head, mine)
