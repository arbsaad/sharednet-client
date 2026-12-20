/**
 * Module slot: workspace, `--workspaces drive`. Each seat works in its own copy of the workspace, as with `own`, but what
 * travels between the copies is files, not commits: an Open Drive server holds every file's versions (one history per
 * path, one sequence for the whole drive), and a daemon beside each copy keeps it current and lands its changes.
 *
 * - A file a seat has not changed takes in what the others land at once, not when its next turn starts.
 * - When a turn ends, every file the seat changed lands as one changeset: all of it or none. A file that someone else
 *   landed meanwhile is merged with it on the server, that file alone, by the kind of file (an append-only log never
 *   conflicts, JSON key by key, text hunk by hunk). Nobody rebases; files nobody else touched never wait.
 * - A file where both changed the same lines does not land: the seat's copy gets both sides between markers, nothing of
 *   the turn lands, and the seat alone is told. Markers never reach the drive or anyone else's copy.
 * - When the run ends the drive's head is written into the workspace (main) and committed there, so a check, a snapshot
 *   or a score reads main as with the other layouts.
 *
 * The copies are the same overlay volumes as `own`. The server, the daemons and the landings run in the checks' container,
 * as the seats' user, from the Python package in this CLI's `drive/` folder (python3 ≥ 3.8 and git in the task's image).
 * The drive's database is in the record (`drive/drive.db`), with each daemon's log: every landing, file by file, by whom.
 * Turns cut short by the end of the run are kept with their seat, as with `own` without a merge check.
 */
import type { Merge, MergeOutcome, Shell, TurnWorkspaces } from "./workspaces.ts";

/** Where the checks' container finds the drive's Python package and keeps the drive's database and logs. */
export interface DrivePaths { main: string; seats: string; code: string; data: string }

export const DRIVE_PORT = 7700;
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const listed = (files: readonly string[], most = 6) => files.slice(0, most).join(", ") + (files.length > most ? ` and ${files.length - most} more` : "");

interface Landing { ok: boolean; landed?: number; files?: string[]; merged?: string[]; conflicts?: Array<{ path: string; detail: string }>; error?: string; txn?: number; seq?: number }

export class DriveWorkspaces implements TurnWorkspaces {
  private readonly sh: Shell;
  private readonly paths: DrivePaths;
  private readonly seats: readonly string[];
  private readonly options: { now: () => number; sleep: (ms: number) => Promise<void>; port: number };
  /** Each seat's landing in progress: its next turn starts when it is done (see takeIn). */
  private readonly landing = new Map<string, Promise<unknown>>();

