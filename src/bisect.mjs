// Finds the commit that made a game slower: measures commits of its git history in a clone of its own and halves the
// range, but only calls a commit good or bad when repeated runs prove it.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, copyFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { Project, OptimizerError } from "./project.mjs";
import { bench, findGodot, givenRoute, routeFor } from "./bench.mjs";
import { ensureState, experimentName, judgeSets, measureSet, METRICS, ownState, readSet } from "./experiment.mjs";
import { median, runsNeeded } from "./stats.mjs";
import { RUNTIME_DIR } from "./fix/install.mjs";

export const BISECT_METRICS = METRICS.map((m) => m[0]);
const GIT_TIMEOUT = 600_000;

/** Runs git without a shell. No hooks run, and the variables of a git that called this do not lead it elsewhere. */
export function git(dir, args, { allowFail = false } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR)$/.test(k)));
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "advice.detachedHead=false", "-C", dir, ...args], { encoding: "utf8", env: { ...env, GIT_TERMINAL_PROMPT: "0" }, timeout: GIT_TIMEOUT, maxBuffer: 1 << 28, windowsHide: true });
  if (r.error?.code === "ENOENT") throw new OptimizerError("git was not found.", "Install git, or put it on PATH: a bisect checks out older commits.");
  if (r.status !== 0) {
    if (allowFail) return null;
    throw new OptimizerError(`git ${args.find((a) => !a.startsWith("-"))} failed: ${(r.stderr || r.error?.message || "").trim().split("\n").slice(-3).join(" ")}`);
  }
  return r.stdout.trim();
}

function commitOf(root, ref, what) {
  if (typeof ref !== "string" || !ref.trim() || ref.startsWith("-") || /[\0\s]/.test(ref)) throw new OptimizerError(`${what} must be a commit, a tag or a branch, got ${JSON.stringify(ref)}.`);
  const sha = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFail: true });
  if (!sha) throw new OptimizerError(`${what} "${ref}" is not a commit of this repository.`, "Pass a commit hash, a tag or a branch name. A shallow clone does not have older commits: git fetch --unshallow.");
  return sha;
}

/** What a sample set says about one metric. */
const values = (set, key) => {
  const get = METRICS.find((m) => m[0] === key)[2];
  return set.runs.map((r) => get(r.report)).filter((v) => v !== null);
};

/**
 * On which side of the change a commit lies. It has to be nearer to one end and proven different from the other: "bad"
 * when it is significantly worse than the good end, "good" when the bad end is significantly worse than it. Anything
 * else is null: not known.
 */
export function sideOf(good, bad, mid, metric, judge = {}) {
  const [g, b, m] = [good, bad, mid].map((s) => median(values(s, metric)));
  if (m === null) return null;
  const worse = (from, to) => judgeSets(from, to, { ...judge, objective: [metric] }).metrics.find((r) => r.key === metric)?.verdict === "worse";
  if (Math.abs(m - b) < Math.abs(m - g)) return worse(good, mid) ? "bad" : null;
  return worse(mid, bad) ? "good" : null;
}

/**
 * The search. `measure(index)` gives the sample set of commit `index` or null when it cannot be measured; index -1 is
 * the good end and `count - 1` the bad one. Commits that cannot be measured or judged are stepped around, so the
 * answer can be a range. Returns {first, last, tested}: the change came in with one of commits first..last.
 */
export async function search(count, { side, budget }) {
  let low = -1; // proven good
  let high = count - 1; // proven bad
  const tested = new Map([[-1, "good"], [count - 1, "bad"]]);
  let spent = 0;
  while (high - low > 1) {
    const middle = (low + high) / 2;
    const open = [];
    for (let i = low + 1; i < high; i++) if (!tested.has(i)) open.push(i);
    if (!open.length) break;
    if (spent >= budget) return { first: low + 1, last: high, tested, out_of_budget: true };
    const next = open.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))[0];
    spent++;
    const s = await side(next);
    tested.set(next, s ?? "unknown");
    if (s === "good") low = next;
    else if (s === "bad") high = next;
  }
  return { first: low + 1, last: high, tested };
}

