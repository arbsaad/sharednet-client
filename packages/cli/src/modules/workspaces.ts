/**
 * Module slot: workspace, `--workspaces own [--merge-check <command>] [--hand-in-check <command>] [--merge-on commit]`. Each seat works in its
 * own copy of the workspace, and a turn is a transaction. When the turn starts, what has been merged into the shared
 * workspace (main) since is merged into the seat's copy; when it ends, the runner commits what the seat changed and merges
 * it into main. A merge that conflicts, or that leaves main failing `--merge-check`, is undone and said to that seat alone,
 * with git's or the command's own words; one that goes in is in main's history, which every seat's copy takes in. Nobody's
 * broken state reaches anyone else's tree.
 *
 * A seat does not wait for its merge: its next turn can start while the last one is still being checked, and it hears only of
 * one that did not go in. Turns that end while a check runs are merged together and checked once; when that fails, halves are
 * checked, so only the merges that fail by themselves are undone. A turn the end of the run cuts short goes the same way when there is a
 * merge check to say whether it may; without one it is kept with its seat. The merge check is run often, so it is quick and
 * misses things: `--hand-in-check`, as slow as it likes, runs once when the run ends, and the merges that broke it are undone.
 *
 * A turn can be most of a run, and nobody gets anything of it before it ends. With `--merge-on commit` a commit the seat makes
 * during its turn is merged then: the seat says with git which piece is whole, and the end of the turn merges the rest.
 *
 * Nothing here reads what the files say: it is git and the task's own command, so it is the same for a bug hunt, a
 * kernel race or a data task. The shared workspace stays where it was, so a check, a snapshot or a score of the run reads
 * main as before. Off by default (`shared`: every seat mounts the one workspace, as before).
 *
 * Every step runs through one shell (`sh`) that sees main and every copy: in a run, the checks' container, as the seats'
 * own user, so what a seat's commands left in its copy belongs to whoever runs git on it. The copies are the caller's to
 * make: in a run, each is an overlay volume over one base copied from main as the run starts, so a copy holds only what
 * its seat changed, and what nobody changed (a build cache, a built tool) is one copy on disk and in memory for all.
 */
import { localError } from "../errors.ts";

export type WorkspaceKind = "shared" | "own" | "drive";

export interface Workspaces {
  kind: WorkspaceKind;
  /** Run in main after the merges that were waiting (own only): the ones it fails on are undone. */
  mergeCheck: string | null;
  /** Run in main when the run ends (own only): the merges it fails on are undone. */
  handInCheck?: string | null;
  /** When a seat's work is merged (own only): as its turn ends, or also at each commit the seat makes. Left out: turn. */
  mergeOn?: "commit";
}

export const SHARED_WORKSPACES: Workspaces = Object.freeze({ kind: "shared", mergeCheck: null }) as Workspaces;

export function parseWorkspaces(kind: string | undefined, mergeCheck: string | undefined, handInCheck?: string, mergeOn?: string): Workspaces {
  if (kind !== undefined && kind !== "shared" && kind !== "own" && kind !== "drive") throw localError("invalid_arguments", "--workspaces must be shared, own or drive.");
  for (const [option, command] of [["--merge-check", mergeCheck], ["--hand-in-check", handInCheck]] as const) {
    if (command !== undefined && kind !== "own") throw localError("invalid_arguments", `${option} runs on what the seats' turns merged: add --workspaces own.`);
    if (command !== undefined && !command.trim()) throw localError("invalid_arguments", `${option} needs a command.`);
  }
  if (mergeOn !== undefined && mergeOn !== "turn" && mergeOn !== "commit") throw localError("invalid_arguments", "--merge-on must be turn or commit.");
  if (mergeOn !== undefined && kind !== "own") throw localError("invalid_arguments", "--merge-on says when a seat's work is merged: add --workspaces own.");
  if (kind === "drive") return { kind, mergeCheck: null };
  return kind === "own" ? { kind, mergeCheck: mergeCheck ?? null, ...(handInCheck ? { handInCheck } : {}), ...(mergeOn === "commit" ? { mergeOn } : {}) } : SHARED_WORKSPACES;
}

/** How often the runner looks for commits under `--merge-on commit`. */
export const COMMITS_EVERY_MS = 10_000;

