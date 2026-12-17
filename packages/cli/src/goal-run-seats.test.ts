// @vitest-environment node

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ApiClient } from "./api-client.ts";
import { runCli } from "./cli.ts";
import { containerName, parseAgents, runGoal, type DockerRunner, type GoalRunInput } from "./goal-run.ts";
import { readResumeSource } from "./goal-resume.ts";
import { TurnSlots } from "./turn-slots.ts";

/** Who a run's seats are and how many work at once: `=<seat name>`, `--seats own`, `--active-turns`, and Gemini seats in a whole run. */

const ROOM = "rom_AbCdEfGhIj";
const AT = "2026-12-17T01:00:00.000Z";
const GOAL = { message_id: "msg_goal000001", sequence: 1, until: ["after 2h"], started_at: AT, ended_by: null };
const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), "sharednet-goal-seats-"));
  cleanup.push(directory);
  return directory;
}

type Call = { seat: string; command: readonly string[]; args: readonly string[]; env: Record<string, string>; input?: string };
type Answer = { code?: number; stdout?: string; lines?: object[] };
const session = (seat: string) => `${(seat.match(/\d+$/)?.[0] ?? "0").padStart(8, "0")}-1234-4234-8234-123456789abc`;
const begins = (seat: string) => ({ type: "init", session_id: session(seat) });
const works = (seat: string) => [begins(seat), { type: "result", status: "success", stats: { total_tokens: 16, input_tokens: 3, input: 1, cached: 2 } }];

/** A whole run of Gemini seats against a fake Docker and service. `turn` answers each turn; the goal ends once `over` says so. */
async function run(agents: string[], script: { turn: (seat: string, n: number, call: Call) => Promise<Answer> | Answer; over: () => boolean; stopped?: () => void; wakes?: number }, input: Partial<GoalRunInput> = {}) {
  const out = input.out ?? await temporary();
  const seats = parseAgents(agents);
  const calls: Call[] = [];
  const turns = new Map<string, number>();
  let clock = Date.parse(AT);
  const docker: DockerRunner = async (args, options = {}) => {
    const container = args.find((arg) => arg.startsWith(containerName(ROOM)));
    const seat = seats.find(({ name }) => container === containerName(ROOM, name))?.name ?? "";
    const command = args[0] === "exec" && container ? args.slice(args.indexOf(container) + 1) : [];
    const call = { seat, command, args, env: options.env ?? {}, ...(options.input === undefined ? {} : { input: options.input }) };
    calls.push(call);
    if (args[0] === "stop") script.stopped?.();
    let answer: Answer = {};
    if (command[0] === "sharednet" && command[1] === "join") answer = { stdout: JSON.stringify({ member_id: `i_${seat.replace(/-/g, "")}0000` }) };
    if (command[0] === "sharednet" && command[1] === "wait") answer = { stdout: JSON.stringify((script.wakes ?? 0) > 0 && script.wakes!-- ? { wake_id: `w${script.wakes}`, fired: ["message"], from: 2, through: 2, messages: [{ sequence: 2, content: "go on", sender: { member_id: "i_other000000", name: "other" } }] } : { fired: ["closed"], messages: [] }) };
    if (command[0] === "gemini" || command[0] === "codex") {
      turns.set(seat, (turns.get(seat) ?? 0) + 1);
      answer = await script.turn(seat, turns.get(seat)!, call);
    }
    for (const line of answer.lines ?? []) options.onLine?.(JSON.stringify(line));
    return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: "" };
  };
  const client = {
    async request(method: string, path: string) {
      const room = (over: boolean) => ({ room: { id: ROOM, state: over ? "closed" : "open", type: "board", goal: over ? { ...GOAL, ended_by: { trigger: "after 2h", at: AT } } : GOAL }, memberships: [] });
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (path.endsWith("/close")) return room(true);
      return method === "GET" && path === `/rooms/${ROOM}` ? room(script.over()) : { items: [] };
    },
  } as unknown as ApiClient;
  const result = await runGoal(client, "sni_runner", "snk_owner", {
    plan: { image: "synthetic:1", agents: seats, workspace: out, cli: { root: "/opt/synthetic", entry: "main.js" }, codexAuth: null, claudeAuth: null },
    roomId: ROOM, inviteToken: "rit_guests", goal: "Do it.", goalSequence: 1, until: GOAL.until, baseUrl: "https://www.sharednet.ai", out, checkEveryMs: 60_000, quietChecks: true, ...input,
  }, { docker, now: () => new Date((clock += 1_000)), sleep: () => new Promise((resolve) => setTimeout(resolve, 1)) });
  return { result, calls, out, episode: JSON.parse(await readFile(join(out, "episode.json"), "utf8")) as Record<string, unknown>, turns: calls.filter((call) => call.command[0] === "gemini" || call.command[0] === "codex") };
}

