import { describe, expect, it, vi } from "vitest";
import { readdir, readFile, rm } from "node:fs/promises";
import ts from "typescript";

vi.mock("react-native", async () => (await import("../helpers/react-native-mock")).reactNativeMock);
vi.mock("@getpaseo/plugin/client/react-native", () => ({ ScrollView: "PaseoScrollView" }));
vi.mock("react", async (importOriginal) => (await import("../helpers/react-native-mock")).reactHooksMock(await importOriginal<typeof import("react")>()));
import { expand } from "../helpers/react-native-mock";
import { createBoardController } from "../../index.client";
import { OverviewView } from "../../client/overview-components";
import { PlansView } from "../../client/plans-components";
import { PathOverviewView } from "../../client/path-overview-components";
import { createUsageState } from "../../client/usage-controller";
import { PathQuestionsView } from "../../client/path-questions-components";
import { PathReviewsView } from "../../client/path-reviews-components";
import { PathTasksView } from "../../client/path-tasks-components";
import { createBoardService } from "../../index.server";
import { boardRpc } from "../../shared/board-rpc";
import { fixtureFiles } from "../fixtures/gsd-fixtures";
import { forkFiles, forkReviewFiles, shippedFiles, upstreamFiles, upstreamReviewFiles } from "../fixtures/path-fixtures";
import { claudeTranscript, codexRollout, codexWorker } from "../fixtures/session-fixtures";
import { createUsageIndex } from "../../server/usage-index";
import { ledgerRpc, usageRpc, type UsageScope } from "../../shared/usage";
import { createUsageController, type UsageViewState } from "../../client/usage-controller";
import { PathRoadmapView } from "../../client/path-roadmap-components";
import { PathTimelineView } from "../../client/path-timeline-components";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeHost } from "../helpers/fake-host";
import { FixtureWorkspace } from "../helpers/fixture-workspace";
import { FakeWatcher } from "../helpers/fake-watcher";

const theme = { colors: { surface0: "#000", foreground: "#fff", foregroundMuted: "#aaa", accent: "#0af", accentForeground: "#000" } };
type Node = { type?: unknown; props?: Record<string, unknown> };
const nodes = (node: unknown): Node[] => {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!node || typeof node !== "object") return [];
  const value = node as Node;
  return [value, ...nodes(value.props?.children)];
};
const text = (node: unknown): string => typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(text).join("") : node && typeof node === "object" ? text((node as Node).props?.children) : "";

