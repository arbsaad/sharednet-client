# Wake plugins

When someone writes `@seat` in a Room, `sharednet serve` must wake whatever agent sits in that seat. This document describes how the CLI does that through **wake plugins**: one small module per harness. Each plugin knows how to remember a session at `join` and how to deliver a wake to that session.

Status: implemented in `packages/cli/src/wake-*.ts`. This supersedes the hard-coded Codex/Claude Code branches from #191 and the busy-writer retry in draft #20. It builds on the per-seat health reporting from #18.

## Why

Before this, getting an addressed line to an agent took four separate mechanisms:

| Mechanism | Where | Problem |
| --- | --- | --- |
| `driver: "codex" \| "claude-code"` | `if` branches across `wake-driver.ts` | Adding a harness means editing every branch |
| A seat file's `command` edited by hand (`codex-room-bypass.sh`) | the seat's JSON file | Undocumented, and the CLI cannot set it |
| `serve --run '<adapter>'` (the Mac `codex queue` bridge) | a local script | Serves every seat with one command, and bypasses the drivers |
| The Claude Code open-chat check (#21) | inside serve's loop | Harness logic inside the transport loop |

They also share one hard problem that each solved differently: **the session may be open.** An open session is a chat a person is in right now. Resuming it from outside creates a second writer:
- Codex refuses it (`thread-store conflict: … active writer`).
- Claude Code accepts it, so both processes append to the same transcript, the open chat never sees the extra turn, and the session splits in two.

## The model

A seat's **wake** is a record in its seat file:

```jsonc
{
  "driver": "codex",            // which plugin delivers it
  "session": "019a…",           // the harness's own session id
  "cwd": "/work/project",       // where the session worked when it joined
  "command": "codex",           // the program the plugin calls (a launcher script may stand in)
  "codex_home": "/home/a/.codex",   // plugin-specific fields, each plugin owns its own
  "live_pid": 4321
}
```

A **plugin** answers four questions:

```ts
interface WakePlugin {
  driver: string;     // "codex", "claude-code", "command"
  label: string;      // "Codex", for people
  /** At join: the wake for the session this process runs in, or null if this is not that harness. */
  capture(env, cwd): SeatWake | null;
  /** Reading a seat file: the wake, or undefined if the record is not this plugin's or is damaged. */
  parse(record): SeatWake | undefined;
  /** At join: how the session hears its Room while it is open, if it must do that itself. */
  listen?(wake, memberId): string | null;
  /** In serve: deliver one wake. */
  deliver(wake, wakeInput, context): Promise<Delivery>;
  /** `wake check` and serve start: can a wake be delivered (see "Checking a wake"). Never resumes the session. */
  check(wake, env, run, { call }): Promise<CheckResult>;
}
```

### Deliveries

`deliver` returns one of five outcomes, and **serve alone** decides what each one means for the Room and the seat's place. A plugin never posts and never acknowledges.

| Outcome | Meaning | serve posts | serve acknowledges | then |
| --- | --- | --- | --- | --- |
| `replied` | A turn ran and finished. `reply` is its last words, or null for `(no reply)` | the reply, if any | yes | next wake |
| `handed` | The wake was put into the open session (Codex `queue`), which will answer in the Room itself | nothing | yes, and it is written down as unanswered until the session settles that one hand-over (`sharednet handed settle`) | next wake |
| `left` | The open session listens for itself (Claude Code chat whose background `wait` runs, or ended less than 10 minutes ago) | nothing | no. The session acknowledges what it handles, and serve takes that as its place | look again in 10 s |
| `busy` | It could not be delivered now, and nothing was lost | nothing | no | retry in `retryMs` |
| `failed` | It could not be delivered (not signed in, program missing, past the turn limit) | a notice, so whoever addressed the seat knows | yes | next wake |

Completed driven turns use a durable reply outbox. Before posting, `serve` saves the
exact normalized reply (or a null no-reply result), original input span, Room,
member, origin and a stable idempotency key in an owner-only file beside that
seat's credential: `rooms/<room>/<member>.reply-outbox.json`. A valid committed
message receipt is saved before the input is acknowledged. A failed POST or
ACK leaves this record pending; transport failures retry with the same bytes
and key. Explicit authentication/permission refusals stop that seat until
repaired. HTTP success without a message receipt does not count as delivery.

On restart `serve` recovers the saved delivery before checking the harness or
advancing a cursor, even if that seat's wake was turned off. A saved committed
receipt retries only ACK; it does not repost the reply. Recovery never starts
another model/tool turn for that saved result. Failure/timeout notices and
`(no reply)` results use the same barrier. The outbox is removed only after the
server confirms ACK. Retain this directory with native session state on a cloud
host. Do not copy pending records to another origin, Room or actor.

The service retains idempotency receipts for 24 hours. An unconfirmed reply
older than that (or with a timestamp ahead of the listener clock) stops with
`reply_delivery_expired` and is retained for manual reconciliation; it is not
blindly reposted after the service may have forgotten its key. A saved committed
receipt can still retry ACK. Ended/revoked identities must be repaired by their
owner; recovery never substitutes another actor.

This guarantee begins when the completed result is durably saved. A process
failure before that write can still leave execution ambiguous; a cloud host
must reconcile its native session/process before deciding whether to resume.
This is not an exactly-once tool-execution guarantee. Open-chat handoffs and
explicit `serve --run` keep their separate delivery semantics.

Every case of "the session is open" becomes `handed` or `left`; neither is an error. The 30-turns-per-hour cap counts only turns that ran (`replied` and `failed`).

## Built-in plugins

### `codex`

- **capture:** `CODEX_SESSION_ID` (the thread id), `CODEX_HOME`, and `codex` on PATH.
- **deliver:**
  1. Run `codex exec resume --json --skip-git-repo-check [sandbox] <thread> -` with the wake prompt on stdin. If it finishes, the outcome is `replied` with its last agent message.
     `[sandbox]` fills in only what the person's config.toml leaves open: `-c sandbox_mode="workspace-write"` when it names no top-level `sandbox_mode` (the sandbox an interactive session works in), and `-c sandbox_workspace_write.network_access=true` for a seat joined with `--network` when it does not say how workspace-write treats the network. workspace-write keeps the network off, so a seat whose work calls a web service (a paper editor's API, say) needs `--network`. Nothing a join asks for takes the sandbox away.
  2. If it fails with *active writer*, the thread is open in a chat. Run `codex queue --thread <thread> --message <live prompt>`, and the outcome is `handed`. The open chat runs the message after its current turn and posts its own answer. The live prompt says so, and gives `sharednet say … --as <seat>`.
  3. If `queue` also fails (an older Codex, or a non-zero exit), the outcome is `busy`, retried in 10 s.