describe("--agent …=<seat name>", () => {
  it("names one seat and renames no other", () => {
    expect(parseAgents(["gemini:deepseek/deepseek-v4=deepseek-1", "gemini:qwen3.8-27b", "codex=lead"])).toEqual([
      { name: "deepseek-1", driver: "gemini", model: "deepseek/deepseek-v4" },
      { name: "gemini-2", driver: "gemini", model: "qwen3.8-27b" },
      { name: "lead", driver: "codex", model: null },
    ]);
  });

  it("refuses a name a container or the Room could not take, and one that is taken", () => {
    for (const name of ["", "Lead", "a b", "-a", "a/../b", "a".repeat(49), "all", "runner", "gateway"]) expect(() => parseAgents([`codex=${name}`]), name).toThrow();
    for (const pair of [["codex=lead", "gemini=lead"], ["codex", "gemini=codex-1"], ["gemini=codex-1", "codex"]]) expect(() => parseAgents(pair), pair.join(" ")).toThrow(/taken/u);
  });
});

describe("Gemini seats in a whole run", () => {
  it("get the prompt on stdin however long it is, the key by name alone, and a spend that adds up over their turns", async () => {
    // More than one command-line argument may hold on Linux (128 KB).
    const goal = `Read all of this. ${"x".repeat(200_000)}`;
    let over = false;
    const { result, calls, turns } = await run(["gemini:gemini-3.8-flash"], { over: () => over, turn: (seat) => ((over = true), { lines: works(seat) }) }, { goal });
    expect(turns).toHaveLength(1);
    expect(turns[0]!.input).toContain(goal);
    expect(Math.max(...calls.flatMap((call) => call.args.map((arg) => arg.length)))).toBeLessThan(10_000);
    expect(turns[0]!.args).toContain("GEMINI_API_KEY");
    expect(calls.find((call) => call.command[1] === "join")!.env).toEqual({ GEMINI_CLI: "1", SHAREDNET_INVITE_TOKEN: "rit_guests" });
    expect(result.agents[0]).toMatchObject({ session_id: session("gemini-1"), usage: { input: 1, cached: 2, output: 13 }, tokens: 14 });
  });

  it("start a new session when the provider refused the opening turn and the harness kept nothing to resume", async () => {
    let over = false;
    const { result, turns } = await run(["gemini"], {
      over: () => over,
      turn: (seat, n) => {
        if (n === 1) return { lines: [begins(seat), { type: "result", status: "error", error: { message: "503 overloaded" } }] };
        // What Gemini CLI 0.70.0 does: "Error resuming session: No previous sessions found for this project."
        if (n === 2) return { code: 42 };
        over = true;
        return { lines: works(seat) };
      },
    });
    expect(turns.map((call) => call.command.includes("--resume"))).toEqual([false, true, false]);
    expect(new Set(turns.map((call) => call.input)).size).toBe(1);
    expect(result.agents[0]).toMatchObject({ turns: 3, failed_turns: 2 });
  });
});