/** What the opening says, so a seat knows where its changes go and when the others' come in. */
export function workspacesRule(workspaces: Workspaces): string | null {
  if (workspaces.kind === "drive") return DRIVE_RULE;
  if (workspaces.kind !== "own") return null;
  return `Your /workspace is your own copy of the team's. When a turn of yours starts, what the others have merged since is merged into it; ${workspaces.mergeOn === "commit" ? "what you commit is merged into the team's at once, so add to a commit with another one and never amend or rebase it; when the turn ends, the rest is committed and merged too" : "when it ends, what you changed is committed and merged into the team's"}, and the others get it at their next turn. A merge that conflicts${workspaces.mergeCheck ? ` or after which \`${workspaces.mergeCheck}\` fails` : ""} is undone and told to you alone. \`git log\` shows what has been merged, turn by turn.`;
}

/** The opening's words for `--workspaces drive` (see drive.ts). */
export const DRIVE_RULE = "Your /workspace is your own copy of the team's. A file you have not changed takes in what the others land the moment they land it. When a turn of yours ends, every file you changed lands at once, each merged with what the others landed meanwhile, line by line. A file where you and someone else changed the same lines does not land: it gets both sides between <<<<<<< head and >>>>>>> mine, nothing of that turn lands, and you are told; settle those lines and it lands when your next turn ends. What .gitignore ignores (your build) and your .git stay in your copy only. `git status` also shows what the others landed: leave the files you did not change as they are, or your next landing undoes their work.";

/** What a turn-by-turn workspace does for the runner: `own` (git, SeatWorkspaces) and `drive` (DriveWorkspaces). */
export interface TurnWorkspaces {
  copy(seat: string): string;
  prepare(): Promise<void>;
  takeIn(seat: string): Promise<string | null>;
  give(seat: string, turn: number, cut?: boolean): Promise<Merge>;
  giveCommitted(running: ReadonlyArray<{ seat: string; turn: number }>): Promise<Merge[]>;
  unlock(seats: readonly string[]): Promise<void>;
  keep(seat: string, turn: number): Promise<Merge>;
  handIn(check: string): Promise<Merge[]>;
  finish(seats: readonly string[]): Promise<void>;
  /** What the seat hears of a merge, or null when it need not hear of it. */
  told(merge: Merge): string | null;
}

/** Where main's last good state is kept: what has merged (and passed the check). A copy takes in this, not main's HEAD mid-merge. */
export const MAIN_REF = "refs/sharednet/main";
/** Main as the run started. */
const START_REF = "refs/sharednet/start";

/** Main as the run ended, before the hand-in check undid anything. */
const ENDED_REF = "refs/sharednet/ended";

/** `handed_in`, `undone` and `never_passed` are the hand-in check's: see `handIn`. */
export type MergeOutcome = "merged" | "nothing" | "conflict" | "refused" | "unresolved" | "check_failed" | "cut" | "handed_in" | "undone" | "never_passed";
/** `batch`: how many merges its check was run on together. */
export interface Merge { seat: string; turn: number; outcome: MergeOutcome; files: string[]; output: string; wait_ms: number; check_ms: number; total_ms: number; batch?: number; cut?: true; commit?: true }
/** A turn's commit on its way into main, and how the one who gave it hears what came of it. The seat may have gone on since. */
interface Offer { seat: string; turn: number; commit: string; asked: number; settle: (outcome: MergeOutcome, with_: Partial<Merge>) => void; fail: (error: unknown) => void }
export type Shell = (script: string) => Promise<{ code: number; stdout: string; stderr: string }>;

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
/** The end of what a command said: enough to act on, never a whole build log. */
const tail = (result: { stdout: string; stderr: string }, chars = 1_500) => {
  const said = `${result.stdout}${result.stderr}`.trim();
  return said.length > chars ? `…${said.slice(-chars)}` : said;
};
const listed = (files: readonly string[], most = 6) => files.slice(0, most).join(", ") + (files.length > most ? ` and ${files.length - most} more` : "");

export class SeatWorkspaces implements TurnWorkspaces {
  /** Turns waiting to be merged; `landing` while some are. Only `land` and `handIn` touch main, one at a time. */
  private waiting: Offer[] = [];
  private landing = false;
  /** Seats whose turn's end is being committed in their copy: the next turn starts after that, not after the merge. */
  private readonly committing = new Map<string, Promise<unknown>>();
  /** What of main each seat's copy last took in. */
  private readonly taken = new Map<string, string>();
  /** Main's merge commits, and whose turn each is. */
  private readonly merges = new Map<string, { seat: string; turn: number }>();
  /** Each seat's commit that was last given to main, or that its turn started from. */
  private readonly given = new Map<string, string>();
  private readonly sh: Shell;
  private readonly paths: { main: string; seats: string };
  private readonly options: { mergeCheck: string | null; now: () => number };

