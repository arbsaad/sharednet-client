// @vitest-environment node

import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "./api-client.ts";
import { DEFAULT_IMAGE, containerName, openingPrompt, parseAgents, runGoal, type DockerRunner } from "./goal-run.ts";
import { DEFAULT_MODULES } from "./modules/index.ts";
import { parseWorkspaces } from "./modules/workspaces.ts";

/**
 * `--workspaces own` (modules/workspaces.ts) in a whole run: a fake Docker, whose checks' container runs its git on this machine,
 * and whose overlay volumes are plain copies of the base (sim/<seat>).
 */

const ROOM = "rom_AbCdEfGhIj";
const AT = "2026-10-05T12:00:00.000Z";
const UNTIL = ["said /^DONE\\b/", "after 2h"];
const FLAGS = { loop: "self", restMs: 120_000, messageRouting: "mentions-only", mentionGate: true, saidBy: "all" } as const;
const member = (name: string) => `i_Seat${name.replace(/[^a-z0-9]/g, "")}`;
const line = (sequence: number, name: string, content: string) => ({ sequence, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT });
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

const cleanup: string[] = [];
afterEach(async () => {
  // --workspaces drive starts the drive and its daemons in the background: stop them by their folders first.
  for (const path of cleanup) spawnSync("pkill", ["-f", path]);
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const DRIVE_CODE = fileURLToPath(new URL("../drive", import.meta.url));
const python = spawnSync("python3", ["-c", "import sqlite3"]).status === 0;
const freePort = () => new Promise<number>((resolve) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});

/**
 * Two Codex seats with own workspaces against a fake Docker whose checks' container runs its git on this machine. `turn` is
 * what a seat's turn does in its copy; `parks` says whether that turn lasts until the run ends (and is cut short by it).
 */
async function ownRun(turn: (name: string, copy: string) => Promise<void>, parks: (name: string) => boolean = () => false, fails: (args: readonly string[]) => boolean = () => false, checks: [merge?: string, handIn?: string, on?: string] = [], kind: "own" | "drive" = "own") {
  const out = await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-"));
  const workspace = await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-ws-"));
  cleanup.push(out, workspace, `${workspace}.seats`);
  git(workspace, "init", "-q", "-b", "main");
  await writeFile(join(workspace, "f.txt"), "one\ntwo\n");
  git(workspace, "add", "-A");
  git(workspace, "commit", "-q", "-m", "base");
  const seats = parseAgents(["codex:gpt-5.6-luna", "codex:gpt-5.6-luna"]);
  // --workspaces drive: the checks' container's CLI folder and drive folder are this checkout's and the record's; its port a free one.
  const port = kind === "drive" ? await freePort() : 0;
  const drive = (script: string) => kind !== "drive" ? script : script.replaceAll("'/opt/sharednet/drive'", `'${DRIVE_CODE}'`).replaceAll("'/drive/", `'${out}/drive/`).replaceAll("127.0.0.1:7700", `127.0.0.1:${port}`).replaceAll("--port 7700", `--port ${port}`);
  const parked: Array<() => void> = [];
  const calls: string[][] = [];
  const requests: string[] = [];
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const docker: DockerRunner = async (args, options = {}) => {
    calls.push([...args]);
    if (fails(args)) return { code: 1, stdout: "", stderr: "no room for it" };
    const group = args[0] === "exec" ? args.find((arg) => arg.startsWith(containerName(ROOM))) ?? "?" : "runner";
    const name = seats.find((seat) => group === containerName(ROOM, seat.name))?.name ?? "";
    const command = args[0] === "exec" ? args.slice(args.indexOf(group) + 1) : [];
    if (args[0] === "stop") for (const go of parked.splice(0)) go();
    const local = (script: string) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => execFile("sh", ["-c", script], (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr })));
    const seatsDir = `${workspace}.seats`;
    // The base, copied once from the workspace; an overlay volume, a copy of the base; the layers removed at the end.
    if (args[0] === "run" && args.includes("--rm") && args.includes("cp")) return local(`cp -a '${workspace}'/. '${seatsDir}/.base'/`);
    if (args[0] === "volume" && args[1] === "create") {
      const seat = args.at(-1)!.replace(`${containerName(ROOM)}-`, "").replace(/-workspace$/u, "");
      return local(`mkdir -p '${seatsDir}/sim/${seat}' && cp -a '${seatsDir}/.base'/. '${seatsDir}/sim/${seat}'/`);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("find")) return local(`find '${seatsDir}' -mindepth 1 -delete`);
    // The checks' container: its /workspace and /seats/<seat> are the test's directories.
    if (group === containerName(ROOM) && command[0] === "sh") return local(drive(command[2]!.replaceAll("'/workspace'", `'${workspace}'`).replaceAll("'/seats/", `'${seatsDir}/sim/`)));
    if (command[1] === "join") return ok(JSON.stringify({ member_id: member(name) }));
    if (command.includes("codex")) {
      await turn(name, join(`${workspace}.seats`, "sim", name));
      options.onLine?.(JSON.stringify({ type: "thread.started", thread_id: `thread-${name}` }));
      if (parks(name)) {
        await new Promise<void>((resolve) => parked.push(resolve));
        return { code: 137, stdout: "", stderr: "" };
      }
      options.onLine?.(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1_000, cached_input_tokens: 800, output_tokens: 100 } }));
      return ok();
    }
    if (command[1] !== "wait") return ok();
    await new Promise<void>((resolve) => parked.push(resolve));
    return { code: 137, stdout: "", stderr: "" };
  };
  const goal = { message_id: "msg_goal000001", sequence: 1, until: UNTIL, started_at: AT, ended_by: null };
  let said = false;
  const client = {
    async request(method: string, path: string, token: string, body?: unknown) {
      if (method !== "GET") requests.push(JSON.stringify([method, path, token, body ?? null]));
      if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: "open", goal }, memberships: [] };
      if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
      if (!path.startsWith(`/rooms/${ROOM}/wait?`)) return { message: {} };
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { items: said || parked.length < 2 ? [] : (said = true) && [line(3, "codex-1", "DONE"), line(4, "codex-2", "DONE")] };
    },
  } as unknown as ApiClient;
  const modules = { ...DEFAULT_MODULES, workspaces: parseWorkspaces(kind, ...(kind === "own" ? checks : [undefined])) };
  const ran = await runGoal(client, "sni_owner-seat", "snk_owner-key", {
    plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "login", file: "/Users/someone/.codex/auth.json" }, claudeAuth: null },
    roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: UNTIL, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true, modules,
    codeProvenance: { clientCommit: "c".repeat(40), runnerCommit: "c".repeat(40), sourceWorktreeDirty: false, packageVersion: "0.1.17", packageManifestSha256: "1".repeat(64), entrySha256: "2".repeat(64), codeTreeSha256: "3".repeat(64) },
    ...FLAGS,
  }, { docker, now: () => new Date(AT), sleep: () => new Promise((resolve) => setTimeout(resolve, 1)), snapshot: null, stderr: () => undefined }).then(() => null, (error: unknown) => error);
  if (ran !== null) return { workspace, seats, calls, merges: [], told: [], modules, error: ran };
  const merges = (await readFile(join(out, "merges.ndjson"), "utf8")).split("\n").filter(Boolean).map((entry) => JSON.parse(entry) as { seat: string; turn: number; outcome: string; total_ms: number; commit?: true; output: string });
  const told = requests.filter((request) => request.includes("/owner-messages")).map((request) => (JSON.parse(request)[3] as { content: string; as: string }));
  return { workspace, out, seats, calls, merges, told, modules, error: null };
}

