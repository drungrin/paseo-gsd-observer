import { useMemo } from "react";
import type { BoardPath, PathTask } from "../shared/path.js";
import type { UsageActivity, UsageScope, UsageTask } from "../shared/usage.js";
import type { BoardViewState } from "./board-components.js";
import { BoardFrame, tokenLabel, type ThemeProps } from "./board-frame.js";
import { SetupNotice } from "./path-components.js";
import { usageAlerts, usageNotice } from "./path-usage-components.js";
import { bucketsByLane, Recorder, type Lane, type LaneGroup, type LaneMark } from "./timeline-components.js";
import { Toggle } from "./ui-kit.js";
import type { UsageViewState } from "./usage-controller.js";

export { buildScale, heatmapRows, Heartbeat, longPole, peakParallel, type Lane, type LaneGroup, type Scale } from "./timeline-components.js";

/** A task's recorded status as its lane's mark. */
const taskMark = (task: PathTask): LaneMark => ({ label: tokenLabel(task.status, "Status not recorded"),
  tone: task.status === "done" ? "done" : task.status === "in-progress" ? "progress" : task.status === "failed" || task.status === "blocked" ? "danger" : "idle" });

/** The milestone the board's plan belongs to, as the roadmap marks it. */
const currentMilestone = (path: BoardPath) => path.roadmap.milestones.find((milestone) => milestone.current)?.id ?? null;

/** Oldest milestone first, turns that belong to none last. */
const byMilestone = (left: string | null, right: string | null) => (left ?? "~").localeCompare(right ?? "~");

/**
 * One milestone's lanes: the orchestrator first, then each wave's tasks in plan order, tasks no wave lists, and subagents that
 * named no task. Only the current milestone's plan is read, so an earlier milestone has its task ids and turns without titles,
 * status or waves. `qualified`: several milestones share the chart, so a lane id and a group name carry the milestone.
 */
function sectionGroups(path: BoardPath, { milestone, current, activity }: { milestone: string | null; current: boolean; activity: readonly UsageActivity[] }, qualified: boolean): LaneGroup[] {
  const byLane = bucketsByLane(activity);
  const scope = qualified ? `${milestone ?? "none"}:` : "";
  const prefix = qualified ? `${milestone ?? "No milestone"} · ` : "";
  const lane = (id: string, task: PathTask | null = null): Lane => ({ id: `${scope}${id}`, label: id, title: task?.title ?? null, mark: task ? taskMark(task) : null, buckets: byLane.get(id) ?? [] });
  const taskIds = () => [...byLane.keys()].filter((id) => id !== "orchestrator" && id !== "subagents").sort();
  const groups: LaneGroup[] = [];
  if (byLane.has("orchestrator")) groups.push({ key: `${scope}orchestrator`, title: `${prefix}Orchestrator`, current: false, band: false, lanes: [{ ...lane("orchestrator"), role: "orchestrator", label: "Orchestrator", title: "The sessions nobody spawned: planning, dispatch, landing and gates" }] });
  if (current) {
    const placed = new Set<string>();
    for (const wave of path.tasks.waves) {
      if (!wave.tasks.length) continue;
      for (const task of wave.tasks) placed.add(task.id);
      groups.push({ key: `${scope}wave-${wave.number}`, title: `${prefix}W${wave.number}${wave.name ? ` · ${wave.name}` : ""}`, current: wave.current, band: true, lanes: wave.tasks.map((task) => lane(task.id, task)) });
    }
    const loose = [...path.tasks.unassigned.filter((task) => !placed.has(task.id)).map((task) => { placed.add(task.id); return lane(task.id, task); }),
      ...taskIds().filter((id) => !placed.has(id)).map((id) => lane(id))];
    if (loose.length) groups.push({ key: `${scope}other-tasks`, title: `${prefix}Tasks outside the current plan`, current: false, band: false, lanes: loose });
  } else {
    const ids = taskIds();
    if (ids.length) groups.push({ key: `${scope}tasks`, title: `${prefix}Tasks`, current: false, band: false, lanes: ids.map((id) => lane(id)) });
  }
  if (byLane.has("subagents")) groups.push({ key: `${scope}subagents`, title: `${prefix}Other subagents`, current: false, band: false, lanes: [{ ...lane("subagents"), role: "subagents", label: "Subagents", title: "Subagents whose log names no task, such as reviewers and researchers" }] });
  return groups;
}

/**
 * The lanes of every milestone that has turns, oldest first, each told apart: task ids start over in every milestone. `current` is
 * the milestone the usage was counted against as current, whose plan the board holds.
 */
export function laneGroups(path: BoardPath, activity: readonly UsageActivity[], current: string | null = currentMilestone(path)): LaneGroup[] {
  const milestones = [...new Set(activity.map((bucket) => bucket.milestone))].sort(byMilestone);
  // Without any turn the current milestone's plan still shows its lanes.
  const present = milestones.length ? milestones : [current];
  return present.flatMap((milestone) => sectionGroups(path, { milestone, current: milestone === current, activity: activity.filter((bucket) => bucket.milestone === milestone) }, present.length > 1));
}

