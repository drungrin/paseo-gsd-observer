import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createUsageIndex } from "../../server/usage-index";
import { ACTIVITY_BUCKET_MS, ACTIVITY_LIMIT } from "../../shared/usage";
import { claudeTranscript, codexRollout, codexWorker, coreCodexWorker, coreOrchestrator, coreSubagent } from "../fixtures/session-fixtures";

let base: string;
let root: string;
const slug = (path: string) => path.replace(/[^A-Za-z0-9]/g, "-");
const write = async (path: string, content: string) => { await mkdir(join(path, ".."), { recursive: true }); await writeFile(path, content, "utf8"); };
const response = (id: string, at: string, tokens: number, extra: Record<string, unknown> = {}) => JSON.stringify({ type: "assistant", cwd: root, timestamp: at, uuid: `u-${id}`, parentUuid: "p", message: { id, model: "claude-opus-5-5", usage: { input_tokens: tokens, output_tokens: 1 } }, ...extra });
const query = (overrides: Record<string, unknown> = {}) => ({ workspaceId: "selected", flavor: "gsd-path" as const, roots: [root], shipped: [] as [string, string][], current: "M002", budgetMs: 10_000, ...overrides });

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "observer-usage-")));
  root = join(base, "work", "proj");
  await mkdir(root, { recursive: true });
  const claude = join(base, "claude", "projects");
  // A worktree inside the root, a sibling project whose folder shares the prefix, and an unrelated folder.
  await write(join(claude, slug(join(root, ".claude", "worktrees", "w1")), "t.jsonl"), claudeTranscript(join(root, ".claude", "worktrees", "w1")));
  await write(join(claude, slug(`${root}-other`), "t.jsonl"), claudeTranscript(`${root}-other`));
  await write(join(claude, "-unrelated", "t.jsonl"), claudeTranscript(root));
  await write(join(base, "codex", "2026", "09", "10", "a.jsonl"), codexRollout(root));
  await write(join(base, "codex", "2026", "09", "10", "other.jsonl"), codexRollout(join(base, "elsewhere")));
  await write(join(base, "daemon.json"), JSON.stringify({ prices: { "gpt-6-astra": { input: 100, cached: 10, output: 1000 }, broken: { input: "x" } } }));
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

const index = (configPath = join(base, "daemon.json")) => createUsageIndex({ sessionDirs: [join(base, "codex"), join(base, "claude", "projects")], configPath });