describe("goal run --workspaces own", () => {
  it("mounts each seat's own copy, merges each turn into the workspace, tells a seat alone of a conflict, and keeps every seat's last state", async () => {
    // Each seat's first turn changes the same line of the same file in its own copy.
    const { workspace, seats, calls, merges, told, modules } = await ownRun((name, copy) => writeFile(join(copy, "f.txt"), `one\ntwo by ${name}\n`));
    // Each seat's workspace is an overlay volume over one base; its container mounts it, and the checks' container every one.
    const volume = (name: string) => `${containerName(ROOM, name)}-workspace`;
    expect(calls.filter((args) => args[0] === "volume" && args[1] === "create").map((args) => args.slice(2))).toEqual(["codex-1", "codex-2"].map((name) => [
      "--driver", "local", "--opt", "type=overlay", "--opt", "device=overlay", "--opt", `o=lowerdir=${workspace}.seats/.base,upperdir=${workspace}.seats/${name}/upper,workdir=${workspace}.seats/${name}/work`, volume(name),
    ]));
    const runs = calls.filter((args) => args[0] === "run");
    // The base and the upper layers are the seats' user's before anything is copied into them.
    const handed = runs.findIndex((args) => args.includes("chown"));
    expect(runs[handed]!.slice(0, 4)).toEqual(["run", "--rm", "--user", "root"]);
    expect(runs[handed]!.slice(-3)).toEqual(["/seats/.base", "/seats/codex-1/upper", "/seats/codex-2/upper"]);
    expect(handed).toBeLessThan(runs.findIndex((args) => args.includes("cp")));
    expect(runs.find((args) => args.includes(containerName(ROOM, "codex-1")))).toContain(`${volume("codex-1")}:/workspace`);
    expect(runs.find((args) => args.includes(containerName(ROOM)))).toEqual(expect.arrayContaining([`${workspace}:/workspace`, `${volume("codex-1")}:/seats/codex-1`, `${volume("codex-2")}:/seats/codex-2`]));
    expect(calls.find((args) => args[0] === "volume" && args[1] === "rm")).toEqual(["volume", "rm", "--force", volume("codex-1"), volume("codex-2")]);
    // One turn went in; the other conflicted, was undone, and was told to its seat alone, by name.
    const first = merges.slice(0, 2).sort((a, b) => a.outcome.localeCompare(b.outcome));
    expect(first.map((merge) => merge.outcome)).toEqual(["conflict", "merged"]);
    expect(first.every((merge) => merge.total_ms >= 0)).toBe(true);
    const [loser, winner] = [first[0]!.seat, first[1]!.seat];
    expect(await readFile(join(workspace, "f.txt"), "utf8")).toBe(`one\ntwo by ${winner}\n`);
    expect(told).toHaveLength(1);
    expect(told[0]!.as).toBe("runner");
    expect(told[0]!.content).toMatch(new RegExp(`^@${loser} your turn 1 was not merged into the team's workspace: it conflicts with what is there in f\\.txt`, "u"));
    // At the end every seat's last turn is merged once more (the loser's still conflicts), its last state is kept, the layers go.
    expect(merges.slice(2).map((merge) => [merge.seat, merge.outcome]).sort()).toEqual([[loser, "conflict"], [winner, "nothing"]].sort());
    expect(git(workspace, "show", `refs/seats/${loser}:f.txt`)).toBe(`one\ntwo by ${loser}\n`);
    await expect(access(`${workspace}.seats`)).rejects.toThrow();
    // The checks' container is stopped last, after the final merges.
    const stops = calls.filter((args) => args[0] === "stop");
    expect(stops.at(-1)).toEqual(["stop", "--time", "5", containerName(ROOM)]);
    expect(stops[0]).not.toContain(containerName(ROOM));
    // The opening says where a seat's changes go.
    expect(openingPrompt({ seat: seats[0]!, seats, roomId: ROOM, goal: "g", goalSequence: 1, until: UNTIL, ...FLAGS, modules })).toContain("Your /workspace is your own copy of the team's.");
  }, 30_000);

  it("keeps every layer when the run fails before each seat's last state is kept", async () => {
    const { workspace, calls, error } = await ownRun(async () => undefined, () => false, (args) => args[0] === "run" && args.includes(containerName(ROOM, "codex-2")));
    expect(String(error)).toContain("codex-2's container did not start");
    expect(calls.some((args) => args.includes("find"))).toBe(false);
    expect(calls.find((args) => args[0] === "volume" && args[1] === "rm")).toBeDefined();
    await access(join(`${workspace}.seats`, "codex-1", "upper"));
  }, 30_000);

  it("keeps a turn the end of the run cuts short with its seat, and merges none of it", async () => {
    const { workspace, merges } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), `half of ${name}\n`), (name) => name === "codex-2");
    expect(merges.map((merge) => [merge.seat, merge.turn, merge.outcome])).toEqual([["codex-1", 1, "merged"], ["codex-1", 1, "nothing"], ["codex-2", 1, "cut"]]);
    expect(git(workspace, "diff", "--name-only", "HEAD~1")).toBe("codex-1.txt\n");
    expect(git(workspace, "show", "refs/seats/codex-2:codex-2.txt")).toBe("half of codex-2\n");
  }, 30_000);

  it("with a merge check, merges a turn the end cuts short too, and undoes at the end what the hand-in check fails on", async () => {
    const { workspace, merges } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), `half of ${name}\n`), (name) => name === "codex-2", () => false, ["test ! -e broken", "test ! -e codex-1.txt"]);
    expect(merges.map((merge) => [merge.seat, merge.turn, merge.outcome])).toEqual([["codex-1", 1, "merged"], ["codex-1", 1, "nothing"], ["codex-2", 1, "merged"], ["codex-1", 1, "undone"], ["runner", 0, "handed_in"]]);
    expect(git(workspace, "ls-files")).toBe("codex-2.txt\nf.txt\n");
    expect(git(workspace, "show", "refs/seats/codex-1:codex-1.txt")).toBe("half of codex-1\n");
  }, 30_000);

  it("does not keep a seat waiting for its merge: it goes on while the check runs", async () => {
    // The merge check passes only once both seats have gone on to wait for messages.
    const flags = await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-flags-"));
    cleanup.push(flags);
    const waits = new Set<string>();
    const { merges } = await ownRun((name, copy) => writeFile(join(copy, `${name}.txt`), name), () => false, (args) => {
      if (args.includes("wait") && waits.add(args.find((arg) => arg.startsWith(`${containerName(ROOM)}-`))!).size === 2) writeFileSync(join(flags, "both"), "");
      return false;
    }, [`while [ ! -e '${flags}/both' ]; do sleep 0.02; done`]);
    expect(merges.slice(0, 2).map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
  }, 30_000);

  it("with --merge-on commit, merges what a seat commits while its turn still runs", async () => {
    // codex-2 commits a piece and waits, in its first turn, until that piece is in the team's workspace; then the end cuts its turn short.
    const { merges } = await ownRun(async (name, copy) => {
      if (name === "codex-1") return;
      await writeFile(join(copy, "piece.txt"), "whole\n");
      git(copy, "add", "-A");
      git(copy, "commit", "-q", "-m", "piece");
      const team = copy.replace(/\.seats\/.*$/u, "");
      while (!git(team, "ls-files").includes("piece.txt")) await new Promise((resolve) => setTimeout(resolve, 20));
    }, (name) => name === "codex-2", () => false, [undefined, undefined, "commit"]);
    expect(merges.filter((merge) => merge.seat === "codex-2").map((merge) => [merge.turn, merge.outcome, merge.commit ?? false])).toEqual([[1, "merged", true], [1, "cut", false]]);
  }, 30_000);

  it("with --merge-on commit, looks for new commits while earlier ones are still being checked", async () => {
    const flags = await mkdtemp(join(tmpdir(), "sharednet-goal-workspaces-flags-"));
    cleanup.push(flags);
    const { merges } = await ownRun(async (name, copy) => {
      if (name === "codex-1") return;
      await writeFile(join(copy, "piece.txt"), "whole\n");
      git(copy, "add", "-A");
      git(copy, "commit", "-q", "-m", "piece");
      while (!existsSync(join(flags, "again"))) await new Promise((resolve) => setTimeout(resolve, 20));
    }, () => false, (args) => {
      // The check of the first commit passes only once the runner has looked again.
      if (args.at(-1)?.includes("rev-parse -q --verify HEAD || echo none") && existsSync(join(flags, "checking"))) writeFileSync(join(flags, "again"), "");
      return false;
    }, [`touch '${flags}/checking'; while [ ! -e '${flags}/again' ]; do sleep 0.02; done`, undefined, "commit"]);
    expect(merges.find((merge) => merge.commit)).toMatchObject({ seat: "codex-2", outcome: "merged" });
  }, 30_000);
});

