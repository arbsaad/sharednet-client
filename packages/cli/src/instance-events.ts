/**
 * The stream delivery of a wait (SharedNet decision 2026-12-12). One connection per Instance on
 * which the service says that something happened and never what: a Room the Instance sits in was
 * spoken in, it was seated in another, or one is gone. A seat holding it sits in `wait` without
 * asking: it reads only when told there is something to read, with the reads it already has.
 *
 * Off unless `SHAREDNET_DELIVERY=stream`. Whenever the stream cannot be had (a service without
 * it, a refusal, a connection that will not open) a wait asks exactly as it did before, so the
 * worst this can do is what happened without it.
 */

/** What a seat sitting on the stream is told. */
export type Told = "rung" | "timeout" | "lost";

export interface InstanceEventsDependencies {
  env: Record<string, string | undefined>;
  fetch: typeof globalThis.fetch;
  stderr?: (value: string) => void;
}

export interface InstanceEventsTimings {
  /** The service writes a line about every 15 seconds; this long without one and the connection is taken for dead. */
  silenceMs: number;
  /** How long a stream that ended may take to come back before those sitting on it ask for themselves: no longer than `wait` goes between its own looks. */
  graceMs: number;
  retryBaseMs: number;
  retryCapMs: number;
}

const TIMINGS: InstanceEventsTimings = { silenceMs: 35_000, graceMs: 5_000, retryBaseMs: 1_000, retryCapMs: 30_000 };

/** Whether this process was asked to sit on the stream. */
export function streamDelivery(env: Record<string, string | undefined>): boolean {
  return env.SHAREDNET_DELIVERY?.trim().toLowerCase() === "stream";
}

type State =
  /** Not yet told anything: a wait asks for itself. */
  | "opening"
  /** Told where every Room stands: a wait sits here. */
  | "open"
  /** The stream ended and is being opened again; those sitting stay for the grace time. */
  | "reopening"
  /** Out of reach for now: a wait asks for itself while this keeps trying. */
  | "lost"
  /** The service has no stream for this token: a wait asks for itself, and this does not try again. */
  | "refused"
  | "closed";

/** Per command: who to tell when a stream it holds says its Instance may sit somewhere new. */
const seatedListeners = new WeakMap<object, Set<() => void>>();

/**
 * Calls `listener` each time a stream this command holds says its Instance may sit in a Room it did
 * not: `serve` looks for the Room then, not at its next rescan. Returns the way to stop listening.
 */
