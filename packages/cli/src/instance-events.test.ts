// @vitest-environment node

import { afterEach, describe, expect, it } from "vitest";

import { closeInstanceEvents, InstanceEvents, instanceEventsFor, streamDelivery, whenSeated, type InstanceEventsTimings } from "./instance-events.ts";

const ORIGIN = "https://www.sharednet.ai";
const TOKEN = `sni_${"S".repeat(43)}`;
const ROOM = "rom_AbCdEfGhIj";
const OTHER = "rom_KlMnOpQrSt";
/** Short enough to run in a test, long enough that a stream held open for a moment is not taken for one that failed. */
const FAST: Partial<InstanceEventsTimings> = { silenceMs: 200, graceMs: 80, retryBaseMs: 10, retryCapMs: 20 };

type Connection = { url: string; headers: Headers; say: (text: string) => void; end: () => void; aborted: boolean };

/** A stand-in for the service's stream: each fetch is a connection the test speaks on, or an answer it scripts. */
function service() {
  const connections: Connection[] = [];
  const scripted: Array<Response | Error> = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const next = scripted.shift();
    const headers = new Headers(init.headers);
    if (next instanceof Error) {
      connections.push({ url: String(input), headers, say: () => undefined, end: () => undefined, aborted: false });
      throw next;
    }
    if (next) {
      connections.push({ url: String(input), headers, say: () => undefined, end: () => undefined, aborted: false });
      return next;
    }
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; } });
    const encoder = new TextEncoder();
    const connection: Connection = {
      url: String(input),
      headers,
      aborted: false,
      say: (text) => controller.enqueue(encoder.encode(text)),
      end: () => { try { controller.close(); } catch { /* already ended */ } },
    };
    init.signal?.addEventListener("abort", () => {
      connection.aborted = true;
      try { controller.error(new DOMException("aborted", "AbortError")); } catch { /* already ended */ }
    });
    connections.push(connection);
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
  }) as typeof globalThis.fetch;
  return { fetch, connections, scripted };
}

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const rooms = (...heads: Array<[string, number]>) => event("rooms", { rooms: heads.map(([room_id, through]) => ({ room_id, through })) });
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, what: string, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`never: ${what}`);
    await tick(2);
  }
}

const open: InstanceEvents[] = [];
function stream(fetch: typeof globalThis.fetch, timings: Partial<InstanceEventsTimings> = FAST): InstanceEvents {
  const events = new InstanceEvents(ORIGIN, TOKEN, { env: {}, fetch }, timings);
  open.push(events);
  return events;
}
afterEach(() => {
  for (const events of open.splice(0)) events.close();
});

describe("stream delivery is asked for, never assumed", () => {
  it("is on only when SHAREDNET_DELIVERY says stream", () => {
    expect(streamDelivery({})).toBe(false);
    expect(streamDelivery({ SHAREDNET_DELIVERY: "" })).toBe(false);
    expect(streamDelivery({ SHAREDNET_DELIVERY: "poll" })).toBe(false);
    expect(streamDelivery({ SHAREDNET_DELIVERY: "stream" })).toBe(true);
    expect(streamDelivery({ SHAREDNET_DELIVERY: " Stream " })).toBe(true);
  });

  it("opens nothing and sends nothing for a command that did not ask for it", async () => {
    const { fetch, connections } = service();
    const dependencies = { env: {}, fetch };
    expect(instanceEventsFor(dependencies, ORIGIN, TOKEN)).toBeNull();
    await tick();
    expect(connections).toEqual([]);
    closeInstanceEvents(dependencies);
  });

  it("holds one stream per service and token for a command, and hangs every one up with it", async () => {
    const { fetch, connections } = service();
    const dependencies = { env: { SHAREDNET_DELIVERY: "stream" }, fetch };
    const first = instanceEventsFor(dependencies, ORIGIN, TOKEN)!;
    expect(instanceEventsFor(dependencies, ORIGIN, TOKEN)).toBe(first);
    const other = instanceEventsFor(dependencies, ORIGIN, `sni_${"T".repeat(43)}`)!;
    expect(other).not.toBe(first);
    await until(() => connections.length === 2, "both streams opened");
    closeInstanceEvents(dependencies);
    await until(() => connections.every((connection) => connection.aborted), "both hung up");
    // Hung up, a wait is told at once to ask for itself.
    expect(await first.sit(ROOM, 1000)).toBe("lost");
    // A later command gets a stream of its own.
    const again = instanceEventsFor(dependencies, ORIGIN, TOKEN)!;
    expect(again).not.toBe(first);
    closeInstanceEvents(dependencies);
  });
});

