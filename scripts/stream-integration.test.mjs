// Stream delivery (SHAREDNET_DELIVERY=stream, packages/cli/src/instance-events.ts) with real CLI
// processes against a loopback stand-in for the service, which counts every request it is sent.
// What a scripted fetch cannot show: that a process sitting in `wait` or `serve` sends nothing at
// all while nothing is said, is handed a line as soon as it is said, and asks exactly as it did
// before whenever the service has no stream for it or the stream goes away.
//
// The stand-in speaks the stream the way the service does (SharedNet decision 2026-12-12): `rooms`
// first, then `ring` when a Room is spoken in and `seated` when the Instance sits in another. It is
// simulated service integration; the route itself is proven in the service's own handler tests.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "packages/cli/bin/sharednet.js");
const principalId = "p_StreamOwn1";
const instanceId = "i_StreamSeat";
const token = `sni_${"S".repeat(43)}`;
const hostId = "i_StreamHost";
const page = (items) => ({ items, next_cursor: null, has_more: false });

before(async () => {
  await exec(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", "packages/cli/tsconfig.build.json"], { cwd: root });
});

/**
 * One Instance, seated in `roomA` by a real `join`, on a stand-in that keeps every Room's lines and
 * the seat's place in each. `stream` is whether the stand-in has the event stream at all.
 */
async function fixture(t, options = {}) {
  const scratch = await mkdtemp(join(tmpdir(), "sharednet-stream-e2e-"));
  const roomA = "rom_StreamRmA";
  const rooms = new Set([roomA]);
  const closedRooms = new Set();
  const messages = new Map();
  const places = new Map();
  const linesOf = (room) => messages.get(room) ?? messages.set(room, []).get(room);
  const placeOf = (room) => places.get(room) ?? places.set(room, { delivered_through: 0, acked_through: 0 }).get(room);
  /** Every request but the stream itself, as `METHOD path?query`, in the order it arrived. */
  const requests = [];
  const waits = [];
  const streams = new Set();
  const children = new Set();
  let opened = 0;
  let hasStream = options.stream !== false;
  let streamStatus = 200;
  const roomFrom = (pathname) => /^\/api\/v1\/rooms\/(rom_[A-Za-z0-9]+)(?:\/|$)/.exec(pathname)?.[1] ?? null;
  const answer = (response, body, status = 200) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const tell = (event, data) => {
    for (const stream of streams) stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const flush = (room) => {
    for (const waiter of [...waits]) if (waiter.room === room) waiter.flush();
  };
  /** A line said by somebody else in a Room, as the service would hold it. */
  const say = (room, content, { mention = false } = {}) => {
    const list = linesOf(room);
    const message = {
      id: `msg_${String(list.length + 1).padStart(10, "0")}`, room_id: room, sequence: list.length + 1, content,
      mentions: mention ? [instanceId] : [], sender: { member_id: hostId, kind: "instance", name: "host" }, created_at: new Date().toISOString(),
    };
    list.push(message);
    flush(room);
    tell("ring", { room_id: room, through: message.sequence });
    return message;
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const room = roomFrom(url.pathname);
    if (url.pathname === "/api/v1/instances/current/events") {
      opened += 1;
      if (!hasStream) { answer(response, { error: { code: "not_found" } }, 404); return; }
      if (streamStatus !== 200) { answer(response, { error: { code: "service_unavailable" } }, streamStatus); return; }
      if (request.headers.authorization !== `Bearer ${token}`) { answer(response, { error: { code: "invalid_credentials" } }, 401); return; }
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" });
      response.write(": open\n\n");
      response.write(`event: rooms\ndata: ${JSON.stringify({ rooms: [...rooms].map((id) => ({ room_id: id, through: linesOf(id).length })) })}\n\n`);
      streams.add(response);
      const age = options.streamAgeMs ? setTimeout(() => { response.write(`event: bye\ndata: {"reason":"max_age"}\n\n`); response.end(); }, options.streamAgeMs) : null;
      response.on("close", () => { streams.delete(response); if (age) clearTimeout(age); });
      return;
    }
    requests.push(`${request.method} ${url.pathname.replace("/api/v1", "")}${url.search}`);
    if (request.method === "POST" && room === roomA && url.pathname.endsWith("/join")) {
      answer(response, {
        room: { id: roomA, name: "Stream", state: "open", type: "board" },
        membership: { member_id: instanceId, kind: "instance", name: "seat", state: "active" },
        member_token: token,
        history: page([]),
      });
    } else if (request.headers.authorization !== `Bearer ${token}`) {
      answer(response, { error: { code: "invalid_credentials" } }, 401);
    } else if (request.method === "GET" && url.pathname === "/api/v1/rooms") {
      answer(response, { items: [...rooms].map((id) => ({ id, principal_id: principalId, name: id, state: "open", type: "board" })) });
    } else if (request.method === "GET" && room && url.pathname === `/api/v1/rooms/${room}`) {
      answer(response, { room: { id: room, name: room, state: closedRooms.has(room) ? "closed" : "open", type: "board" }, memberships: [] });
    } else if (request.method === "GET" && room && closedRooms.has(room) && url.pathname.endsWith("/wait")) {
      // As the service does: a closed Room answers every wait at once.
      answer(response, { error: { code: "room_closed" } }, 409);
    } else if (request.method === "GET" && room && url.pathname.endsWith("/subscription")) {
      answer(response, { subscription: { room_id: room, ...placeOf(room) } });
    } else if (request.method === "POST" && room && url.pathname.endsWith("/subscription/heartbeat")) {
      answer(response, { renewed: true, subscription: { room_id: room, ...placeOf(room) } });
    } else if (request.method === "POST" && room && url.pathname.endsWith("/ack")) {
      const place = placeOf(room);
      place.acked_through = Math.min(Math.max(place.acked_through, Number(body.through) || 0), linesOf(room).length);
      place.delivered_through = Math.max(place.delivered_through, place.acked_through);
      answer(response, { subscription: { room_id: room, ...place } });
    } else if (request.method === "GET" && room && url.pathname.endsWith("/messages")) {
      const after = Number(url.searchParams.get("after") ?? 0);
      answer(response, page(linesOf(room).filter((message) => message.sequence > after)));
    } else if (request.method === "POST" && room && url.pathname.endsWith("/messages")) {
      const list = linesOf(room);
      const message = {
        id: `msg_${String(list.length + 1).padStart(10, "0")}`, room_id: room, sequence: list.length + 1, content: body.content,
        mentions: [], sender: { member_id: instanceId, kind: "instance", name: "seat" }, created_at: new Date().toISOString(),
      };
      list.push(message);
      answer(response, { message }, 201);
      flush(room);
      tell("ring", { room_id: room, through: message.sequence });
    } else if (request.method === "GET" && room && url.pathname.endsWith("/wait")) {
      const after = Number(url.searchParams.get("after") ?? 0);
      const timeout = Number(url.searchParams.get("timeout") ?? 0);
      const mentioned = url.searchParams.get("mentions");
      const place = placeOf(room);
      let timer = null;
      const waiter = {
        room,
        closed() {
          waits.splice(waits.indexOf(waiter), 1);
          if (timer) clearTimeout(timer);
          answer(response, { error: { code: "room_closed" } }, 409);
        },
        flush() {
          const fresh = linesOf(room).filter((message) => message.sequence > after && (mentioned === null || message.mentions.includes(mentioned)));
          if (fresh.length === 0) return false;
          waits.splice(waits.indexOf(waiter), 1);
          if (timer) clearTimeout(timer);
          place.delivered_through = Math.max(place.delivered_through, fresh.at(-1).sequence);
          answer(response, page(fresh));
          return true;
        },
      };
      waits.push(waiter);
      if (waiter.flush()) return;
      const giveUp = () => { const index = waits.indexOf(waiter); if (index >= 0) { waits.splice(index, 1); answer(response, page([])); } };
      if (timeout === 0) giveUp();
      else {
        timer = setTimeout(giveUp, timeout * 1000);
        response.on("close", () => { clearTimeout(timer); const index = waits.indexOf(waiter); if (index >= 0) waits.splice(index, 1); });
      }
    } else if (url.pathname === "/api/v1/instances/current" || url.pathname === "/api/v1/instances/current/heartbeat") {
      answer(response, { instance: { id: instanceId } });
    } else {
      answer(response, { error: { code: "not_found" } }, 404);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const project = join(scratch, "project");
  await mkdir(project);
  const env = {
    PATH: process.env.PATH,
    HOME: scratch,
    XDG_CONFIG_HOME: join(scratch, "config"),
    XDG_STATE_HOME: join(scratch, "state"),
    SHAREDNET_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    ...(options.delivery === false ? {} : { SHAREDNET_DELIVERY: "stream" }),
  };
  t.after(async () => {
    for (const child of children) child.kill("SIGKILL");
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(scratch, { recursive: true, force: true });
  });
  await exec(process.execPath, [cli, "join", roomA, "--token", `rit_${"T".repeat(43)}`, "--name", "seat", "--json"], { cwd: project, env, timeout: 5000 });
  const start = (args) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: project, env });
    children.add(child);
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const done = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => { children.delete(child); resolve({ code, signal, stdout, stderr, at: Date.now() }); });
    });
    return { child, done, stderr: () => stderr };
  };
  const until = async (predicate, message, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await delay(20);
    }
    assert.fail(typeof message === "function" ? message() : message);
  };
  return {
    scratch, project, env, roomA, rooms, requests, waits, streams, say, tell, start, until, linesOf, placeOf,
    opened: () => opened,
    /** The requests sent since a mark, without the setup before it. */
    mark() { const from = requests.length; return () => requests.slice(from); },
    withoutStream() { hasStream = false; for (const stream of streams) stream.destroy(); },
    /** The owner closes a Room: it is gone from the stream, and whoever the service holds in a wait there is answered. */
    close(room) {
      rooms.delete(room);
      closedRooms.add(room);
      for (const waiter of [...waits]) if (waiter.room === room) waiter.closed();
      tell("gone", { room_id: room });
    },
    failStream(status) { streamStatus = status; for (const stream of streams) stream.destroy(); },
    async cursor() { return JSON.parse(await readFile(join(project, ".sharednet/room.json"), "utf8")).seats[instanceId].last_sequence; },
  };
}