describe("--refused-model", () => {
  const filtered = (seat: string) => ({ lines: [begins(seat), { type: "result", status: "error", error: { message: "This content was flagged for possible cybersecurity risk. If you’re doing authorized security work, apply for access." } }] });
  const modelOf = (call: Call) => call.command[call.command.indexOf("--model") + 1];

  it("gives a turn refused twice in a row to the other model, in the same session with the same prompt, and the next turn back in a new one", async () => {
    let over = false;
    const { result, turns, episode, out } = await run(["codex:strong"], {
      over: () => over,
      wakes: 2,
      turn: (_seat, n) => {
        over = n > 4;
        // Codex reports a session's total, which starts again with a new session.
        const total = [0, 0, 0, 100, 10, 25][n]!;
        const thread = { type: "thread.started", thread_id: n < 4 ? "first" : "second" };
        if (n < 3) return { code: 1, lines: [thread, { type: "turn.failed", error: { message: "This content was flagged for possible cybersecurity risk." } }] };
        return { lines: [thread, { type: "item.completed", item: { type: "agent_message", text: `did ${n}` } }, { type: "turn.completed", usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 0 } }] };
      },
    }, { refusedModels: { codex: "cheap" } });
    expect(turns.map((call) => call.command[call.command.indexOf("-m") + 1])).toEqual(["strong", "strong", "cheap", "strong", "strong"]);
    expect(turns.map((call) => ["first", "second"].find((id) => call.command.includes(id)) ?? null)).toEqual([null, "first", "first", null, "second"]);
    const prompts = turns.map((call) => call.input!);
    expect(new Set(prompts.slice(0, 3)).size).toBe(1);
    // The new session starts with the opening, where the one before stopped, and what woke the seat.
    expect(prompts[3]!.startsWith(prompts[0]!)).toBe(true);
    expect(prompts[3]!.slice(prompts[0]!.length)).toMatch(/did 3[^]*go on/u);
    expect(prompts[4]).not.toContain("did ");
    expect((await readFile(join(out, "wakes.ndjson"), "utf8")).trim().split("\n").map((line) => (JSON.parse(line) as { model?: string }).model ?? null)).toEqual([null, null, "cheap", null, null]);
    expect(episode).toMatchObject({ refused_models: { codex: "cheap" } });
    expect(result.agents[0]).toMatchObject({ turns: 5, failed_turns: 2, session_id: "second", usage: { input: 125 }, health: { failures: { provider_filter: 2 } } });
  });

  /** Codex turns in order: `refused`, `broken` (the service), or what the agent says last. Which session each ran in: `s1`, then `s2`, … */
  const codexRun = async (wakes: number, ...answers: string[]) => {
    let [over, sessions] = [false, 0];
    const ran = await run(["codex:strong"], {
      over: () => over,
      wakes,
      turn: (_seat, n, call) => {
        over = n === answers.length;
        if (!call.command.includes("resume")) sessions += 1;
        const thread = { type: "thread.started", thread_id: `s${sessions}` }, failed = (message: string) => ({ code: 1, lines: [thread, { type: "turn.failed", error: { message } }] });
        const answer = answers[n - 1]!;
        if (answer === "refused") return failed("This content was flagged for possible cybersecurity risk.");
        if (answer === "broken") return failed("503 Service Unavailable");
        return { lines: [thread, { type: "item.completed", item: { type: "agent_message", text: answer } }, { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 0 } }] };
      },
    }, { refusedModels: { codex: "cheap" } });
    return { ...ran, asked: ran.turns.map((call) => `${call.command[call.command.indexOf("-m") + 1]} ${call.command.find((arg) => /^s\d$/u.test(arg)) ?? "new"}`) };
  };

  it("goes back to the seat's own model, with the turn still to do, when the other one cannot run", async () => {
    const { asked, turns } = await codexRun(1, "first words", "refused", "refused", "broken", "refused", "refused", "broken", "done");
    expect(asked).toEqual(["strong new", "strong s1", "strong s1", "cheap s1", "strong new", "strong s2", "cheap s2", "strong new"]);
    const [opening, wake] = [turns[0]!.input!, turns[1]!.input!];
    // The opening once, and what woke the seat, however often it starts again.
    for (const at of [4, 7]) expect(turns[at]!.input!.split(opening).length - 1).toBe(1);
    for (const at of [4, 7]) expect(turns[at]!.input!.endsWith(wake)).toBe(true);
  });

  it("keeps the session's id in the record when the run ends after the other model's turn", async () => {
    const { result } = await codexRun(0, "refused", "refused", "done");
    expect(result.agents[0]).toMatchObject({ session_id: "s1", usage: { input: 100 } });
  });

  it("counts only refusals in a row", async () => {
    const { asked } = await codexRun(0, "refused", "broken", "refused", "done");
    expect(asked).toEqual(["strong new", "strong s1", "strong s1", "strong s1"]);
  });

  it("is only for refusals by the filter, and for a seat that has another model", async () => {
    for (const [agent, answer] of [["gemini:strong", (seat: string) => ({ lines: [begins(seat), { type: "result", status: "error", error: { message: "503 overloaded" } }] })], ["gemini:cheap", filtered]] as const) {
      let over = false;
      const { turns, episode } = await run([agent], {
        over: () => over,
        turn: (seat, n) => {
          if (n < 4) return answer(seat);
          over = true;
          return { lines: works(seat) };
        },
      }, { refusedModels: { gemini: "cheap" } });
      expect(new Set(turns.map(modelOf))).toEqual(new Set([agent.slice(7)]));
      expect(episode.ended_by).toMatchObject({ trigger: "after 2h" });
    }
  });
});