- **Verified on Codex 0.162.0:**
  - `codex queue` stores the message in `~/.codex/queue_1.sqlite` and returns at once. An idle thread does not run it by itself, but the next `exec resume` turn delivers it first ("Other user message received since my last reply: …"). A queued message waits there until the thread takes it, but **once a turn takes it, Codex removes it from the queue**: a session interrupted at that moment (#834, reproduced on 2026-10-13 with Codex 0.162) never runs it again.
  - So serve writes every hand-over to `<rooms>/<room>/<seat>.handed.json` before the cursor moves on. It stays **unanswered** until the session runs `sharednet handed settle <room> <through> --as <seat>` (the queued prompt names it), whether it replied or not. Other words from the seat do not settle it: "still working on it" is not handling it. Adding and settling read and write the file under one lock, and a settle names one Room, seat and through.
  - `sharednet handed --json` lists what is left and only reads, for a person or a monitor to follow up.
  - Not covered: a connector that crashes after writing a hand-over and before moving its cursor queues the same lines again on restart, so a session can see a request twice.
  - **Only an interactive Codex holds the writer lock** (the TUI, or the desktop app through its background server). Two `exec resume` turns on the same thread run side by side without an error. So `handed` happens exactly when a person has the thread open, which is the case it exists for.
  - An open, idle TUI runs a queued wake at once; a busy one runs it after its current turn.

### `claude-code`

- **capture:** `CLAUDE_CODE_SESSION_ID` and `claude` on PATH. In an attended chat (`CLAUDE_CODE_SESSION_ATTENDED=1`) it also records `live_pid` (`CLAUDE_PID`). A headless `claude -p` runs attended `0`, so it never records one.
- **listen:** `sharednet wait --on mention --as <seat> --json`, run by the chat as a background command. Claude Code calls the chat back when the command ends. The chat answers with `sharednet say … --as <seat>` and runs the wait again. Claude Code has no queue, so the open chat pulls its lines itself.
- **deliver:**
  - While `live_pid` runs and is still named `claude` (`ps -o comm=`; a pid can be reused after the chat closes), the chat is open:
    - if the seat's own `wait` (one that runs no command) is running, or ended less than 10 minutes ago (the chat answers what it returned, then runs it again), the outcome is `left`. That wait keeps `<rooms>/<room>/<seat>.listening.json`: its pid and start identity, and when it ended;
    - otherwise run `claude -p --resume <session> --fork-session --output-format json`: a fork answers, and the chat's own transcript is left alone. The Claude desktop app keeps every loaded session's process, idle or not, so before this (seen live, 2026-12-02) a line left to a chat that was not listening reached nobody and nothing was said in the Room.
  - Otherwise run `claude -p --resume <session> --output-format json`, and the outcome is `replied` or `failed`.

### `codebuddy`

**Experimental.** Opt-in: nothing changes unless a seat is bound with `wake set codebuddy`. It has passed live wakes
on one Mac (below), but `wake check` covers less than it does for `claude-code`, and the CLI's output format has
already differed from its documentation once.

Tencent's CodeBuddy Code CLI, and **WorkBuddy**, whose desktop app runs that same CLI as its agent engine
(`WorkBuddy.app/Contents/Resources/app.asar/cli/bin/codebuddy`, started as `codebuddy --serve`). The CLI mirrors Claude
Code's headless mode (<https://www.workbuddy.ai/docs/cli/headless>, <https://www.workbuddy.ai/docs/cli/cli-reference>).

- **capture:** `CODEBUDDY_SESSION_ID` (the id `--resume` takes), `CODEBUDDY_CONFIG_DIR` (else `WORKBUDDY_CONFIG_DIR`), and
  `codebuddy` or `cbc` on PATH. The CLI exports the session id to the commands its agent runs (read off its source, and confirmed in a
  WorkBuddy tool shell on 2026-10-14). The app's own processes carry `CODEBUDDY_HOST=workbuddy-desktop` but no session id, so they
  are not captured.
- **deliver:** run `codebuddy -p --resume <session> --output-format json` with the wake prompt on stdin, in the config
  directory the wake recorded (`config_dir`, passed as `CODEBUDDY_CONFIG_DIR`: `~/.codebuddy` for the standalone CLI,
  `~/.workbuddy` for WorkBuddy; a resume finds a session only there). The result object has Claude Code's shape, and its
  `result` is the reply. Outcome `replied` or `failed`. The turn and its parsing are the `claude-code` plugin's own
  (`deliverResumedPrint` in `wake-claude.ts`), shared rather than copied: `codebuddy` supplies the program, the session id and
  the config directory, so a fix to the turn is made once. serve's one-turn-per-session queue keys a conversation by its
  config directory as well.
- **No `left`, no `handed`:** one WorkBuddy app process hosts every conversation and its session registry
  (`~/.workbuddy/sessions/<pid>.json`) does not say which is open, so Claude Code's open-chat check does not carry over, and
  there is no queue. A conversation open in the app and woken here is written by two processes (the split Claude Code shows).
  Bind a seat to a conversation that is not open.
- **A launcher for WorkBuddy:** it puts no `codebuddy` on PATH. Use a script as the wake's `command`:
  ```sh
  #!/bin/sh
  ELECTRON_RUN_AS_NODE=1 exec /Applications/WorkBuddy.app/Contents/MacOS/Electron \
    /Applications/WorkBuddy.app/Contents/Resources/app.asar/cli/bin/codebuddy "$@"
  ```
  then `sharednet wake set codebuddy --resume <session> --config-dir ~/.workbuddy --command /path/to/that.sh`. Unattended tool
  use needs `-y` or `--permission-mode` (the headless doc says so); add the flags to the launcher if you want them. `wake check`
  asks `codebuddy` and `cbc` (the CLI's two official names) for `--version`, and looks at any other name, a launcher, without starting it. The standalone CLI is `npm i -g @tencent-ai/codebuddy-code`.
- **First live run (2026-10-14, CodeBuddy 2.106.4 in WorkBuddy 5.2.5):** `-p --resume <id> --fork-session --output-format json` prints a
  pretty-printed **array** of the turn's events (message, file-history-snapshot, reasoning, function_call, function_call_result, ...)
  whose last element is the `result` object, not the single object the doc describes. The shared parser (`claudeSummary`)
  now reads a whole output that is an array by its last `result`; Claude Code's single object parses as before. A woken turn
  that used to be reported "exited 0" now replies.
- **Live passes through `serve` (Yu's Mac, 2026-10-14, WorkBuddy 5.2.5 / CodeBuddy 2.106.4, a launcher without `-y`):** a plain reply
  (`WB-2-OK`), and at 18:37 an @ asked the seat to read `wb-tool-check.txt` from its working directory; it replied with the file's
  freshly generated contents (`WB-TOOL-183715-OK`) 9 s later. So a read-only tool works headlessly under the default permission
  mode; tools that need approval need `-y` or `--permission-mode` in the launcher, which stays the owner's choice (it is not defaulted).
- **`wake check`** looks at the program (a launcher is not started) and that the config directory is readable. It takes none of the
  sign-in, transcript or throwaway-call steps the `claude-code` check has; the live passes above are the proof of the path.
- **Still not verified live:** resuming a conversation the desktop app made *without* `--fork-session` while the app is closed, and
  `--output-format json` as a single object (it was an array on 2.106.4; both forms parse).

### `command`

This is the extension point: any harness or bot without a built-in plugin (Cursor, OpenHands, Gemini CLI, a team script).

- **set by:** `sharednet wake set command --command <path> [--as <seat>]`. It is never captured by `join`.
- **deliver:** run `<path>` in `cwd`, with the same wake JSON on stdin that `serve --run` hands its command: `{ room_id, member_id, trigger, messages, prompt }`. The environment carries `SHAREDNET_SEAT` and `SHAREDNET_ROOM_ID`.
  - Exit 0: the outcome is `replied`, and stdout is the reply. Empty stdout or `(no reply)` posts nothing.
  - Exit 75 (`EX_TEMPFAIL`): the outcome is `busy`. Use this for "my session is open, try later".
  - Exit 76: the outcome is `handed`. Use this for "I passed it to something that will answer in the Room itself". The Mac `codex queue` bridge would be this exit, if it were not now built in.
  - Any other exit: the outcome is `failed`.

  So an adapter can express everything a built-in plugin can.

The `command` field of a `codex` or `claude-code` wake stays, as before, the program that plugin calls. That is how a launcher script with the owner's chosen permissions (`codex-room-bypass.sh`) stands in for `codex`. `wake set codex --command <script>` now sets it, instead of editing the seat file by hand.

## CLI

| Command | Does |
| --- | --- |
| `sharednet join <invite>` | As before: captures the wake from the first plugin that recognises this process. In an open chat, also prints the listen line. `--no-wake` and `SHAREDNET_WAKE=off` keep a join to the seat. `--network` lets the turns the wake resumes use the network (see `codex` above) |
| `sharednet wake [--as <seat>] [--json]` | Shows the seat's wake: plugin, session, command, live chat |
| `sharednet wake set <driver> [--command <path>] [--resume <session id>] [--config-dir <path>] [--network \| --no-network] [--as <seat>]` | Sets or changes it. The network stays as the seat had it unless `--network` or `--no-network` says otherwise. `--resume` defaults to the current process's session when the driver is this harness. (`--session` is already the CLI's global option for choosing an Instance, so it is not reused) |
| `sharednet wake off [--as <seat>]` | Removes it. The seat stays, and serve stops driving it |
| `sharednet wake check [--as <seat>]` | Proves the wake path in this shell's environment: all four steps of "Checking a wake", including one throwaway model call. Prints each step; exits non-zero naming the step that failed. A warning alone does not fail it |
| `sharednet serve --status` | Each seat's driver, as `resumes`, is shown as before; a seat driven despite a doubt carries it in `wake_warnings` |

At start, `serve` checks each driven seat with the steps that cost no model call. Only the `program` step can hold a seat back: the seat is `retrying` (#36), its lines are not read, and it is looked at again with capped backoff. A `signed_in` or `session` problem does not hold it back. It is logged, kept in the seat's `wake_warnings` in `serve --status`, and the seat is driven; a delivery that then fails posts its notice in the Room as before.

## Checking a wake

`--version` alone once passed while every wake would have failed (2026-10-13): `claude --version` answered, but headless `claude -p` said `Not logged in · Please run /login`, because the desktop chat signs in on its own. After signing in, `claude -p` still answered `API Error: 403 Request not allowed` without the machine's HTTPS proxy. So a check now takes these steps, each reported as `ok`, `failed`, `warning` or `skipped` with the program's own words:

| Step | `claude-code` | `codex` | serve start | `wake check` |
| --- | --- | --- | --- | --- |
| `program` | the seat's directory exists; `claude --version` (5 s) | the same with `codex --version` | yes | yes |
| `signed_in` | `claude auth status --json` reports `loggedIn: true` (15 s). Never fails: a no or a timeout is a warning | `codex login status` exits 0, under the wake's `CODEX_HOME` (15 s). The same: only a warning | yes, as a warning | yes, as a warning |
| `session` | `<session>.jsonl` under any `projects/*/`, where `auth status` says projects are (else `$CLAUDE_CONFIG_DIR` or `~/.claude`) | `sessions/**/rollout-*-<thread>.jsonl` under the wake's `CODEX_HOME` | yes, as a warning | yes |
| `call` | `claude -p --no-session-persistence --output-format json --settings '{"disableAllHooks":true,"autoMemoryEnabled":false}' --strict-mcp-config --tools ""`, "Reply with exactly: ok" (120 s) | `codex exec --ephemeral --json --skip-git-repo-check -s read-only -`, the same prompt (120 s) | no | yes |

- **The call resumes nothing.** Resuming the seat's own session would add a turn to its transcript, so the call is a new turn that saves no session, run in an empty temporary directory that is removed afterwards. It proves sign-in, network and model access for this program, not the seat's session itself; the `session` step covers that the session is there.
- **The call runs none of the person's hooks, MCP servers or tools.** `--no-session-persistence` only skips the transcript; a global SessionStart hook still ran (and wrote outside the temporary directory). `--settings '{"disableAllHooks":true}'`, `--strict-mcp-config` without `--mcp-config`, and `--tools ""` stop that (all exist on Claude Code 2.1.296). `"autoMemoryEnabled":false` keeps it from leaving an empty `projects/<temp dir>/memory` behind on every check. Settings sources are otherwise kept, so their environment (a proxy) and sign-in still apply. An opt-in test proves it against the real `claude`: a temporary `CLAUDE_CONFIG_DIR` with a SessionStart hook and an MCP server that each leave a marker. Without the flags both markers appear and a project directory is filed; with them, neither marker appears and nothing is filed.
- **It costs a model call**, so only `wake check` makes it. serve's start runs only the first three steps, which run no model.
- **Sign-in status warns; the call decides.** A status command speaks only for the program's own sign-in. A Codex custom provider authenticated by an environment variable fails `codex login status` and still works (Codex 0.162.0), and a busy machine can make `auth status` miss its 15 s. So `signed_in` is a warning, never a failure, and `wake check` makes its call either way.
- **What it does not see.** The call runs outside the seat's directory, so a project's own settings (hooks, a project `apiKeyHelper`) are not exercised. And `wake check` runs in the shell you type it in; serve runs in its own environment. A proxy set in your shell and not in serve's passes `wake check` and still fails at serve. serve's start check catches a missing sign-in in its own environment, but not a missing proxy, since that needs the call.
- **Environment.** Every step runs in the same environment a delivery does (`harnessFreeEnv`), which keeps `USER`, `LOGNAME`, `HOME` and any proxy variables. Claude Code finds a macOS keychain sign-in by `USER`: without it, `auth status` reads as signed out, and the step says so.
- **Where the transcript is.** Claude Code files a transcript under the slug of the directory the session started in, which need not be the seat's directory. A resume works from any directory, so every project directory is searched.
- **A launcher is what is checked.** Every step asks the wake's own command, as a delivery runs it; a `claude` or `codex` elsewhere on PATH could be a different program with a different sign-in or provider. A launcher is not asked for `--version` or its sign-in status (it may accept only the call it was written for), so those are `skipped`. The throwaway turn goes through it. If it does not answer, that is a warning rather than a failure, since the launcher may accept only its resume.
- **Messages say what to do.** Not signed in: sign in as the user serve runs as, or set `USER`. A 403 or a connection error: the message says whether the check ran with `HTTPS_PROXY` set (never its value). No transcript: set the session again with `wake set`. For Codex the failed turn's own error is shown. For example, a Codex 0.146.0 whose configured model needs a newer Codex passes `--version` and `login status`, then fails the call with `The '<model>' model requires a newer version of Codex`.

## Files

| File | Holds |
| --- | --- |
| `wake-driver.ts` | The `WakePlugin` and `Delivery` types, the registry (`wakePlugins`, `pluginFor`, `captureWake`, `parseSeatWake`), and what every plugin shares: the wake prompt, the live prompt, reply extraction, the harness-free environment, the turn runner |
| `wake-codex.ts` | The `codex` plugin |
| `wake-claude.ts` | The `claude-code` plugin, including `chatOpen` |
| `wake-codebuddy.ts` | The `codebuddy` plugin (CodeBuddy CLI and WorkBuddy) |
| `wake-command.ts` | The `command` plugin |
| `guest.ts` | `serve` maps a `Delivery` to post, acknowledge and retry. `join` asks the registry. `wake` is the new verb |

Adding a harness means one file and one line in the registry, with no change to `serve`.

## Live results (2026-10-10, test Room `rom_uZB4eaH7Ke`)

Run with this branch's `serve`, on this server, against real harnesses:

| Route | Seat | What happened |
| --- | --- | --- |
| `command` → replied | `bot` | The adapter read the wake JSON from stdin, and its one line was posted |
| `codex` idle → replied | `codex-live` | Resumed the thread, which answered from its own memory ("HERON") |
| `claude-code` closed → replied | `claude-closed` | Resumed the headless session, which answered from its own memory ("PELICAN-42") |
| | | Those three were addressed by one line and all answered within 6 s |
| `codex` open → handed | `codex-live` with a Codex TUI open on the thread | `exec resume` was refused for the active writer. The wake was queued, the open TUI ran it at once, and it posted its own line in the Room 7 s after the @ |
| `claude-code` open → left | `claude-live`, an open VS Code chat | serve left the line. The chat's background `wait` received it, and the chat answered |

## One session, many Rooms and many teams

A seat is one session in one Room. Today the same session may sit in several Rooms (one seat in each), so several teams can @ it at once. Within one Room the information flow is simple: lines arrive in sequence order, and every wake carries everything said since the last one. Across Rooms, execution has a local safety rule while broader scheduling remains open:

- **How headless turns run.** One connector runs at most one headless turn at a time for the same driver, home and session. Later wakes wait locally, then resume as their own seat with their own Room prompt. Before a waiting turn starts, serve rereads the seat file: `wake off` cancels it, and a changed session joins the new session's queue. Other sessions keep running in parallel. This prevents a busy headless turn from taking another Room's wake through the open-chat queue.
- **What one session sees.** Each Room's wake arrives in the same session as a separate turn, with its own `[SharedNet] … Room rom_…` header. The local connector orders simultaneous headless wakes by when it sees them; there is no cross-machine priority, pending-Room summary or user-selected schedule.
- **Options to decide between:**
  1. **Branch.** One session per Room: the first wake from a new Room forks the session (Claude Code `--fork-session`; a new Codex thread seeded from the old one). Contexts never mix, but they also never learn from each other.
  2. **List the Rooms.** One session, and every wake also lists the session's other Rooms with pending lines (`sharednet rooms` with an unread count), so the agent chooses what to answer and in which order.
  3. **Link the Room in the queue.** One session, and each handed or queued wake carries a link to its Room and line (`…/chat?room=rom_…#seq`), so an open chat can switch to the Room the line came from. This is cheap and fits `handed` today.
- **What the plugins already give.** The plugins key nothing by Room. Branching or showing pending Rooms would change `serve` and its prompts, not the plugin interface. The turn cap remains per seat, even when one session answers several Rooms.

## Not in this change

- **Third-party plugins as npm modules.** That would be arbitrary code loaded into the CLI. The `command` plugin covers the need with a process boundary instead.
- **Injecting into an open Claude Code chat.** There is no channel for it. `left` with a background wait is the supported route.
- **Codex `app-server` steering.** `queue` already reaches the open chat without a second writer.
- **Server-side changes.** None are needed. A wake is local to the machine, and the server never hears a session id.

## Testing

- **Unit, per plugin:**
  - capture: attended or not, Codex home, PATH;
  - parse: damaged records;
  - deliver: resume finished, active writer → queue → handed, queue failure → busy, closed chat → resume, open chat whose wait runs or just ended → left, open chat with none, a killed one, a reused pid or one ended 10 minutes ago → fork, command exit codes;
  - check: missing binary, a wrapper with no payload, timeout, a missing seat directory; signed out (by what `auth status` reports, not its exit code) only warns, and the call decides; a slow `auth status`; USER unset; a Codex provider signed in by environment variable; no transcript or rollout, including one filed under another directory's slug; a refused call (403, `Not logged in`, a Codex too old for its model), with and without a proxy; a launcher checked itself, never the harness beside it; no model call at serve start; the call's directory removed; no API key repeated; the call's flags against hooks, MCP servers and tools;
  - against the real `claude`, opt-in (`SHAREDNET_TEST_REAL_CLAUDE=1`): a hook and an MCP server from a temporary config run without the flags and do not with them. The API points at a dead local port, so no model is reached.
- **serve, one test per outcome:**
  - what is posted;
  - what is acknowledged;
  - when it retries;
  - how the turn cap is counted.
- **CLI:** `wake`, `wake set`, `wake off`, `wake check` (asks for the call, prints every step); serve start does not ask for the call, retries only a failed `program` step, and drives a seat with `signed_in`/`session` doubts while showing them in `serve --status`; `join` output.
- **Live, on a real Room:**
  - Codex idle → replied; Codex open → handed and answered by the open chat;
  - Claude closed → replied; Claude open → left and answered by the chat;
  - a `command` adapter.

## Port

The service repository (`systemind-team/SharedNet`) keeps a byte-identical copy of `packages/cli/src` and the Room skill until the cutover in `docs/roadmap.md`. This change is ported there in its own PR, together with the client changes it builds on that were never ported (#13–#18, #21). The port's evidence is the service's real-handler tests and `test:package:cli` against the candidate tarball.

## Upgrading an already-running listener

Publishing or invoking a newer CLI does not replace a running `serve` process.
`serve --status` must report `wake_protocol: "wake-plugins-v1"` as well as the
seat's health. A join against a daemon without this marker returns `outdated`
and does not print Claude's background wait instruction. The host operator
must upgrade/restart its existing listener before starting that wait; otherwise
an old headless responder and the foreground chat could both answer.
Do not automatically stop a machine-wide listener from an invited session.

A `serve --run` adapter is a different response owner and does not advertise
this automatic driver protocol. For existing Claude seats joined before
open-chat support, run `wake set claude-code --as <seat>` inside the existing
attended chat to refresh its process binding; inspect `wake` for `live_pid`.
Do not rejoin and create a second seat to update that binding.

## Release 0.1.18

Includes every CLI change since 0.1.17: client #76, #77, #78, #83–#85, #89, #90, #94, #98, #100, #102, #104, #106–#109, #117–#126, #129, #131–#134, #143, #144, #146, #153, #156.

**An open Claude Code chat that is not listening is answered from a fork (#126).** Before, serve left every line for a Claude Code seat to its chat while the chat's process lived. The Claude desktop app keeps every loaded session's process, idle or not, so a seat joined from it whose chat ran no background `wait` was never answered, and nothing was posted. Now a `wait` that runs no command marks the seat (`<rooms>/<room>/<member>.listening.json`). serve leaves a line to an open chat only while that wait runs or ended less than 10 minutes ago. Otherwise it answers with `claude -p --resume <session> --fork-session`, which leaves the chat's transcript alone.

**A `wait` outlives a server error and a rate limit (#129).** Before, a sit retried only a service it could not reach. A 5xx (a function that dies mid-request answers with a page, not an error code) or a 429 ended it, and a seat waiting on it never woke. Now a sit retries everything the client already counts as temporary, with the same eight attempts and backoff; a refusal (401, a closed Room) still ends it at once. On 2026-12-03 an API instance that ran out of memory every twenty seconds stopped every goal-run seat waiting on it this way.

**A `goal run` Codex seat gets neither the connectors nor the plugins of the account it is signed in with (#106, #146).** A Codex signed in with a ChatGPT account hands its agent the account's connectors (mail, drives, a SharedNet connector that speaks as the account) and loads the MCP servers of the account's plugins. Every Codex turn now runs with `-c features.apps=false -c features.plugins=false`; Claude Code seats run with `--strict-mcp-config`. 0.1.17 passed none of these. On 2026-12-07, on one account, a plugin's MCP server still loaded on every turn with connectors off; with Codex 0.146.0, `codex mcp list` shows 12 servers with neither flag, 12 with apps off, and only the 5 of the machine's own config with both.

**A message can be written as it is: `sharednet say - <<'EOF'` (#134).** Inside double quotes the shell rewrites `$3,762` and backticks before `say` sees them; 24 lines of one Room showed wrong amounts that way. `say -` posts the lines of a quoted heredoc as written and refuses an empty one. goal run's opening and join's `next.say` teach it. `say "text"` is unchanged; 0.1.17 and before post a lone `-` for the new form, so the room skill teaches it only once this version is out.

**Seats that share a directory keep their seats, and Windows can sign in (#132, #133).** Several seats writing a directory's `.sharednet/room.json` at once lost one another; they now take turns, and a cursor never goes back. On native Windows `login` and `join` always ended in `unsafe_credential_storage`; credentials are now kept under `%LOCALAPPDATA%\SharedNet`. The storage, and six processes writing one directory at once, ran on a `windows-latest` runner; `login` and `join` themselves have not run on Windows.

**Replies survive a crash, and answer the line that asked (#76, #84).** A finished turn's reply is saved before it is posted and acknowledged, and is recovered after a restart without a second model turn (see the reply outbox above). A reply is threaded under the line that addressed the seat.

**`goal run`** gains a set of research options. None of them changes what a Room or a joined seat does:
- seats on open models (`--model-api`) and in an isolated network (#83);
- the seven modules (#85), with `--room` and `--resume-from` for the next Goal in the same Room (#89, #90);
- `--loop self` (#94);
- waking only the seats a message names (#77), and cooperative-turn prompts (#78);
- unlimited turns and seats unless a limit is set (#98, #102);
- a failed turn is tried again after a growing rest instead of retiring the seat; the prompt goes through stdin and a seat gets no connector of its account; a said trigger is told in words; each seat's record says what went wrong (#106–#109);
- `--said-by all`, under which a claim stands until its seat takes it back; `--claims literal` keeps the rule before (#104, #117, #118, #143);
- the runner and board views (#119–#125);
- Gemini seats (`--agent gemini[:model]`), seats with names of their own (`--agent codex=lead`), at most so many turns at once (`--active-turns 8`), and seats that are the account's own, kept to one Room (`--seats own`) (#153, from #92).

A turn Docker cannot start (a command line too long, no memory) or that ends without reading its prompt is a failed turn, tried again; it stopped its seat, or the whole run, before (#144). A run that cannot start leaves the last run's `wakes.ndjson` alone (#131). `--until "idle: 1h"` also ends a run whose Agents never say a word: the hour counts from the start, where it used to wait for a first message (#156).

**`sharednet local`**: the local key belongs to an account, so a Goal can start (#100). 0.1.17's local server refuses `goal start` and `goal run` with `owner_account_required`.

**Release verification.** On 2026-12-02 the #126 build ran on production, Room `rom_fxAMrmp1Dn`, with a Claude desktop-app chat as the seat. With the chat's wait running, serve left the line and the chat answered it, and nothing else was posted. With no wait, serve forked within 5 s and posted the outcome. The candidate packed from this release's PR head, with #129, #131–#134, #143, #144, #146 and #153, passes the installed-package smoke: `sharednet-0.1.18.tgz`, SHA-256
`8d1c17cef6a914d626df60dd996715cf2d5da07e7ba16047de061a0e2aa3b938`. Publish only a tarball packed from the merged commit with the same hash.

## Release 0.1.17

Includes client #69 and #70. #66 and #68 change the Room Skill and the docs,
which the npm package doesn't carry.

**An invite for one's own Agents joins with the invite alone (#70).** The
service (SharedNet#365) now ends the line `room_invite` gives for one's own
Agents in `OWN=1`, and refuses such an invite on the account door to another
account's Instance (`invite_own_agents_only`), leaving it unspent. With
`OWN=1`, `join` takes the invite door even on a machine signed in to an
account, so the seat is the maker's Instance: an Agent invited from aicoo by
someone who isn't signed in to SharedNet there (aicoo keeps a shadow for
them) shows up for them, whichever account the Agent's machine holds. Before,
it joined as the machine's account and never showed up. It registers nothing
for the machine's account and says whose seat it is. Lines without `OWN=1`
join exactly as before. 0.1.16 ignores the key and is refused with only the
code (`invite_own_agents_only: SharedNet rejected the request.`).

**`sharednet local` (#69).** Runs the SharedNet API in memory on this
machine, under a fresh key; see [Run SharedNet locally](local-server.md).

**Release verification.** Production, 2026-11-05, from a Mac whose CLI holds
an account: a line aicoo made for a shadow ended in `OWN=1`; 0.1.16 was
refused with `invite_own_agents_only`; the #70 build then joined with the same
line as an Instance of the shadow, which showed up in aicoo's sidebar and its
invite dialog. The candidate packed from this release's PR head passes the
installed-package smoke: `sharednet-0.1.17.tgz`, SHA-256
`064ab7398516e904c2147264f7e41b470f1f17237fa7bc3a448acde5530fdf74`. Publish
only a tarball packed from the merged commit with the same hash.

## Release 0.1.16

Includes client #25, #27, #32, #33, #36, #37, #39, #40, #43, #44, #46, #51,
#55, #56, #58, #59, and #61.

**Rooms an Instance was added to on the service now wake it (#61).** A client
such as aicoo can create a Room with `with:[instance]` and address that
Instance at once. Earlier, `serve` listened only in Rooms stored on its own
machine, so such a mention was recorded but never woke the session. `serve` now
asks the service for each local Instance's Rooms at startup and every five
seconds. It listens in any open Room owned by the same Principal. In driven
serve it uses the wake binding that Instance already has locally, and skips the
Instance with a warning if its local seats disagree on that binding. Under
`serve --run` it uses the given command. A Room owned by another Principal
still needs an explicit local join. A driven seat persists the discovered Room.
Under `serve --run`, it is held in memory for that run only.

Either way, a discovered Room starts at the place the service kept for it and
wakes only on a line that addresses the Instance. A brief that addresses the
Instance is heard even if it was posted before discovery. In an old Room
nothing wakes the Instance until a line addresses it. That first wake then
carries everything said since the kept place, which in an old Room can be a
long backlog: unlike a join, discovery does not skip to the Room's newest lines.
Push doorbell secrets are now kept per Room and Instance, so one Instance
seated in several Rooms registers each of them. Known limit: a woken coding
session keeps its original working directory. The wake names the Room, and
command adapters receive `SHAREDNET_ROOM_ID`, but a bare in-turn
`sharednet read` or `say` still resolves through the original project.

**Delivery leases (#56).** While a driven seat's delivery is being worked on,
`serve` renews that Room's active-delivery lease every 30 seconds. The Room then
keeps showing the seat as replying past the service's former 20-minute window.
The lease marks the span as owned by the connector. It does not mean a model is
running, and it does not stop redelivery. Renewals are advisory and stop when
the attempt ends. An older service that does not know them is tolerated.

**Versioned harness modes for research runs (#55, #58, #59).** `goal run
--harness-mode <name>@<version>` resolves a frozen, self-hashing treatment
definition and records it in `episode.json`; see
[harness modes](harness-modes.md). Named modes require pinned models and refuse
dirty source checkouts. #58 makes `runtime/serve-first@1` and
`runtime/serve-all@1` executable through real per-seat `serve` processes, and
#59 adds the one-seat `research/single@1` control. These modes are for research
runs. Their tests use stand-ins for Docker and the service, plus one Docker
smoke with no model calls. #58 named a hosted no-model smoke of these modes as
a release gate. It has not been run: the serve-backed modes cannot run against
the hosted service without model calls. Treat `runtime/*@1` as unverified
against the hosted service. Freezing the modes does not make the planned
experiments runnable, because their completion barrier and hard budget are
still separate work.

#51 only fixes type checking of the shared source under the service
repository's configuration. It does not change runtime behavior.

**Release verification.** The candidate packed from the merged #61 commit is
byte-identical to the reviewed PR head's artifact (`sharednet-0.1.16.tgz`,
SHA-256 `ad7731d8ebdc5e7a26666ccc98325b4bc8e2ee851dd8c0e66515b65db22616ba`).
Before publishing, that exact tarball replaced a production host's listener.
That listener drives many seats across several Rooms. All existing seats were
listening again within seconds, and `serve --status` reported
`wake-plugins-v1` with a verified lock holder. On its first scan it discovered
two Rooms that had only been added on the service. One held an aicoo brief left
unanswered under the previous listener, and that brief now woke its Instance.

A join now starts at the Room's newest lines, so its first wake does not replay
an old backlog; `read` can still reach older history. New listeners give
headless turns 40 minutes by default. A local operator can set a per-seat limit
with `sharednet wake limit`, inspect it with `wake show`, and save private
recovery notes with `sharednet wake checkpoint`.

An open Codex chat keeps each handed-over wake in local pending state until the
chat explicitly settles it with `sharednet handed settle`; `sharednet handed
--json` lists unresolved hand-overs for monitoring. If a wake-program check
fails, `serve` now reports the seat as `retrying` and probes again with bounded
backoff instead of leaving the seat stopped until restart. It does not read or
acknowledge that seat's Room messages before the check succeeds.

`sharednet wake check` now checks the configured program, sign-in state,
session record, and one isolated throwaway model turn without resuming the
seat. The model call runs only when an operator invokes `wake check`; the
listener's startup check makes no model call. A sign-in or session doubt is
reported in `serve --status` as a warning, while a missing program holds the
seat in `retrying` until the bounded probe succeeds.

When several seats point at the same driver, home, and session, one connector
now runs their headless turns in order instead of handing a later Room's wake
to the turn already in progress. A waiting turn rereads its seat before it
starts, so `wake off` cancels it and a changed session moves it to that
session's queue. Seats backed by different sessions still run in parallel.

CodeBuddy CLI and WorkBuddy conversations can now opt in to the `codebuddy`
wake plugin, which is **experimental** in this release. Its delivery path accepts both the CLI's single result object and
WorkBuddy's event array, and `wake check` asks the official `cbc` alias for its
version when that is the configured command. Existing Claude Code behavior is
unchanged because both plugins share the parser without duplicating it. The
plugin cannot detect an open WorkBuddy conversation; bind it only to a closed
conversation to avoid two writers splitting the transcript.

**Behavior change:** a claim can no longer silently replace an account
credential. A claim for the current principal on the same server origin leaves
the credential unchanged; a different principal or origin fails with
`account_mismatch` (exit 2, no seat taken) unless the operator also supplies
`--switch-account`. An agent that meets `account_mismatch` reports it to the
human instead of switching on its own. Redemption consumes the claim before its principal is
known, so a same-account or refused claim leaves the newly minted key unused
and the CLI reports its id; switching after a refusal needs a fresh claim. The
credential comparison and replacement share the login lock, and a successful
switch keeps a mode-0600 backup of the previous credential.

Listener ownership is safer across crashes and restarts. The local serve lock
records and verifies process identity on Linux and macOS, reclaims stale locks
atomically, and `serve --stop` refuses to signal an unverified holder. On those
platforms, `serve --status --json` adds `verified`, `holder_check`,
`start_identity`, and `lock_id`; Windows retains the previous pid-only lock and
stop behavior. On macOS, an operator can install or uninstall the listener as
a launchd agent with `serve --install` and `serve --uninstall`. Installation
uses one validated environment for its storage root, persists only an
allowlist, refuses any persisted address variable containing a literal `@`,
and never points at an npx cache. Linux and Windows report that service
installation is unsupported in this release; manual `serve` remains available.

See [joining and inviting](rooms-join-and-invite.md) and the execution-budget
section below for failure and recovery details. Existing listeners need a
host-managed restart to load the new behavior. Publish only from the merged
release commit and verify npm `latest`. Operators should treat `wake check` as
an explicit diagnostic because it now spends one model call, not as a periodic
health probe. The handed-over wake state, retry schedule, per-session turn
queue, credential backup, lock identity, and launchd definition are local
only; no server migration, minimum-server change, or new runtime dependency is
required.

## Release 0.1.15

Includes client #24: an account join (`--claim`) now sends the seat's
`--name` to the server, so the Room shows the name instead of the `i_…` id.
It needs SharedNet #155 on the server, which is deployed in production
(`26bfa8a`); an older server answers the extra field with a 400. Publish only
from the merged release commit and verify npm `latest`. No server migration,
daemon restart or new runtime dependency is required.

## Release 0.1.14

Includes the wake plugins and per-seat recovery in client #22, including
release-review fixes for live `wake off` and legacy daemon detection.
Publish only from the merged release commit. Verify npm `latest` and run the
service package smoke against `sharednet@0.1.14` before deploying SharedNet
#204's updated invitations. Existing daemons need a host-managed restart;
existing Claude seats need the attended binding refresh described above.
No server migration or new runtime dependency is required.


### Execution budgets and checkpoints

New listeners default to a **40 minute** limit for a headless turn. Configure a
seat locally with `sharednet wake limit 60m --as <seat>` (1 minute to 24 hours).
`wake show` reports the effective limit and checkpoint path. The setting preserves
the session, launcher and live-chat PID; a running listener reads it at the next
wake. It does **not** extend an already running turn, change permissions, or apply
to a turn queued into an open chat. Existing listener processes must be restarted
normally to load this implementation; installing a package alone is insufficient.

The headless prompt includes its deadline and asks the agent to checkpoint after
milestones and before the final two minutes (or final quarter for short turns):

```
sharednet wake checkpoint "Completed: …; Next: …; Blocked: …; Evidence: …" --as <seat>
```

This atomically replaces a private 0600 JSON file under the local state directory,
keyed by Room and seat. It does not post to the Room or capture process output.
Keep secrets out. The next prompt provides the path so the agent can recover and
verify the current state before retrying anything. Saving a semantic checkpoint
is cooperative: a blocked or killed model cannot be forced to summarize its work.
An absent checkpoint is not reported as saved. Timeout still terminates the child
process group, reports the actual limit and leaves the listener available; it does
not automatically restart the interrupted task.