const waitsIn = (requests) => requests.filter((request) => /\/wait\?/.test(request));
const held = (requests) => waitsIn(requests).filter((request) => !/[?&]timeout=0(&|$)/.test(request));

test("sitting on the stream, a wait sends nothing while nothing is said and has a line as soon as it is said", { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  const since = f.mark();
  const waiting = f.start(["wait", "--json"]);
  await f.until(() => f.streams.size === 1, () => `the wait never opened its stream: ${waiting.stderr()}`);
  // A second and a half of nothing: a polling wait would be holding a request the whole time.
  await delay(1500);
  assert.deepEqual(waitsIn(since()), [], "a seat sitting on the stream asked while nothing was said");
  assert.equal(f.waits.length, 0, "the service is holding a wait for a seat that sits on the stream");

  const saidAt = Date.now();
  f.say(f.roomA, "the line it sat for");
  const result = await waiting.done;
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.at - saidAt < 1500, `the line took ${result.at - saidAt} ms to arrive`);
  assert.deepEqual(JSON.parse(result.stdout).items.map(({ sequence, content }) => ({ sequence, content })), [{ sequence: 1, content: "the line it sat for" }]);
  // Told, it asked once, at once, with the same question a polling wait asks; the service never held it.
  assert.deepEqual(waitsIn(since()), [`GET /rooms/${f.roomA}/wait?after=0&timeout=0`]);
  assert.equal(await f.cursor(), 1);
  assert.equal(f.placeOf(f.roomA).acked_through, 1);
  // The stream was the command's: it is hung up when the command ends.
  await f.until(() => f.streams.size === 0, "the stream outlived its command");
});

