// optimizer_doctor: is this machine and this project ready for the loop? A pre-flight of the environment (Node,
// Godot and its version, a display and a GPU, the import cache, export presets, write access, the journal's
// backups); each check is ok, warn or fail and names the one command that fixes it. Where the project stands in
// the loop, and the next call, is optimizer_status: doctor reuses its readers and adds no `next`.
import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import { delimiter, join } from "node:path";
import { Project } from "../project.mjs";
import { journalEntries } from "../journal.mjs";
import { exportPresets } from "../deps.mjs";
import { refuseUnknown } from "../inputs.mjs";
import { godotState, kitState, gitignored } from "./status.mjs";
import { benchRuns } from "./history.mjs";

const inputSchema = {
  type: "object",
  properties: {
    project: { type: "string", description: "Folder of the Godot project (the one with project.godot), or any path inside it. Default: the current folder." },
    godot: { type: "string", description: "Path of the Godot 4 binary (default: $GODOT, then PATH)." },
    probe_godot: { type: "boolean", description: "Run `godot --version` (15 s at most) to compare it with the project's version (default true). false: only look for the binary." },
  },
  additionalProperties: false,
};

const SOFTWARE = /llvmpipe|lavapipe|swiftshader|softpipe/i;
// A word for the shell the fix is pasted into, in single quotes: double quotes still expand $(...) and backticks.
// PowerShell (Windows) doubles a quote inside single quotes; a POSIX shell closes, escapes and reopens.
export const quote = (v, platform = process.platform) => {
  const s = String(v);
  if (/^[\w@%+=:,./-]+$/.test(s)) return s;
  return platform === "win32" ? `'${s.replace(/'/g, "''")}'` : `'${s.replace(/'/g, `'\\''`)}'`;
};
const onPath = (name, env) => String(env.PATH ?? "").split(delimiter).filter(Boolean).some((d) => existsSync(join(d, name)));
const minor = (v) => {
  const m = /^(\d+)\.(\d+)/.exec(v ?? "");
  return m ? [Number(m[1]), Number(m[2])] : null;
};

/** The node check, apart so a test can pass a version. */
export function nodeCheck(version = process.versions.node) {
  const major = Number(String(version).split(".")[0]);
  return major >= 20 ? { id: "node", status: "ok", detail: `Node ${version}` } : { id: "node", status: "fail", detail: `Node ${version}: the optimizer needs Node 20 or newer`, fix: "Install Node 20 or newer (https://nodejs.org), then run this again." };
}

/** Godot found, and its version against the project's config/features. */
function godotCheck(project, g, probed) {
  const want = project.engineVersion;
  if (!g.path) return { id: "godot", status: "warn", detail: `Godot was not found: the audit, size and check tools work without it; bench, census and import need it${want ? ` (the project was saved with ${want})` : ""}`, fix: "Set GODOT to the Godot 4 binary (export GODOT=/path/to/godot), or pass --godot." };
  if (!probed) return { id: "godot", status: "ok", detail: `${g.path} (version not asked for)` };
  if (!g.version) return { id: "godot", status: "fail", detail: `${g.path} did not answer --version (${g.error ?? "no output"})`, fix: `Check that ${g.path} is a Godot 4 binary that runs on this machine: ${quote(g.path)} --version` };
  const [have, need] = [minor(g.version), minor(want)];
  if (have && have[0] < 4) return { id: "godot", status: "fail", detail: `${g.path} is Godot ${g.version}: the optimizer needs Godot 4`, fix: "Set GODOT to a Godot 4 binary." };
  if (!have || !need) return { id: "godot", status: "ok", detail: `${g.path} (${g.version})${need ? "" : "; project.godot names no engine version in config/features"}` };
  const cmp = have[0] * 1000 + have[1] - (need[0] * 1000 + need[1]);
  if (cmp === 0) return { id: "godot", status: "ok", detail: `${g.path} (${g.version}) matches the project's ${want}` };
  if (cmp < 0) return { id: "godot", status: "fail", detail: `${g.path} is Godot ${have.join(".")}, older than the ${want} the project was saved with: it may refuse the project or fail on newer features`, fix: `Set GODOT to a Godot ${want} binary.` };
  return { id: "godot", status: "warn", detail: `${g.path} is Godot ${have.join(".")}, newer than the ${want} the project was saved with: importing with it upgrades the project's files`, fix: `Set GODOT to a Godot ${want} binary, or upgrade the project on purpose and commit that first.` };
}