describe("usage index", () => {
  it("counts sessions whose working directory is inside the root, priced from the daemon's table", async () => {
    const usage = await index().usage(query());
    expect(usage).toMatchObject({ availability: "available", complete: true, pricing: "configured", sessions: 2, unpriced: ["claude-sonnet-5"] });
    expect(usage.totals).toEqual({ turns: 4, prompts: 2, tokensIn: 600 + 2000 - 1500 + 100 + 5, tokensCached: 400 + 1500 + 300, tokensOut: 50 + 100 + 20 + 7, cost: 0.28, pricedTurns: 2, durationS: 60, timedTurns: 2 });
    expect(usage.models).toEqual([
      { model: "gpt-6-astra", host: "codex", turns: 2, tokens: 600 + 400 + 50 + 500 + 1500 + 100, cost: 0.28 },
      { model: "claude-sonnet-5", host: "claude", turns: 2, tokens: 100 + 300 + 20 + 5 + 7, cost: null },
    ]);
    expect(usage.milestones).toEqual([{ id: "M002", turns: 4, tokens: 3150 + 432, cost: 0.28 }]);
  });

  it("shows tokens without costs when no price table can be read", async () => {
    const usage = await index(join(base, "missing.json")).usage(query());
    expect(usage).toMatchObject({ pricing: "missing", totals: { cost: null, pricedTurns: 0 }, unpriced: ["claude-sonnet-5", "gpt-6-astra"] });
  });

  it("splits usage at each milestone's ship date, the rest going to the current milestone", async () => {
    const usage = await index().usage(query({ shipped: [["2026-09-05", "M001"], ["2026-08-01", "M000"]] }));
    // Claude turns on 2026-09-01 fall before M001's ship date; Codex turns on 2026-09-10 are after it.
    expect(usage.milestones).toEqual([{ id: "M001", turns: 2, tokens: 432, cost: null }, { id: "M002", turns: 2, tokens: 3150, cost: 0.28 }]);
    expect((await index().usage(query({ current: null }))).milestones).toEqual([{ id: null, turns: 4, tokens: 3582, cost: 0.28 }]);
  });

  it("splits usage at the ship commit's time when Git gives one, so a day shared by two milestones is split", async () => {
    // M001 shipped on 2026-09-10 between the two Codex turns (10:00:31 and 10:01:01); M002 started the same day.
    for (const at of ["2026-09-10T10:00:45Z", "2026-09-10T07:00:45-03:00"]) {
      const usage = await index().usage(query({ shipped: [["2026-09-10", "M001", at]] }));
      expect(usage.milestones.map(({ id, turns, tokens }) => ({ id, turns, tokens }))).toEqual([{ id: "M001", turns: 3, tokens: 432 + 1050 }, { id: "M002", turns: 1, tokens: 2100 }]);
    }
    // A turn at the ship commit's exact time still belongs to the shipped milestone.
    expect((await index().usage(query({ shipped: [["2026-09-10", "M001", "2026-09-10T10:01:01.000Z"]] }))).milestones.map(({ id }) => id)).toEqual(["M001"]);
    // Without a time, the whole ship date counts toward the shipped milestone.
    expect((await index().usage(query({ shipped: [["2026-09-10", "M001", null]] }))).milestones.map(({ id, turns }) => [id, turns])).toEqual([["M001", 4]]);
  });

  it("spends per task and counts turns in ten-minute buckets per lane", async () => {
    await write(join(base, "codex", "2026", "09", "10", "worker.jsonl"), codexWorker(root, "T007"));
    const usage = await index().usage(query());
    expect(usage.tasks).toEqual([{ milestone: "M002", id: "T007", turns: 2, tokens: 3150, cost: 0.28, durationS: 60, first: "2026-09-10T10:00:31.000Z", last: "2026-09-10T10:01:01.000Z" }]);
    expect(usage.activity).toEqual([
      { milestone: "M002", lane: "orchestrator", at: "2026-09-01T09:00:00.000Z", turns: 1, cost: null },
      { milestone: "M002", lane: "subagents", at: "2026-09-01T09:00:00.000Z", turns: 1, cost: null },
      // Buckets keep four decimals, as the ledger does; totals round to cents.
      { milestone: "M002", lane: "orchestrator", at: "2026-09-10T10:00:00.000Z", turns: 2, cost: 0.279 },
      { milestone: "M002", lane: "T007", at: "2026-09-10T10:00:00.000Z", turns: 2, cost: 0.279 },
    ]);
    expect(usage.activityLimited).toBe(false);
    expect(usage.totals.turns).toBe(6);
  });

  describe("task ids that start over in every milestone", () => {
    /** The same task id, T007, worked in M001 (before 2026-09-05) and again in M002; the Claude turns of 2026-09-01 are M001's too. */
    const twoMilestones = async () => {
      await write(join(base, "codex", "2026", "09", "10", "worker.jsonl"), codexWorker(root, "T007"));
      await write(join(base, "codex", "2026", "09", "02", "old-worker.jsonl"), codexWorker(root, "T007").replaceAll("2026-09-10", "2026-09-02"));
      return query({ shipped: [["2026-09-05", "M001"]] });
    };
    const lanes = (usage: Awaited<ReturnType<ReturnType<typeof index>["usage"]>>) => usage.activity.filter((bucket) => bucket.lane === "T007").map((bucket) => [bucket.milestone, bucket.at.slice(0, 10), bucket.turns]);

    it("counts a task per milestone, and an unscoped request lists the current milestone's tasks only", async () => {
      const usage = await index().usage(await twoMilestones());
      expect(usage.current).toBe("M002");
      expect(usage.tasks.map((task) => [task.milestone, task.id, task.first?.slice(0, 10)])).toEqual([["M002", "T007", "2026-09-10"]]);
      // The activity is the whole workspace's, each bucket told by the milestone it falls in.
      expect(lanes(usage)).toEqual([["M001", "2026-09-02", 2], ["M002", "2026-09-10", 2]]);
      expect(usage.totals.turns).toBe(8);
    });

    it("limits the activity and the tasks to the milestone asked for, or to the current one", async () => {
      const q = await twoMilestones();
      const old = await index().usage({ ...q, milestone: "M001" });
      expect(lanes(old)).toEqual([["M001", "2026-09-02", 2]]);
      expect(old.activity.every((bucket) => bucket.milestone === "M001")).toBe(true);
      expect(old.tasks).toEqual([expect.objectContaining({ milestone: "M001", id: "T007", turns: 2, first: "2026-09-02T10:00:31.000Z" })]);
      // Totals and the per-milestone cost split stay the workspace's.
      expect(old.totals.turns).toBe(8);
      expect(old.milestones.map((entry) => entry.id)).toEqual(["M001", "M002"]);

      const current = await index().usage({ ...q, milestone: "current" });
      expect(lanes(current)).toEqual([["M002", "2026-09-10", 2]]);
      expect(current.activity.every((bucket) => bucket.milestone === "M002")).toBe(true);
      expect(current.tasks.map((task) => [task.milestone, task.id])).toEqual([["M002", "T007"]]);
    });

    it("keeps every milestone's task apart when asked for all of them", async () => {
      const usage = await index().usage({ ...(await twoMilestones()), milestone: "all" });
      expect(usage.tasks.map((task) => [task.milestone, task.id, task.turns])).toEqual([["M001", "T007", 2], ["M002", "T007", 2]]);
      expect(lanes(usage)).toEqual([["M001", "2026-09-02", 2], ["M002", "2026-09-10", 2]]);
    });

    it("gives each milestone its own activity budget, so an old one is not cut off by a long history", async () => {
      const start = Date.UTC(2026, 0, 1);
      const long = Array.from({ length: ACTIVITY_LIMIT + 5 }, (_, i) => response(`old_${i}`, new Date(start + i * ACTIVITY_BUCKET_MS).toISOString(), 1));
      await write(join(base, "claude", "projects", slug(root), "long.jsonl"), `${[...long, response("new_0", "2027-01-02T09:00:00.000Z", 1)].join("\n")}\n`);
      const q = query({ shipped: [["2026-12-31", "M001"]] });
      const first = await index().usage({ ...q, milestone: "M001" });
      expect(first).toMatchObject({ activityLimited: true });
      expect(first.activity).toHaveLength(ACTIVITY_LIMIT);
      const second = await index().usage({ ...q, milestone: "M002" });
      expect(second.activityLimited).toBe(false);
      expect(second.activity.map((bucket) => [bucket.milestone, bucket.at])).toEqual([["M002", "2027-01-02T09:00:00.000Z"]]);
    });

    it("treats a current milestone the schema cannot carry as none, instead of failing the read", async () => {
      const usage = await index().usage({ ...query({ current: "M1234567" }), milestone: "current" });
      expect(usage.availability).toBe("available");
      expect(usage.current).toBeNull();
      expect(usage.activity.every((bucket) => bucket.milestone === null)).toBe(true);
    });
  });

  it("places a turn whose time does not parse nowhere, and still counts it", async () => {
    await write(join(base, "codex", "2026", "09", "10", "worker.jsonl"), codexWorker(root, "T007").replace('"timestamp":"2026-09-10T10:01:01.000Z"', '"timestamp":"soon"'));
    const usage = await index().usage(query());
    expect(usage.availability).toBe("available");
    expect(usage.tasks).toEqual([expect.objectContaining({ milestone: "M002", id: "T007", turns: 2, first: "2026-09-10T10:00:31.000Z", last: "2026-09-10T10:00:31.000Z" })]);
    expect(usage.activity.filter((bucket) => bucket.lane === "T007")).toEqual([{ milestone: "M002", lane: "T007", at: "2026-09-10T10:00:00.000Z", turns: 1, cost: 0.114 }]);
  });

  it("keeps the newest activity buckets when there are more than the limit, and says so", async () => {
    const start = Date.UTC(2026, 9, 1);
    const lines = Array.from({ length: ACTIVITY_LIMIT + 5 }, (_, index) => response(`msg_${index}`, new Date(start + index * ACTIVITY_BUCKET_MS).toISOString(), 1));
    await write(join(base, "claude", "projects", slug(root), "long.jsonl"), `${lines.join("\n")}\n`);
    const usage = await index().usage(query());
    expect(usage.activityLimited).toBe(true);
    expect(usage.activity).toHaveLength(ACTIVITY_LIMIT);
    expect(usage.activity.at(-1)?.at).toBe(new Date(start + (ACTIVITY_LIMIT + 4) * ACTIVITY_BUCKET_MS).toISOString());
    // Totals still count every turn.
    expect(usage.totals.turns).toBe(ACTIVITY_LIMIT + 5 + 4);
  });

  it("counts a response repeated by a forked subagent transcript once", async () => {
    const folder = join(base, "claude", "projects", slug(root));
    await write(join(folder, "main.jsonl"), `${response("msg_1", "2026-10-01T10:00:00Z", 10)}\n`);
    await write(join(folder, "s1", "subagents", "agent.jsonl"), `${response("msg_1", "2026-10-01T10:00:00Z", 10)}\n${response("msg_2", "2026-10-01T10:00:05Z", 3)}\n`);
    expect((await index().usage(query())).totals.turns).toBe(6);
  });

  it("reads only appended lines, waits for a line still being written, and restarts a replaced file", async () => {
    const usageIndex = index();
    const file = join(base, "claude", "projects", slug(root), "live.jsonl");
    await write(file, `${response("m1", "2026-10-01T10:00:00Z", 10)}\n`);
    expect((await usageIndex.usage(query())).totals.turns).toBe(5);
    const second = response("m2", "2026-10-01T10:01:00Z", 20);
    await appendFile(file, second.slice(0, 40));
    expect((await usageIndex.usage(query())).totals.turns).toBe(5);
    await appendFile(file, `${second.slice(40)}\n`);
    expect((await usageIndex.usage(query())).totals).toMatchObject({ turns: 6, tokensIn: 1205 + 10 + 20 });
    await rm(file);
    await write(file, `${response("m3", "2026-10-01T10:02:00Z", 7)}\n`);
    expect((await usageIndex.usage(query())).totals).toMatchObject({ turns: 5, tokensIn: 1205 + 7 });
  });

  it("never follows a linked session file or folder", async () => {
    const outside = join(base, "outside");
    await write(join(outside, "t.jsonl"), `${response("x1", "2026-10-01T10:00:00Z", 99)}\n`);
    await symlink(join(outside, "t.jsonl"), join(base, "claude", "projects", slug(join(root, ".claude", "worktrees", "w1")), "linked.jsonl"));
    await symlink(outside, join(base, "claude", "projects", slug(join(root, "linked"))));
    expect((await index().usage(query())).totals.turns).toBe(4);
  });

  it("reports a read the deadline cut short as incomplete", async () => {
    const usage = await index().usage(query({ budgetMs: -1 }));
    expect(usage).toMatchObject({ complete: false, availability: "none" });
  });

  it("pages the turn ledger newest first, with agents, costs and no text", async () => {
    const ledger = await index().ledger({ ...query(), offset: 0, limit: 3, anchor: null });
    expect(ledger).toMatchObject({ availability: "available", complete: true, total: 4, offset: 0 });
    expect(ledger.records).toEqual([
      { at: "2026-09-10T10:01:01.000Z", agent: "$gsd-path-build · T006", host: "codex", model: "gpt-6-astra", tokensIn: 500, tokensCached: 1500, tokensOut: 100, durationS: 30, cost: 0.165 },
      { at: "2026-09-10T10:00:31.000Z", agent: "$gsd-path-build · T006", host: "codex", model: "gpt-6-astra", tokensIn: 600, tokensCached: 400, tokensOut: 50, durationS: 30, cost: 0.114 },
      { at: "2026-09-01T09:00:09.000Z", agent: "$gsd-path-plan · subagent", host: "claude", model: "claude-sonnet-5", tokensIn: 5, tokensCached: 0, tokensOut: 7, durationS: null, cost: null },
    ]);
    expect((await index().ledger({ ...query(), offset: 3, limit: 3, anchor: null })).records.map((record) => record.agent)).toEqual(["$gsd-path-plan"]);
    expect(JSON.stringify(ledger)).not.toMatch(/the thing|please|\/work\//);
  });

  it("reads a file reachable from overlapping session roots once", async () => {
    const usage = await createUsageIndex({ sessionDirs: [join(base, "codex"), `${join(base, "codex")}/`, join(base, "codex", "2026"), join(base, "claude", "projects")], configPath: join(base, "daemon.json") }).usage(query());
    expect(usage).toMatchObject({ sessions: 2, totals: { turns: 4 } });
  });

  it("resolves a session root reached through a link, as the user set it up", async () => {
    await symlink(join(base, "claude"), join(base, "linked-claude"));
    const usage = await createUsageIndex({ sessionDirs: [join(base, "linked-claude", "projects")], configPath: join(base, "daemon.json") }).usage(query());
    expect(usage).toMatchObject({ sessions: 1, totals: { turns: 2 } });
  });

  it("clamps a malformed count instead of losing the ledger page", async () => {
    await write(join(base, "claude", "projects", slug(root), "bad.jsonl"), `${response("bad", "2026-10-02T10:00:00Z", -5, { message: { id: "bad", model: "claude-opus-5-5", usage: { input_tokens: -5, output_tokens: 1e300 } } })}\n`);
    const ledger = await index().ledger({ ...query(), offset: 0, limit: 1, anchor: null });
    expect(ledger.records[0]).toMatchObject({ at: "2026-10-02T10:00:00Z", tokensIn: 0 });
    expect((await index().usage(query())).availability).toBe("available");
  });

  it("pages a stable ledger while a session keeps adding turns", async () => {
    const usageIndex = index();
    const first = await usageIndex.ledger({ ...query(), offset: 0, limit: 2, anchor: null });
    await write(join(base, "claude", "projects", slug(root), "live.jsonl"), `${response("new1", "2026-10-30T10:00:00Z", 1)}\n${response("new2", "2026-10-30T10:01:00Z", 1)}\n`);
    const second = await usageIndex.ledger({ ...query(), offset: 2, limit: 2, anchor: first.total });
    expect(second.total).toBe(4);
    expect([...first.records, ...second.records].map((record) => record.at)).toEqual(["2026-09-10T10:01:01.000Z", "2026-09-10T10:00:31.000Z", "2026-09-01T09:00:09.000Z", "2026-09-01T09:00:05.000Z"]);
  });

  it("keeps each valid rate of a price, as the daemon does, and leaves an empty price unpriced", async () => {
    await write(join(base, "daemon.json"), JSON.stringify({ prices: { "gpt-6-astra": { input: 100, cached: "x" }, "claude-sonnet-5": {} } }));
    const usage = await index().usage(query());
    expect(usage.models.find((model) => model.model === "gpt-6-astra")?.cost).toBe(0.11);
    expect(usage.unpriced).toEqual(["claude-sonnet-5"]);
  });

  it("reports no sessions for a root nothing ran in", async () => {
    const usage = await index().usage(query({ roots: [join(base, "nowhere")] }));
    expect(usage).toMatchObject({ availability: "none", complete: true, sessions: 0, totals: { turns: 0 } });
  });
});

describe("usage index for a GSD Core workspace", () => {
  const coreQuery = () => query({ flavor: "gsd-core", shipped: [], current: null });
  /** A session with an orchestrator and two subagents in Claude Code's layout, each beside its meta file, and a Codex executor. */
  const writeCore = async (metaOverride?: string) => {
    const session = join(base, "claude", "projects", slug(root), "sess-1");
    await write(join(session + ".jsonl"), coreOrchestrator(root));
    await write(join(session, "subagents", "agent-exec1.jsonl"), coreSubagent(root, "Execute .planning/phases/61-x/61-03-PLAN.md", "e1"));
    await write(join(session, "subagents", "agent-exec1.meta.json"), metaOverride ?? JSON.stringify({ agentType: "gsd-executor", description: "Execute plan 3 of phase 61", toolUseId: "toolu_1", spawnDepth: 1 }));
    await write(join(session, "subagents", "agent-plan1.jsonl"), coreSubagent(root, "Plan the next phase.", "p1"));
    await write(join(session, "subagents", "agent-plan1.meta.json"), JSON.stringify({ agentType: "gsd-planner", description: "Plan Phase 61" }));
    await write(join(base, "codex", "2026", "10", "15", "exec.jsonl"), coreCodexWorker(root, "gsd-executor", "61-04"));
  };

  it("spends per plan and per phase, and splits nothing by milestone", async () => {
    await writeCore();
    const usage = await index().usage(coreQuery());
    expect(usage.milestones).toEqual([]);
    expect(usage.tasks).toEqual([]);
    expect(usage.plans.map((plan) => [plan.id, plan.turns])).toEqual([["61-3", 2], ["61-4", 1]]);
    expect(usage.plans[1]).toMatchObject({ cost: 0.11, first: "2026-10-15T10:00:31.000Z", last: "2026-10-15T10:00:31.000Z" });
    // The phase holds its plans' executors and its planner.
    // Two executor turns (120 + 60 tokens), two planner turns (the same), one Codex executor turn (600 new, 400 cached, 50 out).
    expect(usage.phases).toEqual([{ id: "61", turns: 5, tokens: 120 + 60 + 120 + 60 + 1050, cost: 0.11, durationS: 30 }]);
    const lanes = new Set(usage.activity.map((bucket) => bucket.lane));
    expect([...lanes].sort()).toEqual(["61", "61-3", "61-4", "orchestrator", "subagents"]);
  });

  it("has no milestones, so a request's scope leaves its plans and activity alone", async () => {
    await writeCore();
    const unscoped = await index().usage(coreQuery());
    for (const milestone of ["current", "all", "M001"] as const) {
      const usage = await index().usage({ ...coreQuery(), milestone });
      expect(usage.plans).toEqual(unscoped.plans);
      expect(usage.activity).toEqual(unscoped.activity);
      expect(usage.activity.every((bucket) => bucket.milestone === null)).toBe(true);
      expect(usage.current).toBeNull();
    }
  });

  it("labels each turn by its command or role in the ledger, with its plan or phase", async () => {
    await writeCore();
    const page = await index().ledger({ ...coreQuery(), offset: 0, limit: 50, anchor: null });
    const agents = new Set(page.records.map((record) => record.agent));
    // The shared fixtures' own sessions are labeled by the skill their prompt names, a sidechain without a role by its host.
    expect(agents).toEqual(new Set(["/gsd-execute-phase", "gsd-executor · 61-3 · subagent", "gsd-planner · 61 · subagent", "gsd-executor · 61-4", "$gsd-path-build", "$gsd-path-plan", "claude · subagent"]));
  });

  it("reads only the role and task from a subagent's meta file, and reads none that is oversized or not a file", async () => {
    await writeCore(JSON.stringify({ agentType: "gsd-executor", description: "Execute plan 3 of phase 61", secret: "x".repeat(20_000) }));
    const usage = await index().usage(coreQuery());
    // An oversized meta file is not read: the executor is a subagent of unknown role.
    expect(usage.plans.map((plan) => plan.id)).toEqual(["61-4"]);
    await rm(join(base, "claude", "projects", slug(root), "sess-1", "subagents", "agent-exec1.meta.json"));
    await symlink(join(base, "daemon.json"), join(base, "claude", "projects", slug(root), "sess-1", "subagents", "agent-exec1.meta.json"));
    // A fresh index reads the file again; a meta file reached through a link is refused.
    expect((await index().usage(coreQuery())).plans.map((plan) => plan.id)).toEqual(["61-4"]);
  });

  it("keeps each flavor's reading of a log apart when one index serves both", async () => {
    await writeCore();
    await write(join(base, "codex", "2026", "09", "10", "worker.jsonl"), codexWorker(root, "T007"));
    // Both orders: a log first read for one flavor is read again for the other, never shared or rejected.
    for (const order of [["gsd-core", "gsd-path"], ["gsd-path", "gsd-core"]] as const) {
      const shared = index();
      for (const flavor of order) {
        const usage = await shared.usage(flavor === "gsd-core" ? coreQuery() : query());
        if (flavor === "gsd-core") expect(usage.plans.map((plan) => plan.id)).toEqual(["61-3", "61-4"]);
        else expect(usage).toMatchObject({ tasks: [{ id: "T007" }], plans: [], phases: [] });
      }
    }
  });

  it("reads a GSD Path workspace's logs by GSD Path's marks only", async () => {
    await writeCore();
    const usage = await index().usage(query());
    expect(usage.plans).toEqual([]);
    expect(usage.phases).toEqual([]);
    expect(new Set(usage.activity.map((bucket) => bucket.lane))).toEqual(new Set(["orchestrator", "subagents"]));
  });
});