describe("board tracer", () => {
  it("keeps the refresh-to-plan evidence path reachable in wide and compact layouts", async () => {
    const workspace = await FixtureWorkspace.create([
      { path: ".planning/ROADMAP.md", content: "## Phases\n- [ ] Phase 59.3: Contracts\n" },
      { path: ".planning/STATE.md", content: "---\nmilestone: v2.0\ncurrent_phase: \"59.3\"\n---\n" },
      { path: ".planning/phases/59.3-contracts/59.3-01-PLAN.md", content: "---\nphase: 59.3-contracts\nplan: \"01\"\n---\n# Plan 01: Contract registry\n" },
    ]);
    const host = new FakeHost();
    host.registerWorkspace("selected", workspace.root);
    const service = createBoardService({ resolveWorkspace: async (id) => host.resolveWorkspace(id) });
    host.handle(boardRpc, (input) => service.handle(input as never));
    const controller = createBoardController({ workspaceId: "selected", callBoardRpc: (input) => host.invoke(boardRpc, input, "selected") });
    await controller.dispatch("refresh");
    expect(controller.getState().snapshot?.overview?.plans.phases.map((phase) => phase.id)).toEqual(["59.3"]);
    for (const compact of [false, true]) {
      const content = text(expand(PlansView({ state: controller.getState(), onRefresh: () => undefined, theme, compact })));
      expect(content).toContain("Contract registry");
    }
    controller.dispose();
    await service.close();
    await workspace.cleanup();
  });

  it("serves a GSD Path workspace, fork or upstream, through the same refresh-to-tasks path", async () => {
    for (const [files, branch, review, question] of [[[...forkFiles, ...forkReviewFiles], "feature/milestone-001", "Panel: gpt, muse", "A001 · storage account"], [[...upstreamFiles, ...upstreamReviewFiles], "gsd-path/M001", "Final review · review/FINAL.md", "No discussion recorded"]] as const) {
      const workspace = await FixtureWorkspace.create(files);
      const host = new FakeHost();
      host.registerWorkspace("selected", workspace.root);
      const service = createBoardService({ resolveWorkspace: async (id) => host.resolveWorkspace(id) });
      host.handle(boardRpc, (input) => service.handle(input as never));
      const controller = createBoardController({ workspaceId: "selected", callBoardRpc: (input) => host.invoke(boardRpc, input, "selected") });
      await controller.dispatch("refresh");
      expect(controller.getState().snapshot).toMatchObject({ flavor: "gsd-path", availability: "available", freshness: "current", path: { setup: "started", state: { branch } } });
      expect(controller.getState().snapshot?.overview).toBeUndefined();
      for (const compact of [false, true]) {
        expect(text(expand(PathOverviewView({ state: controller.getState(), usage: createUsageState(), onRefresh: () => undefined, theme, compact })))).toContain(branch);
        expect(text(expand(PathTasksView({ state: controller.getState(), onRefresh: () => undefined, theme, compact })))).toContain("W1");
        expect(text(expand(PathReviewsView({ state: controller.getState(), onRefresh: () => undefined, theme, compact })))).toContain(review);
        expect(text(expand(PathQuestionsView({ state: controller.getState(), onRefresh: () => undefined, theme, compact })))).toContain(question);
      }
      controller.dispose();
      await service.close();
      await workspace.cleanup();
    }
  });

  /** A shipped M000 and a current M001 over real session files: Claude turns before M000's ship date, Codex turns after it. */
  const usageScenario = async () => {
    const workspace = await FixtureWorkspace.create(shippedFiles);
    const sessions = join(workspace.root, "..", `${workspace.root.split("/").at(-1)}-sessions`);
    const projects = join(sessions, "claude", "projects", workspace.root.replace(/[^A-Za-z0-9]/g, "-"));
    await mkdir(projects, { recursive: true });
    await writeFile(join(projects, "t.jsonl"), claudeTranscript(workspace.root), "utf8");
    await mkdir(join(sessions, "codex"), { recursive: true });
    await writeFile(join(sessions, "codex", "a.jsonl"), codexRollout(workspace.root), "utf8");
    await writeFile(join(sessions, "daemon.json"), JSON.stringify({ prices: { "gpt-6-astra": { input: 100, cached: 10, output: 1000 } } }), "utf8");
    const host = new FakeHost();
    host.registerWorkspace("selected", workspace.root);
    const service = createBoardService({ resolveWorkspace: async (id) => host.resolveWorkspace(id), usageIndex: createUsageIndex({ sessionDirs: [join(sessions, "codex"), join(sessions, "claude", "projects")], configPath: join(sessions, "daemon.json") }) });
    host.handle(boardRpc, (input) => service.handle(input as never));
    host.handle(usageRpc, (input) => service.usage(input as never));
    host.handle(ledgerRpc, (input) => service.ledger(input as never));
    const controller = createBoardController({ workspaceId: "selected", callBoardRpc: (input) => host.invoke(boardRpc, input, "selected") });
    await controller.dispatch("refresh");
    const usageFor = (milestone?: UsageScope) => createUsageController({ workspaceId: "selected", milestone, callUsageRpc: (input) => host.invoke(usageRpc, input, "selected"), callLedgerRpc: (input) => host.invoke(ledgerRpc, input, "selected") });
    const close = async () => { controller.dispose(); await service.close(); await workspace.cleanup(); await rm(sessions, { recursive: true, force: true }); };
    return { controller, usageFor, close, root: workspace.root, sessions };
  };

  it("serves host usage split at the roadmap's ship dates, and the ledger on demand", async () => {
    const { controller, usageFor, close } = await usageScenario();
    const usage = usageFor();
    await usage.load();
    // Claude turns on 2026-09-01 predate M000's ship date (2026-09-05); Codex turns on 2026-09-10 go to the current M001.
    expect(usage.getState().usage?.milestones).toEqual([{ id: "M000", turns: 2, tokens: 432, cost: null }, { id: "M001", turns: 2, tokens: 3150, cost: 0.28 }]);
    const roadmap = text(expand(PathRoadmapView({ state: controller.getState(), usage: usage.getState(), onRefresh: () => undefined, theme })));
    for (const expected of ["Shipped Sep 5", "11 of 12 tasks done", "2 turns", "$0.28 · 2 turns", "3k tokens"]) expect(roadmap).toContain(expected);
    expect(usage.getState().ledger.loaded).toBe(false);
    await usage.loadLedger();
    expect(usage.getState().ledger).toMatchObject({ loaded: true, total: 4 });
    usage.dispose();
    await close();
  });

  it("limits the Timeline to one milestone end to end, so a task id of an earlier one never reaches the current lanes", async () => {
    const { controller, usageFor, close, root, sessions } = await usageScenario();
    // The same task, T001, worked in M000 (2026-09-02, before its ship date) and again in M001 (2026-09-10).
    await writeFile(join(sessions, "codex", "t001-m001.jsonl"), codexWorker(root, "T001"), "utf8");
    await writeFile(join(sessions, "codex", "t001-m000.jsonl"), codexWorker(root, "T001").replaceAll("2026-09-10", "2026-09-02"), "utf8");
    const read = async (milestone?: UsageScope) => { const usage = usageFor(milestone); await usage.load(); const state = usage.getState(); usage.dispose(); return state; };
    // Claude turns of 2026-09-01 are M000's; Codex turns of 2026-09-10 are M001's, the current milestone.
    const days = (state: UsageViewState) => [...new Set(state.usage?.activity.map((bucket) => `${bucket.milestone} ${bucket.at.slice(0, 10)}`))];
    expect(days(await read())).toEqual(["M000 2026-09-01", "M000 2026-09-02", "M001 2026-09-10"]);
    const current = await read("current");
    expect(days(current)).toEqual(["M001 2026-09-10"]);
    expect(current.usage?.current).toBe("M001");
    expect(days(await read("M000"))).toEqual(["M000 2026-09-01", "M000 2026-09-02"]);
    const all = await read("all");
    expect(days(all)).toEqual(["M000 2026-09-01", "M000 2026-09-02", "M001 2026-09-10"]);
    expect(all.usage?.tasks.map((task) => [task.milestone, task.id, task.turns])).toEqual([["M000", "T001", 2], ["M001", "T001", 2]]);
    // The chart of each choice, with the selector the roadmap's two milestones allow.
    const chart = (state: UsageViewState, scope: UsageScope) => text(expand(PathTimelineView({ state: controller.getState(), usage: state, scope, onScope: () => undefined, onRefresh: () => undefined, theme })));
    const everything = chart(all, "all");
    for (const expected of ["All milestones", "M000", "M001 · current", "M000 · Orchestrator", "M001 · Orchestrator"]) expect(everything).toContain(expected);
    // T001 is one lane per milestone. The current plan's T001 is done, with M001's two turns only; M000's is a bare lane with its own two.
    const lane = (state: UsageViewState, scope: UsageScope) => nodes(expand(PathTimelineView({ state: controller.getState(), usage: state, scope, onScope: () => undefined, onRefresh: () => undefined, theme }))).map((node) => String(node.props?.accessibilityLabel ?? "")).filter((name) => name.startsWith("T001"));
    expect(lane(current, "current")).toEqual([expect.stringMatching(/^T001, Done: 2 turns/)]);
    expect(lane(await read("M000"), "M000")).toEqual([expect.stringMatching(/^T001: 2 turns/)]);
    expect(lane(all, "all").sort()).toEqual([expect.stringMatching(/^T001, Done: 2 turns/), expect.stringMatching(/^T001: 2 turns/)]);
    expect(chart(await read("M000"), "M000")).not.toContain("M000 · ");
    expect(chart(current, "current")).not.toContain("M000 · ");
    await close();
  });

  it("reads a real selected workspace only after the refresh intent", async () => {
    const workspace = await FixtureWorkspace.create(fixtureFiles);
    const host = new FakeHost();
    host.registerWorkspace("selected", workspace.root);
    const service = createBoardService({ resolveWorkspace: async (id) => host.resolveWorkspace(id) });
    host.handle(boardRpc, (input) => service.handle(input as never));
    const controller = createBoardController({ workspaceId: "selected", callBoardRpc: (input) => host.invoke(boardRpc, input, "selected") });
    expect(controller.getState().snapshot).toBeNull();
    await controller.dispatch("refresh");
    expect(controller.getState().snapshot).toMatchObject({ workspaceId: "selected", availability: "available", freshness: "current" });
    // Archived milestones are no longer read or published.
    expect(JSON.stringify(controller.getState().snapshot)).not.toMatch(/Archived roadmap|Archived phase|v0\.1/);
    await expect(host.invoke(boardRpc, { workspaceId: "selected", intent: "archive", milestoneId: "archive:v0.1" }, "selected")).rejects.toBeDefined();
    await expect(host.invoke(boardRpc, { workspaceId: "selected", intent: "refresh", root: workspace.root }, "selected")).rejects.toBeDefined();
    await service.close();
    await workspace.cleanup();
  });

  it("keeps observed evidence on watcher invalidation until a visible manual refresh", async () => {
    const workspace = await FixtureWorkspace.create(fixtureFiles);
    const watcher = new FakeWatcher();
    const service = createBoardService({ resolveWorkspace: async () => workspace.root, watcherFactory: () => watcher, clock: () => new Date("2026-09-13T12:00:00.000Z") });
    const first = await service.handle({ workspaceId: "selected", intent: "refresh" });
    expect(first.kind).toBe("snapshot");
    if (first.kind !== "snapshot") throw new Error("expected a snapshot");
    watcher.emitChange(".planning/ROADMAP.md");
    const status = await service.handle({ workspaceId: "selected", intent: "status" });
    expect(status).toMatchObject({ freshness: "stale", observedAt: first.snapshot.observedAt });
    let refreshes = 0;
    const view = expand(OverviewView({ state: { workspaceId: "selected", snapshot: { ...first.snapshot, freshness: "stale" }, busy: false, error: null }, onRefresh: () => { refreshes += 1; }, theme, showTable: false, onToggleTable: () => undefined }));
    expect(text(view)).toContain("Refresh");
    const button = nodes(view).find((node) => node.props?.accessibilityLabel === "Refresh overview");
    (button?.props?.onPress as (() => void) | undefined)?.();
    expect(refreshes).toBe(1);
    await service.close();
    await workspace.cleanup();
  });

  it("does not publish a late response after the selected workspace changes", async () => {
    let releaseA: ((response: Awaited<ReturnType<typeof boardRpc.output.parseAsync>>) => void) | undefined;
    const controller = createBoardController({
      workspaceId: "A",
      callBoardRpc: () => new Promise((resolve) => { releaseA = resolve; }),
    });
    const pending = controller.dispatch("refresh");
    expect(typeof (controller as unknown as { setWorkspace?: unknown }).setWorkspace).toBe("function");
    (controller as unknown as { setWorkspace(workspaceId: string): void }).setWorkspace("B");
    releaseA?.({ kind: "snapshot", snapshot: { workspaceId: "A", observedAt: "2026-09-13T12:00:00.000Z", freshness: "current", availability: "available", revision: 1, warnings: [], limited: false } });
    await pending;
    expect(controller.getState()).toMatchObject({ workspaceId: "B", snapshot: null });
    controller.dispose();
  });

  it("keeps client and shared imports inside the read-only plugin boundary", async () => {
    // Every client module and the shared types it reads, so a new view cannot slip past the boundary.
    const listed = async (directory: string) => (await readdir(directory)).filter((name) => /\.tsx?$/.test(name)).map((name) => `${directory}/${name}`);
    const files = ["index.client.tsx", ...await listed("client"), ...await listed("shared")];
    const sources = await Promise.all(files.map(async (file) => ({ file, source: await readFile(file, "utf8") })));
    for (const { file, source } of sources) {
      const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.ES2020, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const imports = parsed.statements.filter(ts.isImportDeclaration).map((statement) => ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : "");
      expect(imports.some((specifier) => /^(?:node:|fs$|path$|child_process$)/.test(specifier))).toBe(false);
      expect(source).not.toMatch(/\b(?:addLifecycle|addProvider|addTerminal|before\s*\()/);
    }
    expect(sources.find(({ file }) => file === "index.client.tsx")?.source).toContain("addWorkspacePanel");
    expect(sources.find(({ file }) => file === "index.client.tsx")?.source).toContain('title: "Open GSD Board"');
  });
});
