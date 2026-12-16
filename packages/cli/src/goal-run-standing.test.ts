// @vitest-environment node

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "./api-client.ts";
import { goalWatch } from "./goal.ts";
import { DEFAULT_IMAGE, containerName, openingPrompt, parseAgents, restPrompt, runGoal, wakePrompt, type DockerRunner, type GoalRunInput } from "./goal-run.ts";
import { ClaimBoard } from "./modules/standing.ts";

/**
 * `--said-by all` claims (modules/standing.ts). `--claims literal`: a run with the SWE-sweep baseline flags is what it was on
 * 0bef803. Standing, the default: one test per behaviour.
 * The run's pin moved once, on 2026-12-10, for D3 as amended (`-c features.plugins=false` on every Codex turn); with that argument taken out,
 * the run is character for character the one pinned before.
 */

const ROOM = "rom_AbCdEfGhIj";
const AT = "2026-10-05T12:00:00.000Z";
const UNTIL = ["said /^DONE\\b/", "after 2h"];
const FLAGS = { loop: "self", restMs: 120_000, messageRouting: "mentions-only", mentionGate: true, saidBy: "all" } as const;
const DONE = (text: string) => /^DONE\b/.test(text);
const member = (name: string) => `i_Seat${name.replace(/[^a-z0-9]/g, "")}`;
const line = (sequence: number, name: string, content: string) => ({ sequence, content, sender: { member_id: member(name), name }, sender_instance_id: member(name), created_at: AT });

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), "sharednet-goal-standing-"));
  cleanup.push(directory);
  return directory;
}