/** A display and a GPU: what the last run reported, else what the environment shows. */
function displayCheck(project, env, platform) {
  const last = benchRuns(project).filter((r) => r.report?.adapter).pop();
  if (last && SOFTWARE.test(String(last.report.adapter))) {
    return { id: "display", status: "warn", detail: `The last run (${last.label}) rendered with ${last.report.adapter}, a software renderer: frame times are relative; draw calls, primitives, node counts and memory are exact`, fix: "Measure on a machine with a GPU for milliseconds you can trust." };
  }
  if (last && last.report.display?.headless !== true) return { id: "display", status: "ok", detail: `The last run (${last.label}) rendered on ${last.report.adapter}` };
  if (platform !== "linux") return { id: "display", status: "ok", detail: "Godot opens its own window on this platform; the first optimizer_bench reports the GPU as `adapter`" };
  if (env.DISPLAY || env.WAYLAND_DISPLAY) {
    let gpu = false;
    try {
      gpu = readdirSync("/dev/dri").some((n) => n.startsWith("renderD"));
    } catch {
      /* no DRM devices */
    }
    return gpu ? { id: "display", status: "ok", detail: "A display is set and /dev/dri has a render device" } : { id: "display", status: "warn", detail: "A display is set but /dev/dri has no render device: Godot will likely use a software renderer, so frame times are relative", fix: "Measure on a machine with a GPU for milliseconds you can trust." };
  }
  if (onPath("xvfb-run", env)) return { id: "display", status: "warn", detail: "No display: optimizer_bench runs under xvfb-run with a software renderer, so it takes screenshots but frame times are relative", fix: "Measure on a machine with a GPU and a display for milliseconds you can trust." };
  return { id: "display", status: "warn", detail: "No display and no xvfb-run: optimizer_bench runs headless (no screenshots, no GPU numbers)", fix: "sudo apt-get install -y xvfb" };
}

function kitCheck(project, root) {
  const k = kitState(project);
  if (!k.installed) return { id: "kit", status: "ok", detail: "The runtime kit is not installed (optimizer_bench adds its probe for the length of a run)" };
  if (k.up_to_date) return { id: "kit", status: "ok", detail: "The runtime kit in addons/gameoptimizer is this optimizer's" };
  const what = [k.stale.length && `${k.stale.length} files changed`, k.missing.length && `${k.missing.length} missing`, k.autoloads_missing && `autoloads ${k.autoloads_missing.join(", ")} not registered`].filter(Boolean).join(", ");
  return { id: "kit", status: "warn", detail: `The runtime kit in addons/gameoptimizer is not this optimizer's (${what}): the probe is part of it`, fix: `gameoptimizer fix install ${root}` };
}

/** Journal entries undo cannot work with: a folder without a readable entry, or an entry whose backups are gone. */
function journalCheck(project, root) {
  const dir = join(project.root, ".gameoptimizer", "journal");
  const folders = existsSync(dir) ? readdirSync(dir) : [];
  const entries = journalEntries(project);
  const unreadable = folders.filter((n) => !entries.some((e) => e.dir === join(dir, n)));
  const noBackup = entries.filter((e) => !e.undone && [...(e.changed ?? []), ...(e.deleted ?? [])].some((p) => !existsSync(join(e.dir, "files", p))));
  if (!unreadable.length && !noBackup.length) return { id: "journal", status: "ok", detail: entries.length ? `${entries.length} journal entr${entries.length === 1 ? "y" : "ies"}, every backup is there` : "No fixes in the journal" };
  const what = [unreadable.length && `${unreadable.length} folder${unreadable.length === 1 ? "" : "s"} without a readable entry.json (${unreadable.slice(0, 3).join(", ")})`, noBackup.length && `entr${noBackup.length === 1 ? "y" : "ies"} ${noBackup.map((e) => `${e.id} (${e.fix})`).join(", ")} lost backup files, so undo cannot restore them`].filter(Boolean).join("; ");
  return { id: "journal", status: "warn", detail: `Stale journal entries: ${what}`, fix: `gameoptimizer undo --list ${root}   (then restore from git, and delete the stale folders under .gameoptimizer/journal)` };
}