export function whenSeated(dependencies: object, listener: () => void): () => void {
  const listeners = seatedListeners.get(dependencies) ?? new Set<() => void>();
  seatedListeners.set(dependencies, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export class InstanceEvents {
  /** Every open Room the Instance sits in and the last sequence said there, as last told. */
  private readonly heads = new Map<string, number>();
  private readonly sitting = new Map<string, Set<(told: Told) => void>>();
  /** For a wait that wants only some of what is said: how far it has looked and found nothing it wanted. */
  private readonly looked = new Map<string, number>();
  private readonly settling = new Set<() => void>();
  private readonly busy = new Set<string>();
  private state: State = "opening";
  private seated = true;
  private connection: AbortController | null = null;
  private grace: ReturnType<typeof setTimeout> | null = null;
  private pause: { timer: ReturnType<typeof setTimeout>; resume: () => void } | null = null;
  private readonly timings: InstanceEventsTimings;
  private readonly origin: string;
  private readonly token: string;
  private readonly dependencies: InstanceEventsDependencies;

  constructor(origin: string, token: string, dependencies: InstanceEventsDependencies, timings: Partial<InstanceEventsTimings> = {}) {
    this.origin = origin;
    this.token = token;
    this.dependencies = dependencies;
    this.timings = { ...TIMINGS, ...timings };
    void this.run();
  }

  /** Read afresh after every await: `close` may have run meanwhile. */
  private is(state: State): boolean {
    return this.state === state;
  }

  /** Whether a wait may sit here instead of asking. */
  get sits(): boolean {
    return this.state === "open" || this.state === "reopening";
  }

  /**
   * Resolves once the stream has said where the Rooms stand, or that it cannot be had, or the time
   * is up. A wait gives it this moment before its first question, so a command that has only just
   * started sits on the stream rather than asking before the stream has had a chance to speak.
   */
  settled(ms: number): Promise<void> {
    if (this.state !== "opening") return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.settling.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.settling.add(done);
    });
  }

  /** The last sequence said in a Room, if this seat may sit on the stream for it. */
  head(roomId: string): number | undefined {
    return this.sits ? this.heads.get(roomId) : undefined;
  }

  /** How far a filtered wait has already looked in vain. */
  lookedThrough(key: string): number {
    return this.looked.get(key) ?? 0;
  }

  noteLooked(key: string, through: number): void {
    if (through > this.lookedThrough(key)) this.looked.set(key, through);
  }

  /**
   * Whether a narrowed wait's Room is being spoken in by others. Told of every line, such a wait
   * would look at each one and find nothing it wanted: more requests than asking ever made. So
   * while its Room is busy the service holds it, as before, and it sits again once it is quiet.
   */
  isBusy(key: string): boolean {
    return this.busy.has(key);
  }

  setBusy(key: string, busy: boolean): void {
    if (busy) this.busy.add(key);
    else this.busy.delete(key);
  }

  /**
   * True once after anything that may have put the Instance in a Room it did not sit in: the first
   * word from the stream, and each `seated`. `serve` lists its Rooms then, and not otherwise.
   */
  takeSeated(): boolean {
    const seated = this.seated;
    this.seated = false;
    return seated;
  }

  /** Sits until the Room is spoken in or gone, the stream is lost, or the time is up. Makes no request. */
  sit(roomId: string, ms: number, signal?: AbortSignal): Promise<Told> {
    if (!this.sits) return Promise.resolve("lost");
    return new Promise<Told>((resolve) => {
      const waiting = this.sitting.get(roomId) ?? new Set<(told: Told) => void>();
      this.sitting.set(roomId, waiting);
      const done = (told: Told) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", aborted);
        waiting.delete(done);
        if (waiting.size === 0) this.sitting.delete(roomId);
        resolve(told);
      };
      const aborted = () => done("timeout");
      const timer = setTimeout(() => done("timeout"), Math.max(0, ms));
      signal?.addEventListener("abort", aborted, { once: true });
      waiting.add(done);
    });
  }

  close(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.connection?.abort();
    if (this.grace !== null) clearTimeout(this.grace);
    if (this.pause !== null) {
      clearTimeout(this.pause.timer);
      this.pause.resume();
    }
    this.tell(null, "lost");
    for (const done of [...this.settling]) done();
  }

  private markSeated(): void {
    this.seated = true;
    for (const listener of [...(seatedListeners.get(this.dependencies) ?? [])]) {
      try {
        listener();
      } catch {
        // A listener's trouble is its own; the stream goes on.
      }
    }
  }

  private tell(roomId: string | null, told: Told): void {
    const rooms = roomId === null ? [...this.sitting.keys()] : [roomId];
    for (const room of rooms) for (const done of [...(this.sitting.get(room) ?? [])]) done(told);
  }

  private lose(state: "lost" | "refused"): void {
    if (this.state === "closed") return;
    if (this.grace !== null) clearTimeout(this.grace);
    this.grace = null;
    this.state = state;
    this.heads.clear();
    this.tell(null, "lost");
    for (const done of [...this.settling]) done();
  }

  private async run(): Promise<void> {
    for (let failures = 0; !this.is("closed") && !this.is("refused"); ) {
      const openedAt = Date.now();
      let outcome = await this.connect();
      if (this.is("closed") || outcome === "refused") return;
      // A stream that ends as soon as it opens is not one to open again at once.
      if (outcome === "ended" && Date.now() - openedAt < this.timings.retryBaseMs) outcome = "failed";
      if (outcome === "ended") {
        // It was open and has ended (its age limit, a dropped connection): open another at once, and
        // let those sitting stay while it comes back. If it does not, they ask for themselves.
        failures = 0;
        if (this.is("open")) {
          this.state = "reopening";
          this.grace = setTimeout(() => this.lose("lost"), this.timings.graceMs);
        }
        continue;
      }
      // It could not be opened: whoever sits here asks for itself, at once, while this keeps trying.
      this.lose("lost");
      failures += 1;
      const wait = Math.min(this.timings.retryBaseMs * 2 ** (failures - 1), this.timings.retryCapMs);
      await new Promise<void>((resume) => {
        this.pause = { timer: setTimeout(resume, wait), resume };
      });
      this.pause = null;
    }
  }

  /** One connection, read to its end: `ended` if the service said anything on it, `failed` if not, `refused` if it has no stream for this token. */
  private async connect(): Promise<"ended" | "failed" | "refused"> {
    const connection = new AbortController();
    this.connection = connection;
    let spoke = false;
    let silence: ReturnType<typeof setTimeout> | null = null;
    const heard = () => {
      if (silence !== null) clearTimeout(silence);
      silence = setTimeout(() => connection.abort(), this.timings.silenceMs);
    };
    try {
      heard();
      const response = await this.dependencies.fetch(`${this.origin}/api/v1/instances/current/events`, {
        method: "GET",
        headers: { authorization: `Bearer ${this.token}`, accept: "text/event-stream" },
        signal: connection.signal,
      });
      if (response.status >= 400 && response.status < 500) {
        // No such route on this service, or not for this token: a wait asks as it always did, and says why if asked.
        await response.body?.cancel().catch(() => undefined);
        this.lose("refused");
        return "refused";
      }
      if (!response.ok || response.body === null || !(response.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
        await response.body?.cancel().catch(() => undefined);
        return "failed";
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        heard();
        buffer += decoder.decode(value, { stream: true });
        for (let cut = buffer.indexOf("\n\n"); cut >= 0; cut = buffer.indexOf("\n\n")) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          if (this.take(block)) spoke = true;
        }
        // An event is a line or two; anything this long is not one.
        if (buffer.length > 1_000_000) break;
      }
      await reader.cancel().catch(() => undefined);
      return spoke ? "ended" : "failed";
    } catch {
      return spoke ? "ended" : "failed";
    } finally {
      if (silence !== null) clearTimeout(silence);
      if (this.connection === connection) this.connection = null;
    }
  }

  /** Takes one event; true if it was one this understands. Comment lines only show the connection is alive. */
  private take(block: string): boolean {
    if (this.state === "closed") return false;
    let event = "";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (event === "" || data === "") return false;
    let said: { rooms?: unknown; room_id?: unknown; through?: unknown };
    try {
      said = JSON.parse(data) as typeof said;
    } catch {
      return false;
    }
    const sequence = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
    const room = typeof said.room_id === "string" && /^rom_[A-Za-z0-9]+$/.test(said.room_id) ? said.room_id : null;
    if (event === "rooms") {
      if (!Array.isArray(said.rooms)) return false;
      const now = new Map<string, number>();
      for (const item of said.rooms as Array<{ room_id?: unknown; through?: unknown }>) {
        const through = sequence(item?.through);
        if (typeof item?.room_id === "string" && /^rom_[A-Za-z0-9]+$/.test(item.room_id) && through !== null) now.set(item.room_id, through);
      }
      // A Room it was not told of before may be one it was seated in while nobody was listening.
      const first = this.state === "opening" || this.state === "lost";
      const fresh = first || [...now.keys()].some((id) => !this.heads.has(id));
      this.heads.clear();
      for (const [id, through] of now) this.heads.set(id, through);
      if (this.grace !== null) clearTimeout(this.grace);
      this.grace = null;
      this.state = "open";
      for (const done of [...this.settling]) done();
      if (fresh) this.markSeated();
      // Whatever was said while the stream was away shows in where the Rooms now stand: everyone looks again.
      this.tell(null, "rung");
      return true;
    }
    if (!this.sits || room === null) return event === "bye";
    if (event === "ring" || event === "seated") {
      const through = sequence(said.through);
      if (through === null) return false;
      const fresh = event === "seated" && !this.heads.has(room);
      if (through > (this.heads.get(room) ?? -1)) this.heads.set(room, through);
      if (fresh) this.markSeated();
      this.tell(room, "rung");
      return true;
    }
    if (event === "gone") {
      // Closed, or the seat left: it asks once more and is told which, as it always was.
      this.heads.delete(room);
      this.tell(room, "rung");
      return true;
    }
    return false;
  }
}

/** One stream per service and token for as long as a command runs; `dependencies` is the command's own. */
const held = new WeakMap<object, Map<string, InstanceEvents>>();

/** The stream this command sits on for a token, opened on first use; null unless stream delivery was asked for. */
export function instanceEventsFor(dependencies: InstanceEventsDependencies, origin: string, token: string): InstanceEvents | null {
  if (!streamDelivery(dependencies.env)) return null;
  const streams = held.get(dependencies) ?? new Map<string, InstanceEvents>();
  held.set(dependencies, streams);
  const key = `${origin}\n${token}`;
  let stream = streams.get(key);
  if (stream === undefined) {
    stream = new InstanceEvents(origin, token, dependencies);
    streams.set(key, stream);
  }
  return stream;
}

/** Hangs up every stream a command opened, so the process can end. */
export function closeInstanceEvents(dependencies: object): void {
  const streams = held.get(dependencies);
  if (streams === undefined) return;
  for (const stream of streams.values()) stream.close();
  held.delete(dependencies);
}
