// @vitest-environment node

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { GEMINI_IMAGE, geminiCommand, geminiEnvironment, geminiSessionFile, geminiSetup } from "./gemini.ts";
import { AGENT_DOCKERFILE, TurnReader, freshTokens, parseAgents, prepareRun, scrubHome, turnCommand, type DockerRunner } from "./goal-run.ts";

const SESSION = "12345678-1234-4234-8234-123456789abc";
const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), "sharednet-gemini-"));
  cleanup.push(directory);
  return directory;
}

/** What `gemini --output-format stream-json` prints, in 0.70.0's own shape. */
const init = { type: "init", timestamp: "2026-12-16T18:22:31.583Z", session_id: SESSION, model: "gemini-3.8-flash" };
const done = { type: "result", timestamp: "2026-12-16T18:22:32.823Z", status: "success", stats: { total_tokens: 10_110, input_tokens: 100, output_tokens: 10, cached: 80, input: 20, duration_ms: 5, tool_calls: 1 } };
const refused = { ...done, status: "error", error: { type: "Error", message: "[API Error: API key not valid. Please pass a valid API key.]" }, stats: { total_tokens: 0, input_tokens: 0, output_tokens: 0, cached: 0, input: 0 } };
function read(...events: object[]) {
  const reader = new TurnReader("gemini");
  for (const event of events) reader.line(JSON.stringify(event));
  return reader;
}

describe("a Gemini turn", () => {
  it("is headless, has its prompt on stdin and not in the command, and resumes one session by its full id", () => {
    const seat = parseAgents(["gemini:gemini-3.8-flash"])[0]!;
    expect(seat).toEqual({ name: "gemini-1", driver: "gemini", model: "gemini-3.8-flash" });
    expect(turnCommand(seat, null)).toEqual(["gemini", "--approval-mode", "yolo", "--output-format", "stream-json", "--model", "gemini-3.8-flash"]);
    expect(turnCommand(seat, SESSION, "live", 1200)).toEqual(["timeout", "1200", ...geminiCommand("gemini-3.8-flash", null), "--resume", SESSION]);
    // `latest` and a number are the CLI's too, and may be another seat's session.
    for (const other of ["latest", "1", ""]) expect(() => geminiCommand(null, other), other).toThrow(/full id/u);
  });

  it("is read for its session and its spend: what the model thought counts, and cached input is apart", () => {
    const { reading, started } = read(init, { type: "message", role: "assistant", content: "Ready" }, done);
    expect(started).toBe(true);
    expect(reading).toEqual({ sessionId: SESSION, usage: { input: 20, cached: 80, output: 10_010 }, failed: false });
    expect(freshTokens(reading.usage)).toBe(10_030);
  });

  it("failed unless it said it succeeded, and says why", () => {
    expect(read(init).reading.failed).toBe(true);
    expect(read(init, done).reading.failed).toBe(false);
    // A warning on the way is not the end of a turn.
    expect(read(init, { type: "error", severity: "warning", message: "Loop detected" }, done).reading.failed).toBe(false);
    const reader = read(init, refused);
    expect(reader.reading).toMatchObject({ sessionId: SESSION, failed: true });
    expect(reader.failureText).toContain("API key not valid");
  });

  it("counts nothing rather than a number that cannot be right", () => {
    for (const stats of [undefined, { ...done.stats, input: -1 }, { ...done.stats, total_tokens: 99 }, { ...done.stats, cached: "80" }]) {
      expect(read(init, { ...done, stats }).reading.usage, JSON.stringify(stats)).toBeNull();
    }
  });
});