test("what a wait hands over and where it leaves the cursor are the same with the stream and without", { timeout: 30000 }, async (t) => {
  const outcome = async (delivery) => {
    const f = await fixture(t, { delivery });
    f.say(f.roomA, "said before the wait");
    const first = await f.start(["wait", "--json"]).done;
    const waiting = f.start(["wait", "--timeout", "20", "--json"]);
    if (delivery === false) await f.until(() => f.waits.length === 1, "the polling wait never asked");
    else await f.until(() => f.streams.size === 1, "the wait never opened its stream");
    f.say(f.roomA, "said during the wait");
    const second = await waiting.done;
    const empty = await f.start(["wait", "--timeout", "1", "--json"]).done;
    const shape = (result) => ({ code: result.code, items: (JSON.parse(result.stdout).items ?? []).map(({ sequence, content }) => ({ sequence, content })) });
    return { first: shape(first), second: shape(second), empty: { code: empty.code, out: JSON.parse(empty.stdout) }, cursor: await f.cursor(), place: f.placeOf(f.roomA) };
  };
  const polled = await outcome(false);
  const streamed = await outcome(true);
  assert.deepEqual(streamed, polled, `streamed ${JSON.stringify(streamed)} polled ${JSON.stringify(polled)}`);
  assert.deepEqual(polled.first.items, [{ sequence: 1, content: "said before the wait" }]);
  assert.deepEqual(polled.second.items, [{ sequence: 2, content: "said during the wait" }]);
  assert.deepEqual(polled.empty.out.items, []);
  assert.equal(polled.cursor, 2);
});