/** Two Codex seats against a fake Docker and service: the script says what each turn does, what each wait returns, and what the Room says. */
async function run(input: Partial<GoalRunInput>, now: () => Date, script: { turn?: (name: string, n: number) => Promise<void>; wait: (name: string, n: number) => Promise<object | null>; lines: (after: number, parked: number) => Promise<unknown[]> }) {
  const [out, workspace] = [await temporary(), await temporary()];
  const seats = parseAgents(["codex:gpt-5.6-luna", "codex:gpt-5.6-luna"]);
  const parked: Array<() => void> = [];
  const counts = new Map<string, number>();
  const next = (key: string) => { counts.set(key, (counts.get(key) ?? 0) + 1); return counts.get(key)!; };
  const calls: Array<{ group: string; args: readonly string[]; env: Record<string, string>; input?: string }> = [];
  const [requests, logged]: [string[], string[]] = [[], []];
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const docker: DockerRunner = async (args, options = {}) => {
    const group = args[0] === "exec" ? args.find((arg) => arg.startsWith(containerName(ROOM))) ?? "?" : "runner";
    calls.push({ group, args, env: options.env ?? {}, ...(options.input === undefined ? {} : { input: options.input }) });
    const name = seats.find((seat) => group === containerName(ROOM, seat.name))?.name ?? "";
    const command = args[0] === "exec" ? args.slice(args.indexOf(group) + 1) : [];
    if (args[0] === "stop") for (const go of parked.splice(0)) go();
    if (command[1] === "join") return ok(JSON.stringify({ member_id: member(name) }));
    if (command.includes("codex")) {
      const n = next(`turn ${name}`);
      await script.turn?.(name, n);
      for (const event of [{ type: "thread.started", thread_id: `thread-${name}` }, { type: "turn.completed", usage: { input_tokens: 1_000 * n, cached_input_tokens: 800 * n, output_tokens: 100 * n } }]) options.onLine?.(JSON.stringify(event));
      return ok();
    }
    if (command[1] !== "wait") return ok();
    const wake = await script.wait(name, next(`wait ${name}`));
    if (wake) return ok(JSON.stringify(wake));
    await new Promise<void>((resolve) => parked.push(resolve));
    return { code: 137, stdout: "", stderr: "" };
  };
  const goal = { message_id: "msg_goal000001", sequence: 1, until: UNTIL, started_at: AT, ended_by: null };
  const client = {
    async request(method: string, path: string, token: string, body?: unknown) {
      if (method !== "GET") requests.push(JSON.stringify([method, path, token, body ?? null]));
      if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, type: "board", state: "open", goal }, memberships: [] };
      if (method === "POST" && path === `/rooms/${ROOM}/close`) return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
      if (!path.startsWith(`/rooms/${ROOM}/wait?`)) return { message: {} };
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { items: await script.lines(Number(/after=(\d+)/.exec(path)![1]), parked.length) };
    },
  } as unknown as ApiClient;
  const result = await runGoal(client, "sni_owner-seat", "snk_owner-key", {
    plan: { image: DEFAULT_IMAGE, agents: seats, workspace, cli: { root: "/opt/cli", entry: "src/main.ts" }, codexAuth: { kind: "login", file: "/Users/someone/.codex/auth.json" }, claudeAuth: null },
    roomId: ROOM, inviteToken: "rit_invite", goal: "Find and fix the bugs.", goalSequence: 1, until: UNTIL, baseUrl: "http://127.0.0.1:3117", out, checkEveryMs: 60_000, quietChecks: true,
    codeProvenance: { clientCommit: "c".repeat(40), runnerCommit: "c".repeat(40), sourceWorktreeDirty: false, packageVersion: "0.1.17", packageManifestSha256: "1".repeat(64), entrySha256: "2".repeat(64), codeTreeSha256: "3".repeat(64) },
    ...input,
  }, { docker, now, sleep: async () => undefined, stderr: (text) => logged.push(text) });
  const file = (name: string) => readFile(join(out, name), "utf8").catch(() => "(none)");
  const sorted = async (name: string) => (await file(name)).split("\n").filter(Boolean).sort().join("\n");
  const text = [
    ...[...new Set(calls.map((call) => call.group))].sort().map((group) => `## docker ${group}\n${calls.filter((call) => call.group === group).map(({ args, env, input: given }) => JSON.stringify({ args, env, given })).join("\n")}`),
    `## requests\n${requests.join("\n")}`, `## log\n${logged.join("")}`, `## result\n${JSON.stringify(result)}`,
    ...await Promise.all(["episode.json", "claims.ndjson", "room.ndjson"].map(async (name) => `## ${name}\n${await file(name)}`)),
    ...await Promise.all(["wakes.ndjson", "routing.ndjson"].map(async (name) => `## ${name}\n${await sorted(name)}`)),
  ].join("\n\n").split(out).join("<out>").split(workspace).join("<workspace>").replace(/"snapshots":\s*\d+/g, '"snapshots":"<n>"');
  return { result, calls, file, text };
}