export async function bisect(root, o) {
  const project = root instanceof Project ? root : new Project(root);
  const name = experimentName(o.name ?? "bisect");
  const metric = o.metric ?? "frame_p50";
  if (!BISECT_METRICS.includes(metric)) throw new OptimizerError(`metric must be one of ${BISECT_METRICS.join(", ")}, got ${JSON.stringify(metric)}.`);
  const top = git(project.root, ["rev-parse", "--show-toplevel"], { allowFail: true });
  if (!top) throw new OptimizerError("The project is not in a git repository: there is no history to search.");
  const inside = (git(project.root, ["rev-parse", "--show-prefix"]) || "").replace(/\/$/, "");
  const good = commitOf(project.root, o.good, "good");
  const bad = commitOf(project.root, o.bad ?? "HEAD", "bad");
  if (good === bad) throw new OptimizerError("good and bad are the same commit.");
  if (git(project.root, ["merge-base", "--is-ancestor", good, bad], { allowFail: true }) === null) throw new OptimizerError("good is not an ancestor of bad: the commits between them are not one line of history.", "Pass an older commit of the same branch as good.");
  // First parents only: a merged branch counts as the one step it was on this branch. The last one is always kept.
  const list = git(project.root, ["rev-list", "--first-parent", "--reverse", `${good}..${bad}`, "--", ...(inside ? [`:(top)${inside}`] : [])]).split("\n").filter(Boolean);
  const commits = list.at(-1) === bad ? list : [...list, bad];
  const godot = findGodot(o.godot);
  const runs = o.runs ?? 5;
  const judge = { confidence: o.confidence ?? 0.95, minEffect: o.minEffect ?? 5 };

  const dir = join(project.root, ".gameoptimizer", "bisect", name);
  ensureState(project, dir);
  const clone = join(dir, "work");
  const settings = { metric, runs, headless: !!o.headless, frames: o.frames ?? 300, mode: o.mode ?? "stations", scene: o.scene ?? null, resolution: o.resolution ?? null, renderer: o.renderer ?? null, godot, good };
  const stateFile = join(dir, "bisect.json");
  // Samples of an earlier, interrupted search with the same settings are used again.
  let same = false;
  try {
    same = JSON.stringify(JSON.parse(readFileSync(stateFile, "utf8")).settings) === JSON.stringify(settings);
  } catch {
    /* none */
  }
  const samples = join(dir, "samples");
  if (!same) rmSync(ownState(project, samples), { recursive: true, force: true });
  mkdirSync(samples, { recursive: true });
  const save = (extra) => writeFileSync(stateFile, JSON.stringify({ settings, bad, ...extra }, null, 1));
  save({ state: "running" });

  const log = [];
  const errors = [];
  let route = o.route ? givenRoute(project, o.route).file : null;
  rmSync(ownState(project, clone), { recursive: true, force: true });
  try {
    git(project.root, ["clone", "--quiet", "--shared", "--no-checkout", top, clone]);
    const at = inside ? join(clone, ...inside.split("/")) : clone;
    let game = null;
    const checkout = (sha) => {
      git(clone, ["checkout", "--quiet", "--force", "--detach", sha]);
      // What the last commit left goes, Godot's import cache stays: only what differs is imported again.
      git(clone, ["clean", "-fdqx", "-e", ".godot", "-e", ".gameoptimizer"]);
      if (!existsSync(join(at, "project.godot"))) return null;
      const kit = join(at, "addons", "gameoptimizer", "go_probe.gd");
      // An older copy of the probe would measure this commit in another way than the next.
      if (existsSync(kit)) copyFileSync(join(RUNTIME_DIR, "go_probe.gd"), kit);
      return new Project(at);
    };
    const measure = async (sha, count = runs) => {
      const target = join(samples, sha);
      if (existsSync(join(target, "set.json"))) {
        const old = readSet(target, sha.slice(0, 10));
        if (old.runs.length >= count) return old;
      }
      game = checkout(sha);
      if (!game) throw new OptimizerError("there is no project.godot at this commit");
      const options = { godot, headless: o.headless, frames: settings.frames, mode: settings.mode, scene: o.scene, resolution: o.resolution, renderer: o.renderer, route: route ?? false, timeoutMs: o.timeoutMs };
      const set = await (o.measureFn ?? measureSet)(game, target, { runs: count, options, reimport: true, benchFn: o.benchFn ?? bench });
      if (!set.runs.length) throw new OptimizerError("no run gave frame data");
      return { ...set, name: sha.slice(0, 10) };
    };
    if (!route) {
      // One route for every commit, made from the newest one: the camera must see the same places.
      const newest = checkout(bad);
      const scene = o.scene ?? newest?.mainScene;
      try {
        const made = scene ? routeFor(newest, newest.rel(scene), { mode: settings.mode }) : null;
        if (made?.route) {
          route = join(dir, "route.json");
          writeFileSync(route, JSON.stringify(made.route, null, 1));
        }
      } catch {
        /* a 2D scene or a world built from code: measured as it runs */
      }
    }
    const describe = (sha) => {
      const [subject, date] = git(project.root, ["show", "-s", "--format=%s%x00%cs", sha]).split("\0");
      return { commit: sha, short: sha.slice(0, 10), subject, date };
    };
    const ends = {};
    for (const [end, sha] of [["good", good], ["bad", bad]]) {
      try {
        ends[end] = await measure(sha);
      } catch (e) {
        throw new OptimizerError(`The ${end} commit ${sha.slice(0, 10)} cannot be measured: ${e.message}`, e.hint ?? "Pick a commit that starts.");
      }
    }
    const verdict = judgeSets(ends.good, ends.bad, { ...judge, objective: [metric] });
    const row = verdict.metrics.find((r) => r.key === metric);
    const base = { name, metric, commits: commits.length, good: { ...describe(good), value: median(values(ends.good, metric)) }, bad: { ...describe(bad), value: median(values(ends.bad, metric)) }, evidence: row ?? null, runs, route: route ? relative(project.root, route).split(sep).join("/") : null };
    if (!row) return finish({ ...base, verdict: "not measured", text: `${metric} has no value in these runs${o.headless ? " (headless runs draw nothing: draw calls and video memory are not measured)" : ""}.` });
    if (row.verdict !== "worse") {
      const few = runs < runsNeeded(judge.confidence) && !row.exact ? ` ${runs} runs can never prove a difference: pass ${runsNeeded(judge.confidence)} or more.` : "";
      const waits = row.judged === false ? " Every run waited for the display, so the frame times cannot show it: pass metric gpu_ms or render_cpu_ms." : "";
      return finish({ ...base, verdict: "no regression proven", text: `${row.metric} is not proven worse at ${bad.slice(0, 10)} than at ${good.slice(0, 10)} (${row.before} -> ${row.after}, ${row.verdict}).${few}${waits}` });
    }
    const found = await search(commits.length, {
      budget: o.maxCommits ?? 20,
      side: async (i) => {
        const sha = commits[i];
        try {
          const mid = await measure(sha);
          let s = sideOf(ends.good, ends.bad, mid, metric, judge);
          // Once more with twice the runs before giving up on a commit in between.
          if (s === null) s = sideOf(ends.good, ends.bad, await measure(sha, runs * 2), metric, judge);
          const set = readSetSafe(join(samples, sha)) ?? mid;
          log.push({ ...describe(sha), value: median(values(set, metric)), runs: set.runs.length, side: s ?? "unknown" });
          return s;
        } catch (e) {
          log.push({ ...describe(sha), value: null, side: "skipped", why: e.message.split("\n")[0] });
          return null;
        } finally {
          save({ state: "running", tested: log });
        }
      },
    });
    const suspects = commits.slice(found.first, found.last + 1).map(describe);
    const one = suspects.length === 1;
    const files = one ? git(project.root, ["show", "--format=", "--name-only", "--first-parent", "-m", suspects[0].commit]).split("\n").filter(Boolean) : null;
    return finish({
      ...base,
      verdict: one ? "found" : found.out_of_budget ? "stopped at the budget" : "narrowed down",
      text: one ? `${row.metric} got worse with ${suspects[0].short} "${suspects[0].subject}" (${row.before} -> ${row.after}).` : `${row.metric} got worse with one of ${suspects.length} commits, ${suspects[0].short} to ${suspects.at(-1).short}${found.out_of_budget ? ": run again with more max_commits, what is measured is kept" : ": the ones between them could not be measured or judged"}.`,
      suspects: suspects.slice(0, 50),
      ...(files ? { files: files.slice(0, 30), files_total: files.length } : {}),
      tested: log,
    });
  } finally {
    rmSync(clone, { recursive: true, force: true });
  }

  function finish(result) {
    const full = { ...result, errors, report_file: stateFile };
    save({ state: "done", result: full });
    return full;
  }
}

function readSetSafe(dir) {
  try {
    return readSet(dir);
  } catch {
    return null;
  }
}