test("in a Room others are speaking in, a narrowed wait is held by the service as before, not woken to look at every line, and sits again once the Room is quiet", { timeout: 150000 }, async (t) => {
  const run = async (delivery) => {
    const f = await fixture(t, { delivery });
    const waiting = f.start(["wait", "--on", "mention", "--json"]);
    if (delivery === false) await f.until(() => f.waits.length === 1, () => `the polling wait never asked: ${waiting.stderr()}`);
    else await f.until(() => f.streams.size === 1, () => `the wait never opened its stream: ${waiting.stderr()}`);
    await delay(400);
    const quietBefore = f.waits.length;

    // Fifteen lines in three seconds, none of them for this seat.
    const since = f.mark();
    for (let line = 1; line <= 15; line += 1) {
      f.say(f.roomA, `chatter ${line}`);
      await delay(200);
    }
    await delay(500);
    const whileBusy = waitsIn(since());
    const heldWhileBusy = f.waits.length;
    assert.equal(waiting.child.exitCode, null, "lines that did not address the seat ended its wait");

    // Then nothing: a seat on the stream is let go by the service and sits again, sending nothing.
    let sitsAgain = null;
    if (delivery !== false) {
      // Held by the service until a whole held wait goes by with nothing said, which can take two
      // of them. "Sitting" is nothing held for a while, not the instant between one wait and the next.
      let quietSince = null;
      await f.until(() => {
        if (f.waits.length > 0) quietSince = null;
        else quietSince ??= Date.now();
        return quietSince !== null && Date.now() - quietSince >= 1500;
      }, () => `the seat never went back to sitting: ${JSON.stringify(since())}`, 80000);
      const afterQuiet = f.mark();
      await delay(3000);
      sitsAgain = { requests: afterQuiet(), held: f.waits.length };
    }
    f.say(f.roomA, "this one is for the seat", { mention: true });
    const result = await waiting.done;
    return { quietBefore, whileBusy, heldWhileBusy, sitsAgain, code: result.code, stdout: result.stdout, stderr: result.stderr };
  };
  const [polled, streamed] = await Promise.all([run(false), run(true)]);
  assert.equal(polled.code, 0, polled.stderr);
  assert.equal(streamed.code, 0, streamed.stderr);
  // Asking: the wait the service already held stays held through all fifteen lines.
  assert.deepEqual(polled.whileBusy, []);
  assert.equal(polled.heldWhileBusy, 1);
  // On the stream: nothing held before; then one look for the first line and one wait held by the
  // service, as when asking, however many more lines are said. Never a look per line.
  assert.equal(streamed.quietBefore, 0);
  assert.equal(streamed.whileBusy.length, 2, JSON.stringify(streamed.whileBusy));
  assert.match(streamed.whileBusy[0], /[?&]timeout=0(&|$)/);
  assert.equal(held(streamed.whileBusy).length, 1);
  assert.equal(streamed.heldWhileBusy, 1);
  // Quiet again, it sits: no request and nothing held.
  assert.deepEqual(streamed.sitsAgain, { requests: [], held: 0 });
  // And the line for it wakes it either way, with what was said before it.
  for (const outcome of [polled, streamed]) {
    assert.match(outcome.stdout, /this one is for the seat/);
    assert.match(outcome.stdout, /chatter 15/);
  }
});

test("asked to sit on the stream of a service that has none, a wait asks exactly as it did before", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { stream: false });
  const since = f.mark();
  const waiting = f.start(["wait", "--timeout", "8", "--json"]);
  await f.until(() => f.waits.length === 1, () => `the wait never fell back to asking: ${waiting.stderr()}`);
  await delay(1200);
  // Refused once, it does not keep trying a route the service does not have.
  assert.equal(f.opened(), 1);
  f.say(f.roomA, "said to a polling seat");
  const result = await waiting.done;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).items.map(({ content }) => content), ["said to a polling seat"]);
  assert.deepEqual(waitsIn(since()).map((request) => request.replace(/timeout=\d+/, "timeout=N")), [`GET /rooms/${f.roomA}/wait?after=0&timeout=N`]);
  assert.equal(held(since()).length, 1);
});