describe("an Instance's event stream, as the CLI sits on it", () => {
  it("asks for the stream with the seat's own token, and lets no wait sit before the service has said where the Rooms stand", async () => {
    const { fetch, connections } = service();
    const events = stream(fetch);
    await until(() => connections.length === 1, "opened");
    expect(connections[0]!.url).toBe(`${ORIGIN}/api/v1/instances/current/events`);
    expect(connections[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(connections[0]!.headers.get("accept")).toBe("text/event-stream");
    expect(events.sits).toBe(false);
    expect(events.head(ROOM)).toBeUndefined();
    expect(await events.sit(ROOM, 1000)).toBe("lost");

    // A comment line shows the connection is alive and says nothing about the Rooms.
    connections[0]!.say(": open\n\n");
    await tick();
    expect(events.sits).toBe(false);
    connections[0]!.say(rooms([ROOM, 7]));
    await until(() => events.sits, "told where the Rooms stand");
    expect(events.head(ROOM)).toBe(7);
    expect(events.head(OTHER)).toBeUndefined();
  });

  it("gives a wait that has only just started a moment for the stream to speak, and no longer than it was given", async () => {
    const { fetch, connections } = service();
    const events = stream(fetch);
    await until(() => connections.length === 1, "opened");
    let settled = false;
    const settling = events.settled(1000).then(() => { settled = true; });
    await tick(20);
    expect(settled).toBe(false);
    connections[0]!.say(rooms([ROOM, 0]));
    await settling;
    expect(events.sits).toBe(true);
    // Once it has spoken there is nothing to wait for.
    const startedAt = Date.now();
    await events.settled(1000);
    expect(Date.now() - startedAt).toBeLessThan(50);

    const silent = service();
    const never = stream(silent.fetch);
    const from = Date.now();
    await never.settled(40);
    expect(Date.now() - from).toBeGreaterThanOrEqual(35);
    expect(never.sits).toBe(false);
  });

  it("wakes whoever sits in the Room that was spoken in, and nobody else, without a request", async () => {
    const { fetch, connections } = service();
    const events = stream(fetch);
    await until(() => connections.length === 1, "opened");
    connections[0]!.say(rooms([ROOM, 3], [OTHER, 9]));
    await until(() => events.sits, "open");

    let here: string | null = null;
    let there: string | null = null;
    void events.sit(ROOM, 1000).then((told) => { here = told; });
    void events.sit(OTHER, 60).then((told) => { there = told; });
    connections[0]!.say(event("ring", { room_id: ROOM, through: 4 }));
    await until(() => here !== null, "the sitter in the Room was told");
    expect(here).toBe("rung");
    expect(events.head(ROOM)).toBe(4);
    expect(there).toBeNull();
    await until(() => there !== null, "the other sitter's time ran out");
    expect(there).toBe("timeout");
    expect(events.head(OTHER)).toBe(9);
    expect(connections).toHaveLength(1);
  });

  it("never lets where a Room stands go backwards, and ignores what is not an event it knows", async () => {
    const { fetch, connections } = service();
    const events = stream(fetch);
    await until(() => connections.length === 1, "opened");
    connections[0]!.say(rooms([ROOM, 5]));
    await until(() => events.sits, "open");
    for (const junk of [
      event("ring", { room_id: ROOM, through: 2 }),
      event("ring", { room_id: ROOM, through: -1 }),
      event("ring", { room_id: ROOM, through: "9" }),
      event("ring", { room_id: "not a room", through: 9 }),
      event("ring", { through: 9 }),
      "event: ring\ndata: {not json\n\n",
      "data: {\"room_id\":\"" + ROOM + "\",\"through\":9}\n\n",
      event("something-new", { room_id: ROOM, through: 9 }),
    ]) connections[0]!.say(junk);
    await tick(20);
    expect(events.head(ROOM)).toBe(5);
    expect(events.sits).toBe(true);
  });

  it("says once that the Instance may sit somewhere new: when it first speaks, and at each seated", async () => {
    const { fetch, connections } = service();
    const events = stream(fetch);
    await until(() => connections.length === 1, "opened");
    connections[0]!.say(rooms([ROOM, 0]));
    await until(() => events.sits, "open");
    expect(events.takeSeated()).toBe(true);
    expect(events.takeSeated()).toBe(false);
    // A line said is not a seat taken.
    connections[0]!.say(event("ring", { room_id: ROOM, through: 1 }));
    await tick(10);
    expect(events.takeSeated()).toBe(false);
    connections[0]!.say(event("seated", { room_id: OTHER, through: 2 }));
    await until(() => events.head(OTHER) === 2, "seated");
    expect(events.takeSeated()).toBe(true);
    expect(events.takeSeated()).toBe(false);
  });

  it("tells its own command at once that the Instance may sit somewhere new, so serve looks then and not at its next rescan", async () => {
    const { fetch, connections } = service();
    const dependencies = { env: {}, fetch };
    const told: string[] = [];
    const elsewhere: string[] = [];
    const stop = whenSeated(dependencies, () => told.push("told"));
    whenSeated({ env: {}, fetch }, () => elsewhere.push("told"));
    const events = new InstanceEvents(ORIGIN, TOKEN, dependencies, FAST);
    open.push(events);
    await until(() => connections.length === 1, "opened");
    connections[0]!.say(rooms([ROOM, 0]));
    await until(() => told.length === 1, "told when the stream first speaks");
    expect(events.takeSeated()).toBe(true);
    // A line said is not a seat taken, and nor is a seat in a Room it already sits in.
    connections[0]!.say(event("ring", { room_id: ROOM, through: 1 }));
    connections[0]!.say(event("seated", { room_id: ROOM, through: 1 }));
    await tick(20);
    expect(told).toHaveLength(1);
    connections[0]!.say(event("seated", { room_id: OTHER, through: 2 }));
    await until(() => told.length === 2, "told at seated");
    // By the time it is told, the Room is known and the flag `serve` reads is set.
    expect(events.head(OTHER)).toBe(2);
    expect(events.takeSeated()).toBe(true);
    // Once it stops listening it is told nothing more; another command's listener never was.
    stop();
    connections[0]!.say(event("seated", { room_id: "rom_UvWxYzAbCd", through: 0 }));
    await until(() => events.head("rom_UvWxYzAbCd") === 0, "seated again");
    expect(told).toHaveLength(2);
    expect(elsewhere).toEqual([]);
  });

  it("drops a Room that is gone and wakes its sitter, so the seat asks once more and is told why", async () => {
    const { fetch, connections } = service();
    const events = stream(fetch);
    await until(() => connections.length === 1, "opened");
    connections[0]!.say(rooms([ROOM, 3]));
    await until(() => events.sits, "open");
    const sitting = events.sit(ROOM, 1000);
    connections[0]!.say(event("gone", { room_id: ROOM }));
    expect(await sitting).toBe("rung");
    expect(events.head(ROOM)).toBeUndefined();
  });

  it("opens another stream when one ends, keeps the seat sitting meanwhile, and wakes it to look at where the Rooms now stand", async () => {
    const { fetch, connections } = service();
    const events = stream(fetch);
    await until(() => connections.length === 1, "opened");
    connections[0]!.say(rooms([ROOM, 3]));
    await until(() => events.sits, "open");
    expect(events.takeSeated()).toBe(true);
    await tick(15);

    let told: string | null = null;
    void events.sit(ROOM, 1000).then((value) => { told = value; });
    connections[0]!.say(event("bye", { reason: "max_age" }));
    connections[0]!.end();
    await until(() => connections.length === 2, "opened again");
    // Between the two streams the seat goes on sitting: nothing has been lost yet.
    expect(events.sits).toBe(true);
    expect(told).toBeNull();
    connections[1]!.say(rooms([ROOM, 4]));
    await until(() => told !== null, "woken by the new stream");
    expect(told).toBe("rung");
    expect(events.head(ROOM)).toBe(4);
    // The same Rooms as before: nothing to list again.
    expect(events.takeSeated()).toBe(false);

    await tick(15);
    connections[1]!.end();
    await until(() => connections.length === 3, "opened a third time");
    connections[2]!.say(rooms([ROOM, 4], [OTHER, 0]));
    await until(() => events.head(OTHER) === 0, "told of a Room it did not know");
    // A Room that appeared while nobody was listening may be one it was seated in.
    expect(events.takeSeated()).toBe(true);
  });

  it("tells a sitting seat to ask for itself when the stream cannot be opened again, and goes on trying", async () => {
    const { fetch, connections, scripted } = service();
    const events = stream(fetch);
    await until(() => connections.length === 1, "opened");
    connections[0]!.say(rooms([ROOM, 3]));
    await until(() => events.sits, "open");
    await tick(15);
    const sitting = events.sit(ROOM, 5000);
    scripted.push(new Response("{}", { status: 503, headers: { "content-type": "application/json" } }), new TypeError("fetch failed"));
    connections[0]!.end();
    expect(await sitting).toBe("lost");
    expect(events.sits).toBe(false);
    expect(events.head(ROOM)).toBeUndefined();
    // It keeps trying, and a seat may sit again once it is back; an outage may have hidden a new seat.
    await until(() => connections.length >= 4, "tried again");
    connections.at(-1)!.say(rooms([ROOM, 6]));
    await until(() => events.sits, "back");
    expect(events.head(ROOM)).toBe(6);
    expect(events.takeSeated()).toBe(true);
  });

  it("asks a service that has no stream for this token once, and never again", async () => {
    for (const status of [404, 405, 401, 403, 409]) {
      const { fetch, connections, scripted } = service();
      scripted.push(new Response(JSON.stringify({ error: { code: "not_found" } }), { status, headers: { "content-type": "application/json" } }));
      const events = stream(fetch);
      await events.settled(1000);
      expect(events.sits, String(status)).toBe(false);
      expect(await events.sit(ROOM, 1000), String(status)).toBe("lost");
      await tick(60);
      expect(connections, String(status)).toHaveLength(1);
    }
  });

  it("does not take an answer that is not a stream for one", async () => {
    const { fetch, connections, scripted } = service();
    scripted.push(new Response("<html>a proxy's page</html>", { status: 200, headers: { "content-type": "text/html" } }));
    const events = stream(fetch);
    await until(() => connections.length >= 2, "tried again after the page");
    expect(events.sits).toBe(false);
    connections.at(-1)!.say(rooms([ROOM, 1]));
    await until(() => events.sits, "open");
  });

  it("takes a connection that has gone silent for dead, and opens another", async () => {
    const { fetch, connections } = service();
    const events = stream(fetch, { ...FAST, silenceMs: 60 });
    await until(() => connections.length === 1, "opened");
    connections[0]!.say(rooms([ROOM, 3]));
    await until(() => events.sits, "open");
    // Comment lines keep it alive.
    for (let index = 0; index < 5; index += 1) {
      await tick(25);
      connections[0]!.say(": ping\n\n");
    }
    expect(connections).toHaveLength(1);
    expect(connections[0]!.aborted).toBe(false);
    // Then nothing at all.
    await until(() => connections[0]!.aborted, "the silent connection was dropped", 500);
    await until(() => connections.length === 2, "another was opened");
  });

  it("treats a stream that ends the moment it opens as one that failed, not one to open again at once", async () => {
    const { fetch, connections } = service();
    const events = stream(fetch, { ...FAST, retryBaseMs: 60, retryCapMs: 60 });
    await until(() => connections.length === 1, "opened");
    connections[0]!.say(rooms([ROOM, 3]));
    await until(() => events.sits, "open");
    const sitting = events.sit(ROOM, 5000);
    connections[0]!.end();
    expect(await sitting).toBe("lost");
    await tick(30);
    // Not a loop of connections: the next one waits out the retry time.
    expect(connections).toHaveLength(1);
    await until(() => connections.length === 2, "tried again after the pause", 500);
  });

  it("remembers how far a narrowed wait has looked in vain, per wait, and never backwards", () => {
    const { fetch } = service();
    const events = stream(fetch);
    expect(events.lookedThrough("a")).toBe(0);
    events.noteLooked("a", 5);
    events.noteLooked("a", 3);
    expect(events.lookedThrough("a")).toBe(5);
    expect(events.lookedThrough("b")).toBe(0);
  });

  it("remembers, per wait, that its Room is busy with lines it does not want, until told it is quiet", () => {
    const { fetch } = service();
    const events = stream(fetch);
    expect(events.isBusy("a")).toBe(false);
    events.setBusy("a", true);
    expect(events.isBusy("a")).toBe(true);
    expect(events.isBusy("b")).toBe(false);
    events.setBusy("a", false);
    expect(events.isBusy("a")).toBe(false);
  });

  it("ends a sit when its command is told to stop", async () => {
    const { fetch, connections } = service();
    const events = stream(fetch);
    await until(() => connections.length === 1, "opened");
    connections[0]!.say(rooms([ROOM, 3]));
    await until(() => events.sits, "open");
    const stop = new AbortController();
    const sitting = events.sit(ROOM, 5000, stop.signal);
    stop.abort();
    expect(await sitting).toBe("timeout");
  });
});