describe("goal run --claims literal", () => {
  // Pinned again on 2026-12-03: the opening teaches `sharednet say - --json <<'EOF'` in place of `say "…" --json`.
  // Before and after, the run differs only in those lines and the record's hashes of the prompts.
  it("is what it was on 0bef803: a run with the SWE-sweep baseline flags, and its prompts", async () => {
    let said = false;
    const { text } = await run({ ...FLAGS, claims: "literal" }, () => new Date(AT), {
      wait: async (_name, n) => (n === 1 ? { wake_id: "wk_1", fired: ["message"], from: 1, through: 2, events: [], messages: [{ sequence: 2, content: "@all split it", sender: { member_id: "i_other", name: "someone" } }] } : null),
      // Once both seats wait: codex-1 claims, says something else (which withdraws it), codex-2 claims, codex-1 claims again.
      lines: async (_after, parked) => (said || parked < 2 ? [] : (said = true) && [line(3, "codex-1", "DONE: parser"), line(4, "codex-1", "@codex-2 looks fine"), line(5, "codex-2", "DONE: lexer"), line(6, "codex-1", "DONE again")]),
    });
    if (process.env.SHAREDNET_PRINT_PINS) console.log(`PIN run: ${createHash("sha256").update(text).digest("hex")}`);
    expect(createHash("sha256").update(text).digest("hex")).toBe("24e671a2f17072066e5209c291d6fb1efa23c1c779e48e60e06f31dedf425fc9");
    const seats = parseAgents(["codex:gpt-5.6-luna", "codex:gpt-5.6-luna", "codex:gpt-6-astra"]);
    const prompts = [
      openingPrompt({ seat: seats[0]!, seats, roomId: ROOM, goal: "Find and fix the bugs.", goalSequence: 1, until: UNTIL, ...FLAGS }),
      openingPrompt({ seat: seats[2]!, seats, roomId: ROOM, goal: "Find and fix the bugs.", goalSequence: 1, until: ["said DONE", "after 2h"], saidBy: "all" }),
      openingPrompt({ seat: seats[1]!, seats, roomId: ROOM, goal: "Find and fix the bugs.", goalSequence: 1, until: UNTIL, messageRouting: "mentions-only", loop: "self", restMs: 120_000 }),
      wakePrompt({ wake_id: "wk_1", fired: ["message"], messages: [{ sequence: 7, content: "@all I take the parser", sender: { name: "codex-2" } }], events: [], from: 6, through: 7 }),
      restPrompt({ wake_id: "wk_2", fired: ["after 120s"], messages: [], events: [], from: 7, through: 9 }, 2),
    ];
    expect(createHash("sha256").update(JSON.stringify(prompts)).digest("hex")).toBe("c08239a72f198bbde041c1f7716d155afbe7b177c900071895e19538463b84c7");
  });
});