test("when the stream goes away under a sitting seat, it asks for itself and is still handed the line", { timeout: 25000 }, async (t) => {
  const f = await fixture(t);
  const since = f.mark();
  const waiting = f.start(["wait", "--timeout", "20", "--json"]);
  await f.until(() => f.streams.size === 1, () => `the wait never opened its stream: ${waiting.stderr()}`);
  assert.deepEqual(waitsIn(since()), []);
  // The stream breaks and cannot be opened again; the rest of the service is fine.
  f.failStream(503);
  await f.until(() => f.waits.length === 1, () => `the seat never asked for itself after losing the stream: ${JSON.stringify(since())}`, 6000);
  f.say(f.roomA, "said while the stream was down");
  const result = await waiting.done;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).items.map(({ content }) => content), ["said while the stream was down"]);
  assert.equal(held(since()).length >= 1, true);
  assert.equal(await f.cursor(), 1);
});

test("a stream that ends at its age limit is opened again while the seat goes on sitting, without a request for the Room", { timeout: 25000 }, async (t) => {
  const f = await fixture(t, { streamAgeMs: 1500 });
  const since = f.mark();
  const waiting = f.start(["wait", "--json"]);
  await f.until(() => f.opened() >= 3, () => `the stream was not opened again after it ended: opened ${f.opened()}; ${waiting.stderr()}`, 10000);
  assert.deepEqual(waitsIn(since()), [], "the seat asked while its stream was only being opened again");
  // Said in the gap between two streams, a line shows in where the next one says the Room stands.
  // (A stream that has been open a while: one that ends the moment it opens is taken for a fault.)
  await delay(1100);
  for (const stream of f.streams) stream.destroy();
  f.linesOf(f.roomA).push({ id: "msg_0000000001", room_id: f.roomA, sequence: 1, content: "said in the gap", mentions: [], sender: { member_id: hostId, kind: "instance", name: "host" }, created_at: new Date().toISOString() });
  const result = await waiting.done;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).items.map(({ content }) => content), ["said in the gap"]);
  assert.deepEqual(held(since()), []);
});

test("a seat waiting for its Room to close asks nothing while the stream vouches for the Room, and wakes when it closes, as it does when polling", { timeout: 100000 }, async (t) => {
  const run = async (delivery) => {
    const f = await fixture(t, { delivery });
    const waiting = f.start(["wait", "--on", "closed", "--json"]);
    if (delivery === false) await f.until(() => f.waits.length === 1, () => `the polling wait never asked: ${waiting.stderr()}`);
    else await f.until(() => f.streams.size === 1, () => `the wait never opened its stream: ${waiting.stderr()}`);
    await delay(500);
    // Long enough for a polling wait to look at the Room again (every 30 s) and to ask twice.
    const since = f.mark();
    await delay(33_000);
    const idle = since();
    assert.equal(waiting.child.exitCode, null, `the wait ended before the Room closed: ${waiting.stderr()}`);
    const closedAt = Date.now();
    f.close(f.roomA);
    const result = await waiting.done;
    return { idle, code: result.code, woke: JSON.parse(result.stdout), after: result.at - closedAt, stderr: result.stderr };
  };
  const [polled, streamed] = await Promise.all([run(false), run(true)]);
  assert.equal(polled.code, 0, polled.stderr);
  assert.equal(streamed.code, 0, streamed.stderr);
  // The same wake: the Room closed.
  const wake = (woke) => ({ trigger: woke.trigger, room_id: woke.room_id });
  assert.deepEqual(wake(streamed.woke), wake(polled.woke));
  assert.equal(polled.woke.trigger, "closed");
  // Polling asked the whole time; on the stream the seat sent nothing at all.
  assert.equal(polled.idle.filter((request) => /\/wait\?/.test(request)).length >= 1, true, JSON.stringify(polled.idle));
  assert.equal(polled.idle.some((request) => request === "GET /rooms/rom_StreamRmA"), true, JSON.stringify(polled.idle));
  assert.deepEqual(streamed.idle, [], "a seat on the stream asked while the Room stood open");
  assert.equal(streamed.after < 3000, true, `told of the close after ${streamed.after} ms`);
});