  constructor(sh: Shell, paths: DrivePaths, seats: readonly string[], options: { now: () => number; sleep?: (ms: number) => Promise<void>; port?: number }) {
    this.sh = sh;
    this.paths = paths;
    this.seats = seats;
    this.options = { now: options.now, sleep: options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))), port: options.port ?? DRIVE_PORT };
  }

  copy(seat: string): string {
    return `${this.paths.seats}/${seat}`;
  }

  private odrive(args: string, as = "runner"): string {
    return `env PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=${quote(this.paths.code)} python3 -m odrive --url http://127.0.0.1:${this.options.port} --as ${quote(as)} ${args}`;
  }

  /** The server, seeded from main; then a lane daemon beside each seat's copy. Ready when every daemon answers. */
  async prepare(): Promise<void> {
    const { data, main } = this.paths;
    const started = await this.sh(`mkdir -p ${quote(`${data}/logs`)} && (setsid nohup ${this.odrive(`serve --db ${quote(`${data}/drive.db`)} --port ${this.options.port}`)} > ${quote(`${data}/logs/server.log`)} 2>&1 < /dev/null &)`);
    if (started.code !== 0) throw new Error(`the drive did not start: ${started.stderr.trim()}`);
    await this.until(() => this.sh(this.odrive("stat")), "the drive did not answer");
    const seeded = await this.sh(this.odrive(`seed ${quote(main)}`));
    if (seeded.code !== 0) throw new Error(`the drive could not take in the workspace: ${seeded.stderr.trim()}`);
    for (const seat of this.seats) {
      const dir = this.copy(seat);
      // The daemon's socket and log folder are not the seat's work: git leaves them out.
      await this.sh(`[ -d ${quote(`${dir}/.git/info`)} ] && (grep -qx '.odrive/' ${quote(`${dir}/.git/info/exclude`)} 2>/dev/null || echo '.odrive/' >> ${quote(`${dir}/.git/info/exclude`)}); true`);
      const mounted = await this.sh(`(setsid nohup ${this.odrive(`mount --lane ${quote(dir)}`, seat)} > ${quote(`${data}/logs/${seat}.log`)} 2>&1 < /dev/null &)`);
      if (mounted.code !== 0) throw new Error(`${seat}'s copy could not be mounted: ${mounted.stderr.trim()}`);
    }
    for (const seat of this.seats) await this.until(() => this.sh(this.odrive(`status --dir ${quote(this.copy(seat))}`)), `${seat}'s copy did not answer`);
  }

  private async until(probe: () => Promise<{ code: number; stderr: string }>, what: string): Promise<void> {
    let last = "";
    for (let tries = 0; tries < 150; tries += 1) {
      const result = await probe();
      if (result.code === 0) return;
      last = result.stderr.trim();
      await this.options.sleep(200);
    }
    throw new Error(`${what}: ${last}`);
  }

  /**
   * A copy takes in what lands while it lands, so there is nothing to hand over; but the seat's next turn waits until its
   * last turn has landed. The runner does not wait for a landing before the next turn, and a landing takes the copy as it
   * finds it: a turn that wrote meanwhile would land half done, and a file it changed while its earlier version was being
   * merged would be taken as based on the merged version, which it is not.
   */
  async takeIn(seat: string): Promise<string | null> {
    await this.landing.get(seat);
    return null;
  }

  give(seat: string, turn: number, cut = false): Promise<Merge> {
    const work = this.land(seat, turn, cut);
    this.landing.set(seat, work.catch(() => undefined));
    return work;
  }

  private async land(seat: string, turn: number, cut: boolean): Promise<Merge> {
    const asked = this.options.now();
    const ran = await this.sh(this.odrive(`land --dir ${quote(this.copy(seat))} ${quote(`${seat}: turn ${turn}${cut ? ", cut short by the end of the run" : ""}`)}`, seat));
    let landing: Landing;
    try {
      landing = JSON.parse(ran.stdout) as Landing;
    } catch {
      landing = { ok: false, error: `${ran.stdout}${ran.stderr}`.trim().slice(-1_500) || "the landing did not answer" };
    }
    const outcome: MergeOutcome = landing.ok ? ((landing.landed ?? 0) > 0 ? "merged" : "nothing") : landing.conflicts?.length ? "conflict" : "refused";
    const output = landing.ok
      ? (landing.merged?.length ? `merged with others' landings: ${listed(landing.merged)}` : "")
      : landing.conflicts?.length ? landing.conflicts.map((c) => `${c.path}: ${c.detail}`).join("\n") : (landing.error ?? "");
    return { seat, turn, outcome, files: landing.files ?? [], output, wait_ms: 0, check_ms: 0, total_ms: this.options.now() - asked, ...(cut ? { cut: true as const } : {}) };
  }

  async giveCommitted(): Promise<Merge[]> {
    return [];
  }

  async unlock(): Promise<void> {}

  /** A turn the end of the run cut short stays in its seat's copy, unlanded. */
  async keep(seat: string, turn: number): Promise<Merge> {
    const asked = this.options.now();
    const ran = await this.sh(this.odrive(`status --dir ${quote(this.copy(seat))}`, seat));
    let files: string[] = [];
    try {
      files = (JSON.parse(ran.stdout) as { dirty?: string[] }).dirty ?? [];
    } catch {}
    return { seat, turn, outcome: "cut", files, output: "", wait_ms: 0, check_ms: 0, total_ms: this.options.now() - asked };
  }

  async handIn(): Promise<Merge[]> {
    return [];
  }

  /** Main takes the drive's head, as one commit, so whatever reads main after the run reads what the team landed. */
  async finish(): Promise<void> {
    const { main } = this.paths;
    const exported = await this.sh(this.odrive(`export ${quote(main)}`));
    if (exported.code !== 0) throw new Error(`the drive's head could not be written into the workspace: ${exported.stderr.trim()}`);
    await this.sh(`cd ${quote(main)} && git add -A && git -c user.name=sharednet -c user.email=runner@sharednet.invalid commit -q -m 'The drive as the run ended' || true`);
  }

  told(merge: Merge): string | null {
    const turn = `your turn ${merge.turn} did not land`;
    switch (merge.outcome) {
      case "conflict":
        return `@${merge.seat} ${turn}: it conflicts with what someone else landed meanwhile in ${listed(merge.files)}. Nothing of the turn landed. A file you both changed on the same lines now holds both sides between <<<<<<< head and >>>>>>> mine: settle those lines. A file you deleted that they changed is back as they left it: delete it again only if it should still go. A binary file both changed has theirs beside it as <file>.theirs. The rest of your turn lands when your next turn ends.\n${merge.output}`;
      case "refused":
        return `@${merge.seat} ${turn}: ${merge.output}`;
      default:
        return null;
    }
  }
}