describe("--active-turns", () => {
  const team = Array.from({ length: 40 }, () => "gemini");

  it("gives places in the order they were asked for, and lets everyone go once the run has ended", async () => {
    const slots = new TurnSlots(1);
    const order: number[] = [];
    const waiting = [1, 2, 3].map((n) => slots.take().then(() => order.push(n)));
    await waiting[0];
    slots.give();
    await waiting[1];
    expect(order).toEqual([1, 2]);
    slots.open();
    await Promise.all([...waiting, slots.take()]);
    expect(order).toEqual([1, 2, 3]);
  });

  it("runs no more turns at once than it allows, and every seat gets its turn", async () => {
    let [active, most] = [0, 0];
    const started: string[] = [];
    let finished = 0;
    const { episode, calls } = await run(team, {
      over: () => finished === team.length,
      turn: async (seat) => {
        started.push(seat);
        most = Math.max(most, (active += 1));
        await new Promise((resolve) => setTimeout(resolve, 2));
        active -= 1;
        finished += 1;
        return { lines: works(seat) };
      },
    }, { activeTurns: 4 });
    expect(most).toBe(4);
    expect(started.sort()).toEqual(parseAgents(team).map((seat) => seat.name).sort());
    expect(episode).toMatchObject({ active_turns: 4 });
    // Every seat is in the Room from the start, whether or not its turn has come.
    expect(calls.filter((call) => call.command[1] === "join")).toHaveLength(team.length);
  });

  it("lets nobody start once the goal has ended, and a seat that never got its turn keeps the session it had", async () => {
    const earlier = await temporary();
    const agents = [];
    for (const name of ["gemini-1", "gemini-2"]) {
      const chats = join(earlier, "agents", name, "home", ".gemini", "tmp", "workspace", "chats");
      await mkdir(chats, { recursive: true });
      await writeFile(join(chats, "session-1.jsonl"), `${JSON.stringify({ sessionId: session(name) })}\n`);
      agents.push({ name, driver: "gemini", session_id: session(name) });
    }
    await writeFile(join(earlier, "episode.json"), JSON.stringify({ room_id: "rom_OldRoom001", agents }));
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    let started = 0;
    const { result, turns, episode } = await run(["gemini", "gemini"], {
      over: () => started === 1,
      stopped: () => stop(),
      turn: async (seat) => {
        started += 1;
        await stopped;
        return { code: 137, lines: [begins(seat)] };
      },
    }, { activeTurns: 1, resume: { source: await readResumeSource(earlier), earlierRooms: "PREVIOUS_ROOM.md" } });
    expect(turns.map((call) => call.seat)).toEqual(["gemini-1"]);
    expect(result.resume!.seats).toMatchObject({ "gemini-1": { resumed: true }, "gemini-2": { resumed: false, reason: "ended_first" } });
    expect((episode.agents as Array<{ session_id: string }>).map((seat) => seat.session_id)).toEqual([session("gemini-1"), session("gemini-2")]);
  });

  it("is not in the record of a run that did not ask for it, whose turns all start", async () => {
    let started = 0;
    const { episode } = await run(team, {
      over: () => started === team.length,
      turn: async (seat) => {
        started += 1;
        while (started < team.length) await new Promise((resolve) => setTimeout(resolve, 1));
        return { lines: works(seat) };
      },
    });
    expect(episode).not.toHaveProperty("active_turns");
    expect(episode).not.toHaveProperty("seats");
  });
});

