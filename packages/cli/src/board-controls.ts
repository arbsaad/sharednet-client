import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withControlLock } from "./control-lock.ts";
import { localError } from "./errors.ts";
import { getStoragePaths } from "./storage.ts";
import { mentions } from "./triggers.ts";

export interface BoardMessage {
  sequence: number;
  content: string;
  sender?: { member_id: string; name?: string | null };
  mentions?: string[];
}
export interface Task {
  key: string;
  title: string;
  /** Who holds it; null for an item on the board that nobody holds (listed with `add`, or given back with `release`). */
  owner: string | null;
  status: "open" | "claimed" | "done";
  /** The act that put the task in its present hands: its claim or, for an open item, its listing or its release. */
  claim_sequence: number;
  done_sequence?: number;
  owner_name?: string | null;
  /** Who else works on it (`join`), by member id; left out while nobody has joined. */
  helpers?: string[];
  helper_names?: Array<string | null>;
  /** Its latest progress line (`note`), from its holder or a helper. */
  note?: { text: string; sequence: number; by: string | null };
}
/**
 * A task act. `claim` and `done` are the board's first two; `add` (list an item nobody holds) and `release` (give one
 * back) came with `--task-board open`, and so did `join` (work on an item someone holds) and `note` (say where it
 * stands). A client that does not know an act passes over it.
 */
export type TaskAct = "add" | "claim" | "release" | "done" | "join" | "note";
const ACTS: readonly string[] = ["add", "claim", "release", "done", "join", "note"] satisfies readonly TaskAct[];
export interface TaskBoard {
  /** Complete, ascending board history; implementations must paginate. */
  list(): Promise<BoardMessage[]>;
  post(content: string): Promise<BoardMessage>;
}
const MARKER = "[sharednet-task:v1] ";
/** What makes two titles one task: the title without case or whitespace. */
export const taskKey = (title: string): string => title.toLowerCase().replace(/\s/gu, "");
function titleKey(title: string): string {
  const key = taskKey(title);
  if (!key) throw localError("invalid_task_title", "A task needs a nonempty title.");
  return key;
}
/** A task act's op, title and (for a note) text, or null for a line that is none: ordinary text, a malformed marker. */
export function readTaskAct(content: string): { op: string; title: string; text?: unknown } | null {
  if (!content.startsWith(MARKER)) return null;
  try {
    const act = JSON.parse(content.slice(MARKER.length)) as { op?: unknown; title?: unknown; text?: unknown };
    return typeof act.op === "string" && typeof act.title === "string" && taskKey(act.title) ? { op: act.op, title: act.title, text: act.text } : null;
  } catch {
    return null;
  }
}
export function isTaskMessage(content: string): boolean {
  return content.startsWith(MARKER);
}
export function taskMessage(op: TaskAct, title: string, text?: string): string {
  titleKey(title);
  if (op === "note" && !text?.trim()) throw localError("invalid_task_note", "A note says where the task stands: give it some text.");
  return MARKER + JSON.stringify({ op, title: title.trim(), ...(op === "note" ? { text: text!.trim() } : {}) });
}
export function projectTasks(messages: BoardMessage[]): Task[] {
  const tasks = new Map<string, Task>();
  for (const message of [...messages].sort((a, b) => a.sequence - b.sequence)) {
    const act = readTaskAct(message.content);
    if (!act || !ACTS.includes(act.op) || !message.sender?.member_id) continue;
    const key = taskKey(act.title), task = tasks.get(key), who = message.sender.member_id;
    const held = task?.status === "claimed" && task.owner === who;
    const helping = task?.status === "claimed" && (task.helpers ?? []).includes(who);
    // Whoever acts first wins: a title is listed or claimed once; only its holder gives it back or finishes it.
    if (act.op === "add" && !task) tasks.set(key, { key, title: act.title.trim(), owner: null, owner_name: null, status: "open", claim_sequence: message.sequence });
    else if (act.op === "claim" && (!task || task.status === "open")) tasks.set(key, { ...task, key, title: task?.title ?? act.title.trim(), owner: who, owner_name: message.sender.name ?? null, status: "claimed", claim_sequence: message.sequence });
    // Given back by its holder, an item is nobody's: its helpers leave with it.
    else if (act.op === "release" && held) { Object.assign(task, { owner: null, owner_name: null, status: "open", claim_sequence: message.sequence }); delete task.helpers; delete task.helper_names; }
    else if (act.op === "release" && helping) leave(task!, who);
    else if (act.op === "done" && held) {
      task.status = "done"; task.done_sequence = message.sequence;
    }
    // Anyone may work on an item someone holds; its holder and helpers say where it stands.
    else if (act.op === "join" && task?.status === "claimed" && !held && !helping) {
      task.helpers = [...(task.helpers ?? []), who]; task.helper_names = [...(task.helper_names ?? []), message.sender.name ?? null];
    } else if (act.op === "note" && (held || helping) && typeof act.text === "string" && act.text.trim()) task!.note = { text: act.text.trim(), sequence: message.sequence, by: message.sender.name ?? null };
  }
  return [...tasks.values()];
}
function leave(task: Task, who: string): void {
  const at = (task.helpers ?? []).indexOf(who);
  const helpers = (task.helpers ?? []).filter((_, i) => i !== at), names = (task.helper_names ?? []).filter((_, i) => i !== at);
  if (helpers.length) Object.assign(task, { helpers, helper_names: names });
  else { delete task.helpers; delete task.helper_names; }
}
/** The latest task act by someone else: what a claimant must have looked at before claiming. */
export function latestForeignTaskSequence(messages: BoardMessage[], me: string): number {
  return Math.max(0, ...messages.filter(m => isTaskMessage(m.content) && m.sender?.member_id && m.sender.member_id !== me).map(m => m.sequence));
}
/** The n tasks touched most recently, claimed or done, newest first. */
export function recentTasks(tasks: Task[], n: number): Task[] {
  return [...tasks].sort((a, b) => (b.done_sequence ?? b.claim_sequence) - (a.done_sequence ?? a.claim_sequence)).slice(0, Math.max(0, n));
}
export async function claimTask(board: TaskBoard, who: string, title: string): Promise<Task> {
  const key = titleKey(title);
  if (projectTasks(await board.list()).some(t => t.key === key && t.status !== "open")) throw localError("task_taken", `Task ${JSON.stringify(title)} already exists. Choose a different task.`);
  const posted = await board.post(taskMessage("claim", title));
  const messages = await board.list();
  if (!messages.some(m => m.sequence === posted.sequence && m.sender?.member_id === who && m.content === posted.content)) {
    throw localError("task_state_incomplete", "Task replay is incomplete; ownership has not been granted. Run sharednet task list before doing work.");
  }
  const task = projectTasks(messages).find(t => t.key === key);
  if (task?.owner !== who || task.claim_sequence !== posted.sequence) throw localError("task_taken", `You did not win task ${JSON.stringify(title)}; an earlier claim owns it.`);
  return task;
}
/** `task add`: list an item nobody holds. The first listing of a title wins; one that is already on the board is refused. */
export async function addTask(board: TaskBoard, title: string): Promise<Task> {
  const key = titleKey(title);
  const present = projectTasks(await board.list()).find(t => t.key === key);
  if (present) throw localError("task_exists", `${JSON.stringify(present.title)} is already on the board (${present.status}${present.owner_name ? `, held by ${present.owner_name}` : ""}).`);
  const posted = await board.post(taskMessage("add", title));
  const task = projectTasks(await board.list()).find(t => t.key === key);
  if (!task || task.claim_sequence !== posted.sequence) throw localError("task_exists", `${JSON.stringify(title)} was listed by someone else first.`);
  return task;
}
export function pendingMentions(messages: BoardMessage[], me: { memberId: string; name: string | null }, through: number, readThrough: number): BoardMessage[] {
  const seen = Math.max(through, readThrough);
  return messages.filter(m => m.sequence > seen && m.sender?.member_id !== me.memberId &&
    (m.mentions?.includes(me.memberId) || mentions(m.content, me) || mentions(m.content, { memberId: "", name: "all" })));
}

