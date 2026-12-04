// optimizer_report format "html": one self-contained page. Inline CSS (light and dark from prefers-color-scheme),
// no script or style from the network, the cost map as an inline SVG heat map, a sparkline of the runs, a findings
// table that sorts with a few lines of inline JavaScript, and the latest screenshots as data URIs up to a size cap
// (larger ones are linked relatively). Every string that comes from the project (file, node and run names, titles)
// is escaped: a project is untrusted input to a page someone opens in a browser.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { OptimizerError } from "./project.mjs";
import { audit } from "./audit.mjs";
import { World } from "./world.mjs";
import { buildCostMap } from "./costmap.mjs";
import { compare } from "./bench.mjs";
import { journalEntries } from "./journal.mjs";
import { VERSION } from "./version.mjs";
import { trend } from "./trend.mjs";

/** Text for HTML, in content and in a quoted attribute. */
export const esc = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** A relative link to a file of the project's state folder: each segment percent-encoded, never a scheme. */
const relHref = (parts) => parts.map((p) => encodeURIComponent(String(p))).join("/");

/** One screenshot at most this large is embedded; all embedded ones together at most EMBED_TOTAL. */
export const EMBED_FILE = 400 * 1024;
export const EMBED_TOTAL = 3 * 1024 * 1024;

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1f24;--muted:#5f6b7a;--line:#d8dee6;--card:#f5f7fa;--accent:#0b63c5;--high:#c62828;--medium:#b26a00;--low:#4b6584;--info:#6b7280;--good:#1b7f3b}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--fg:#e6e9ee;--muted:#9aa5b4;--line:#2c333d;--card:#1c2129;--accent:#6cb0ff;--high:#ff7b72;--medium:#f0b24a;--low:#8fb0d6;--info:#9aa5b4;--good:#5fd38a}}
*{box-sizing:border-box}body{margin:0 auto;max-width:1100px;padding:24px;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
h1{font-size:1.6rem;margin:0 0 4px}h2{font-size:1.2rem;margin:32px 0 10px;border-bottom:1px solid var(--line);padding-bottom:4px}
p.meta,.muted{color:var(--muted)}table{border-collapse:collapse;width:100%;font-size:.92rem}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{background:var(--card);white-space:nowrap}th[data-sort]{cursor:pointer;user-select:none}th[data-sort]:after{content:" \\2195";color:var(--muted)}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}code{font:.88em ui-monospace,Consolas,monospace;background:var(--card);padding:1px 4px;border-radius:3px;word-break:break-all}
.cards{display:flex;flex-wrap:wrap;gap:12px}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 14px;min-width:120px}.card b{display:block;font-size:1.5rem}
.sev{font-weight:600}.sev-high{color:var(--high)}.sev-medium{color:var(--medium)}.sev-low{color:var(--low)}.sev-info{color:var(--info)}.better{color:var(--good)}.worse{color:var(--high)}
.wrap{overflow-x:auto}svg{max-width:100%;height:auto}.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px}.shots figure{margin:0}.shots img{width:100%;border:1px solid var(--line);border-radius:6px}
figcaption{font-size:.85rem;color:var(--muted)}blockquote{margin:8px 0;padding:6px 12px;border-left:3px solid var(--medium);background:var(--card)}
.map rect{stroke:none}.spark polyline{fill:none;stroke:var(--accent);stroke-width:2}.spark circle{fill:var(--accent)}.spark text,.map text{fill:var(--muted);font:11px system-ui,sans-serif}
`.trim();

// Sorts a table by the clicked column: numbers by value (data-v), text by its text. No network, no dependencies.
const JS = `document.querySelectorAll("th[data-sort]").forEach(function(th){th.addEventListener("click",function(){var t=th.closest("table"),b=t.tBodies[0],i=th.cellIndex,d=th.dataset.dir==="a"?"d":"a";th.dataset.dir=d;var k=function(r){var c=r.cells[i];return c.dataset.v!==undefined?parseFloat(c.dataset.v):c.textContent.toLowerCase()};Array.from(b.rows).sort(function(x,y){var p=k(x),q=k(y);return(p<q?-1:p>q?1:0)*(d==="a"?1:-1)}).forEach(function(r){b.appendChild(r)})})});`;

const SEV_RANK = { high: 0, medium: 1, low: 2, info: 3 };
const cell = (v) => (v === null || v === undefined || v === "" ? "-" : esc(v));
const num = (v) => `<td class="num"${typeof v === "number" ? ` data-v="${v}"` : ' data-v="-1"'}>${cell(v)}</td>`;
const signed = (v) => (v === null || v === undefined ? "-" : `${v > 0 ? "+" : ""}${v}%`);
const when = (iso) => esc(String(iso ?? "").slice(0, 16).replace("T", " "));

/** The cost map as an SVG heat map: one square per cell (merged above 160 columns), darker is heavier. */
export function costMapSvg(map, { title = "" } = {}) {
  if (!map?.cells?.length) return "";
  const step = Math.max(1, Math.ceil(Math.max(map.columns, map.rows) / 160));
  const cols = Math.ceil(map.columns / step);
  const rows = Math.ceil(map.rows / step);
  const grid = new Map();
  let max = 0;
  for (const c of map.cells) {
    const k = `${Math.floor(c.x / step)},${Math.floor(c.z / step)}`;
    const v = Math.max(grid.get(k) ?? 0, c.load ?? 0);
    grid.set(k, v);
    if (v > max) max = v;
  }
  const size = Math.max(3, Math.min(14, Math.floor(880 / cols)));
  const out = [`<svg class="map" role="img" viewBox="0 0 ${cols * size} ${rows * size + 18}" width="${cols * size}" height="${rows * size + 18}" xmlns="http://www.w3.org/2000/svg"><title>${esc(title)}</title><rect width="${cols * size}" height="${rows * size}" fill="var(--card)"/>`];
  for (const [k, v] of grid) {
    if (!(v > 0)) continue;
    const [x, z] = k.split(",").map(Number);
    const t = max > 0 ? v / max : 0;
    // From a pale yellow to a dark red: readable on a light and on a dark page.
    const hue = Math.round(55 - 55 * t);
    const light = Math.round(78 - 40 * t);
    out.push(`<rect x="${x * size}" y="${z * size}" width="${size}" height="${size}" fill="hsl(${hue} 85% ${light}%)"><title>${Math.round(v)}</title></rect>`);
  }
  out.push(`<text x="0" y="${rows * size + 13}">cells of ${Math.round(map.cellSize * step)} m, load per cell: pale is light, dark red is the heaviest</text></svg>`);
  return out.join("");
}

/** A sparkline of one metric over the runs. */
export function sparklineSvg(points, { width = 360, height = 70, label = "" } = {}) {
  const values = points.map((p) => p.value).filter((v) => typeof v === "number");
  if (values.length < 2) return "";
  const [min, max] = [Math.min(...values), Math.max(...values)];
  const span = max - min || 1;
  const x = (i) => 8 + (i * (width - 16)) / (points.length - 1);
  const y = (v) => 8 + (1 - (v - min) / span) * (height - 30);
  const line = points.map((p, i) => `${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
  const dots = points.map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="3"><title>${esc(p.label)}: ${esc(p.value)}</title></circle>`).join("");
  return `<svg class="spark" role="img" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><title>${esc(label)}</title><polyline points="${line}"/>${dots}<text x="8" y="${height - 4}">${esc(label)}: ${esc(points[0].value)} to ${esc(points[points.length - 1].value)} (min ${esc(min)}, max ${esc(max)})</text></svg>`;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The screenshots of a run: embedded while they fit the caps, linked (relative to .gameoptimizer/) otherwise. */
function shotsSection(project, run, budget) {
  const stations = (run?.report?.stations ?? []).filter((s) => typeof s.shot === "string" && /^[\w.-]+\.png$/.test(s.shot));
  if (!stations.length) return "";
  const bench = join(project.root, ".gameoptimizer", "bench");
  const dir = join(bench, run.label);
  let benchReal;
  try { benchReal = realpathSync(bench); } catch { return ""; }
  const figs = [];
  for (const s of stations) {
    const file = join(dir, s.shot);
    // Only a regular PNG file inside the bench folder is embedded: never a link, and never a file outside it (a page
    // made to be shared must not carry a key or a .env file that a link points at).
    // The file is opened first (never through a link where the system can refuse one), then what was opened is
    // judged: a regular file, the same file the name points at now, and inside the bench folder.
    let data = null;
    let fd;
    try {
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch { continue; }
    try {
      const st = fstatSync(fd);
      const named = lstatSync(file);
      if (st.isFile() && !named.isSymbolicLink() && named.ino === st.ino && named.dev === st.dev && realpathSync(file).startsWith(benchReal + sep)) data = readFileSync(fd);
    } catch {
      data = null;
    } finally {
      closeSync(fd);
    }
    if (!data) continue;
    if (data.length < 8 || !data.subarray(0, 8).equals(PNG_MAGIC)) continue;
    const href = relHref(["bench", run.label, s.shot]);
    const bytes = data.length;
    let src = href;
    if (bytes <= EMBED_FILE && budget.left >= bytes) {
      budget.left -= bytes;
      src = `data:image/png;base64,${data.toString("base64")}`;
    }
    figs.push(`<figure><a href="${esc(href)}"><img alt="station ${esc(s.index)}" loading="lazy" src="${esc(src)}"></a><figcaption>station ${esc(s.index)}: ${cell(s.frame_ms?.p50)} ms p50, ${cell(s.draw_calls)} draw calls${src === href ? " (linked: over the embed size cap)" : ""}</figcaption></figure>`);
  }
  return figs.length ? `<h2>Screenshots of ${esc(run.label)}</h2><div class="shots">${figs.join("")}</div>` : "";
}

/**
 * The report as one HTML page. `h` is history(project) and `runs` benchRuns(project) (both from tools/history.mjs,
 * passed in so this module does not import the tools).
 */
export function buildHtmlReport(project, { top = 10, withAudit = true, baseline = "baseline", h, runs } = {}) {
  const a = withAudit ? audit(project) : null;
  const name = project.name || "Godot project";
  const facts = [project.engineVersion && `Godot ${project.engineVersion}`, project.renderer, project.mainScene && `main scene ${project.mainScene}`, a && `target ${a.project.target}`].filter(Boolean);
  const B = [`<h1>Performance report: ${esc(name)}</h1>`, `<p class="meta">${esc(facts.join(", "))}. Made with gameoptimizer ${esc(VERSION)}.</p>`];
  if (a) {
    const c = a.counts;
    B.push("<h2>Audit</h2>", `<div class="cards"><div class="card"><b>${a.score}</b>score of 100</div>${["high", "medium", "low", "info"].map((s) => `<div class="card"><b class="sev-${s}">${c[s]}</b>${s}</div>`).join("")}<div class="card"><b>${cell(a.textures?.vram_mb)}</b>MB of textures (est.)</div></div>`);
    if (a.findings.length) {
      const rows = a.findings.slice(0, top).map((f) => {
        const e = (f.evidence ?? []).find((x) => x && typeof x === "object" && (x.file || x.scene));
        const where = e?.file ?? e?.scene ?? f.scene ?? "";
        return `<tr><td class="num" data-v="${f.n}">${f.n}</td><td data-v="${SEV_RANK[f.severity] ?? 9}"><span class="sev sev-${esc(f.severity)}">${esc(f.severity)}</span></td><td><code>${esc(f.id)}</code></td><td>${esc(f.title)}</td><td>${where ? `<code>${esc(where)}</code>` : "-"}</td><td>${f.fix ? `<code>${esc(f.fix.fix)}</code>` : "by hand"}</td></tr>`;
      });
      B.push(`<div class="wrap"><table><thead><tr><th class="num" data-sort>#</th><th data-sort>severity</th><th data-sort>id</th><th data-sort>title</th><th data-sort>where</th><th data-sort>fix</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`);
      if (a.findings.length > top) B.push(`<p class="muted">And ${a.findings.length - top} more: <code>gameoptimizer audit</code> lists them all.</p>`);
    } else B.push("<p>No findings.</p>");
    if (a.plan.steps.length) B.push("<h2>Plan</h2>", `<ol>${a.plan.steps.map((s) => `<li>${s.optional ? "(optional) " : ""}${esc(s.title)}: <code>${esc(`optimizer_fix ${JSON.stringify(Object.fromEntries(Object.entries(s.args).filter(([k]) => k !== "project")))}`)}</code> <span class="muted">(${esc(s.risk)})</span></li>`).join("")}</ol>`);
    if (a.plan.manual.length) B.push(`<p>Changes by hand (<code>gameoptimizer explain &lt;id&gt;</code> says what to change): ${a.plan.manual.map((id) => `<code>${esc(id)}</code>`).join(", ")}.</p>`);
    // The cost map of the heaviest audited scene.
    const scene = a.scenes[0]?.scene;
    if (scene) {
      try {
        const map = buildCostMap(new World(project).flatten(scene).objects, {});
        const svg = costMapSvg(map, { title: `Cost map of ${scene}` });
        if (svg) B.push("<h2>Cost map</h2>", `<p class="muted"><code>${esc(scene)}</code>: ${map.columns} x ${map.rows} cells; worst view ${cell(map.totals?.viewTrianglesMax)} triangles, ${cell(map.totals?.viewDrawsMax)} surfaces in range.</p>`, `<div class="wrap">${svg}</div>`);
      } catch {
        /* a scene the world model cannot flatten has no map */
      }
    }
  }
  const journal = journalEntries(project);
  B.push("<h2>Fixes applied</h2>");
  if (!journal.length) B.push("<p>No fixes applied yet.</p>");
  else B.push(`<div class="wrap"><table><thead><tr><th class="num">#</th><th>fix</th><th>time (UTC)</th><th class="num">changed</th><th class="num">created</th><th class="num">deleted</th></tr></thead><tbody>${journal.map((e) => `<tr><td class="num">${cell(e.id)}</td><td><code>${esc(e.fix)}</code></td><td>${when(e.time)}</td>${num(e.changed?.length ?? 0)}${num(e.created?.length ?? 0)}${num(e.deleted?.length ?? 0)}</tr>`).join("")}</tbody></table></div>`);
  B.push("<h2>Benchmarks</h2>");
  if (!h.runs.length) B.push("<p>No benchmark runs yet.</p>");
  else {
    const rows = h.runs.map((r) =>
      r.error
        ? `<tr><td><code>${esc(r.label)}</code></td><td>${when(r.time)}</td><td colspan="8">${esc(r.error)}</td></tr>`
        : `<tr><td><code>${esc(r.label)}</code>${r.baseline ? " (baseline)" : ""}</td><td>${when(r.time)}</td><td>${r.commit ? `<code>${esc(r.commit)}</code>` : "-"}</td><td>${cell([r.renderer, r.resolution].filter(Boolean).join(", "))}</td>${num(r.frame_ms?.p50)}${num(r.frame_ms?.p99)}${num(r.hitch_count)}${num(r.monitors.draw_calls?.avg)}${num(r.monitors.video_mem_mb?.max)}<td class="num">${esc(signed(r.vs_baseline?.["frame_ms p50"]))}</td></tr>`,
    );
    B.push(`<div class="wrap"><table><thead><tr><th data-sort>run</th><th data-sort>time (UTC)</th><th>commit</th><th>renderer</th><th class="num" data-sort>p50 ms</th><th class="num" data-sort>p99 ms</th><th class="num" data-sort>hitches</th><th class="num" data-sort>draw calls</th><th class="num" data-sort>video MB</th><th class="num">p50 vs baseline</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`);
    const adapters = [...new Set(h.runs.map((r) => r.adapter).filter(Boolean))];
    if (adapters.length) B.push(`<p class="muted">GPU: ${esc(adapters.join("; "))}.</p>`);
    for (const w of h.warnings ?? []) B.push(`<blockquote>${esc(w)}</blockquote>`);
    const t = trend(runs, { last: 20 });
    const sparks = t.metrics.filter((m) => ["frame_ms p50", "frame_ms p99", "draw calls (avg)"].includes(m.metric)).map((m) => sparklineSvg(m.runs, { label: m.metric })).filter(Boolean);
    if (sparks.length) {
      B.push("<h2>Trend</h2>", `<p class="muted">The last ${t.runs} runs measured alike, oldest first.</p>`, `<div class="cards">${sparks.map((s) => `<div class="card">${s}</div>`).join("")}</div>`);
      const jumps = t.metrics.filter((m) => m.jump).map((m) => `<li>${esc(m.metric)} jumped at <code>${esc(m.jump.run)}</code>: ${esc(m.jump.from)} to ${esc(m.jump.to)}${m.jump.change_percent === null ? "" : ` (${esc(signed(m.jump.change_percent))})`}${m.jump.commit ? `, commit <code>${esc(m.jump.commit)}</code>` : ""}</li>`);
      if (jumps.length) B.push(`<ul>${jumps.join("")}</ul>`);
    }
  }
  const latest = [...h.runs].reverse().find((r) => !r.error && !r.baseline);
  let c = null;
  if (h.baseline && latest) {
    try {
      c = compare(project, baseline, latest.label);
    } catch (e) {
      // A run that cannot be judged (no frame data) leaves a note; the rest of the page stands.
      if (!(e instanceof OptimizerError)) throw e;
      B.push("<h2>Latest run against the baseline</h2>", `<blockquote>Not compared: ${esc(e.message)}</blockquote>`);
    }
  }
  if (c) {
    B.push("<h2>Latest run against the baseline</h2>", `<p><code>${esc(c.run)}</code> against <code>${esc(c.baseline)}</code>: <b>${esc(c.verdict)}</b> (performance ${esc(c.performance)}, picture ${esc(c.visual)}).</p>`);
    B.push(`<div class="wrap"><table><thead><tr><th data-sort>metric</th><th class="num">before</th><th class="num">after</th><th class="num" data-sort>change</th><th data-sort>verdict</th></tr></thead><tbody>${c.metrics.map((m) => `<tr><td>${esc(m.metric)}</td>${num(m.before)}${num(m.after)}<td class="num" data-v="${m.change_percent ?? 0}">${esc(signed(m.change_percent))}</td><td class="${m.verdict === "better" ? "better" : m.verdict === "worse" ? "worse" : ""}">${esc(m.verdict)}</td></tr>`).join("")}</tbody></table></div>`);
    for (const w of c.warnings) B.push(`<blockquote>${esc(w)}</blockquote>`);
  }
  const shown = [...runs].reverse().find((r) => r.report?.stations?.some((s) => s.shot));
  if (shown) B.push(shotsSection(project, shown, { left: EMBED_TOTAL }));
  // A page that loads nothing from the network, also when a browser is told to: no remote scripts, styles or images.
  const csp = "default-src 'none'; img-src data: 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'";
  return `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta http-equiv="Content-Security-Policy" content="${csp}">\n<title>Performance report: ${esc(name)}</title>\n<style>${CSS}</style>\n</head>\n<body>\n${B.filter(Boolean).join("\n")}\n<script>${JS}</script>\n</body>\n</html>\n`;
}
