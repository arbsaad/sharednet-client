// `sharednet task` reading a Room's board from the service (SharedNet decision 2026-12-14), with
// real CLI processes against a loopback stand-in that counts every request. A stand-in with the
// board and one without are given the same Room and the same commands: what each command says must
// be the same to the byte, and only the requests may differ. The route itself is proven in the
// service's own tests; this proves the CLI's side and its fallback.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "packages/cli/bin/sharednet.js");
const roomId = "rom_BoardRoom1";
const seatId = "i_BoardSeat1";
const hostId = "i_BoardHost1";
const token = `sni_${"B".repeat(43)}`;
const MARKER = "[sharednet-task:v1] ";
const act = (op, title, extra = {}) => MARKER + JSON.stringify({ op, title, ...extra });

before(async () => {
  await exec(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", "packages/cli/tsconfig.build.json"], { cwd: root });
});

/** `board`: "yes" (the route), "no" (404, as an older service answers), "broken" (an answer that is not a board), "garbled" (a board with a line that is not a line), or a number (that many acts an answer). */
async function fixture(t, board) {
  const scratch = await mkdtemp(join(tmpdir(), "sharednet-task-board-"));
  const lines = [];
  const requests = [];
  const line = (who, name, content) => {
    lines.push({ id: `msg_${String(lines.length + 1).padStart(10, "0")}`, room_id: roomId, sequence: lines.length + 1, type: "message", content, mentions: [], sender: { member_id: who, kind: "instance", name }, created_at: new Date(Date.UTC(2026, 11, 14, 9, 0, lines.length)).toISOString() });
    return lines.at(-1);
  };
  // A long Room: 350 lines, a task act among every seven, the rest talk. Four pages to read through.
  const titles = ["Audit the parser", "Fix the lexer", "Write the docs", "Port the tests", "Profile startup"];
  for (let index = 0; index < 350; index += 1) {
    if (index % 7 !== 3) line(hostId, "host", `talk ${index}: nothing about tasks here`);
    else {
      const turn = Math.floor(index / 7);
      const title = titles[turn % titles.length];
      line(hostId, "host", act(turn < 5 ? "add" : turn % 11 === 0 ? "done" : turn % 3 === 0 ? "claim" : "note", title, turn % 3 === 0 || turn < 5 || turn % 11 === 0 ? {} : { text: `at ${index}` }));
    }
  }
  const answer = (response, body, status = 200) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const path = url.pathname.replace("/api/v1", "");
    requests.push(`${request.method} ${path}${url.search}`);
    if (request.method === "POST" && path === `/rooms/${roomId}/join`) {
      answer(response, { room: { id: roomId, name: "Board", state: "open", type: "board" }, membership: { member_id: seatId, kind: "instance", name: "seat", state: "active" }, member_token: token, history: { items: [], next_cursor: null, has_more: false } });
    } else if (request.headers.authorization !== `Bearer ${token}`) {
      answer(response, { error: { code: "invalid_credentials" } }, 401);
    } else if (request.method === "GET" && path === `/rooms/${roomId}/board`) {
      if (board === "no") return answer(response, { error: { code: "route_not_found", message: "Route was not found." } }, 404);
      if (board === "broken") return answer(response, { room_id: roomId, acts: "every one of them", has_more: false });
      const after = Number(url.searchParams.get("after") ?? 0);
      const acts = lines.filter((item) => item.sequence > after && item.content.startsWith(MARKER));
      const limit = typeof board === "number" ? board : 5000;
      // One act without its words, and the two before it the wrong way round.
      if (board === "garbled") return answer(response, { room_id: roomId, through: lines.length, rules: "exclusive", acts: [acts[1], acts[0], { ...acts[2], content: null }, ...acts.slice(3)], has_more: false });
      answer(response, { room_id: roomId, through: lines.length, rules: "exclusive", acts: acts.slice(0, limit), has_more: acts.length > limit });
    } else if (request.method === "GET" && path === `/rooms/${roomId}/messages`) {
      const after = Number(url.searchParams.get("after") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const rest = lines.filter((item) => item.sequence > after);
      answer(response, { items: rest.slice(0, limit), next_cursor: rest.length ? String(rest[Math.min(limit, rest.length) - 1].sequence) : null, has_more: rest.length > limit });
    } else if (request.method === "POST" && path === `/rooms/${roomId}/messages`) {
      answer(response, { message: line(seatId, "seat", body.content) }, 201);
    } else if (path === "/instances/current" || path === "/instances/current/heartbeat") {
      answer(response, { instance: { id: seatId } });
    } else {
      answer(response, { error: { code: "route_not_found", message: "Route was not found." } }, 404);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const project = join(scratch, "project");
  await mkdir(project);
  const env = { PATH: process.env.PATH, HOME: scratch, XDG_CONFIG_HOME: join(scratch, "config"), XDG_STATE_HOME: join(scratch, "state"), SHAREDNET_BASE_URL: `http://127.0.0.1:${server.address().port}`, SHAREDNET_WAKE: "off" };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(scratch, { recursive: true, force: true });
  });
  await exec(process.execPath, [cli, "join", roomId, "--token", `rit_${"T".repeat(43)}`, "--name", "seat", "--json"], { cwd: project, env, timeout: 5000 });
  /** One command: what it printed, how it ended, and the requests it alone sent. */
  const run = async (args) => {
    const from = requests.length;
    const ended = await exec(process.execPath, [cli, ...args, "--json"], { cwd: project, env, timeout: 15000 }).then(
      (done) => ({ code: 0, stdout: done.stdout, stderr: done.stderr }),
      (failed) => ({ code: failed.code, stdout: failed.stdout, stderr: failed.stderr }),
    );
    return { ...ended, requests: requests.slice(from) };
  };
  return { run, lines };
}

const COMMANDS = [
  ["task", "list"],
  ["task", "claim", "Rewrite the importer"],
  ["task", "claim", "fix THE lexer"],
  ["task", "note", "Rewrite the importer", "half of it reads"],
  ["task", "done", "Rewrite the importer"],
  ["task", "done", "Audit the parser"],
  ["task", "list"],
];
const reads = (requests, what) => requests.filter((request) => request.startsWith(`GET /rooms/${roomId}/${what}`));
async function session(t, board) {
  const f = await fixture(t, board);
  const ran = [];
  for (const command of COMMANDS) ran.push(await f.run(command));
  return { ran, said: f.lines.slice(350).map((item) => item.content) };
}
const spoken = (outcome) => outcome.ran.map(({ code, stdout, stderr }) => ({ code, stdout, stderr }));

test("with the service's board, every task command says exactly what it says reading the Room through, in a fraction of the requests", { timeout: 120000 }, async (t) => {
  const [through, onBoard] = await Promise.all([session(t, "no"), session(t, "yes")]);
  // The same words, the same refusals, the same acts said into the Room, to the byte.
  assert.deepEqual(spoken(onBoard), spoken(through));
  assert.deepEqual(onBoard.said, through.said);
  assert.equal(through.said.length >= 3, true, JSON.stringify(through.said));
  assert.match(through.ran[0].stdout, /Audit the parser/);
  // Something was refused along the way, and refused alike: the comparison is not of seven successes.
  assert.equal(through.ran.some((command) => command.code !== 0), true);

  for (const [index, command] of onBoard.ran.entries()) {
    // The board, and never the Room's lines.
    assert.deepEqual(reads(command.requests, "messages"), [], `${COMMANDS[index].join(" ")} read the Room's lines though the service has a board`);
    assert.equal(reads(command.requests, "board").length >= 1, true);
    assert.equal(reads(command.requests, "board").length <= 3, true, JSON.stringify(command.requests));
  }
  for (const [index, command] of through.ran.entries()) {
    // Asked once, an older service is not asked again by that command; the Room is read through as before.
    assert.equal(reads(command.requests, "board").length, 1, `${COMMANDS[index].join(" ")}: ${JSON.stringify(command.requests)}`);
    assert.equal(reads(command.requests, "messages").length >= 4, true);
  }
  const count = (outcome, what) => outcome.ran.reduce((sum, command) => sum + reads(command.requests, what).length, 0);
  const before = count(through, "messages");
  const after = count(onBoard, "board");
  assert.equal(after * 4 <= before, true, `${after} board reads against ${before} pages of the Room`);
});

for (const kind of ["broken", "garbled"]) {
  test(`a board answer that is not a board (${kind}) is not trusted: the Room is read through, and the command says what it always said`, { timeout: 120000 }, async (t) => {
    const [through, untrusted] = await Promise.all([session(t, "no"), session(t, kind)]);
    assert.deepEqual(spoken(untrusted), spoken(through));
    assert.deepEqual(untrusted.said, through.said);
    for (const command of untrusted.ran) assert.equal(reads(command.requests, "messages").length >= 4, true);
  });
}

test("a board too long for one answer is read on from where the answer stopped", { timeout: 120000 }, async (t) => {
  const [through, paged] = await Promise.all([session(t, "no"), session(t, 20)]);
  assert.deepEqual(spoken(paged), spoken(through));
  assert.deepEqual(paged.said, through.said);
  const first = reads(paged.ran[0].requests, "board");
  // Fifty acts, twenty an answer: three reads, each after the last act of the one before, and no line of the Room.
  assert.equal(first.length, 3, JSON.stringify(first));
  assert.equal(first[0], `GET /rooms/${roomId}/board`);
  assert.match(first[1], /\/board\?after=\d+$/);
  assert.deepEqual(reads(paged.ran[0].requests, "messages"), []);
});
