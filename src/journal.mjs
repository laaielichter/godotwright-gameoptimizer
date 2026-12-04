// Every fix goes through a transaction: the files it changes are backed up under .gameoptimizer/journal/, so one
// call undoes it. Dry runs go through the same code and write nothing.
//
// entry.json: {id, fix, time, changed, created, deleted, summary, hashes, import_params, dirs_created,
// kept_companions}. Added in 0.3.0: `hashes` (sha256 of what the fix wrote, per changed or created file),
// `import_params` (the same for the [params] of a written .import file: Godot rewrites the whole file when it
// re-imports, which is not an edit), `dirs_created` (folders the fix made, deepest first) and `kept_companions`
// (.uid and .import files next to created files that existed before the fix). An entry without them (written by
// 0.2.0) is undone as before: no check for later edits, no folders or companion files removed.
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, copyFileSync, unlinkSync, rmdirSync, renameSync, statSync, chmodSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname, resolve, basename } from "node:path";
import { parseSections } from "./godot/tscn.mjs";
import { parseVariant } from "./godot/variant.mjs";
import { OptimizerError } from "./project.mjs";

const DIR = ".gameoptimizer";

/** The `force` input of optimizer_undo; pass it on as undo(project, id, { force }). */
export const UNDO_FORCE_PROP = {
  type: "boolean",
  description: "Undo even when files the fix wrote were changed since (by you, the editor or another tool): those changes are overwritten, and files the fix created are deleted with them. Default false: the undo is refused and lists the files.",
};

const sha256 = (content) => createHash("sha256").update(content).digest("hex");

function current(abs) {
  try {
    return readFileSync(abs);
  } catch {
    return null;
  }
}

/** The import settings of an .import file, independent of how the file is laid out: sorted key=value of [params]. */
function paramsHash(content) {
  const params = parseSections(String(content), { ini: true }).find((x) => x.tag === "params");
  if (!params) return null;
  const rows = params.props.map((p) => `${p.key}=${JSON.stringify(parseVariant(p.raw))}`).sort();
  return sha256(rows.join("\n"));
}

// Files Godot makes next to a file: its UID (4.4+, scripts and shaders) and its import settings. Godot deletes them
// with the file (EditorFileSystem::_delete_internal_files), so undo does the same for files a fix created.
const COMPANIONS = [".uid", ".import"];

/**
 * Writes a file so that it is either the old or the new one, never half of the new one: into a temporary file in
 * the same folder (hidden from Godot by its leading dot), then renamed over the target. A file that is a symbolic
 * link (to a place inside the project: Transaction.write checked) keeps being one; the file's mode is kept.
 */