describe("--seats own", () => {
  it("joins each seat with an invite of its own, by environment, and says so in the record", async () => {
    let asked = 0;
    let over = false;
    const { calls, episode } = await run(["gemini", "gemini"], { over: () => over, turn: (seat) => ((over = true), { lines: works(seat) }) }, { inviteToken: async () => `rit_own-${(asked += 1)}` });
    expect(calls.filter((call) => call.command[1] === "join").map((call) => call.env.SHAREDNET_INVITE_TOKEN)).toEqual(["rit_own-1", "rit_own-2"]);
    expect(calls.flatMap((call) => call.args).some((arg) => arg.includes("rit_own"))).toBe(false);
    expect(episode).toMatchObject({ seats: "own" });
  });

  /** `goal run` on the command line, with a Docker that takes everything and a service that answers an invite with `invite`. */
  async function command(extra: string[], invite: object = { token: "rit_wide" }, agent = "gemini") {
    const root = await temporary();
    await writeFile(join(root, "package.json"), "{}");
    await writeFile(join(root, "TASK.md"), "Do it.");
    const sent: Array<{ path: string; body: unknown }> = [];
    const joined: string[] = [];
    const stderr: string[] = [];
    const machine: Parameters<typeof runCli>[1] = {
      cwd: root,
      cliEntry: join(root, "main.js"),
      env: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), SHAREDNET_BASE_URL: "http://127.0.0.1:3001", SHAREDNET_API_KEY: "snk_synthetic", GEMINI_API_KEY: "synthetic", CODEX_SESSION_ID: "synthetic" },
      docker: async (args, options = {}) => {
        if (args.includes("join")) joined.push(options.env!.SHAREDNET_INVITE_TOKEN!);
        return { code: args.includes("join") ? 1 : 0, stdout: "", stderr: "" };
      },
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const path = new URL(String(url)).pathname.replace(/^\/api\/v1/, "");
        sent.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null });
        const answer = path.endsWith("/invites") ? invite
          : path.endsWith("/instances") ? { instance: { id: "i_runner0001", principal_id: "p_synthetic", agent_id: null, runtime_kind: "codex", cli_version: "0.1.18", status: "online", started_at: AT, lease_expires_at: "2099-01-01T00:00:00.000Z", token_expires_at: "2099-01-01T00:00:00.000Z", ended_at: null, revoked_at: null }, token: "sni_synthetic", heartbeat_after_seconds: 30 }
          : { room: { id: ROOM, state: "open", goal: GOAL }, message: { id: "msg_goal000001", sequence: 1 } };
        return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof globalThis.fetch,
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
    };
    await runCli(["session", "start", "--json"], machine);
    const before = sent.length;
    await runCli(["goal", "run", "TASK.md", "--agent", agent, "--until", "after: 1h", "--out", "record", ...extra], machine);
    sent.splice(0, before);
    return { stderr: stderr.join(" "), joined, sent, invites: sent.filter(({ path }) => path.endsWith("/invites")).map(({ body }) => body) };
  }

  it("asks for an invite kept to this Room, and gives no seat one that reaches further", async () => {
    const kept = await command(["--seats", "own"], { token: "rit_kept", invite: { room_only: true } });
    expect(kept.invites).toEqual([{ for_own_agents: true, room_only: true }]);
    expect(kept.joined).toEqual(["rit_kept"]);
    const wide = await command(["--seats", "own"]);
    expect(wide.stderr).toContain("cannot keep a seat of your account to one Room");
    expect(wide.joined).toEqual([]);
    const guests = await command([]);
    expect(guests.invites).toEqual([null]);
    expect(guests.joined).toEqual(["rit_wide"]);
  });

  it("is refused, like the other new options, where it cannot hold, before anything is sent", async () => {
    for (const [extra, says, agent] of [
      [["--seats", "mine"], "--seats is guests or own"],
      [["--seats", "own", "--type", "compiled"], "--seats own is for plain board Rooms"],
      [["--active-turns", "0"], "--active-turns is how many turns"],
      [["--active-turns", "2.5"], "--active-turns is how many turns"],
      [["--refused-model", "gemini"], "names one model for a driver"],
      [["--refused-model", "codex:gpt-6-luna"], "no codex seat of this run"],
      [["--isolate"], "cannot be isolated yet"],
      [["--harness-mode", "research/baseline@1"], "names its own seats", "codex:gpt-test=lead"],
    ] as const) {
      const refused = await command([...extra], undefined, agent);
      expect(refused.stderr, extra.join(" ")).toContain(says);
      expect(refused.sent, extra.join(" ")).toEqual([]);
    }
  });
});