/** Each task's first and last turn, for the long pole; a task is named with its milestone when several share the chart. */
export function poleSpans(tasks: readonly UsageTask[]) {
  return new Set(tasks.map((task) => task.milestone)).size > 1 ? tasks.map((task) => ({ ...task, id: `${task.milestone ?? "No milestone"} · ${task.id}` })) : tasks;
}

export type MilestoneChoice = { value: UsageScope; label: string };

/**
 * What the chart can be limited to: all milestones, or one of those the roadmap shows as shipped or current, since those are the
 * ones whose turns can be placed. The current one is asked for as "current", so it follows the roadmap. Null with fewer than two.
 */
export function milestoneChoices(path: BoardPath): MilestoneChoice[] | null {
  const known = path.roadmap.milestones.filter((milestone) => milestone.current || milestone.shipped !== null).sort((left, right) => left.id.localeCompare(right.id));
  if (known.length < 2) return null;
  return [{ value: "all", label: "All milestones" }, ...known.map((milestone): MilestoneChoice => milestone.current ? { value: "current", label: `${milestone.id} · current` } : { value: milestone.id, label: milestone.id })];
}

/** The caveats behind the flight recorder; `milestones`: the chart can be limited to a milestone, `earlier`: an earlier milestone is drawn. */
export function timelineNotes({ milestones = false, earlier = false }: { milestones?: boolean; earlier?: boolean } = {}): string[] {
  return [
    "Each block is ten minutes of host turns; a darker block holds more turns. Idle stretches over 90 minutes fold into the ≈ breaks.",
    "A task's lane holds the turns of subagents (Claude Code sidechains and spawned Codex workers) whose log names that task first; a reviewer reading a wave lands in its first task's lane. Sessions nobody spawned are the orchestrator.",
    "Times are local. A wave's band runs from its tasks' first turn to their last.",
    ...(milestones ? ["Task ids start over in every milestone, so turns are placed by milestone as the cost split places them: turns up to a milestone's ship commit count with it, and later ones with the next. Without the commit's time from Git, the whole ship date counts with the milestone that shipped."] : []),
    ...(earlier ? ["Only the current milestone's plan is read, so an earlier milestone shows its task ids and turns without titles, status or waves."] : []),
  ];
}

/**
 * Why one milestone's chart is empty although the workspace has turns, once there are several milestones to tell apart: turns are
 * placed by ship commit, so a milestone that just began has none of its own until its first turn after the last ship commit.
 */
export const emptyMilestoneNotice = (usage: UsageViewState, scope: UsageScope, several: boolean): string | null =>
  several && scope !== "all" && usage.usage?.availability === "available" && usage.usage.activity.length === 0 && usage.usage.totals.turns > 0
    ? "No host turn is placed in this milestone yet. Turns up to a milestone's ship commit count with that one, and the next milestone starts after it; without the commit's time from Git, it starts the day after the ship date."
    : null;

/** What qualifies the recorder: the usage qualifiers, and activity left out past the limit. */
export const timelineAlerts = (usage: UsageViewState) => [...usageAlerts(usage), ...(usage.usage?.availability === "available" && usage.usage.activityLimited ? ["More activity is recorded than the observer carries; the oldest is left out."] : [])];

export function PathTimelineView({ state, usage, scope = "current", onScope, onRefresh, theme, compact = false }: ThemeProps & { state: BoardViewState; usage: UsageViewState; scope?: UsageScope; onScope?(scope: UsageScope): void; onRefresh(): void; compact?: boolean }) {
  const path = state.snapshot?.path;
  const value = usage.usage?.availability === "available" ? usage.usage : null;
  const activity = value?.activity;
  const current = value ? value.current : path ? currentMilestone(path) : null;
  // The recorder redraws its thousands of blocks only when the groups change.
  const groups = useMemo(() => path ? laneGroups(path, activity ?? [], current) : [], [path, activity, current]);
  const choices = path ? milestoneChoices(path) : null;
  const earlier = (activity ?? []).some((bucket) => bucket.milestone !== current);
  return <BoardFrame title="Timeline" description="A flight recorder of this workspace: every host turn on one time axis, one lane per task agent." subject="timeline" state={state} onRefresh={onRefresh} theme={theme} compact={compact} alerts={timelineAlerts(usage)} notes={timelineNotes({ milestones: choices !== null, earlier })}>
    {!path ? <SetupNotice setup="unavailable" theme={theme} /> : path.setup !== "started" ? <SetupNotice setup={path.setup} theme={theme} />
      : <>
        {choices && onScope && <Toggle<UsageScope> theme={theme} label="Milestone" value={scope} onChange={onScope} options={choices} />}
        <Recorder workspaceId={state.workspaceId} groups={groups} activity={activity ?? []} spans={poleSpans(value?.tasks ?? [])} unit="task" notice={usageNotice(usage) ?? emptyMilestoneNotice(usage, scope, choices !== null)} theme={theme} compact={compact} />
      </>}
  </BoardFrame>;
}