  constructor(sh: Shell, paths: { main: string; seats: string }, options: { mergeCheck: string | null; now: () => number }) {
    this.sh = sh;
    this.paths = paths;
    this.options = options;
  }

  copy(seat: string): string {
    return `${this.paths.seats}/${seat}`;
  }

  /** Main's mark set where it stands: what a seat's first turn starts from. Each seat's copy is the caller's to make. */
  async prepare(): Promise<void> {
    const marked = await this.git(this.paths.main, ["update-ref", MAIN_REF, "HEAD"]);
    await this.git(this.paths.main, ["update-ref", START_REF, "HEAD"]);
    if (marked.code !== 0) throw localError("workspace_failed", `--workspaces own needs the workspace to be a git repository with a commit: ${tail(marked)}`);
  }

  /**
   * At a turn's start: what has merged into main since, merged into the seat's copy. Null when that went through (or there
   * was nothing); otherwise what to tell the seat first. A copy still holding an unfinished merge of main is left as it is.
   */
  async takeIn(seat: string): Promise<string | null> {
    const dir = this.copy(seat);
    await this.committing.get(seat);
    if (await this.merging(dir)) return null;
    await this.commit(dir, seat, `${seat}: before taking in main`);
    const fetched = await this.git(dir, ["fetch", "-q", this.paths.main, MAIN_REF]);
    if (fetched.code !== 0) return `What the others merged could not be fetched into your workspace. Git said:\n${tail(fetched)}`;
    const main = await this.head(dir, "FETCH_HEAD");
    this.taken.set(seat, main);
    const merged = await this.git(dir, ["merge", "--no-edit", main], seat);
    this.given.set(seat, await this.head(dir));
    if (merged.code === 0) return null;
    const files = await this.conflicted(dir);
    return files.length
      ? `What the others merged since your last turn conflicts with your changes in ${listed(files)}: those files hold both sides between <<<<<<< and >>>>>>>. Nothing of yours is merged while a conflict is left. Git said:\n${tail(merged)}`
      : `What the others merged since your last turn could not be merged into your workspace. Git said:\n${tail(merged)}`;
  }

  /** At a turn's end: the seat's changes committed in its copy and merged into main, or why not. `cut`: the end of the run ended the turn. */
  async give(seat: string, turn: number, cut = false): Promise<Merge> {
    const asked = this.options.now();
    const done = (outcome: MergeOutcome, with_: Partial<Merge> = {}): Merge => ({ seat, turn, outcome, files: [], output: "", wait_ms: 0, check_ms: 0, total_ms: this.options.now() - asked, ...(cut ? { cut } : {}), ...with_ });
    const committed = this.turnCommit(seat, `${seat}: turn ${turn}${cut ? ", cut short by the end of the run" : ""}`);
    this.committing.set(seat, committed.catch(() => undefined));
    const { commit, left } = await committed;
    if (left.length) return done("unresolved", { files: left });
    if (!commit) return done("nothing");
    return this.offer(seat, turn, commit, asked, done);
  }

  /** What the seat changed, committed in its copy: the commit, null when main has it all; or the files still holding both sides of a conflict. */
  private async turnCommit(seat: string, message: string): Promise<{ commit: string | null; left: string[] }> {
    const dir = this.copy(seat);
    // Taking in main left conflicts: those whose files still hold git's markers are not resolved yet.
    if (await this.merging(dir)) {
      const files = await this.conflicted(dir);
      const left = files.length ? lines((await this.sh(`cd ${quote(dir)} && grep -l -E '^(<{7}|>{7})( |$)' -- ${files.map(quote).join(" ")}`)).stdout) : [];
      if (left.length) return { commit: null, left };
    }
    await this.commit(dir, seat, message);
    const commit = await this.head(dir), taken = this.taken.get(seat);
    const had = taken !== undefined && (await this.git(dir, ["merge-base", "--is-ancestor", commit, taken])).code === 0;
    return { commit: had ? null : commit, left: [] };
  }

