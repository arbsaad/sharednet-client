import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DriveWorkspaces } from "./drive.ts";
import { parseWorkspaces, workspacesRule, type Shell } from "./workspaces.ts";

const CODE = fileURLToPath(new URL("../../drive", import.meta.url));
const python = spawnSync("python3", ["-c", "import sqlite3"]).status === 0;

const cleanup: string[] = [];
afterEach(async () => {
  for (const root of cleanup.splice(0)) {
    // The drive and its daemons were started in the background, as in the checks' container: stop them by their folder.
    spawnSync("pkill", ["-f", root]);
    await rm(root, { recursive: true, force: true });
  }
});

/** The shell the runner uses, here this machine's own: the real drive on real folders. */
const sh: Shell = (script) => new Promise((resolve) => {
  execFile("sh", ["-c", script], (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }));
});
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
const freePort = () => new Promise<number>((resolve) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let tries = 0; tries < 100 && !done(value); tries += 1) {
    await new Promise((wait) => setTimeout(wait, 50));
    value = await read();
  }
  return value;
}

/** A workspace with a tracked file, an ignored built file, its seats' copies, and a drive over them. */
async function team(seats: readonly string[] = ["a", "b"]) {
  const root = await mkdtemp(join(tmpdir(), "sharednet-drive-"));
  cleanup.push(root);
  const main = join(root, "ws");
  await mkdir(join(main, "build"), { recursive: true });
  git(root, "init", "-q", "-b", "main", main);
  await writeFile(join(main, "f.txt"), "one\ntwo\nthree\nfour\nfive\nsix\n");
  await writeFile(join(main, ".gitignore"), "build/\n");
  await writeFile(join(main, "build", "tool"), "built\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "base");
  for (const seat of seats) execFileSync("sh", ["-c", `mkdir -p '${root}/seats/${seat}' && cp -a '${main}'/. '${root}/seats/${seat}'/`]);
  let clock = 0;
  const workspaces = new DriveWorkspaces(sh, { main, seats: join(root, "seats"), code: CODE, data: join(root, "drive") }, seats, { now: () => (clock += 10), port: await freePort() });
  await workspaces.prepare();
  const read = (seat: string, file = "f.txt") => readFile(join(workspaces.copy(seat), file), "utf8").catch(() => null);
  return { main, root, workspaces, read };
}

describe("--workspaces drive (parsing)", () => {
  it("is asked for by name, and takes no merge check", () => {
    expect(parseWorkspaces("drive", undefined)).toEqual({ kind: "drive", mergeCheck: null });
    expect(() => parseWorkspaces("drive", "make test")).toThrow(/--workspaces own/);
    expect(workspacesRule(parseWorkspaces("drive", undefined))).toMatch(/<<<<<<< head/);
  });
});

describe("--workspaces drive (turns)", () => {
  it("starts a seat's next turn only when its last turn has landed, since the runner does not wait for a landing", async () => {
    let release = () => {};
    const landed = new Promise<void>((done) => { release = done; });
    const sh: Shell = async (command) => {
      if (command.includes(" land ")) await landed;
      return { code: 0, stdout: JSON.stringify({ ok: true, landed: 1, files: ["f.txt"], merged: [] }), stderr: "" };
    };
    const workspaces = new DriveWorkspaces(sh, { main: "/m", seats: "/s", code: "/c", data: "/d" }, ["a", "b"], { now: () => 0 });
    const merge = workspaces.give("a", 1);
    let next = false;
    const takenIn = workspaces.takeIn("a").then(() => { next = true; });
    expect(await workspaces.takeIn("b")).toBeNull();
    await new Promise((done) => setTimeout(done, 20));
    expect(next).toBe(false);
    release();
    await takenIn;
    expect(next).toBe(true);
    expect((await merge).outcome).toBe("merged");
  });
});

describe.skipIf(!python)("--workspaces drive", { timeout: 30_000 }, () => {
  it("lands a turn's changes, which the other copies take in without a turn of their own, and main only when the run ends", async () => {
    const { main, workspaces, read } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "ONE\ntwo\nthree\nfour\nfive\nsix\n");
    await writeFile(join(workspaces.copy("a"), "new.txt"), "new\n");
    const merge = await workspaces.give("a", 1);
    expect([merge.outcome, merge.files.sort()]).toEqual(["merged", ["f.txt", "new.txt"]]);
    expect(await until(() => read("b"), (text) => text?.startsWith("ONE") ?? false)).toBe("ONE\ntwo\nthree\nfour\nfive\nsix\n");
    expect(await until(() => read("b", "new.txt"), (text) => text !== null)).toBe("new\n");
    expect(await workspaces.takeIn("b")).toBeNull();
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("one\ntwo\nthree\nfour\nfive\nsix\n");
    await workspaces.finish(["a", "b"]);
    expect(await readFile(join(main, "f.txt"), "utf8")).toBe("ONE\ntwo\nthree\nfour\nfive\nsix\n");
    expect(git(main, "status", "--porcelain")).toBe("");
    expect(git(main, "log", "--format=%s", "-1").trim()).toBe("The drive as the run ended");
  });

  it("merges two turns that changed different lines of one file, and says the second was merged", async () => {
    const { workspaces, read } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "ONE\ntwo\nthree\nfour\nfive\nsix\n");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "one\ntwo\nthree\nfour\nfive\nSIX\n");
    expect((await workspaces.give("a", 1)).outcome).toBe("merged");
    const second = await workspaces.give("b", 1);
    expect([second.outcome, second.output]).toEqual(["merged", "merged with others' landings: f.txt"]);
    expect(await read("b")).toBe("ONE\ntwo\nthree\nfour\nfive\nSIX\n");
    expect(await until(() => read("a"), (text) => text?.endsWith("SIX\n") ?? false)).toBe("ONE\ntwo\nthree\nfour\nfive\nSIX\n");
    expect(workspaces.told(second)).toBeNull();
  });

  it("lands nothing of a turn that changed the same lines, marks them in that seat's copy alone, and lands it once settled", async () => {
    const { workspaces, read } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "ONE\ntwo\nthree\nfour\nfive\nsix\n");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "uno\ntwo\nthree\nfour\nfive\nsix\n");
    await writeFile(join(workspaces.copy("b"), "other.txt"), "b's\n");
    await workspaces.give("a", 1);
    const refused = await workspaces.give("b", 1);
    expect([refused.outcome, refused.files]).toEqual(["conflict", ["f.txt"]]);
    expect(workspaces.told(refused)).toMatch(/^@b your turn 1 did not land: .*f\.txt.*<<<<<<< head/s);
    expect(await read("b")).toMatch(/<<<<<<< head\n.*ONE.*=======\n.*uno.*>>>>>>> mine/s);
    // Nothing of the turn landed: a's copy has neither b's other file nor the markers.
    expect(await read("a", "other.txt")).toBeNull();
    expect(await read("a")).toBe("ONE\ntwo\nthree\nfour\nfive\nsix\n");
    // Markers left as they are do not land.
    expect((await workspaces.give("b", 2)).outcome).toBe("refused");
    await writeFile(join(workspaces.copy("b"), "f.txt"), "ONE uno\ntwo\nthree\nfour\nfive\nsix\n");
    const settled = await workspaces.give("b", 3);
    expect([settled.outcome, settled.files.sort()]).toEqual(["merged", ["f.txt", "other.txt"]]);
    expect(await until(() => read("a"), (text) => text?.startsWith("ONE uno") ?? false)).toBe("ONE uno\ntwo\nthree\nfour\nfive\nsix\n");
  });

  it("brings back a file a seat deleted while someone else changed it, and lands the deletion only once made again", async () => {
    const { workspaces, read } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "ONE\ntwo\nthree\nfour\nfive\nsix\n");
    await rm(join(workspaces.copy("b"), "f.txt"));
    await workspaces.give("a", 1);
    const refused = await workspaces.give("b", 1);
    expect([refused.outcome, refused.output]).toEqual(["conflict", "f.txt: deleted on one side, changed on the other"]);
    expect(workspaces.told(refused)).toContain("A file you deleted that they changed is back as they left it");
    expect(await read("b")).toBe("ONE\ntwo\nthree\nfour\nfive\nsix\n");
    expect((await workspaces.give("b", 2)).outcome).toBe("nothing");
    await rm(join(workspaces.copy("b"), "f.txt"));
    expect((await workspaces.give("b", 3)).outcome).toBe("merged");
    expect(await until(() => read("a"), (text) => text === null)).toBeNull();
  });

  it("keeps what .gitignore ignores and each seat's git its own", async () => {
    const { main, workspaces, read } = await team();
    await writeFile(join(workspaces.copy("a"), "build", "tool"), "rebuilt by a\n");
    await writeFile(join(workspaces.copy("a"), "f.txt"), "ONE\ntwo\nthree\nfour\nfive\nsix\n");
    git(workspaces.copy("a"), "commit", "-qam", "a's own commit");
    expect((await workspaces.give("a", 1)).files).toEqual(["f.txt"]);
    await until(() => read("b"), (text) => text?.startsWith("ONE") ?? false);
    expect(await read("b", "build/tool")).toBe("built\n");
    expect(git(workspaces.copy("b"), "log", "--format=%s").trim()).toBe("base");
    expect(git(workspaces.copy("a"), "status", "--porcelain")).toBe("");
    await workspaces.finish(["a", "b"]);
    expect(await readFile(join(main, "build", "tool"), "utf8")).toBe("built\n");
  });

  it("keeps a turn cut short in its seat's copy without landing it", async () => {
    const { workspaces, read } = await team();
    await writeFile(join(workspaces.copy("a"), "f.txt"), "ONE\ntwo\nthree\nfour\nfive\nsix\n");
    const kept = await workspaces.keep("a", 4);
    expect([kept.outcome, kept.files]).toEqual(["cut", ["f.txt"]]);
    await new Promise((wait) => setTimeout(wait, 300));
    expect(await read("b")).toBe("one\ntwo\nthree\nfour\nfive\nsix\n");
    expect((await workspaces.give("b", 1)).outcome).toBe("nothing");
  });
});
