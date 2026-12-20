import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAIN_REF, SeatWorkspaces, parseWorkspaces, workspacesRule, type Shell } from "./workspaces.ts";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/** The shell the runner uses, here this machine's own: real git on real repositories. */
const sh: Shell = (script) => new Promise((resolve) => {
  execFile("sh", ["-c", script], (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }));
});
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

/** A workspace with a tracked file, an ignored built file, and a `baseline` tag; and room for the seats' copies. */
async function team(mergeCheck: string | null = null, seats: readonly string[] = ["a", "b"], shell: Shell = sh) {
  const root = await mkdtemp(join(tmpdir(), "sharednet-workspaces-"));
  cleanup.push(root);
  const main = join(root, "ws");
  await mkdir(join(main, "build"), { recursive: true });
  git(root, "init", "-q", "-b", "main", main);
  await writeFile(join(main, "f.txt"), "one\ntwo\nthree\n");
  await writeFile(join(main, ".gitignore"), "build/\n");
  await writeFile(join(main, "build", "tool"), "built\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "base");
  git(main, "tag", "baseline");
  let clock = 0;
  const workspaces = new SeatWorkspaces(shell, { main, seats: join(root, "ws.seats") }, { mergeCheck, now: () => (clock += 10) });
  await workspaces.prepare();
  // The copies are the caller's to make (in a run, overlay volumes over one base): here, plain copies.
  for (const seat of seats) execFileSync("sh", ["-c", `mkdir -p '${workspaces.copy(seat)}' && cp -a '${main}'/. '${workspaces.copy(seat)}'/`]);
  return { main, workspaces };
}

describe("--workspaces own", () => {
  it("merges a turn's changes into main for the others to take in, and keeps what is ignored the seat's own", async () => {
    const { main, workspaces } = await team();
    expect(await readFile(join(workspaces.copy("a"), "build", "tool"), "utf8")).toBe("built\n");
    expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "HEAD"));
    await writeFile(join(workspaces.copy("a"), "f.txt"), "ONE\ntwo\nthree\n");
    await writeFile(join(workspaces.copy("a"), "build", "tool"), "rebuilt\n");
    const merge = await workspaces.give("a", 1);
    expect([merge.outcome, merge.files]).toEqual(["merged", ["f.txt"]]);
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("ONE\ntwo\nthree\n");
    // What is ignored stays the seat's own.
    expect(await readFile(join(main, "build", "tool"), "utf8")).toBe("built\n");
    expect(git(main, "log", "-1", "--format=%s")).toContain("a: turn 1");
    // b sees nothing of it until its next turn starts.
    expect(await readFile(join(workspaces.copy("b"), "f.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(await workspaces.takeIn("b")).toBeNull();
    expect(await readFile(join(workspaces.copy("b"), "f.txt"), "utf8")).toBe("ONE\ntwo\nthree\n");
    // A turn that changed nothing gives nothing.
    expect((await workspaces.give("b", 1)).outcome).toBe("nothing");
    expect(git(main, "diff", "--name-only", "baseline")).toBe("f.txt\n");
  });

  it("undoes a merge that conflicts, tells that seat alone, and leaves the conflict in its copy to resolve", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "one\nTWO by a\nthree\n");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\nTWO by b\nthree\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    const conflict = await workspaces.give("b", 1);
    expect([conflict.outcome, conflict.files]).toEqual(["conflict", ["f.txt"]]);
    expect(conflict.output).toContain("CONFLICT");
    expect(SeatWorkspaces.told(conflict, null)).toMatch(/^@b your turn 1 was not merged.*conflicts with what is there in f\.txt/su);
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\nTWO by a\nthree\n");
    expect(git(main, "status", "--porcelain", "--untracked-files=no")).toBe("");
    // Its next turn takes in main, and the conflict is in its own file.
    expect(await workspaces.takeIn("b")).toMatch(/conflicts with your changes in f\.txt/u);
    expect(await readFile(join(workspaces.copy("b"), "f.txt"), "utf8")).toContain("<<<<<<<");
    const unresolved = await workspaces.give("b", 2);
    expect([unresolved.outcome, unresolved.files]).toEqual(["unresolved", ["f.txt"]]);
    // A copy in the middle of a merge is left alone when a turn starts.
    expect(await workspaces.takeIn("b")).toBeNull();
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\nTWO by a and b\nthree\n");
    expect((await workspaces.give("b", 3)).outcome).toBe("merged");
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\nTWO by a and b\nthree\n");
    expect(SeatWorkspaces.told(await workspaces.give("b", 4), null)).toBeNull();
  });

  it("with --merge-check, undoes a merge after which the command fails, and a copy never takes in what did not pass", async () => {
    const { main, workspaces } = await team("test ! -e broken");
    const before = git(main, "rev-parse", "HEAD");
    await writeFile(join(workspaces.copy("a"), "broken"), "x\n");
    const failed = await workspaces.give("a", 1);
    expect(failed.outcome).toBe("check_failed");
    expect(failed.check_ms).toBeGreaterThan(0);
    expect(SeatWorkspaces.told(failed, "test ! -e broken")).toContain("`test ! -e broken` failed, so it was undone");
    expect(git(main, "rev-parse", "HEAD")).toBe(before);
    expect(git(main, "rev-parse", MAIN_REF)).toBe(before);
    await expect(access(join(main, "broken"))).rejects.toThrow();
    expect(await workspaces.takeIn("b")).toBeNull();
    await expect(access(join(workspaces.copy("b"), "broken"))).rejects.toThrow();
    // Fixed in a's next turn: its whole branch goes in, and passes.
    await rm(join(workspaces.copy("a"), "broken"));
    await writeFile(join(workspaces.copy("a"), "f.txt"), "one\ntwo\nthree\nfour\n");
    expect((await workspaces.give("a", 2)).outcome).toBe("merged");
    expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "HEAD"));
  });

  it("lets no copy take in a merge whose check is still running", async () => {
    const gate = await mkdtemp(join(tmpdir(), "sharednet-workspaces-gate-"));
    cleanup.push(gate);
    const { main, workspaces } = await team(`while [ ! -e '${gate}/go' ]; do sleep 0.02; done; test ! -e broken`);
    const before = git(main, "rev-parse", "HEAD");
    await writeFile(join(workspaces.copy("a"), "broken"), "x\n");
    const giving = workspaces.give("a", 1);
    while (git(main, "rev-parse", "HEAD") === before) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await workspaces.takeIn("b")).toBeNull();
    await expect(access(join(workspaces.copy("b"), "broken"))).rejects.toThrow();
    await writeFile(join(gate, "go"), "");
    expect((await giving).outcome).toBe("check_failed");
  });

  it("lets the next turn start while the last one is still being checked, from what had passed", async () => {
    const gate = await mkdtemp(join(tmpdir(), "sharednet-workspaces-gate-"));
    cleanup.push(gate);
    // The commit at a turn's end takes its time.
    const slow: Shell = async (script) => (script.includes(": turn 1'") && script.includes("'commit'") ? new Promise((resolve) => setTimeout(resolve, 300)).then(() => sh(script)) : sh(script));
    const { main, workspaces } = await team(`while [ ! -e '${gate}/go' ]; do sleep 0.02; done; test ! -e broken`, ["a", "b"], slow);
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    const giving = [workspaces.give("a", 1), workspaces.give("b", 1)];
    // At once: the turn's end is committed before the next turn touches the copy.
    for (const seat of ["a", "b"]) {
      expect(await workspaces.takeIn(seat)).toBeNull();
      expect(git(workspaces.copy(seat), "log", "-1", "--format=%s")).toBe(`${seat}: turn 1\n`);
      // What turn 2 does meanwhile is not turn 1's, even when the seat commits it.
      await writeFile(join(workspaces.copy(seat), "broken"), "x\n");
      git(workspaces.copy(seat), "add", "-A");
      git(workspaces.copy(seat), "commit", "-q", "-m", "half of turn 2");
    }
    await writeFile(join(gate, "go"), "");
    expect((await Promise.all(giving)).map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
    expect(git(main, "ls-files").split("\n")).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
    expect(git(main, "ls-files")).not.toContain("broken");
    expect((await workspaces.give("a", 2)).outcome).toBe("check_failed");
  });

  it("knows a turn that changed nothing from one whose seat committed or fetched by itself", async () => {
    const { workspaces } = await team("test ! -e broken");
    await workspaces.takeIn("a");
    expect((await workspaces.give("a", 1)).outcome).toBe("nothing");
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    git(workspaces.copy("a"), "add", "-A");
    git(workspaces.copy("a"), "commit", "-q", "-m", "mine");
    git(workspaces.copy("a"), "fetch", "-q", ".", "HEAD");
    expect((await workspaces.give("a", 2)).outcome).toBe("merged");
  });

  it("merges a finished turn whose seat has moved its HEAD away since", async () => {
    const { main, workspaces } = await team("sleep 0.3");
    for (const seat of ["a", "b"]) await writeFile(join(workspaces.copy(seat), `${seat}.txt`), "done\n");
    const first = workspaces.give("a", 1), waits = workspaces.give("b", 1);
    expect(await workspaces.takeIn("b")).toBeNull();
    git(workspaces.copy("b"), "checkout", "-q", "baseline");
    expect((await Promise.all([first, waits])).map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
    expect(git(main, "ls-files").split("\n")).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
  });

  it("neither merges nor checks a turn that only took in what the others did", async () => {
    const { workspaces } = await team("sleep 0.3");
    for (const seat of ["a", "b"]) await writeFile(join(workspaces.copy(seat), `${seat}.txt`), "done\n");
    await workspaces.give("a", 1);
    const merging = workspaces.give("b", 1);
    await workspaces.takeIn("b");
    const idle = workspaces.give("b", 2);
    expect(await merging).toMatchObject({ outcome: "merged", files: ["b.txt"] });
    expect(await idle).toMatchObject({ outcome: "nothing", check_ms: 0 });
  });

  it("merges every turn when turns end together", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    await writeFile(join(workspaces.copy("b"), "b.txt"), "b\n");
    const merges = await Promise.all([workspaces.give("a", 1), workspaces.give("b", 1)]);
    expect(merges.map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
    expect(git(main, "diff", "--name-only", "baseline").split("\n").filter(Boolean).sort()).toEqual(["a.txt", "b.txt"]);
  });

  /** Eight seats whose turns end together; the first is checked by itself, the rest wait for it. `checks`: what main held at each. */
  const together = async (change: (seat: string, copy: string) => Promise<void>) => {
    const seats = ["a", "b", "c", "d", "e", "f", "g", "h"], log = await mkdtemp(join(tmpdir(), "sharednet-workspaces-log-"));
    cleanup.push(log);
    const { main, workspaces } = await team(`echo "$(git log --first-parent --format=%s | grep -c turn)" >> '${log}/checks'; test ! -e broken`, seats);
    for (const seat of seats) await change(seat, workspaces.copy(seat));
    const merges = await Promise.all(seats.map((seat) => workspaces.give(seat, 1)));
    const outcomes = Object.fromEntries(merges.map((merge) => [merge.seat, merge.outcome]));
    return { main, workspaces, merges, outcomes, checks: (await readFile(join(log, "checks"), "utf8")).trim().split("\n").map(Number) };
  };

  it("checks the turns that ended while a check ran all at once", async () => {
    const { main, merges, checks } = await together((seat, copy) => writeFile(join(copy, `${seat}.txt`), seat));
    expect(merges.map((merge) => merge.outcome)).toEqual(Array(8).fill("merged"));
    // However they split between the first and those that waited: two checks, not eight.
    expect(checks).toHaveLength(2);
    expect(checks.at(-1)).toBe(8);
    expect(merges.map((merge) => merge.batch!).reduce((most, batch) => Math.max(most, batch))).toBeGreaterThan(4);
    expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "HEAD"));
  });

  it("finds by halves the one turn a batch fails on, undoes it alone, and tells it alone", async () => {
    const { main, outcomes, merges, checks } = await together((seat, copy) => writeFile(join(copy, seat === "f" ? "broken" : `${seat}.txt`), seat));
    expect(outcomes).toEqual({ a: "merged", b: "merged", c: "merged", d: "merged", e: "merged", f: "check_failed", g: "merged", h: "merged" });
    expect(merges.filter((merge) => SeatWorkspaces.told(merge, "x") !== null).map((merge) => merge.seat)).toEqual(["f"]);
    expect(git(main, "ls-files").split("\n").filter((file) => /^.\.txt$/u.test(file) && file !== "f.txt")).toEqual(["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "g.txt", "h.txt"]);
    expect(git(main, "ls-files")).not.toContain("broken");
    expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "HEAD"));
    expect(checks.length).toBeLessThanOrEqual(8);
  });

  it("does not refuse a turn for conflicting with one that does not stay", async () => {
    const gate = await mkdtemp(join(tmpdir(), "sharednet-workspaces-gate-"));
    cleanup.push(gate);
    const { main, workspaces } = await team(`while [ ! -e '${gate}/go' ]; do sleep 0.02; done; test ! -e broken`, ["a", "b", "c"]);
    // While a is checked, b and then c wait: b breaks main and changes the line c changes, so c conflicts with b only, and b goes.
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    await writeFile(join(workspaces.copy("b"), "broken"), "x\n");
    for (const seat of ["b", "c"]) await writeFile(join(workspaces.copy(seat), "f.txt"), `one\n${seat}\nthree\n`);
    const giving: Array<Promise<{ outcome: string }>> = [];
    for (const seat of ["a", "b", "c"]) {
      giving.push(workspaces.give(seat, 1));
      while (!git(workspaces.copy(seat), "log", "-1", "--format=%s").startsWith(`${seat}: turn 1`)) await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await writeFile(join(gate, "go"), "");
    expect((await Promise.all(giving)).map((merge) => merge.outcome)).toEqual(["merged", "check_failed", "merged"]);
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\nc\nthree\n");
  });

  it("fails the turns it was merging, and no later one, when the shell itself fails", async () => {
    let down = false;
    const { workspaces } = await team(null, ["a", "b"], (script) => (down && script.includes("'merge'") ? Promise.reject(new Error("no docker")) : sh(script)));
    await writeFile(join(workspaces.copy("a"), "a.txt"), "a\n");
    down = true;
    await expect(workspaces.give("a", 1)).rejects.toThrow("no docker");
    down = false;
    expect((await workspaces.give("a", 2)).outcome).toBe("merged");
  });

  it("merges a turn the end cut short only as a whole: not while it holds both sides of a conflict, which is kept as it is", async () => {
    const { main, workspaces } = await team("test ! -e broken");
    await writeFile(join(workspaces.copy("a"), "f.txt"), "one\nTWO by a\nthree\n");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\nTWO by b\nthree\n");
    expect(await workspaces.give("a", 1, true)).toMatchObject({ outcome: "merged", cut: true });
    expect(git(main, "log", "--format=%s", "HEAD^2", "-1")).toBe("a: turn 1, cut short by the end of the run\n");
    await workspaces.takeIn("b");
    expect(await workspaces.give("b", 1, true)).toMatchObject({ outcome: "unresolved", cut: true });
    await workspaces.finish(["a", "b"]);
    expect(git(main, "show", "refs/seats/b:f.txt")).toMatch(/<<<<<<<[^]*TWO by b[^]*TWO by a/u);
    expect(git(main, "show", "HEAD:f.txt")).not.toContain("<<<<<<<");
  });

  describe("--hand-in-check", () => {
    /** Main after one merge of each change, in order, by a and b in turn; the merge check sees nothing. */
    const merged = async (...changes: Array<Record<string, string>>) => {
      const run = await team();
      for (const [at, change] of changes.entries()) {
        const seat = at % 2 ? "b" : "a";
        await run.workspaces.takeIn(seat);
        for (const [file, text] of Object.entries(change)) await writeFile(join(run.workspaces.copy(seat), file), text);
        expect((await run.workspaces.give(seat, at + 1)).outcome).toBe("merged");
      }
      return { ...run, head: git(run.main, "rev-parse", "HEAD").trim() };
    };
    const said = (merges: Array<{ seat: string; turn: number; outcome: string }>) => merges.map((merge) => [merge.seat, merge.turn, merge.outcome]);

    it("hands main in as it is when it passes", async () => {
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "2.txt": "2" });
      expect(said(await workspaces.handIn("test -e 2.txt"))).toEqual([["runner", 0, "handed_in"]]);
      expect(git(main, "rev-parse", "HEAD").trim()).toBe(head);
    });

    it("undoes the merges it fails on and keeps what came before, between and after them", async () => {
      const { main, workspaces } = await merged({ "1.txt": "1" }, { "bad2": "x", "2.txt": "2" }, { "3.txt": "3" }, { "4.txt": "4" }, { "bad5": "x" }, { "6.txt": "6" });
      expect(said(await workspaces.handIn("! ls | grep -q bad"))).toEqual([["b", 2, "undone"], ["a", 5, "undone"], ["runner", 0, "handed_in"]]);
      expect(git(main, "ls-files").split("\n").filter((file) => /^\d\.txt|bad/u.test(file))).toEqual(["1.txt", "3.txt", "4.txt", "6.txt"]);
      expect(git(main, "rev-parse", MAIN_REF)).toBe(git(main, "rev-parse", "HEAD"));
    });

    it("undoes with it the later merges that build on it, and only those", async () => {
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "f.txt": "bad\n" }, { "f.txt": "bad and more\n" }, { "4.txt": "4" });
      expect(said(await workspaces.handIn("! grep -q bad f.txt"))).toEqual([["b", 2, "undone"], ["a", 3, "undone"], ["runner", 0, "handed_in"]]);
      expect(git(main, "ls-files").split("\n").filter((file) => /^\d\.txt/u.test(file))).toEqual(["1.txt", "4.txt"]);
      expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\ntwo\nthree\n");
      expect(git(main, "status", "--porcelain", "--untracked-files=no")).toBe("");
      expect(git(main, "rev-parse", "refs/sharednet/ended").trim()).toBe(head);
    });

    it("undoes nothing when it fails on the workspace as the run started, or nothing was merged", async () => {
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "2.txt": "2" });
      expect(said(await workspaces.handIn("false"))).toEqual([["runner", 0, "never_passed"]]);
      expect(git(main, "rev-parse", "HEAD").trim()).toBe(head);
      expect(said(await (await merged()).workspaces.handIn("false"))).toEqual([["runner", 0, "never_passed"]]);
    });

    it("says when it is only looking for the merge, so the command can run less", async () => {
      const { workspaces } = await merged({ "1.txt": "1" }, { "bad": "x" }, { "3.txt": "3" });
      const log = await mkdtemp(join(tmpdir(), "sharednet-workspaces-log-"));
      cleanup.push(log);
      await workspaces.handIn(`echo "\${SHAREDNET_SEARCHING:-whole}" >> '${log}/runs'; test ! -e bad`);
      expect((await readFile(join(log, "runs"), "utf8")).trim().split("\n")).toEqual(["whole", "1", "1", "1", "1", "1", "whole"]);
    });

    it("keeps what an early merge broke and a later one mended, and undoes only what breaks the end", async () => {
      const { main, workspaces } = await merged({ "1.txt": "1" }, { "bad": "x", "2.txt": "2" }, { "3.txt": "3" }, { "mended": "x" }, { "5.txt": "5" }, { "6.txt": "6" }, { "worse": "x" });
      expect(said(await workspaces.handIn("test ! -e worse && { test ! -e bad || test -e mended; }"))).toEqual([["a", 7, "undone"], ["runner", 0, "handed_in"]]);
      expect(git(main, "ls-files").split("\n").filter((file) => /^\d\.txt/u.test(file))).toEqual(["1.txt", "2.txt", "3.txt", "5.txt", "6.txt"]);
    });

    it("undoes nothing for a failure that does not repeat", async () => {
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "2.txt": "2" });
      expect(said(await workspaces.handIn(`test -e '${main}/../once' || { touch '${main}/../once'; false; }`))).toEqual([["runner", 0, "handed_in"]]);
      expect(git(main, "rev-parse", "HEAD").trim()).toBe(head);
    });

    it("puts a merge back over a file the check left where that merge has its own", async () => {
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "bad": "x" }, { "report.xml": "committed by a seat" }, { "4.txt": "4" });
      expect(said(await workspaces.handIn("test ! -e bad || { git ls-files --error-unmatch report.xml || echo of the check > report.xml; false; }"))).toEqual([["b", 2, "undone"], ["runner", 0, "handed_in"]]);
      expect(await readFile(join(main, "report.xml"), "utf8")).toBe("committed by a seat");
      expect(git(main, "rev-parse", "refs/sharednet/ended").trim()).toBe(head);
    });

    it("leaves main as the run ended when git cannot put a merge back", async () => {
      const broken: Shell = (script) => sh(script.includes("'cherry-pick' '-m'") ? `${script.replaceAll("'1'", "'9'")}` : script);
      const { main, workspaces, head } = await merged({ "1.txt": "1" }, { "bad": "x" }, { "3.txt": "3" }, { "4.txt": "4" });
      (workspaces as unknown as { sh: Shell }).sh = broken;
      expect(said(await workspaces.handIn("test ! -e bad"))).toEqual([["runner", 0, "refused"]]);
      expect(git(main, "rev-parse", "HEAD").trim()).toBe(head);
      expect(git(main, "status", "--porcelain")).toBe("");
      await expect(access(join(main, ".git", "sequencer"))).rejects.toThrow();
    });
  });

  it("commits a last turn whose seat was stopped while its own git held the lock", async () => {
    const { main, workspaces } = await team("true");
    for (const seat of ["a", "b"]) {
      await writeFile(join(workspaces.copy(seat), `${seat}.txt`), "half\n");
      await writeFile(join(workspaces.copy(seat), ".git", "index.lock"), "");
    }
    await workspaces.unlock(["a", "b"]);
    expect((await workspaces.give("a", 1, true)).files).toEqual(["a.txt"]);
    await workspaces.keep("b", 1);
    await workspaces.finish(["a", "b"]);
    expect(git(main, "show", "refs/seats/b:b.txt")).toBe("half\n");
  });

  it("with --merge-on commit, merges what a seat committed while its turn runs, once, and not what it has not committed", async () => {
    const { main, workspaces } = await team("test ! -e broken", ["new", "a", "b"]);
    // One seat is on a branch with no commit yet: nothing of it to merge, and the others' are still their own.
    git(workspaces.copy("new"), "checkout", "-q", "--orphan", "empty");
    const running = [{ seat: "new", turn: 1 }, { seat: "a", turn: 1 }, { seat: "b", turn: 1 }];
    const asked = async () => (await workspaces.giveCommitted(running)).map((merge) => [merge.seat, merge.outcome, merge.commit]);
    for (const seat of ["a", "b"]) await workspaces.takeIn(seat);
    expect(await asked()).toEqual([]);
    const commit = async (seat: string, file: string) => {
      await writeFile(join(workspaces.copy(seat), file), "x\n");
      git(workspaces.copy(seat), "add", file);
      git(workspaces.copy(seat), "commit", "-q", "-m", file);
    };
    await commit("a", "whole.txt");
    await writeFile(join(workspaces.copy("a"), "half.txt"), "half\n");
    expect(await asked()).toEqual([["a", "merged", true]]);
    expect(git(main, "ls-files")).toContain("whole.txt");
    expect(git(main, "ls-files")).not.toContain("half.txt");
    expect(await asked()).toEqual([]);
    // What the others merged, taken in as a turn starts, is not the seat's own commit.
    await workspaces.takeIn("b");
    expect(await asked()).toEqual([]);
    // A commit that breaks main does not go in, and is not tried again by itself; the turn's end gives it again, with what mends it.
    await commit("b", "broken");
    expect(await asked()).toEqual([["b", "check_failed", true]]);
    expect(await asked()).toEqual([]);
    await rm(join(workspaces.copy("b"), "broken"));
    await commit("b", "mended.txt");
    expect((await workspaces.give("b", 1)).outcome).toBe("merged");
    expect((await workspaces.give("a", 1)).files).toEqual(["half.txt"]);
  });

  it("keeps a turn cut short in its seat's copy without merging it", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "half.txt"), "half\n");
    expect((await workspaces.keep("a", 3)).outcome).toBe("cut");
    await expect(access(join(main, "half.txt"))).rejects.toThrow();
    await workspaces.finish(["a", "b"]);
    expect(git(main, "show", "refs/seats/a:half.txt")).toBe("half\n");
  });

  it("keeps each seat's last state as refs/seats/<seat>", async () => {
    const { main, workspaces } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "kept\n");
    await workspaces.give("a", 1);
    await workspaces.finish(["a", "b"]);
    expect(git(main, "show", "refs/seats/a:f.txt")).toBe("kept\n");
  });

  it("is off unless asked, and says where a seat's changes go", () => {
    expect(parseWorkspaces(undefined, undefined)).toEqual({ kind: "shared", mergeCheck: null });
    expect(parseWorkspaces("own", "make check")).toEqual({ kind: "own", mergeCheck: "make check" });
    expect(() => parseWorkspaces("mine", undefined)).toThrow("--workspaces must be shared, own or drive.");
    expect(() => parseWorkspaces(undefined, "make check")).toThrow("add --workspaces own");
    expect(parseWorkspaces("own", undefined, "make test")).toEqual({ kind: "own", mergeCheck: null, handInCheck: "make test" });
    expect(() => parseWorkspaces("shared", undefined, "make test")).toThrow("--hand-in-check runs on what the seats' turns merged");
    expect(parseWorkspaces("own", undefined, undefined, "turn")).toEqual({ kind: "own", mergeCheck: null });
    expect(() => parseWorkspaces("own", undefined, undefined, "save")).toThrow("--merge-on must be turn or commit");
    expect(() => parseWorkspaces(undefined, undefined, undefined, "commit")).toThrow("add --workspaces own");
    expect(workspacesRule(parseWorkspaces("own", undefined))).toContain("when it ends, what you changed is committed and merged into the team's, and the others");
    expect(workspacesRule(parseWorkspaces("own", undefined, undefined, "commit"))).toMatch(/what you commit is merged into the team's at once, so .* never amend or rebase it; when the turn ends/u);
    expect(workspacesRule(parseWorkspaces(undefined, undefined))).toBeNull();
    expect(workspacesRule(parseWorkspaces("own", "make check"))).toContain("after which `make check` fails");
  });
});
