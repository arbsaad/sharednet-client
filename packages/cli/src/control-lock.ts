import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { localError } from "./errors.ts";

/** What a lock directory somebody holds answers to being renamed onto or removed: it is not empty. Windows says EPERM. */
const HELD = ["EEXIST", "ENOTEMPTY", ...(process.platform === "win32" ? ["EPERM"] : [])];

async function ownerRunning(pid: number): Promise<boolean> {
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  // A container without an init/reaper can retain dead children as zombies.
  if (process.platform === "linux") {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      if (["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3))) return false;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; }
  }
  return true;
}
/** Whether the owner `entry` names is gone: its process, or, given `staleAfterMs`, its hold, once it has lasted that long. */
async function ownerGone(lock: string, entry: string, staleAfterMs: number | undefined): Promise<boolean> {
  if (staleAfterMs === undefined) return !await ownerRunning(Number(entry.split("-")[0]));
  const held = await stat(join(lock, entry)).catch(() => null);
  return held !== null && Date.now() - held.mtimeMs > staleAfterMs;
}
/** A populated directory is published atomically; removing only an owner's unique file
 * makes concurrent dead-owner recovery safe. Each agent's state lives in its PID namespace,
 * so an owner is gone when its process is. A lock that processes in other containers share
 * (a project's `.sharednet/`, in a workspace mounted into several) passes `staleAfterMs`
 * instead, as a process id means nothing in another PID namespace. */
export async function withControlLock<T>(paths: { root: string }, kind: "read" | "task" | "handed" | "credential" | "room", work: () => Promise<T>, staleAfterMs?: number): Promise<T> {
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  const lock = join(paths.root, `${kind}-lock`), deadline = Date.now() + 30_000;
  const candidate = await mkdtemp(join(paths.root, `${kind}-candidate-`));
  const owner = `${process.pid}-${randomUUID()}`;
  await writeFile(join(candidate, owner), "", { mode: 0o600 });
  let acquired = false;
  const empty = async () => {
    try { await rmdir(lock); } catch (error) {
      if (!["ENOENT", ...HELD].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  };
  try {
    while (!acquired) {
      // A hold is timed from when it starts, not from when its wait did.
      if (staleAfterMs !== undefined) await utimes(join(candidate, owner), new Date(), new Date());
      try { await rename(candidate, lock); acquired = true; }
      catch (error) {
        if (!HELD.includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        const owners = await readdir(lock).catch(error => { if (error.code === "ENOENT") return []; throw error; });
        for (const entry of owners) {
          if (!/^\d+-[a-f0-9-]+$/.test(entry)) continue;
          if (await ownerGone(lock, entry, staleAfterMs)) await unlink(join(lock, entry)).catch(error => { if (error.code !== "ENOENT") throw error; });
        }
        await empty();
        if (Date.now() >= deadline) throw localError("local_state_busy", `Another ${kind} operation is still running. Retry after it completes.`);
        await pause(10);
      }
    }
    return await work();
  } finally {
    if (acquired) {
      // Held past `staleAfterMs`, it may have been taken over already.
      await unlink(join(lock, owner)).catch(error => { if (error.code !== "ENOENT") throw error; });
      await empty();
    } else await rm(candidate, { recursive: true, force: true });
  }
}