export async function doctor(a = {}, { env = process.env, platform = process.platform } = {}) {
  refuseUnknown(inputSchema, a, "optimizer_doctor");
  const project = new Project(a.project ?? ".");
  const root = quote(project.root);
  const probed = a.probe_godot !== false;
  const checks = [nodeCheck(), godotCheck(project, await godotState(a.godot, probed), probed), displayCheck(project, env, platform), kitCheck(project, root)];
  checks.push(gitignored(project.root) ? { id: "gitignore", status: "ok", detail: ".gameoptimizer/ is ignored by git" } : { id: "gitignore", status: "warn", detail: ".gameoptimizer/ (journal backups, routes, reports, screenshots) is not in .gitignore", fix: `echo ".gameoptimizer/" >> ${quote(join(project.root, ".gitignore"))}` });
  checks.push(existsSync(join(project.root, project._dataDir, "imported")) ? { id: "imported", status: "ok", detail: `${project._dataDir}/imported is there: the project was imported` } : { id: "imported", status: "warn", detail: `${project._dataDir}/imported is missing: the project was never imported here, so the first bench imports it first and optimizer_size estimates sizes`, fix: `gameoptimizer import ${root}` });
  const presets = exportPresets(project);
  checks.push(presets.length ? { id: "export_presets", status: "ok", detail: `export_presets.cfg has ${presets.length} preset${presets.length === 1 ? "" : "s"}: ${presets.map((p) => p.name).join(", ")}` } : { id: "export_presets", status: "warn", detail: "No export presets: the size report counts every resource, and the export rules have nothing to read", fix: "Create a preset in the editor (Project > Export > Add) and commit export_presets.cfg." });
  let writable = true;
  try {
    accessSync(project.root, constants.W_OK);
    accessSync(join(project.root, "project.godot"), constants.W_OK);
  } catch {
    writable = false;
  }
  checks.push(writable ? { id: "writable", status: "ok", detail: "The project folder and project.godot can be written" } : { id: "writable", status: "fail", detail: "The project folder or project.godot cannot be written: fixes, the journal and benchmark reports need it", fix: `chmod -R u+w ${root}` });
  checks.push(journalCheck(project, root));
  const count = (s) => checks.filter((c) => c.status === s).length;
  return { project: project.root, ok: count("fail") === 0, summary: { ok: count("ok"), warn: count("warn"), fail: count("fail") }, checks };
}

function text(r) {
  const mark = { ok: "ok  ", warn: "WARN", fail: "FAIL" };
  const L = [`doctor: ${r.summary.fail ? `${r.summary.fail} failed, ` : ""}${r.summary.warn} warning${r.summary.warn === 1 ? "" : "s"}, ${r.summary.ok} ok   (${r.project})`];
  for (const c of r.checks) {
    L.push(`  ${mark[c.status]}  ${c.id.padEnd(15)} ${c.detail}`);
    if (c.fix) L.push(`        fix: ${c.fix}`);
  }
  return L.join("\n");
}

export const TOOLS = [
  {
    name: "optimizer_doctor",
    title: "Pre-flight: is this machine ready",
    description:
      "A pre-flight of the environment before the loop starts: the Node version, whether Godot is found and its version matches the one in the project's config/features, whether a display and a GPU are there (a software renderer makes frame times relative), whether the runtime kit is installed and current, whether .gameoptimizer/ is in .gitignore, whether .godot/imported exists (else the first bench imports), whether export presets exist, whether the project can be written, and whether the journal has stale entries (unreadable, or backups lost). Every check is ok, warn or fail, with the one command that fixes it; ok is false when a check fails. It changes nothing. Where the project stands in the loop and the next call is optimizer_status.",
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    cli: { command: "doctor", positional: ["project"], summary: "pre-flight: Node, Godot, display, kit, git, import cache (exit 1 on a fail)" },
    handler: (a) => doctor(a),
    text,
    exitCode: (r) => (r.ok ? 0 : 1),
  },
];