test("serve on the stream lists its Rooms when it is told it was seated, not every few seconds, and still finds the Room", { timeout: 40000 }, async (t) => {
  const listings = (requests) => requests.filter((request) => request === "GET /rooms").length;
  const run = async (delivery) => {
    const f = await fixture(t, { delivery });
    const marker = join(f.scratch, "wake.ndjson");
    const adapter = join(f.scratch, "wake-adapter");
    await writeFile(adapter, `#!${process.execPath}\nlet input="";process.stdin.on("data",c=>input+=c).on("end",()=>{require("fs").appendFileSync(${JSON.stringify(marker)},input);console.log("reply from the woken seat")});\n`, { mode: 0o755 });
    const { getStoragePaths, writeSession } = await import("../packages/cli/dist/storage.js");
    await writeSession(getStoragePaths(f.env), {
      schema_version: 1, base_url: f.env.SHAREDNET_BASE_URL, principal_id: principalId, agent_id: null,
      instance_id: instanceId, local_instance_key: null, instance_token: token,
      created_at: new Date().toISOString(), lease_expires_at: new Date(Date.now() + 60 * 60_000).toISOString(), expires_at: null,
    });
    await exec(process.execPath, [cli, "wake", "set", "command", "--command", adapter, "--json"], { cwd: f.project, env: f.env, timeout: 5000 });
    const serving = f.start(["serve", "--json"]);
    if (delivery === false) await f.until(() => f.waits.some((waiter) => waiter.room === f.roomA), () => `serve never listened: ${serving.stderr()}`);
    else await f.until(() => f.streams.size === 1, () => `serve never opened its stream: ${serving.stderr()}`);
    await delay(500);

    // Twelve seconds of nothing: two rescans' worth for a polling serve.
    const since = f.mark();
    await delay(12_000);
    const idle = since();
    // Whether the service is holding a wait for the seat right now, which no count of new requests shows.
    const heldNow = f.waits.filter((waiter) => waiter.room === f.roomA).length;

    // Seated in another Room by the service, as an MCP client's `add` does, and addressed there.
    const roomB = "rom_StreamRmB";
    f.rooms.add(roomB);
    f.tell("seated", { room_id: roomB, through: 0 });
    const seatedAt = Date.now();
    const sitsInB = () => (delivery === false ? f.waits.some((waiter) => waiter.room === roomB) : serving.stderr().includes(roomB));
    await f.until(sitsInB, () => `serve never found the Room it was seated in: ${serving.stderr()}`, 12000);
    const foundAfter = Date.now() - seatedAt;
    f.say(roomB, `@${instanceId} are you there`, { mention: true });
    await f.until(() => f.linesOf(roomB).some((message) => message.content === "reply from the woken seat"), () => `serve did not answer in the new Room: ${serving.stderr()}`, 12000);
    const wake = (await readFile(marker, "utf8")).trim().split("\n").map(JSON.parse);
    serving.child.kill("SIGTERM");
    await serving.done;
    return { idle, heldNow, foundAfter, wakes: wake.map((item) => ({ room_id: item.room_id, trigger: item.trigger, said: item.messages.map((message) => message.content) })) };
  };
  const polled = await run(false);
  const streamed = await run(true);
  // The same wake either way.
  assert.deepEqual(streamed.wakes, polled.wakes);
  assert.deepEqual(polled.wakes, [{ room_id: "rom_StreamRmB", trigger: "mention", said: [`@${instanceId} are you there`] }]);
  // Polling lists its Rooms on every rescan and holds a wait; on the stream it sends nothing at all.
  assert.equal(listings(polled.idle) >= 2, true, JSON.stringify(polled.idle));
  assert.deepEqual(streamed.idle, [], "serve on the stream sent requests while nothing was said");
  assert.equal(polled.heldNow, 1, "a polling serve is held in a wait by the service");
  assert.equal(streamed.heldNow, 0, "the service holds a wait for a seat that should be sitting on the stream");
  // Told, it looks at once: the next rescan is about 2.5 s away when the seat is taken (12.5 s into a
  // 5 s rhythm), so waiting for it would show here. Asking, it can only be found at a rescan.
  assert.equal(streamed.foundAfter < 1500, true, `found after ${streamed.foundAfter} ms`);
});
