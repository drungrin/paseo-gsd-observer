import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createShipTimes, type GitRunner } from "../../server/ship-times";

const run = promisify(execFile);
let root: string;
const manifest = async (folder: string) => {
  await mkdir(join(root, ".project", "archive", folder), { recursive: true });
  await writeFile(join(root, ".project", "archive", folder, "MANIFEST.md"), `# Archive — ${folder}\n\nShipped: 2026-09-05\n`, "utf8");
};
/** A commit whose author time differs from its committer time, as a rebase merge leaves it. */
const commit = async (message: string, author: string, committer: string) => {
  await run("git", ["-C", root, "add", "-A"]);
  await run("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", message],
    { env: { ...process.env, GIT_AUTHOR_DATE: author, GIT_COMMITTER_DATE: committer } });
};
const shipped = [{ id: "M000", slug: "billing-foundation", shipped: "2026-09-05" }, { id: "M001", slug: "invoice-evidence", shipped: "2026-09-07" }];

beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "observer-ship-"))); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("ship times", () => {
  it("reads the author time of the commit that added each manifest, and leaves out one not committed yet", async () => {
    await run("git", ["-C", root, "init", "-q"]);
    await manifest("000-billing-foundation");
    await commit("ship: M000 — billing-foundation", "2026-09-05T10:00:45+00:00", "2026-09-08T08:00:00+00:00");
    await manifest("001-invoice-evidence");
    const shipTimes = createShipTimes();
    const first = await shipTimes(root, shipped);
    expect([...first.keys()]).toEqual(["M000"]);
    expect(Date.parse(first.get("M000")!)).toBe(Date.parse("2026-09-05T10:00:45Z"));
    // The incomplete answer was not kept: once the second ship commit lands, both milestones have a time.
    await commit("ship: M001 — invoice-evidence", "2026-09-07T16:30:00-03:00", "2026-09-07T19:31:00+00:00");
    const second = await shipTimes(root, shipped);
    expect(Date.parse(second.get("M001")!)).toBe(Date.parse("2026-09-07T19:30:00Z"));
    expect(Date.parse(second.get("M000")!)).toBe(Date.parse("2026-09-05T10:00:45Z"));
  });

  it("gives nothing outside a Git repository", async () => {
    await manifest("000-billing-foundation");
    expect(await createShipTimes()(root, shipped)).toEqual(new Map());
  });

  it("keeps a complete answer until the shipped milestones change, and asks Git only for named manifests", async () => {
    const calls: (readonly string[])[] = [];
    const fake: GitRunner = async (_root, args) => {
      calls.push(args);
      return "\u00002026-09-07T19:30:00Z\n\n.project/archive/001-invoice-evidence/MANIFEST.md\n\u00002026-09-05T10:00:45Z\n\n.project/archive/000-billing-foundation/MANIFEST.md\n";
    };
    const shipTimes = createShipTimes(fake);
    expect(await shipTimes("/w", shipped)).toEqual(new Map([["M001", "2026-09-07T19:30:00Z"], ["M000", "2026-09-05T10:00:45Z"]]));
    await shipTimes("/w", shipped);
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(calls[0].indexOf("--") + 1)).toEqual([".project/archive/000-billing-foundation/MANIFEST.md", ".project/archive/001-invoice-evidence/MANIFEST.md"]);
    await shipTimes("/w", [...shipped, { id: "M002", slug: "next", shipped: "2026-09-09" }]);
    expect(calls).toHaveLength(2);
    // A milestone without a slug names no archive, and a failed read gives no times.
    expect(await createShipTimes(fake)("/w", [{ id: "M003", slug: null, shipped: "2026-09-10" }])).toEqual(new Map());
    expect(await createShipTimes(async () => null)("/w", shipped)).toEqual(new Map());
  });
});