describe.skipIf(!python)("goal run --workspaces drive", () => {
  /** Both seats' first turns write before either ends: under the drive a copy takes in what lands while its turn runs. */
  const together = (write: (name: string) => string) => {
    let written = 0;
    let both: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => (both = resolve));
    return async (name: string, copy: string) => {
      if (written >= 2) return;
      await writeFile(join(copy, "f.txt"), write(name));
      if ((written += 1) === 2) both();
      await ready;
    };
  };

  it("gives the checks' container the drive, lands each turn file by file, tells a seat alone of the same lines, and leaves main the drive's head", async () => {
    // Each seat's first turn changes the same line of f.txt.
    const { workspace, out, seats, calls, merges, told, modules, error } = await ownRun(together((name) => `one\ntwo by ${name}\n`), () => false, () => false, [], "drive");
    expect(error).toBeNull();
    const runs = calls.filter((args) => args[0] === "run");
    expect(runs.find((args) => args.includes(containerName(ROOM)))).toEqual(expect.arrayContaining([`${workspace}:/workspace`, "/opt/cli:/opt/sharednet:ro", `${out}/drive:/drive`]));
    // One turn landed; the other met it on the same line, landed nothing, and was told alone.
    const first = merges.slice(0, 2).sort((a, b) => a.outcome.localeCompare(b.outcome));
    expect(first.map((merge) => merge.outcome)).toEqual(["conflict", "merged"]);
    const [loser, winner] = [first[0]!.seat, first[1]!.seat];
    expect(told).toHaveLength(1);
    expect(told[0]!.content).toMatch(new RegExp(`^@${loser} your turn 1 did not land: it conflicts with what someone else landed meanwhile in f\\.txt\\. Nothing of the turn landed\\.`, "u"));
    // Main holds what landed, committed, once the run ends; the drive's database is in the record.
    expect(await readFile(join(workspace, "f.txt"), "utf8")).toBe(`one\ntwo by ${winner}\n`);
    // At the end the loser's copy still holds the markers, which do not land; the winner has nothing left.
    expect(merges.slice(2).map((merge) => [merge.seat, merge.outcome]).sort()).toEqual([[loser, "refused"], [winner, "nothing"]].sort());
    expect(git(workspace, "log", "--format=%s", "-1").trim()).toBe("The drive as the run ended");
    await access(join(out, "drive", "drive.db"));
    expect(openingPrompt({ seat: seats[0]!, seats, roomId: ROOM, goal: "g", goalSequence: 1, until: UNTIL, ...FLAGS, modules })).toContain("lands when your next turn ends");
  }, 30_000);

  it("merges turns that changed different lines of one file", async () => {
    const { workspace, merges, told } = await ownRun(together((name) => name === "codex-1" ? "one by codex-1\ntwo\n" : "one\ntwo by codex-2\n"), () => false, () => false, [], "drive");
    expect(merges.slice(0, 2).map((merge) => merge.outcome)).toEqual(["merged", "merged"]);
    expect(merges.slice(0, 2).some((merge) => merge.output === "merged with others' landings: f.txt")).toBe(true);
    expect(told).toEqual([]);
    expect(await readFile(join(workspace, "f.txt"), "utf8")).toBe("one by codex-1\ntwo by codex-2\n");
  }, 30_000);
});