function writeAtomic(abs, content) {
  let target = abs;
  let mode = null;
  try {
    target = realpathSync(abs);
    mode = statSync(target).mode & 0o777;
  } catch {
    /* a new file */
  }
  const tmp = join(dirname(target), `.gotmp-${process.pid}-${basename(target)}`);
  try {
    writeFileSync(tmp, content);
    if (mode !== null) chmodSync(tmp, mode);
    try {
      renameSync(tmp, target);
    } catch (e) {
      // Windows refuses to rename over a file another program holds open: write it in place then.
      if (!["EPERM", "EACCES", "EBUSY"].includes(e?.code)) throw e;
      writeFileSync(target, content);
      rmSync(tmp, { force: true });
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export class Transaction {
  constructor(project, fix, { dryRun = false } = {}) {
    this.project = project;
    this.fix = fix;
    this.dryRun = dryRun;
    this.writes = new Map(); // res path → content (string or Buffer)
    this.deletes = new Set();
    this.notes = [];
  }
  /**
   * Paths outside the project root are an OptimizerError: no fix writes, deletes or backs up anything there. The
   * real path counts (relInsideReal): a folder of the project that is a symbolic link to another place is not
   * written through, in a dry run as in a real one.
   */
  write(resPath, content) {
    this.writes.set(this.project.relInsideReal(resPath), content);
  }
  delete(resPath) {
    this.deletes.add(this.project.relInsideReal(resPath));
  }
  get size() {
    return this.writes.size + this.deletes.size;
  }
  commit(summary = {}) {
    const changed = [];
    const created = [];
    for (const p of this.writes.keys()) (this.project.exists(p) ? changed : created).push(p);
    const result = { fix: this.fix, dry_run: this.dryRun, changed, created, deleted: [...this.deletes].filter((p) => this.project.exists(p)), ...summary };
    if (this.dryRun || this.size === 0) return result;
    const root = join(this.project.root, DIR);
    mkdirSync(join(root, "journal"), { recursive: true });
    if (!existsSync(join(root, ".gdignore"))) writeFileSync(join(root, ".gdignore"), "");
    const ids = readdirSync(join(root, "journal")).map((n) => parseInt(n, 10)).filter(Number.isFinite);
    const id = (ids.length ? Math.max(...ids) : 0) + 1;
    const name = `${String(id).padStart(4, "0")}-${this.fix}`;
    const dir = join(root, "journal", name);
    mkdirSync(join(dir, "files"), { recursive: true });
    const backup = (p) => {
      const dst = join(dir, "files", p);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(this.project.abs(p), dst);
    };
    for (const p of [...changed, ...result.deleted]) backup(p);
    // Folders the writes will create, so undo can take them away again (deepest first).
    const dirs = new Set();
    for (const p of created) {
      for (let d = dirname(p); d !== "." && d !== "" && !dirs.has(d) && !existsSync(this.project.abs(d)); d = dirname(d)) dirs.add(d);
    }
    const dirsCreated = [...dirs].sort((a, b) => b.split("/").length - a.split("/").length || (a < b ? 1 : -1));
    const hashes = {};
    const importParams = {};
    for (const [p, content] of this.writes) {
      hashes[p] = sha256(content);
      if (p.endsWith(".import")) importParams[p] = paramsHash(content);
    }
    const kept = created.flatMap((p) => COMPANIONS.map((c) => p + c)).filter((c) => !this.writes.has(c) && this.project.exists(c));
    // All or nothing: each file is written whole (a temporary file, then a rename), and when any step fails (a full
    // disk, a file that is locked or read-only) what was already written is put back from the backups, the files
    // and folders that were created are removed and the journal entry is dropped. The project is then byte for
    // byte what it was, and undo has no entry for a fix that never happened.
    const written = [];
    const removed = [];
    try {
      writeFileSync(join(dir, "entry.json"), JSON.stringify({ id, fix: this.fix, time: new Date().toISOString(), changed, created, deleted: result.deleted, summary, hashes, import_params: importParams, dirs_created: dirsCreated, kept_companions: kept }, null, 1));
      for (const [p, content] of this.writes) {
        const abs = this.project.abs(p);
        mkdirSync(dirname(abs), { recursive: true });
        written.push(p);
        writeAtomic(abs, content);
        this.project.invalidate(p);
      }
      for (const p of result.deleted) {
        unlinkSync(this.project.abs(p));
        removed.push(p);
        this.project.invalidate(p);
      }
    } catch (e) {
      const left = [];
      const isChanged = new Set(changed);
      for (const p of [...written].reverse()) {
        try {
          if (isChanged.has(p)) {
            const backupFile = join(dir, "files", p);
            if (sha256(readFileSync(this.project.abs(p))) !== sha256(readFileSync(backupFile))) writeAtomic(this.project.abs(p), readFileSync(backupFile));
          } else rmSync(this.project.abs(p), { force: true });
        } catch {
          left.push(p);
        }
        this.project.invalidate(p);
      }
      for (const p of removed) {
        try {
          copyFileSync(join(dir, "files", p), this.project.abs(p));
        } catch {
          left.push(p);
        }
        this.project.invalidate(p);
      }
      for (const d of dirsCreated) {
        try {
          rmdirSync(this.project.abs(d));
        } catch {
          /* never made, or not empty */
        }
      }
      // With a file that could not be put back the entry (and its backups) stays, so nothing is lost.
      if (!left.length) rmSync(dir, { recursive: true, force: true });
      const why = e?.message ?? String(e);
      throw new OptimizerError(
        left.length
          ? `The ${this.fix} fix failed while writing (${why}) and ${left.length} file${left.length === 1 ? "" : "s"} could not be put back: ${left.slice(0, 8).join(", ")}. The originals are in ${join(dir, "files")}.`
          : `The ${this.fix} fix failed while writing (${why}). Everything was put back: the project is as it was, and the journal has no entry for it.`,
        left.length ? "Copy the listed files back from that folder by hand." : "Free disk space or unlock the file, then run the fix again.",
      );
    }
    result.journal = id;
    result.undo = `gameoptimizer undo ${id}`;
    return result;
  }
}

export function journalEntries(project) {
  const dir = join(project.root, DIR, "journal");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((n) => {
      try {
        return { dir: join(dir, n), ...JSON.parse(readFileSync(join(dir, n, "entry.json"), "utf8")) };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const list = (paths, max = 8) => (paths.length > max ? `${paths.slice(0, max).join(", ")} and ${paths.length - max} more` : paths.join(", "));
const label = (e) => `${e.id} (${e.fix})`;

/** Files of later entries that refer to a file this entry created, by its res:// path: [{entry, file, uses}]. */
function laterUses(project, entry, later) {
  if (!entry.created.length) return [];
  const needles = entry.created.map((p) => ({ p, s: `res://${p}` }));
  const out = [];
  for (const e of later) {
    for (const f of [...e.changed, ...e.created]) {
      let buf;
      try {
        buf = readFileSync(project.abs(f));
      } catch {
        continue;
      }
      const uses = needles.filter((n) => buf.includes(n.s)).map((n) => n.p);
      if (uses.length) out.push({ entry: e, file: f, uses });
    }
  }
  return out;
}

/**
 * Undoes one journal entry (the last one by default). Refused, with the reason, when a later entry touched the same
 * files or uses a file this entry created, when the entry names a path outside the project, and (unless `force`)
 * when a file the fix wrote was changed after it, so undo would overwrite or delete that work.
 */
export function undo(project, id, { force = false } = {}) {
  if (id === null) id = undefined;
  // An id that is not a journal entry is an error, never "the last fix" (#22): the CLI exits 2, MCP sets isError.
  if (id !== undefined && (!Number.isSafeInteger(id) || id < 1)) {
    throw new OptimizerError(`Invalid undo ID "${id}". Expected a positive integer.`);
  }
  const entries = journalEntries(project).filter((e) => !e.undone);
  if (entries.length === 0) {
    if (id !== undefined) throw new OptimizerError(`No journal entry ${id}.`);
    return { undone: null, message: "Nothing to undo." };
  }
  const entry = id === undefined ? entries[entries.length - 1] : entries.find((e) => e.id === id);
  if (!entry) throw new OptimizerError(`No journal entry ${id}. Entries: ${entries.map(label).join(", ")}`);
  const all = [...entry.changed, ...entry.created, ...entry.deleted];
  const outside = all.filter((p) => {
    try {
      // The real path: undo does not write through a symbolic link that leads out of the project either.
      if (typeof project.relInsideReal === "function") project.relInsideReal(p);
      else project.relInside(p);
      return false;
    } catch {
      return true;
    }
  });
  if (outside.length) {
    const backups = outside.filter((p) => !entry.created.includes(p)).map((p) => ({ file: resolve(project.root, p), backup: resolve(entry.dir, "files", p) }));
    return { undone: null, outside, backups, message: `Entry ${label(entry)} names files outside the project (${list(outside)}). Undo does not write outside the project: copy each backup back by hand (backups lists where they are), then delete ${entry.dir}.` };
  }
  const touched = new Set(all);
  const laterAll = entries.filter((e) => e.id > entry.id);
  const later = laterAll.filter((e) => [...e.changed, ...e.created, ...e.deleted].some((p) => touched.has(p)));
  if (later.length) return { undone: null, message: `Entries ${later.map(label).join(", ")} changed the same files after entry ${entry.id}. Undo those first.` };
  const uses = laterUses(project, entry, laterAll);
  if (uses.length) {
    const by = [...new Set(uses.map((u) => u.entry))];
    const what = uses.slice(0, 4).map((u) => `${u.file} uses ${list(u.uses, 3)}`).join("; ");
    return { undone: null, used_by: by.map((e) => e.id), message: `Entr${by.length > 1 ? "ies" : "y"} ${by.map(label).join(", ")} use${by.length > 1 ? "" : "s"} files entry ${label(entry)} created (${what}). Undo ${by.length > 1 ? "those" : "it"} first.` };
  }
  // Files the fix wrote that changed since: undo would overwrite (changed) or delete (created) that work.
  const changedSince = [];
  if (entry.hashes) {
    for (const p of [...entry.changed, ...entry.created]) {
      if (!entry.hashes[p]) continue;
      const now = current(project.abs(p));
      // A created file that is gone loses nothing; a changed file that is gone would be brought back.
      if (now === null ? entry.created.includes(p) : sha256(now) === entry.hashes[p]) continue;
      // A fix that was cut off (the process was killed) before it wrote this file: it still is its backup.
      if (now !== null && entry.changed.includes(p) && sha256(now) === sha256(current(join(entry.dir, "files", p)) ?? "")) continue;
      // Godot rewrote an .import file on re-import with the settings the fix wrote: not an edit.
      if (now !== null && entry.import_params?.[p] && paramsHash(now) === entry.import_params[p]) continue;
      changedSince.push(p);
    }
  }
  if (changedSince.length && !force) {
    return {
      undone: null,
      changed_since: changedSince,
      message: `${changedSince.length === 1 ? "A file" : `${changedSince.length} files`} that entry ${label(entry)} wrote changed after it: ${list(changedSince)}. Undo would overwrite ${changedSince.length === 1 ? "that change" : "those changes"} (and delete what the fix created). Keep a copy and pass force: true to undo anyway, or leave the entry.`,
    };
  }
  for (const p of [...entry.changed, ...entry.deleted]) {
    const abs = project.abs(p);
    mkdirSync(dirname(abs), { recursive: true });
    copyFileSync(join(entry.dir, "files", p), abs);
    project.invalidate?.(p);
  }
  const companions = [];
  for (const p of entry.created) {
    try {
      unlinkSync(project.abs(p));
    } catch {
      /* already gone */
    }
    project.invalidate?.(p);
    if (!Array.isArray(entry.kept_companions)) continue;
    for (const c of COMPANIONS.map((x) => p + x)) {
      if (entry.kept_companions.includes(c) || entry.created.includes(c) || !project.exists(c)) continue;
      try {
        unlinkSync(project.abs(c));
        companions.push(c);
      } catch {
        /* not ours to remove */
      }
    }
  }
  // Folders the fix made, deepest first, when nothing else was put in them since.
  const dirsRemoved = [];
  for (const d of entry.dirs_created ?? []) {
    try {
      const abs = project.abs(project.relInside(d));
      if (readdirSync(abs).length === 0) {
        rmdirSync(abs);
        dirsRemoved.push(d);
      }
    } catch {
      /* gone already, not empty, or not ours */
    }
  }
  rmSync(entry.dir, { recursive: true, force: true });
  return { undone: entry.id, fix: entry.fix, restored: [...entry.changed, ...entry.deleted], removed: [...entry.created, ...companions], ...(dirsRemoved.length ? { folders_removed: dirsRemoved } : {}), ...(changedSince.length ? { overwritten: changedSince } : {}) };
}