describe("goal run --said-by all: claims stand", () => {
  const from = (member_id: string, content: string) => ({ content, sender_instance_id: member_id });

  it("keeps a claim standing when its seat says something else", () => {
    const board = new ClaimBoard([{ name: "codex-1", member_id: "A" }]);
    board.see(from("A", "DONE: parser"), DONE);
    expect(board.see(from("A", "@codex-2 your lexer looks fine"), DONE)).toBeNull();
    expect(board.stands("codex-1")).toBe(true);
  });

  it("takes a claim back on NOT followed by the claim", () => {
    const board = new ClaimBoard([{ name: "codex-1", member_id: "A" }]);
    board.see(from("A", "DONE: parser"), DONE);
    expect(board.see(from("A", "NOT DONE: nested ifs still fail"), DONE)).toBe("withdraw");
    expect(board.stands("codex-1")).toBe(false);
  });

  it("does not wait for a seat that never joined, as claimsByAll does not", () => {
    const board = new ClaimBoard([{ name: "codex-1", member_id: "A" }, { name: "codex-2", member_id: null }]);
    board.see(from("A", "DONE"), DONE);
    expect(board.allStand()).toBe(true);
  });

  it("ends only once every claim stands and no turn has run for a while", async () => {
    const out = await temporary();
    const pages = [[line(2, "codex-1", "DONE: parser")], [line(3, "codex-2", "DONE: lexer")]];
    const goal = { message_id: "msg_goal000001", sequence: 1, until: UNTIL, started_at: AT, ended_by: null };
    const client = {
      async request(method: string, path: string, _token: string, body?: unknown) {
        if (method === "GET" && path === `/rooms/${ROOM}`) return { room: { id: ROOM, state: "open", goal }, memberships: [] };
        if (method === "GET") return { items: pages.shift() ?? [] };
        return { room: { state: "closed", goal: { ...goal, ended_by: { ...(body as object), at: AT } } } };
      },
    } as unknown as ApiClient;
    const board = new ClaimBoard([{ name: "codex-1", member_id: member("codex-1") }, { name: "codex-2", member_id: member("codex-2") }]);
    let looks = 0;
    let tick = Date.parse(AT);
    const standing = { board, quiet: () => (looks += 1) > 3 };
    const result = await goalWatch(client, "sni_member", "snk_owner", { roomId: ROOM, workspace: out, out, checkEveryMs: 60_000, quietChecks: true, claimsByAll: [member("codex-1"), member("codex-2")], standing }, { now: () => new Date((tick += 5_000)), sleep: async () => undefined, snapshot: null });
    expect([looks, result.ended_by?.trigger, result.ended_by?.detail]).toEqual([4, "said /^DONE\\b/", "all 2 agents: DONE: lexer"]);
  });

  it("by default, rests a seat whose claim stands: @all and its own rest do not wake it; a line naming it does, with only that line and a count of the others", async () => {
    const said: unknown[] = [];
    let seen = 1;
    const seenThrough = async (sequence: number) => { while (seen < sequence) await new Promise((resolve) => setTimeout(resolve, 1)); };
    const say = async (sequence: number, name: string, content: string) => { said.push(line(sequence, name, content)); await seenThrough(sequence); };
    const wake = (id: string, fired: string[], from: number, through: number, messages: unknown[]) => ({ wake_id: id, fired, from, through, events: [], messages });
    let tick = Date.parse(AT);
    const { result, calls, file } = await run(FLAGS, () => new Date((tick += 1_000)), {
      turn: async (name, n) => {
        if (name === "codex-1") await (n === 1 ? say(2, "codex-1", "DONE: parser fixed") : say(5, "codex-1", "yes, nested ifs are covered"));
        if (name === "codex-2" && n === 1) { await seenThrough(2); await say(3, "codex-2", "@all I take the lexer"); }
        if (name === "codex-2" && n === 2) await say(4, "codex-2", "@codex-1 does the parser fix cover nested ifs?");
        if (name === "codex-2" && n === 3) await say(6, "codex-2", "DONE: lexer");
      },
      wait: async (name, n) => {
        if (name === "codex-1" && n <= 2) { await seenThrough(n + 2); return n === 1 ? wake("wk_all", ["message"], 1, 3, [said[1]]) : wake("wk_named", ["message"], 3, 4, [said[2]]); }
        if (name === "codex-2" && n === 1) return wake("wk_rest", ["after 118s"], 1, 3, [said[0]]);
        if (name === "codex-2" && n === 2) { await seenThrough(5); return wake("wk_rest2", ["after 100s"], 4, 5, [said[3]]); }
        return null;
      },
      // The watcher asks again only once it has read every line through `after`: only then has the board seen them.
      lines: async (after) => { seen = Math.max(seen, after); return said.filter((item) => (item as { sequence: number }).sequence > after); },
    });
    const mine = calls.filter((call) => call.group === containerName(ROOM, "codex-1"));
    const turns = mine.filter((call) => call.args.includes("codex")).map((call) => call.input!);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toContain("Your claim then stands until you begin a message with NOT followed by your claim");
    expect(turns[1]).toBe("New in the Room since your last turn (#2 to #4):\n#4 codex-2: @codex-1 does the parser fix cover nested ifs?\n\nCarry on with the goal.\n\nYour claim stands. 1 other line was said while you rested; `sharednet read` shows them.");
    expect(mine.filter((call) => call.args.includes("wait")).some((call) => call.args.join(" ").includes("--on after"))).toBe(false);
    expect(JSON.parse(await file("episode.json"))).toMatchObject({ claims: "standing", held_wakes: { "codex-1": 1 } });
    const routing = (await file("routing.ndjson")).split("\n").filter(Boolean).map((entry) => JSON.parse(entry));
    expect(routing.filter((entry) => entry.claim_stands).map((entry) => [entry.wake_id, entry.model_wake])).toEqual([["wk_all", false], ["wk_named", true]]);
    expect(result.ended_by).toMatchObject({ trigger: "said /^DONE\\b/", detail: "all 2 agents: DONE: lexer" });
  });
});
