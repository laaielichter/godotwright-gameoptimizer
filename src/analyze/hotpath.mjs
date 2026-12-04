// More per-frame GDScript rules: redraws, RichTextLabel rebuilds, untyped arithmetic in hot loops and scenes
// instantiated every frame. They read scripts the way scripts.mjs does (frameRoots, annotate, reachable) and report
// only what the existing rules do not: `.text =` stays with script/text-set-every-frame, connect() with
// script/connect-every-frame, find_child and get_nodes_in_group with script/lookup-every-frame, instantiate() in a
// loop with script/instantiate-in-loop and spawn-and-free with script/spawn-free-churn.
// Facts checked against the Godot 4.7 class reference (CanvasItem.queue_redraw, RichTextLabel) and the GDScript
// docs on static typing (typed code compiles to typed instructions; `:=` infers the type).
import { scanScript, hotFunctions } from "../godot/gdscript.mjs";
import { frameRoots, annotate, reachable } from "./scripts.mjs";

const SKIP_FILES = /(^|\/)(addons|tests?|qa|tools|gut|gdunit4?)\//;
const TEST_SCRIPT = /^\s*extends\s+(?:GutTest|GdUnitTestSuite)\b|^\s*extends\s+["']res:\/\/addons\/(?:gut|gdUnit4)\//m;
const REDRAW_SELF = /(?<![.\w])queue_redraw\s*\(|\bself\s*\.\s*queue_redraw\s*\(/;
const DRAW_CALL = /(?<![.\w])draw_\w+\s*\(/g;
const RICH_OPS = "append_text|add_text|parse_bbcode|clear|push_\\w+|add_image|newline";
const INSTANTIATE = /\.instantiate\(/;
const FREES = /(?<!\bself)\.(?:queue_free|free)\(\)/;
/** A loop on a per-frame path counts from this many iterations (a bound the header does not give counts too). */
export const HOT_LOOP_MIN = 16;
/** Untyped arithmetic lines in hot loops before script/untyped-hot-loop is reported. */
export const UNTYPED_MIN = 3;

const ENGINE_CALLBACK = /^_(?:process|physics_process|integrate_forces|draw|input|unhandled_input|unhandled_key_input|shortcut_input|gui_input|ready|enter_tree|exit_tree|notification)$/;

const calls = (a) => a.loops.reduce((n, b) => n * b, 1);

/** Splits on commas outside brackets. */
function splitTop(text) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const c of text) {
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    if (c === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** The parameters of a function as written: [{name, typed}]. `x: int`, `x := 1` are typed; `x`, `x = 1` are not. */
function params(scan, fn) {
  let text = "";
  let depth = 0;
  let started = false;
  for (let i = fn.line - 1; i < scan.lines.length && i < fn.line + 40; i++) {
    for (const c of scan.lines[i].code) {
      if (c === "(") {
        depth++;
        if (!started) {
          started = true;
          continue;
        }
      } else if (c === ")") depth--;
      if (started && depth === 0) break;
      if (started) text += c;
    }
    if (started && depth === 0) break;
  }
  return splitTop(text).map((p) => {
    const m = /^\s*([A-Za-z_]\w*)\s*(:)?/.exec(p);
    return m ? { name: m[1], typed: !!m[2] } : null;
  }).filter(Boolean);
}

// A declaration, read by hand after the `var name` head: a single regular expression with a type and spaces next to
// each other backtracks quadratically on a long line. Returns [, name, colon, type, init] like a match, or null.
const VAR_HEAD = /^\s*(?:@\w+(?:\([^()]*\))?\s+)*(?:static\s+)?var\s+([A-Za-z_]\w*)/;
const VAR_TYPE = /^(?:[A-Za-z_][\w.\[\], ]*)?$/;
function matchVar(code) {
  const h = VAR_HEAD.exec(code);
  if (!h) return null;
  let rest = code.slice(h[0].length).trimStart();
  const colon = rest.startsWith(":") ? ":" : undefined;
  if (colon) rest = rest.slice(1).trimStart();
  const eq = rest.indexOf("=");
  const head = (eq < 0 ? rest : rest.slice(0, eq)).trim();
  if (!VAR_TYPE.test(head)) return null;
  return [h[0], h[1], colon, head || undefined, eq < 0 ? undefined : rest.slice(eq + 1).trimStart()];
}
// An initial value that is plainly not a number or a vector: arithmetic on it is not what the rule is about.
const NOT_NUMERIC = /^(?:["'&^$%\[{]|true\b|false\b|null\b|preload\b|load\b|get_node|[A-Z]\w*\.new\(|\w+\.instantiate\()/;

/** {untyped: Set of names, arrays: Set of names declared as a plain Array} for declarations in `lines`. */
function declared(lines) {
  const untyped = new Set();
  const typed = new Set();
  const arrays = new Set();
  for (const l of lines) {
    const m = matchVar(l.code);
    if (!m) continue;
    const [, name, colon, type, init] = m;
    const value = (init ?? "").trim();
    if (!colon) {
      if (/^\[/.test(value)) arrays.add(name);
      if (NOT_NUMERIC.test(value)) typed.add(name); // not ours: a string, a node, a container
      else untyped.add(name);
    } else {
      typed.add(name);
      if ((type ?? "").trim() === "Array" || (!type && /^\[/.test(value))) arrays.add(name);
    }
  }
  return { untyped, typed, arrays };
}

// A for loop, read by hand for the same reason: [, name, colon, iterable] or null.
const FOR_HEAD = /^\s*for\s+([A-Za-z_]\w*)\s*(:)?/;
function matchFor(code) {
  const h = FOR_HEAD.exec(code);
  if (!h) return null;
  const rest = code.slice(h[0].length);
  const at = /^[^:]*?\bin\s+/.exec(rest);
  if (!at) return null;
  let over = rest.slice(at[0].length).trimEnd();
  if (over.endsWith(":")) over = over.slice(0, -1);
  if (!over) return null;
  return [h[0], h[1], h[2], over];
}

function arithmeticOn(code, names) {
  const hit = [];
  for (const n of names) {
    const operand = `(?<![\\w.$%@"'])${n}(?:\\.\\w+)*(?![\\w(\\[])`;
    const after = new RegExp(`${operand}\\s*(?:\\*\\*|[-+*/]|%(?!\\s*["']))=?(?!=)`);
    const before = new RegExp(`(?:\\*\\*|[-+*/]|(?<!["']\\s*)%)=?\\s*${operand}`);
    // `-> name` and `x = -name`: a return arrow is no arithmetic, a unary minus is.
    if (after.test(code) || before.test(code.replace(/->/g, "  "))) hit.push(n);
  }
  return hit;
}

function finding(id, severity, category, title, detail, list, extra = {}) {
  const files = new Set(list.map((h) => h.file)).size;
  return { id, severity, category, title: `${title} (${list.length} place${list.length === 1 ? "" : "s"} in ${files} script${files === 1 ? "" : "s"})`, detail, evidence: list.slice(0, 10), metric: { places: list.length, files, ...extra }, fix: null, risk: "code" };
}

export function analyze(project, ctx = {}, { maxFiles = 4000 } = {}) {
  const redraw = [];
  const rich = [];
  const untyped = [];
  const spawns = [];
  const files = project.ext(".gd").filter((f) => !SKIP_FILES.test(f)).slice(0, maxFiles);
  for (const f of files) {
    const text = project.text(f);
    if (!text || TEST_SCRIPT.test(text)) continue;
    const scan = scanScript(text);
    if (scan.toolScript && /extends\s+Editor/.test(text)) continue;
    const roots = frameRoots(scan).frame;
    const ann = new Map(scan.funcs.map((fn) => [fn, annotate(fn)]));
    const live = (fn, i) => (ann.get(fn)[i].editor ? "" : fn.lines[i].code);
    const hot = new Set([...reachable(scan, roots, live), ...hotFunctions(scan)]);
    const frame = reachable(scan, roots, (fn, i) => (ann.get(fn)[i].editor ? "" : ann.get(fn)[i].free));
    const code = scan.lines.map((l) => l.code).join("\n");
    const members = declared(scan.lines.filter((l) => l.indent === 0));

    // ---- queue_redraw() every frame, with a _draw that does real work ---------------------------------------
    const draw = scan.funcs.find((fn) => fn.name === "_draw");
    if (draw) {
      const drawCalls = draw.lines.reduce((n, l) => n + [...l.code.matchAll(DRAW_CALL)].length, 0);
      const loops = draw.lines.some((l) => l.loopDepth >= 1);
      if (loops || drawCalls >= 4) {
        for (const fn of scan.funcs) {
          if (fn.name === "_draw" || !frame.has(fn.name)) continue;
          for (const [i, l] of fn.lines.entries()) {
            const a = ann.get(fn)[i];
            if (a.editor || a.depth > 0 || !REDRAW_SELF.test(a.free)) continue;
            redraw.push({ file: f, line: l.n, func: fn.name, code: l.raw.trim().slice(0, 140), draw_calls: drawCalls, ...(loops ? { draw_loops: true } : {}), ...(roots.has(fn.name) ? {} : { via: "called from a per-frame function" }) });
          }
        }
      }
    }

    // ---- RichTextLabel rebuilt every frame --------------------------------------------------------------------
    const labels = new Set();
    // Line by line, and only lines that name the class: one pattern over the whole file is quadratic on a long line.
    if (code.includes("RichTextLabel")) for (const line of code.split("\n")) {
      if (!line.includes("RichTextLabel")) continue;
      const m = /^\s*(?:@\w+(?:\([^)\n]{0,200}\))?\s*)*var\s+([A-Za-z_]\w*)\s*(?::\s*RichTextLabel\b|:?=.*\bas\s+RichTextLabel\b|:?=\s*RichTextLabel\.new\(\))/.exec(line);
      if (m) labels.add(m[1]);
    }
    const isLabel = scan.extends === "RichTextLabel";
    if (labels.size || isLabel) {
      const recv = [...labels].map((n) => `(?<![\\w.])${n}\\s*\\.\\s*`);
      if (isLabel) recv.push("(?<![\\w.])(?:self\\s*\\.\\s*)?");
      const op = new RegExp(`(?:${recv.join("|")})(${RICH_OPS})\\s*\\(`);
      for (const fn of scan.funcs) {
        if (!frame.has(fn.name)) continue;
        for (const [i, l] of fn.lines.entries()) {
          const a = ann.get(fn)[i];
          const m = a.editor ? null : op.exec(a.free);
          if (!m) continue;
          rich.push({ file: f, line: l.n, func: fn.name, call: m[1], code: l.raw.trim().slice(0, 140), ...(roots.has(fn.name) ? {} : { via: "called from a per-frame function" }) });
        }
      }
    }

    // ---- untyped arithmetic in hot loops ----------------------------------------------------------------------
    for (const fn of scan.funcs) {
      if (!hot.has(fn.name)) continue;
      const local = declared(fn.lines);
      const names = new Set([...members.untyped].filter((n) => !local.typed.has(n)));
      for (const n of local.untyped) names.add(n);
      const arrays = new Set([...members.arrays, ...local.arrays]);
      // The parameters of an engine callback (`_process(delta)`) are left out: only the script's own functions count.
      const callback = ENGINE_CALLBACK.test(fn.name);
      for (const p of params(scan, fn)) {
        if (p.typed || callback) names.delete(p.name);
        else names.add(p.name);
      }
      // A loop variable is untyped when it walks an untyped variable or a plain Array; over range(), a number or a
      // typed array GDScript knows its type.
      for (const l of fn.lines) {
        const m = matchFor(l.code);
        if (!m) continue;
        const over = m[3].trim();
        if (!m[2] && /^[A-Za-z_]\w*$/.test(over) && (names.has(over) || arrays.has(over))) names.add(m[1]);
        else names.delete(m[1]);
      }
      if (!names.size) continue;
      for (const [i, l] of fn.lines.entries()) {
        const a = ann.get(fn)[i];
        if (a.editor || a.thread || a.loops.length < 1 || !(calls(a) > HOT_LOOP_MIN)) continue;
        if (/^\s*(?:for|while)\b/.test(l.code) && !l.inline) continue; // the header runs once per outer pass
        const vars = arithmeticOn(l.code, names);
        if (!vars.length) continue;
        untyped.push({ file: f, line: l.n, func: fn.name, variables: vars, code: l.raw.trim().slice(0, 140), ...(roots.has(fn.name) || fn.name === "_draw" ? {} : { via: "called from a per-frame function" }) });
      }
    }

    // ---- a scene instantiated on every frame, with nothing that reuses or frees ---------------------------------
    const reuses = /pool/i.test(code.replace(/WorkerThreadPool/g, "")) || /\bload_threaded_(?:request|get)\(/.test(code);
    // script/spawn-free-churn reports a script that also frees nodes on its per-frame paths.
    const churn = scan.funcs.some((fn) => hot.has(fn.name) && fn.lines.some((l, i) => !ann.get(fn)[i].editor && FREES.test(l.code)));
    if (!reuses && !churn && /\badd_child\s*\(|\badd_sibling\s*\(/.test(code)) {
      for (const fn of scan.funcs) {
        if (!frame.has(fn.name)) continue;
        for (const [i, l] of fn.lines.entries()) {
          const a = ann.get(fn)[i];
          if (a.editor || a.thread || !INSTANTIATE.test(a.free)) continue;
          if (l.loopDepth >= 1 && !l.smallLoop) continue; // script/instantiate-in-loop
          spawns.push({ file: f, line: l.n, func: fn.name, code: l.raw.trim().slice(0, 140), ...(roots.has(fn.name) ? {} : { via: "called from a per-frame function" }) });
        }
      }
    }
  }
  const out = [];
  if (redraw.length) out.push(finding("script/queue-redraw-every-frame", "low", "scripts", "queue_redraw() on every frame", "queue_redraw() makes Godot call _draw again and rebuild the item's draw commands, here on every frame whether or not anything changed, and these _draw functions loop or issue several draw calls. If what is drawn changes every frame this is what it takes; otherwise call queue_redraw() only from the setter or the signal that changes what is drawn (`if value != _last: _last = value; queue_redraw()`), and move parts that never change to a child node, which keeps its own draw commands.", redraw));
  if (rich.length) out.push(finding("script/richtext-set-every-frame", "medium", "scripts", "A RichTextLabel is rebuilt on every frame", "append_text() and parse_bbcode() parse BBCode, and every change to a RichTextLabel's content re-shapes its paragraphs (on a thread when `threaded` is on, on the main thread otherwise). Done every frame the label never settles, and a clear() followed by append_text() each frame rebuilds all of it. Build the text only when the value behind it changes (keep the last value and compare), or on a Timer a few times per second. A `text =` assignment each frame is reported as script/text-set-every-frame.", rich));
  if (untyped.length >= UNTYPED_MIN) {
    const names = [...new Set(untyped.flatMap((h) => h.variables))];
    out.push(finding("script/untyped-hot-loop", "low", "scripts", "Untyped variables in arithmetic inside per-frame loops", `GDScript compiles arithmetic on variables whose type it knows to typed instructions; on an untyped variable (a Variant) every operator checks the types at run time. In a loop of more than ${HOT_LOOP_MIN} iterations on a per-frame path that is paid thousands of times per second. Declare the type (\`var speed: float\`, \`func f(dt: float)\`, \`for e: Enemy in enemies\`, \`var list: Array[Enemy]\`) or let it be inferred with \`:=\`. Variables: ${names.slice(0, 12).join(", ")}${names.length > 12 ? ", ..." : ""}.`, untyped, { variables: names.length }));
  }
  if (spawns.length) out.push(finding("script/instantiate-in-frame-no-pool", "medium", "hitches", "A scene is instantiated on every frame, without a pool", "instantiate() builds the whole node tree of the scene and add_child() enters it into the tree, on the main thread, here on every call of a per-frame function (not behind a condition or a timer). The script has no pool and frees nothing on that path, so the cost repeats every frame and the nodes pile up. Keep a pool: instantiate a fixed number once, hide and park the ones not in use (process_mode disabled, visible false) and take one from the pool instead of instantiating; or spawn from a Timer. GOSpawnQueue of the runtime kit spreads spawns over frames.", spawns));
  return out;
}

export const EXPLAIN = {
  "redraw-every-frame": {
    title: "Custom drawing and RichTextLabel content rebuilt every frame",
    findings: ["script/queue-redraw-every-frame", "script/richtext-set-every-frame"],
    text: "A CanvasItem keeps the draw commands of its last _draw and replays them every frame for free; queue_redraw() throws them away and runs _draw again. A RichTextLabel keeps its shaped paragraphs the same way: append_text(), parse_bbcode(), clear() and the push_ calls change the content and make it shape again. What to change: (1) find the value the drawing or the text depends on; (2) keep the last value in a member; (3) in the per-frame function compare and only then call queue_redraw() or rebuild the text; better, do it in the setter or in the signal that changes the value and drop the per-frame call. For a _draw with a static part and a moving part, put the static part on its own child node. The audit reports queue_redraw() only when it runs unconditionally on a per-frame path of a script whose _draw loops or issues four or more draw calls, and RichTextLabel calls only on variables typed RichTextLabel (or in a script that extends it). A plain `text =` each frame is script/text-set-every-frame.",
    check: "optimizer_bench: timing.script_ms and the canvas draw calls at the same station before and after. In the editor's profiler the _draw function should no longer show a call count equal to the frame count.",
  },
  "typed-gdscript": {
    title: "Typed GDScript in hot loops",
    findings: ["script/untyped-hot-loop"],
    text: `GDScript picks typed instructions (operators, property and method lookups validated at compile time) when it knows the types of the operands; with an untyped variable each operator is resolved at run time. The gain only matters where code runs very often, so the audit reports untyped variables, parameters of the script's own functions and loop variables only when they take part in arithmetic inside a loop of more than ${HOT_LOOP_MIN} iterations (or one whose length the header does not give) in _process, _physics_process, _draw or a function they call, and only from ${UNTYPED_MIN} such lines on. What to change, per variable named in the evidence: \`var x = 0.0\` becomes \`var x := 0.0\` or \`var x: float = 0.0\`; a parameter \`dt\` becomes \`dt: float\`; \`for e in enemies\` becomes \`for e: Enemy in enemies\` or type the array (\`var enemies: Array[Enemy]\`); a member declared without a type gets one. Inferred types (\`:=\`) count as typed. Turn on debug/gdscript/warnings/untyped_declaration to have the editor list the rest.`,
    check: "optimizer_bench: timing.script_ms at the same station before and after. The behaviour must not change; a type error the editor now reports was a latent bug.",
  },
  pooling: {
    title: "Spawning every frame: pools instead of instantiate()",
    findings: ["script/instantiate-in-frame-no-pool"],
    text: "instantiate() allocates every node of the scene, duplicates its local resources and runs _init; add_child() runs _enter_tree and _ready and registers the nodes with the servers. A bullet or an effect made that way on every frame costs that every frame, and without a free the tree only grows. What to change: (1) make N instances once, at load (N = the most that are alive at the same time); (2) keep them in an array; to spawn, take a parked one, reset its state, set visible = true and process_mode = PROCESS_MODE_INHERIT; (3) to despawn, hide it, set process_mode = PROCESS_MODE_DISABLED and put it back, never queue_free(); (4) if the pool is empty, skip the spawn or reuse the oldest. For particles and trails use a GPUParticles node instead of nodes. The audit reports an instantiate() that runs unconditionally on a per-frame path in a script that adds children, has no pool and frees nothing there; one behind a condition or a timer is not reported, a loop of them is script/instantiate-in-loop, and spawn plus free is script/spawn-free-churn.",
    check: "optimizer_bench: hitches and timing.script_ms; monitors.nodes should stay level over the run instead of climbing. optimizer_census counts the live nodes by script.",
  },
};