describe("a Gemini seat's home", () => {
  it("gets the run's settings beside its own, with no web search when the run has none", async () => {
    const home = await temporary();
    await mkdir(join(home, ".gemini"));
    await writeFile(join(home, ".gemini", "settings.json"), '{"theme":"mine"}');
    for (const [web, excluded] of [[true, []], [false, ["google_web_search", "web_fetch"]]] as const) {
      const [command, ...args] = geminiSetup(home, web);
      execFileSync(command!, args);
      const named = geminiEnvironment(home).find((entry) => entry.startsWith("GEMINI_CLI_SYSTEM_SETTINGS_PATH="))!.split("=")[1]!;
      expect(JSON.parse(await readFile(named, "utf8"))).toEqual({ security: { auth: { selectedType: "gemini-api-key" } }, tools: { exclude: excluded } });
    }
    expect(await readFile(join(home, ".gemini", "settings.json"), "utf8")).toBe('{"theme":"mine"}');
    // The key is named, never written into a command.
    expect(geminiEnvironment(home).slice(0, 2)).toEqual(["-e", "GEMINI_API_KEY"]);
  });

  it("has its session found by the whole id, not the eight characters in the file's name", async () => {
    const home = await temporary();
    const chats = join(home, ".gemini", "tmp", "workspace", "chats");
    await mkdir(chats, { recursive: true });
    const other = "12345678-ffff-4234-8234-123456789abc";
    await writeFile(join(chats, "session-2026-12-16T18-20-12345678.jsonl"), `${JSON.stringify({ sessionId: other })}\n${JSON.stringify({ type: "user", content: SESSION })}\n`);
    expect(await geminiSessionFile(home, SESSION)).toBeNull();
    const mine = join(chats, "session-2026-12-16T18-22-12345678.jsonl");
    await writeFile(mine, `${JSON.stringify({ sessionId: SESSION, kind: "main" })}\n{"type":"user"}\n`);
    await writeFile(join(chats, "session-2026-12-16T18-21-12345678.jsonl"), "{cut");
    expect(await geminiSessionFile(home, SESSION)).toBe(mine);
    expect(await geminiSessionFile(await temporary(), SESSION)).toBeNull();
  });

  it("is recorded without its sign-ins, and with its session", async () => {
    const home = await temporary();
    await mkdir(join(home, ".gemini"));
    for (const name of ["oauth_creds.json", ".env", "session.json"]) await writeFile(join(home, ".gemini", name), "synthetic");
    await scrubHome(home);
    for (const name of ["oauth_creds.json", ".env"]) await expect(readFile(join(home, ".gemini", name))).rejects.toThrow();
    expect(await readFile(join(home, ".gemini", "session.json"), "utf8")).toBe("synthetic");
  });
});

describe("a run with Gemini seats", () => {
  it("is refused before it starts anything without a key, with --isolate, or on an image without a working gemini", async () => {
    const home = await temporary();
    await writeFile(join(home, "package.json"), "{}");
    const calls: Array<readonly string[]> = [];
    const docker = (gemini: number): DockerRunner => async (args) => {
      calls.push(args);
      return { code: args.includes("gemini") ? gemini : 0, stdout: "", stderr: "" };
    };
    const input = { agents: parseAgents(["gemini"]), image: null, workspace: home, home, entry: join(home, "main.ts"), env: { GEMINI_API_KEY: "synthetic" } };
    await expect(prepareRun({ ...input, env: {} }, docker(0), () => undefined)).rejects.toMatchObject({ code: "agent_auth_missing" });
    await expect(prepareRun({ ...input, isolate: true }, docker(0), () => undefined)).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(calls).toEqual([]);
    await expect(prepareRun({ ...input, image: "older:1" }, docker(127), () => undefined)).rejects.toMatchObject({ code: "agent_runtime_missing" });
    expect((await prepareRun(input, docker(0), () => undefined)).image).toBe(GEMINI_IMAGE);
    // The image is asked with no network and no key.
    expect(calls.at(-1)).toEqual(["run", "--rm", "--network", "none", "--entrypoint", "timeout", GEMINI_IMAGE, "15", "gemini", "--version"]);
    expect(AGENT_DOCKERFILE).toContain("@google/gemini-cli@0.70.0");
  });
});
