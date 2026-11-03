import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import contribute, { createBoardService } from "../../index.server";
import { readAllowedInventory } from "../../server/allowed-reader";
import type { BoardResponse } from "../../shared/board-rpc";
import { boardRpc } from "../../shared/board-rpc";
import { ledgerRpc, usageRpc } from "../../shared/usage";
import { FixtureWorkspace } from "../helpers/fixture-workspace";
import { shippedFiles } from "../fixtures/path-fixtures";

describe("board RPC boundary", () => {
  it("reads the daemon workspaceDirectory from the production RPC context", async () => {
    const workspace = await FixtureWorkspace.create([{ path: ".planning/ROADMAP.md", content: "## Phases\n- [ ] Phase 1: Observed\n" }]);
    let handler: ((input: unknown, context: unknown) => unknown | Promise<unknown>) | undefined;
    const registered: string[] = [];
    const cleanup = contribute({ handle(contract: { name: string }, candidate: (input: unknown, context: unknown) => unknown | Promise<unknown>) { registered.push(contract.name); if (contract.name === boardRpc.name) handler = candidate; } } as never);
    expect(registered).toEqual(["gsd-observer.board", "gsd-observer.usage", "gsd-observer.ledger"]);

    const result = await handler?.(
      { workspaceId: "selected", intent: "refresh" },
      { paseo: { workspaces: { ref: () => ({ refresh: async () => ({ id: "selected", workspaceDirectory: workspace.root }) }) } } },
    );

    expect(result).toMatchObject({ kind: "snapshot", snapshot: { availability: "available", overview: { roadmap: { phases: [{ title: "Observed" }] } } } });
    cleanup();
    await workspace.cleanup();
  });

  it("rejects paths, extra keys, and oversized workspace IDs at the schema boundary", async () => {
    await expect(boardRpc.input.parseAsync({ workspaceId: "selected", intent: "refresh", root: "/tmp" })).rejects.toBeDefined();
    await expect(boardRpc.input.parseAsync({ workspaceId: "x".repeat(129), intent: "refresh" })).rejects.toBeDefined();
    // Usage and the ledger take only the workspace id and a page; no path or session location reaches the server from the client.
    await expect(usageRpc.input.parseAsync({ workspaceId: "selected", root: "/tmp" })).rejects.toBeDefined();
    await expect(ledgerRpc.input.parseAsync({ workspaceId: "selected", offset: 0, limit: 501 })).rejects.toBeDefined();
    await expect(ledgerRpc.input.parseAsync({ workspaceId: "selected", offset: 0, limit: 200, sessionDir: "/home" })).rejects.toBeDefined();
  });

  it("splits a GSD Path workspace's usage at each ship commit, and at its ship date when Git gives no time", async () => {
    const workspace = await FixtureWorkspace.create(shippedFiles);
    const queries: { shipped: readonly (readonly unknown[])[] }[] = [];
    const counting = { usage: async (query: { shipped: readonly (readonly unknown[])[] }) => { queries.push(query); return { availability: "none" }; }, ledger: async () => { throw new Error("not reached"); } };
    const asked: { root: string; ids: string[] }[] = [];
    const service = createBoardService({ resolveWorkspace: async () => workspace.root, usageIndex: counting as never,
      shipTimes: async (root, milestones) => { asked.push({ root, ids: milestones.map(({ id }) => id) }); return new Map([["M000", "2026-09-05T10:00:45Z"]]); } });
    await service.handle({ workspaceId: "selected", intent: "refresh" });
    await service.usage({ workspaceId: "selected" });
    expect(asked).toEqual([{ root: workspace.root, ids: ["M000"] }]);
    expect(queries[0].shipped).toEqual([["2026-09-05", "M000", "2026-09-05T10:00:45Z"]]);
    await service.close();
    const failing = createBoardService({ resolveWorkspace: async () => workspace.root, usageIndex: counting as never, shipTimes: async () => { throw new Error("git"); } });
    await failing.handle({ workspaceId: "selected", intent: "refresh" });
    await failing.usage({ workspaceId: "selected" });
    expect(queries[1].shipped).toEqual([["2026-09-05", "M000", null]]);
    await failing.close();
    await workspace.cleanup();
  });

  it("reads host usage only for a GSD workspace, with its own flavor and roots", async () => {
    const core = await FixtureWorkspace.create([{ path: ".planning/ROADMAP.md", content: "## Phases\n- [ ] Phase 1: Core\n" }]);
    const plain = await FixtureWorkspace.create([{ path: "notes.md", content: "not a GSD project" }]);
    const queries: { flavor: string; roots: readonly string[] }[] = [];
    const empty = { workspaceId: "selected", observedAt: "2026-10-23T00:00:00.000Z", availability: "none", complete: true, limited: false, pricing: "missing", sessions: 0,
      totals: { turns: 0, prompts: 0, tokensIn: 0, tokensCached: 0, tokensOut: 0, cost: null, pricedTurns: 0, durationS: 0, timedTurns: 0 }, models: [], milestones: [], unpriced: [], tasks: [], plans: [], phases: [], activity: [], activityLimited: false };
    const counting = { usage: async (query: { flavor: string; roots: readonly string[] }) => { queries.push(query); return empty; }, ledger: async () => { throw new Error("not reached"); } };
    // A GSD Core workspace is read as GSD Core, inside its own folder only, and splits nothing by milestone.
    const service = createBoardService({ resolveWorkspace: async () => core.root, usageIndex: counting as never });
    expect(await service.usage({ workspaceId: "selected" })).toMatchObject({ availability: "none" });
    expect(queries).toEqual([expect.objectContaining({ flavor: "gsd-core", shipped: [], current: null })]);
    expect(queries[0].roots.every((root) => root.startsWith(core.root))).toBe(true);
    await service.close();
    // A folder that is neither pipeline (a home directory, say) would match unrelated sessions, so it is never read.
    const other = createBoardService({ resolveWorkspace: async () => plain.root, usageIndex: counting as never });
    expect(await other.usage({ workspaceId: "selected" })).toMatchObject({ availability: "unavailable", totals: { turns: 0 } });
    expect(await other.ledger({ workspaceId: "selected", offset: 0, limit: 10 })).toMatchObject({ availability: "unavailable", records: [] });
    expect(queries).toHaveLength(1);
    await other.close();
    await core.cleanup();
    await plain.cleanup();
  });

  it("returns only cache metadata for status and never resolves or reads a workspace", async () => {
    let resolutions = 0;
    const service = createBoardService({ resolveWorkspace: async () => { resolutions += 1; throw new Error("secret: never disclose"); } });
    await expect(service.handle({ workspaceId: "missing", intent: "status" })).resolves.toMatchObject({ kind: "status", availability: "unavailable", observedAt: null });
    expect(resolutions).toBe(0);
    await service.close();
  });

  it("turns hostile resolver and symlink failures into an unavailable safe DTO", async () => {
    const outside = await mkdtemp(join(tmpdir(), "paseo-outside-"));
    await writeFile(join(outside, "ROADMAP.md"), "### Phase 9: secret-token-value\n", "utf8");
    const workspace = await FixtureWorkspace.create([{ path: ".planning/keep", content: "safe" }]);
    await workspace.createSymlink(".planning/ROADMAP.md", join(outside, "ROADMAP.md"));
    const service = createBoardService({ resolveWorkspace: async () => workspace.root });
    const result = await service.handle({ workspaceId: "selected", intent: "refresh" });
    expect(result).toMatchObject({ kind: "snapshot", snapshot: { availability: "unavailable", warnings: ["containment-refused"] } });
    expect(JSON.stringify(result)).not.toContain("secret-token-value");
    await service.close();
    await workspace.cleanup();
    await rm(outside, { recursive: true, force: true });
  });

  it("keeps a refused context phase-local during a live observer refresh", async () => {
    const workspace = await FixtureWorkspace.create([{ path: ".planning/ROADMAP.md", content: "## Phases\n- [ ] Phase 59.3: Contracts\n" }]);
    await workspace.createSymlink(".planning/phases/59.3-contracts/59.3-CONTEXT.md", "/etc/passwd");
    const service = createBoardService({ resolveWorkspace: async () => workspace.root });
    const result = await service.handle({ workspaceId: "selected", intent: "refresh" }) as Extract<BoardResponse, { kind: "snapshot" }>;
    expect(result.snapshot).toMatchObject({ freshness: "current", overview: { context: { phases: [{ id: "59.3", observation: "unavailable" }] } } });
    expect(result.snapshot.warnings).not.toContain("containment-refused");
    expect(JSON.stringify(result)).not.toContain("/etc/passwd");
    await service.close();
    await workspace.cleanup();
  });

  it("returns an already observed snapshot from cache without replacing its evidence", async () => {
    const workspace = await FixtureWorkspace.create([
      { path: ".planning/ROADMAP.md", content: "## Phase 1: Observed\n" },
      { path: ".planning/phases/01-observed/01-01-PLAN.md", content: "---\nphase: 1\nplan: 01\n---\n" },
    ]);
    let reads = 0;
    const service = createBoardService({
      resolveWorkspace: async () => workspace.root,
      readInventory: async (directory) => { reads += 1; return readAllowedInventory(directory); },
    });
    const first = await service.handle({ workspaceId: "selected", intent: "refresh" }) as Extract<BoardResponse, { kind: "snapshot" }>;
    const cached = await service.handle({ workspaceId: "selected", intent: "snapshot" });
    expect(cached).toEqual(first);
    expect(reads).toBe(1);
    await service.close();
    await workspace.cleanup();
  });

  it("discards a refresh when authoritative workspace identity changes during its read", async () => {
    const first = await FixtureWorkspace.create([{ path: ".planning/ROADMAP.md", content: "## Phases\n- [ ] Phase 1: First\n" }]);
    const second = await FixtureWorkspace.create([{ path: ".planning/ROADMAP.md", content: "## Phases\n- [ ] Phase 2: Second\n" }]);
    let selected = first.root;
    let switched = false;
    const service = createBoardService({
      resolveWorkspace: async () => selected,
      readInventory: async (directory) => {
        if (directory === first.root && !switched) { switched = true; selected = second.root; }
        return readAllowedInventory(directory);
      },
    });
    const result = await service.handle({ workspaceId: "selected", intent: "refresh" });
    expect(result).toMatchObject({ kind: "snapshot", snapshot: { overview: { roadmap: { phases: [{ title: "Second" }] } } } });
    await service.close();
    await first.cleanup();
    await second.cleanup();
  });
});