  /** `--merge-on commit`: of the seats whose turns run, those that committed since the turn started or they were last asked; their commits merged into main. */
  async giveCommitted(running: ReadonlyArray<{ seat: string; turn: number }>): Promise<Merge[]> {
    const asked = this.options.now(), heads = lines((await this.sh(running.map(({ seat }) => `git -C ${quote(this.copy(seat))} rev-parse -q --verify HEAD || echo none`).join("; "))).stdout);
    const committed = running.map((turn, at) => ({ ...turn, head: heads[at] })).filter(({ seat, head }) => head && head !== "none" && head !== this.given.get(seat));
    return Promise.all(committed.map(({ seat, turn, head }) => {
      this.given.set(seat, head!);
      return this.offer(seat, turn, head!, asked, (outcome, with_) => ({ seat, turn, outcome, files: [], output: "", wait_ms: 0, check_ms: 0, total_ms: this.options.now() - asked, commit: true, ...with_ }));
    }));
  }

  private offer(seat: string, turn: number, commit: string, asked: number, done: (outcome: MergeOutcome, with_: Partial<Merge>) => Merge): Promise<Merge> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ seat, turn, commit, asked, settle: (outcome, with_) => resolve(done(outcome, with_)), fail: reject });
      void this.landWaiting();
    });
  }

  /** All that waits, together; then all that came meanwhile. */
  private async landWaiting(): Promise<void> {
    if (this.landing) return;
    this.landing = true;
    while (this.waiting.length) {
      const batch = this.waiting.splice(0);
      await this.land(batch).catch((error: unknown) => batch.forEach((offer) => offer.fail(error)));
    }
    this.landing = false;
  }

  /**
   * The batch merged into main, then one check. When it fails, main goes back and each half goes in by itself, the second on top of
   * what stayed of the first; when all of the first stayed, the second is known to fail (`fails`), and is halved without a check of
   * the whole. One bad merge among n costs about log2(n) checks, none costs one; no merge is undone without a check of its own. An
   * offer that did not merge is settled only when the check passes, as what it conflicts with may be what the check fails on.
   * Whether the check undid any is returned.
   */
  private async land(batch: readonly Offer[], fails = false): Promise<boolean> {
    const main = this.paths.main, began = this.options.now(), before = await this.head(main);
    const went: Array<{ offer: Offer; files: string[]; commit: string }> = [], stayed: Array<{ offer: Offer; settle: () => void }> = [];
    for (const offer of batch) {
      const result = await this.merge(offer), waited = { wait_ms: began - offer.asked };
      if (result.outcome === "merged") went.push({ offer, files: result.files, commit: result.output });
      else stayed.push({ offer, settle: () => offer.settle(result.outcome, { ...result, ...waited }) });
    }
    const from = this.options.now();
    const known = fails && went.length > 1;
    const check = went.length && this.options.mergeCheck && !known ? await this.sh(`cd ${quote(main)} && ${this.options.mergeCheck}`) : null;
    const said = (offer: Offer) => ({ wait_ms: began - offer.asked, check_ms: check ? this.options.now() - from : 0, batch: went.length });
    if (known || (check && check.code !== 0)) {
      await this.git(main, ["reset", "-q", "--hard", before]);
      if (went.length > 1) {
        const half = batch.length >> 1, undid = await this.land(batch.slice(0, half));
        return (await this.land(batch.slice(half), !undid)) || undid;
      }
      went[0]!.offer.settle("check_failed", { files: went[0]!.files, output: tail(check!), ...said(went[0]!.offer) });
      if (stayed.length) await this.land(stayed.map(({ offer }) => offer));
      return true;
    }
    await this.git(main, ["update-ref", MAIN_REF, "HEAD"]);
    for (const { offer, files, commit } of went) {
      this.merges.set(commit, offer);
      offer.settle("merged", { files, ...said(offer) });
    }
    for (const { settle } of stayed) settle();
    return false;
  }

  /** The commit merged into main; `output` is the merge commit, or git's words when there is none. */
  private async merge({ seat, turn, commit }: Offer): Promise<Pick<Merge, "outcome" | "files" | "output">> {
    const main = this.paths.main;
    // The commit itself: the seat may have gone on, and its HEAD be elsewhere. Only protocol 2 gives out a commit no ref names.
    const fetched = await this.git(main, ["-c", "protocol.version=2", "fetch", "-q", this.copy(seat), commit]);
    if (fetched.code !== 0) return { outcome: "refused", files: [], output: tail(fetched) };
    if ((await this.git(main, ["merge-base", "--is-ancestor", commit, "HEAD"])).code === 0) return { outcome: "nothing", files: [], output: "" };
    const merged = await this.git(main, ["merge", "--no-ff", "--no-edit", "-m", `${seat}: turn ${turn}`, commit], seat);
    if (merged.code === 0) {
      const files = lines((await this.git(main, ["diff", "--name-only", "HEAD^1", "HEAD"])).stdout);
      if (files.length) return { outcome: "merged", files, output: await this.head(main) };
      // A turn that only took in what the others did brings nothing: no merge, and nothing to check.
      await this.git(main, ["reset", "-q", "--hard", "HEAD^1"]);
      return { outcome: "nothing", files, output: "" };
    }
    const conflicts = await this.conflicted(main);
    await this.git(main, ["merge", "--abort"]);
    return { outcome: conflicts.length ? "conflict" : "refused", files: conflicts, output: tail(merged) };
  }

  /** Once no seat runs any more: a git command killed with its seat leaves its lock, and with it there nothing of the seat's work can be committed. */
  async unlock(seats: readonly string[]): Promise<void> {
    await this.sh(`rm -f ${seats.map((seat) => quote(`${this.copy(seat)}/.git/index.lock`)).join(" ")}`);
  }

  /** A turn the end of the run cut short: half done, so committed in the seat's copy (and kept with it) but not merged. */
  async keep(seat: string, turn: number): Promise<Merge> {
    const asked = this.options.now();
    await this.commit(this.copy(seat), seat, `${seat}: turn ${turn}, cut short by the end of the run`);
    return { seat, turn, outcome: "cut", files: [], output: "", wait_ms: 0, check_ms: 0, total_ms: this.options.now() - asked };
  }

  /** What to say to the seat about a merge of its turn that did not go in; null when there is nothing to say. */
  told(merge: Merge): string | null {
    return SeatWorkspaces.told(merge, this.options.mergeCheck);
  }

  static told(merge: Merge, mergeCheck: string | null): string | null {
    const turn = `your turn ${merge.turn} was not merged into the team's workspace`;
    switch (merge.outcome) {
      case "merged": case "nothing": case "cut": case "handed_in": case "undone": case "never_passed": return null;
      case "unresolved": return `@${merge.seat} ${turn}: your workspace still has conflicts from taking in the others' work, in ${listed(merge.files)}.`;
      case "conflict": return `@${merge.seat} ${turn}: it conflicts with what is there in ${listed(merge.files)}. It stays committed in your workspace, which takes in the others' work when your next turn starts. Git said:\n${merge.output}`;
      case "check_failed": return `@${merge.seat} ${turn}: after it, \`${mergeCheck}\` failed, so it was undone. It stays committed in your workspace. The command said:\n${merge.output}`;
      case "refused": return `@${merge.seat} ${turn}. Git said:\n${merge.output}`;
    }
  }

  /**
   * When the run ends and nothing waits: `check` on main. When it fails, the last merge it fails after and did not before is taken
   * out, with those after it that build on it and cannot stand without it (`undone`), and main is checked again, until it passes
   * (`handed_in`); main as the run ended stays refs/sharednet/ended. A check that fails on main as the run started says nothing about
   * the merges, and undoes none (`never_passed`). Work is undone on a failure that repeats: a check that
   * fails is run once more. That run and those that look for the merge have SHAREDNET_SEARCHING=1: they may look only at what failed
   * when it last ran without.
   */
  async handIn(check: string): Promise<Merge[]> {
    const main = this.paths.main, said: Merge[] = [];
    const line = async (from: string) => lines((await this.git(main, ["rev-list", "--first-parent", "--reverse", `${from}..HEAD`])).stdout);
    const passes = async (commit: string, searching: boolean) => {
      await this.git(main, ["reset", "-q", "--hard", commit]);
      const run = async (only: boolean) => (await this.sh(`cd ${quote(main)} && ${only ? "export SHAREDNET_SEARCHING=1 && " : ""}${check}`)).code === 0;
      return (await run(searching)) || run(true);
    };
    await this.git(main, ["update-ref", ENDED_REF, "HEAD"]);
    for (let from = this.options.now(); ; from = this.options.now()) {
      const say = (outcome: MergeOutcome, output: string, whose = { seat: "runner", turn: 0 }) => said.push({ seat: whose.seat, turn: whose.turn, outcome, files: [], output, wait_ms: 0, check_ms: 0, total_ms: this.options.now() - from });
      const head = await this.head(main), merges = [START_REF, ...await line(START_REF)];
      if (await passes(head, false)) {
        say("handed_in", head);
        break;
      }
      if (merges.length === 1 || !(await passes(START_REF, true))) {
        await this.git(main, ["reset", "-q", "--hard", ENDED_REF]);
        say("never_passed", head);
        break;
      }
      // Back from the end, twice as far each time, to where it passes: what an early merge broke and a later one mended stays.
      let bad = merges.length - 1, good = bad - 1;
      for (let back = 2; good > 0 && !(await passes(merges[good]!, true)); back *= 2) {
        bad = good;
        good = Math.max(0, good - back);
      }
      while (bad - good > 1) {
        const at = (good + bad) >> 1;
        if (await passes(merges[at]!, true)) good = at;
        else bad = at;
      }
      // Main without it: what came after, each merge's own change again, on top of what came before. By way of where main was, so
      // that a file the check left where a merge has its own is that merge's, and does not stop git.
      await this.git(main, ["reset", "-q", "--hard", head]);
      await this.git(main, ["reset", "-q", "--hard", merges[good]!]);
      const gone = [merges[bad]!], after = merges.slice(bad + 1);
      let again = after.length ? await this.git(main, ["cherry-pick", "-m", "1", "--keep-redundant-commits", ...after]) : null;
      let stuck = "";
      while (again && again.code !== 0 && (stuck = await this.head(main, "CHERRY_PICK_HEAD"))) {
        gone.push(stuck);
        again = await this.git(main, ["cherry-pick", "--skip"]);
      }
      // Git would not even try: main stays as the run ended.
      if (again && again.code !== 0) {
        await this.git(main, ["cherry-pick", "--quit"]);
        await this.git(main, ["reset", "-q", "--hard", ENDED_REF]);
        say("refused", tail(again));
        break;
      }
      for (const commit of gone) say("undone", commit === merges[bad] ? commit : `${commit} builds on ${merges[bad]}`, this.merges.get(commit));
      const stays = after.filter((commit) => !gone.includes(commit));
      for (const [at, commit] of (await line(merges[good]!)).entries()) this.merges.set(commit, this.merges.get(stays[at]!) ?? { seat: "runner", turn: 0 });
    }
    await this.git(main, ["update-ref", MAIN_REF, "HEAD"]);
    return said;
  }

  /** After the run: each seat's last state, committed or not, kept in main's repository as refs/seats/<seat>. */
  async finish(seats: readonly string[]): Promise<void> {
    for (const seat of seats) {
      await this.commit(this.copy(seat), seat, `${seat}: as the run ended`);
      await this.git(this.paths.main, ["fetch", "-q", this.copy(seat), `+HEAD:refs/seats/${seat}`]);
    }
  }

  private git(dir: string, args: readonly string[], as?: string) {
    const who = as ? ["-c", `user.name=${as}`, "-c", `user.email=${as}@seats.sharednet`] : ["-c", "user.name=runner", "-c", "user.email=runner@seats.sharednet"];
    return this.sh(["git", "-C", dir, ...who, ...args].map(quote).join(" "));
  }

  /** The commit a name stands for, "" when there is none. */
  private async head(dir: string, name = "HEAD"): Promise<string> {
    return (await this.git(dir, ["rev-parse", "-q", "--verify", name])).stdout.trim();
  }

  private async commit(dir: string, seat: string, message: string): Promise<void> {
    await this.git(dir, ["add", "-A"]);
    if ((await this.git(dir, ["diff", "--cached", "--quiet"])).code !== 0 || await this.merging(dir)) await this.git(dir, ["commit", "-q", "--no-verify", "-m", message], seat);
  }

  private async merging(dir: string): Promise<boolean> {
    return (await this.head(dir, "MERGE_HEAD")) !== "";
  }

  private async conflicted(dir: string): Promise<string[]> {
    return lines((await this.git(dir, ["diff", "--name-only", "--diff-filter=U"])).stdout);
  }
}
