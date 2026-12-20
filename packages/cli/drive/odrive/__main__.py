"""python -m odrive serve|mount|put|append|get|log|watch|claim|release|stat"""
import argparse
import json
import os
import sys

from .client import Drive, DriveError


def main(argv=None):
    ap = argparse.ArgumentParser(prog="odrive")
    ap.add_argument("--url", default=os.environ.get("ODRIVE_URL", "http://127.0.0.1:7700"))
    ap.add_argument("--as", dest="author", default=os.environ.get("ODRIVE_AUTHOR", os.environ.get("USER", "anon")))
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("serve"); s.add_argument("--db", default="drive.db"); s.add_argument("--port", type=int, default=7700)
    s.add_argument("--host", default="127.0.0.1"); s.add_argument("--sync", default="NORMAL")
    s = sub.add_parser("mount"); s.add_argument("dir")
    s.add_argument("--lane", action="store_true", help="keep saves local until `odrive land` (for code)")
    s = sub.add_parser("land", help="inside a lane mount: send your changed files as one changeset")
    s.add_argument("note", nargs="?", default=""); s.add_argument("--dir", help="the mount (default: the folder you are in)")
    s = sub.add_parser("status", help="inside a mount: what is changed here and not landed")
    s.add_argument("--dir", help="the mount (default: the folder you are in)")
    s = sub.add_parser("seed", help="put a folder's files (git's tracked and not-ignored ones) into the drive"); s.add_argument("dir")
    s = sub.add_parser("export", help="make a folder hold the drive's head"); s.add_argument("dir")
    s = sub.add_parser("check", help="run a check on each new head; find and revert a landing that breaks it")
    s.add_argument("--cmd", dest="check_cmd", required=True); s.add_argument("--workdir", required=True)
    s.add_argument("--timeout", type=float, default=600)
    s = sub.add_parser("put"); s.add_argument("path"); s.add_argument("file", nargs="?", help="default: stdin")
    s.add_argument("--base", type=int, help="the version you started from (default: blind write)")
    s = sub.add_parser("append"); s.add_argument("path"); s.add_argument("text")
    s = sub.add_parser("get"); s.add_argument("path"); s.add_argument("--at", type=int)
    s = sub.add_parser("log"); s.add_argument("path")
    s = sub.add_parser("watch"); s.add_argument("--since", type=int, default=-1)
    s = sub.add_parser("claim"); s.add_argument("prefix"); s.add_argument("--ttl", type=float, default=600)
    s = sub.add_parser("release"); s.add_argument("prefix")
    sub.add_parser("stat")
    a = ap.parse_args(argv)

    if a.cmd == "serve":
        from .server import serve
        print(f"odrive serving {a.db} on {a.host}:{a.port}", flush=True)
        return serve(a.db, a.host, a.port, a.sync)
    if a.cmd == "mount":
        from .mount import mount
        return mount(a.url, a.dir, a.author, lane=a.lane)
    if a.cmd in ("seed", "export"):
        from . import mount as m
        print(json.dumps((m.seed if a.cmd == "seed" else m.export)(a.url, a.dir, a.author)))
        return
    if a.cmd in ("land", "status"):
        from .mount import control
        out = control(a.cmd, start=getattr(a, "dir", None) or ".", note=getattr(a, "note", ""))
        print(json.dumps(out, indent=2))
        sys.exit(0 if out.get("ok", True) else 1)
    if a.cmd == "check":
        from .check import Checker
        return Checker(a.url, a.workdir, a.check_cmd, a.author, a.timeout).run_forever()
    d = Drive(a.url, a.author)
    try:
        if a.cmd == "put":
            data = open(a.file, "rb").read() if a.file else sys.stdin.buffer.read()
            print(json.dumps(d.put(a.path, data, base=a.base)))
        elif a.cmd == "append":
            print(json.dumps(d.append(a.path, a.text if a.text.endswith("\n") else a.text + "\n")))
        elif a.cmd == "get":
            data = d.get(a.path, a.at)
            if data is None:
                sys.exit(f"{a.path}: no such file")
            sys.stdout.buffer.write(data)
        elif a.cmd == "log":
            for r in d.history(a.path):
                print(f"{r['seq']:>8}  {r['op']:<6} {r['author']:<16} {'merged' if r['merged'] else '':<6} {r['hash'] or '-'}")
        elif a.cmd == "watch":
            since = d.stat()["seq"] if a.since < 0 else a.since
            while True:
                ch = d.changes(since, wait=25)
                for r in ch["rows"]:
                    print(f"{r['seq']:>8}  {r['author']:<16} {r['op']:<6} {r['path']}", flush=True)
                    since = r["seq"]
        elif a.cmd == "claim":
            print(json.dumps(d.claim(a.prefix, a.ttl)))
        elif a.cmd == "release":
            print(json.dumps(d.release(a.prefix)))
        elif a.cmd == "stat":
            print(json.dumps(d.stat()))
    except DriveError as e:
        print(json.dumps(e.body, indent=2), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
