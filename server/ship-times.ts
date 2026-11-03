import { execFile } from "node:child_process";

/**
 * Ship times of GSD Path milestones, from Git. MANIFEST.md records only the ship date, and the next milestone usually starts
 * the day its predecessor ships, so usage split by date counts that day's new work toward the shipped milestone. The ship
 * commit adds the archive's MANIFEST.md; its author time is the moment the milestone shipped, and it survives a rebase merge,
 * which rewrites committer times. This is the one Git read the plugin makes: a single `git log` that only reads history.
 */

/** Runs one read-only Git command in `root`; resolves to its output, or null when Git is missing or the command fails. */
export type GitRunner = (root: string, args: readonly string[]) => Promise<string | null>;
export type ShippedMilestone = { id: string; slug: string | null; shipped: string };
export type ShipTimes = (root: string, milestones: readonly ShippedMilestone[]) => Promise<Map<string, string>>;

const GIT_TIMEOUT_MS = 2_000;
const GIT_OUTPUT_BYTES = 1_048_576;

export const runGit: GitRunner = (root, args) => new Promise((resolve) => {
  execFile("git", ["-C", root, ...args], {
    encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_OUTPUT_BYTES, windowsHide: true,
    // No index lock and no credential prompt: the read must never touch the repository or wait for a person.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  }, (error, stdout) => resolve(error ? null : stdout));
});

/** GSD Path archives milestone `M002` with slug `develop-gate` as `.project/archive/002-develop-gate`. */
const manifestPath = ({ id, slug }: ShippedMilestone) => slug ? `.project/archive/${id.slice(1)}-${slug}/MANIFEST.md` : null;

/**
 * Milestone id to ship time, for each milestone whose manifest a commit in HEAD's history added; the latest such commit wins.
 * A milestone without one (not committed yet, or Git cannot read the workspace) is left out, and its usage keeps the ship date.
 * A complete answer is kept until the set of shipped milestones changes.
 */
export function createShipTimes(run: GitRunner = runGit): ShipTimes {
  const cache = new Map<string, Map<string, string>>();
  return async (root, milestones) => {
    const wanted = new Map(milestones.flatMap((milestone) => { const path = manifestPath(milestone); return path ? [[path, milestone.id] as const] : []; }));
    if (!wanted.size) return new Map();
    const key = [root, ...milestones.map((milestone) => `${milestone.id}:${milestone.slug}:${milestone.shipped}`).sort()].join("\0");
    const known = cache.get(key);
    if (known) return known;
    const output = await run(root, ["-c", "core.quotepath=false", "log", "--no-show-signature", "--diff-filter=A", "--relative", "--format=%x00%aI", "--name-only", "--", ...wanted.keys()]);
    const times = new Map<string, string>();
    // Newest first: one record per commit, its author time and then the manifests it added.
    for (const record of (output ?? "").split("\0").slice(1)) {
      const [at, ...names] = record.split("\n").filter(Boolean);
      if (!at || Number.isNaN(Date.parse(at))) continue;
      for (const name of names) { const id = wanted.get(name); if (id && !times.has(id)) times.set(id, at); }
    }
    if (times.size === wanted.size) cache.set(key, times);
    return times;
  };
}
