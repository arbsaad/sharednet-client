/**
 * The harness's module slots, beside its fixed core (containers, network, accounts, the turn
 * loop, the record). Each slot has one default, today's behaviour, so a `goal run` without module
 * options runs exactly as before; a run that sets them records which it used (`modules` in the
 * run record), so two runs can be told apart by their modules alone.
 *
 *   slot         option(s)                                       default          module file
 *   team         --roster                                        names            team.ts
 *   state        --task-judge, --activity-view, --task-board     off, off, off    state.ts, runner-view.ts
 *   topology     --topology                                      all              topology.ts
 *   protocol     --message-schema                                free             protocol.ts
 *   information  --probe, --probe-every                          none             information.ts
 *   workspace    --workspaces, --merge-check, --hand-in-check,   shared           workspaces.ts
 *                --merge-on
 *
 * See docs/harness-modules.md for what each slot is for and what an experiment changes in it.
 */
import type { Probe } from "./information.ts";
import type { MessageSchema } from "./protocol.ts";
import type { ActivityView, TaskBoard, TaskJudge } from "./state.ts";
import type { Roster } from "./team.ts";
import type { Topology } from "./topology.ts";
import type { Workspaces } from "./workspaces.ts";

export interface HarnessModules {
  taskJudge: TaskJudge;
  activityView: ActivityView;
  topology: Topology;
  messageSchema: MessageSchema;
  probe: Probe | null;
  /** Left out: names only. */
  roster?: Roster;
  /** Left out: off. */
  taskBoard?: TaskBoard;
  /** Left out: one workspace every seat shares. */
  workspaces?: Workspaces;
}

export const DEFAULT_MODULES: HarnessModules = Object.freeze({
  taskJudge: "off",
  activityView: false,
  topology: Object.freeze({ kind: "all" }) as Topology,
  messageSchema: "free",
  probe: null,
}) as HarnessModules;

export function isDefaultModules(modules: HarnessModules): boolean {
  return modules.taskJudge === "off" && !modules.activityView && modules.topology.kind === "all" && modules.messageSchema === "free" && modules.probe === null
    && (modules.roster ?? "names") === "names" && (modules.taskBoard ?? "off") === "off" && (modules.workspaces?.kind ?? "shared") === "shared";
}

/** What a run record says about its modules. */
export function describeModules(modules: HarnessModules): Record<string, unknown> {
  // A slot at its default adds nothing, so a record is what it was before the slot existed.
  return {
    state: { task_judge: modules.taskJudge, activity_view: modules.activityView, ...((modules.taskBoard ?? "off") === "off" ? {} : { task_board: modules.taskBoard }) },
    ...((modules.roster ?? "names") === "names" ? {} : { team: { roster: modules.roster } }),
    topology: modules.topology.kind === "islands" ? `islands:${modules.topology.count}` : "all",
    protocol: modules.messageSchema,
    information: modules.probe ? { probe: modules.probe.command, every_ms: modules.probe.everyMs } : null,
    ...(modules.workspaces?.kind === "drive" ? { workspace: { kind: "drive" } } : {}),
    ...(modules.workspaces?.kind === "own" ? { workspace: { kind: "own", merge_check: modules.workspaces.mergeCheck, ...(modules.workspaces.handInCheck ? { hand_in_check: modules.workspaces.handInCheck } : {}), ...(modules.workspaces.mergeOn ? { merge_on: modules.workspaces.mergeOn } : {}) } } : {}),
  };
}

/** The environment a seat's own `sharednet` needs for the modules that act inside its container. */
export function seatEnvironment(modules: HarnessModules): string[] {
  return [
    ...(modules.taskJudge !== "off" ? ["-e", `SHAREDNET_TASK_JUDGE=${modules.taskJudge}`] : []),
    ...(modules.messageSchema !== "free" ? ["-e", `SHAREDNET_MESSAGE_SCHEMA=${modules.messageSchema}`] : []),
    ...((modules.taskBoard ?? "off") !== "off" ? ["-e", `SHAREDNET_TASK_BOARD=${modules.taskBoard}`] : []),
    ...(modules.activityView === "board" || modules.activityView === "own" ? ["-e", `SHAREDNET_ACTIVITY_VIEW=${modules.activityView}`] : []),
  ];
}