type Environment = Record<string, string | undefined>;
export function controlPaths(env: Environment, seat: { base_url: string; room_id: string; member_id: string }) {
  const scope = createHash("sha256").update(JSON.stringify([seat.base_url, seat.room_id, seat.member_id])).digest("hex");
  const root = join(getStoragePaths(env).stateDir, "board-controls", scope);
  return { root, read: join(root, "read-through"), tasks: join(root, "held-tasks"), events: join(root, "events.ndjson"), taskSeen: join(root, "tasks-seen-through") };
}
export type ControlPaths = ReturnType<typeof controlPaths>;
export async function readThrough(paths: ControlPaths): Promise<number> {
  return readMark(paths.read);
}
/** A nonnegative sequence kept in one file; a missing file is 0. */
export async function readMark(path: string): Promise<number> {
  try {
    const value = Number(await readFile(path, "utf8"));
    if (!Number.isSafeInteger(value) || value < 0) throw Error("invalid watermark");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw localError("invalid_read_watermark", "A local watermark is invalid; nothing was posted.");
  }
}
async function atomic(path: string, data: string) {
  const temporary = path + "." + randomUUID();
  await writeFile(temporary, data, { mode: 0o600 });
  await rename(temporary, path);
}
export async function noteRead(paths: ControlPaths, sequence: number): Promise<void> {
  if (!Number.isSafeInteger(sequence) || sequence < 0) return;
  await withControlLock(paths, "read", async () => atomic(paths.read, String(Math.max(sequence, await readThrough(paths)))));
}
export async function noteTasksSeen(paths: ControlPaths, sequence: number): Promise<void> {
  if (!Number.isSafeInteger(sequence) || sequence < 0) return;
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  await atomic(paths.taskSeen, String(Math.max(sequence, await readMark(paths.taskSeen))));
}
export async function noteTasks(paths: ControlPaths, tasks: Task[], who: string): Promise<void> {
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  await atomic(paths.tasks, tasks.filter(t => t.owner === who && t.status === "claimed").map(t => JSON.stringify(t.title) + "\n").join(""));
}
export async function controlEvent(paths: ControlPaths, event: Record<string, unknown>): Promise<void> {
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  await appendFile(paths.events, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n", { mode: 0o600 });
}
