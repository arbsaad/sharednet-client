import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { localError } from "./errors.ts";

/**
 * `--agent gemini[:<model>]`: what `goal run` needs to know of the Gemini CLI, or of a program an image puts in its
 * place with the same name, flags and events (Prometheus's images do). Everything else about a seat is in goal-run.ts.
 */

/** The one variable a Gemini seat signs in with, passed through by name. */
export const GEMINI_KEY = "GEMINI_API_KEY";
/** A tag of its own: an image cached before Gemini seats existed has no `gemini` in it. */
export const GEMINI_IMAGE = "sharednet-goal-agents:2";
export const GEMINI_PACKAGE = "@google/gemini-cli@0.70.0";
/** A session is resumed by its full id. The CLI also takes `latest` and a number, which could be another seat's. */
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What a home may hold of a sign-in, taken out of the record. */
export const GEMINI_SECRETS = ["oauth_creds.json", "google_accounts.json", "gemini-credentials.json", "mcp-oauth-tokens.json", "a2a-oauth-tokens.json", ".env"].map((name) => `.gemini/${name}`);

const settingsFile = (home: string) => `${home}/.gemini/sharednet-settings.json`;

/** The run's settings for a seat, as system settings: they go before the home's own, which stay as they are. */
export function geminiEnvironment(home: string): string[] {
  return ["-e", GEMINI_KEY, "-e", "GEMINI_CLI_TRUST_WORKSPACE=true", "-e", `GEMINI_CLI_SYSTEM_SETTINGS_PATH=${settingsFile(home)}`];
}

export function geminiSetup(home: string, web: boolean): string[] {
  const settings = { security: { auth: { selectedType: "gemini-api-key" } }, tools: { exclude: web ? [] : ["google_web_search", "web_fetch"] } };
  return ["sh", "-c", 'mkdir -p "${1%/*}" && printf "%s" "$2" > "$1"', "sh", settingsFile(home), JSON.stringify(settings)];
}

/** One turn, its prompt on stdin. */
export function geminiCommand(model: string | null, sessionId: string | null): string[] {
  if (sessionId !== null && !SESSION.test(sessionId)) throw localError("invalid_local_state", "A Gemini session is resumed by its full id.");
  return ["gemini", "--approval-mode", "yolo", "--output-format", "stream-json", ...(model ? ["--model", model] : []), ...(sessionId === null ? [] : ["--resume", sessionId])];
}

/** What one event of a turn says: the session it runs in, or how it ended and what it cost. */
export function readGeminiEvent(event: Record<string, unknown>): { session?: string; ended?: { ok: boolean; usage: { input: number; cached: number; output: number } | null }; error?: string } {
  const message = (event.type === "error" ? event : (event.error as Record<string, unknown> | undefined))?.message;
  const error = typeof message === "string" ? { error: message } : {};
  if (event.type === "init" && typeof event.session_id === "string" && SESSION.test(event.session_id)) return { session: event.session_id };
  if (event.type !== "result") return error;
  const { input, cached, input_tokens: prompt, total_tokens: total } = (event.stats ?? {}) as Record<string, unknown>;
  const counted = [input, cached, prompt, total].every((value) => Number.isSafeInteger(value) && (value as number) >= 0) && (total as number) >= (prompt as number);
  // `output_tokens` is the visible answer alone; the total also counts what the model thought, which a budget must see.
  return { ended: { ok: event.status === "success", usage: counted ? { input: input as number, cached: cached as number, output: (total as number) - (prompt as number) } : null }, ...error };
}

/** The file a home keeps a session in. Its name holds eight characters of the id; the id itself is on its first line (or, before 0.70, in its one JSON object). */
export async function geminiSessionFile(home: string, sessionId: string): Promise<string | null> {
  const root = join(home, ".gemini", "tmp");
  const files = await readdir(root, { recursive: true }).catch(() => [] as string[]);
  for (const name of files.filter((file) => /(?:^|\/)chats\/session-[^/]+\.jsonl?$/.test(file))) {
    const text = await readFile(join(root, name), "utf8");
    try {
      const kept = JSON.parse(name.endsWith(".jsonl") ? text.split("\n", 1)[0]! : text) as { sessionId?: unknown } | null;
      if (kept?.sessionId === sessionId) return join(root, name);
    } catch { /* a file cut short is no session to resume */ }
  }
  return null;
}
