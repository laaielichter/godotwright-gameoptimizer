# AGENTS.md

Guide for coding agents: first how to use the optimizer on a game, then how to work on this repository.

## Using the optimizer on a Godot project

Start the MCP server (`npx -y github:laaielichter/godotwright-gameoptimizer mcp`) or call the CLI
(`npx -y github:laaielichter/godotwright-gameoptimizer <command>`). Every tool returns JSON. A call without
`project` uses `$GAMEOPTIMIZER_PROJECT`, else the current folder.

The loop:

0. `optimizer_status`: where the project stands (Godot found, runtime kit current, the journal, the runs, a
   baseline) and `next`, the one call to make now. Continue from there instead of starting over.
1. `optimizer_audit`: findings with evidence, and a plan (the fixes in order, each a ready `optimizer_fix` call).
   Needs no Godot and takes seconds. Pass `target` (`mobile`, `web`, `steamdeck`, `vr`) when the game ships there.
2. `optimizer_bench` with `label: "baseline"`: measured frame times, hitches, draw calls, memory and a screenshot per
   station, on a camera route through the predicted hotspots. Needs Godot 4 (`godot` input or `$GODOT`). Read
   `bound.text`: what the frame waits for (`gpu`, `cpu-render`, `script`, `physics`, `vsync`, or `unknown` with the
   reason). `bound.fixes` are the plan steps that matter most for it, and the audit's plan marks them `matters`.
3. One `optimizer_fix` at a time, in the plan's order. Use `dry_run` first when unsure.
4. `optimizer_bench` with a new label, then `optimizer_compare`. After the `textures`, `lods` or `audio` fix pass
   `reimport: true` (also after `animation`, which turns the import's animation optimizer back on). `frame.text` of the comparison says which part of the frame the fix moved; when that part did
   not limit the frame, the next fix should cut the part it names.
5. Keep the fix only when the verdict is "improvement, picture unchanged". On "regression", run `optimizer_undo` or
   tune the fix (`pixels`, `cell_size`, `load_radius`) and try again. On "mixed" (faster at p50 but slower in the
   tail) or "more hitches", look at the hitches, then tune or undo. On "the picture was not compared" (fly mode,
   headless, no display), measure both runs in `stations` mode with a display before you keep it. When `worst_spot` names a place in the
   picture, something appeared or vanished there: look at both screenshots at that box. A metric that grows
   from 0 (0 to 25 hitches) has `change_percent: null` and still counts as a change.
6. Findings without a fix are code or content changes. `optimizer_explain` with the finding id says what to change.
7. To keep it fast: budgets in `gameoptimizer.json` and `optimizer_check` in CI (exit code 1 on a fail, `sarif` for
   code scanning, `save_baseline` and `new_only` so only new findings fail). `optimizer_report` gives a pull request
   the audit, the fixes and the runs as Markdown; `optimizer_history` lists every run against the baseline.
   `optimizer_size` reports what the build weighs (size budgets keep it small), `optimizer_plan` gives the plan as a
   checklist, and `optimizer_doctor` checks the machine before the loop starts. In CI, `optimizer_check` also writes
   `junit`, `annotations` and a `summary`.

Steps 2 to 5 in one call: `optimizer_experiment` copies the project, applies the plan's fixes one at a time,
measures each state several times and keeps a fix only when the runs show a significant win and no significant
regression (the rest is undone on the copy; your project is not changed). Apply what it kept with the calls in
`patch.apply`. Without Godot, `samples` replays runs recorded elsewhere. For a change of your own: `action: "measure"`
with `set: "before"`, change one thing, `set: "after"`, then `action: "judge"`. A verdict of "no significant change"
means take it back or measure more runs, never "keep it anyway". See `docs/experiments.md`.

What an average hides: `optimizer_stutter` gives the cause of every hitch of a run (bench in `mode: "fly"` with 1000
frames or more), `optimizer_popin` what appears or vanishes in view on a flight at the player's speed, and
`optimizer_startup` the phases of the start. See `docs/feel.md`. `optimizer_heatmap` shows where in the world a run
lost its time, and `optimizer_bisect` which commit made the game slower.

A world that is built from code (or a game that only exists as a `.pck`) has no scene file for the audit to read.
Use `optimizer_census` (with `pack` for a .pck): it runs the game and counts the live tree, and its findings name
the script that built the nodes. `optimizer_fix {fix: "policy"}` applies the culling rules at run time. To stream
it, wrap the code that builds one cell in a GOStreamer generator source (`register_source`); the rest is a change in
the code that the finding points at.

Rules of thumb:

- Never apply `instancing` or `partition` without a baseline: they are structural. Commit to git before each.
- `instancing` is optional (the plan says so): it trades nodes for draw calls. Keep it only when the comparison
  on the target hardware is better.
- `partition` needs `install` first. Scripts that looked up moved nodes by path must wait for
  `GOStreamer.chunk_loaded` or use groups; the fix leaves nodes alone that a connection or a NodePath refers to,
  that hold a unique name (`%Name`), or whose own NodePaths point out of them.
- After `install`, re-import once (`optimizer_bench` with `reimport: true`, or open the editor) before your own
  scripts name `GOStreamer`, `GOOrigin`, `GOPrewarm` or `GOLod`. The kit itself loads its scripts by path and runs
  without that import.
- `hlod` needs `partition` first, an imported project and Godot. It changes how the far world looks (one colour per
  material): keep it only on "improvement, picture unchanged" from stations with a wide view.
- `origin` needs `install` first. After it, code that keeps world positions in variables (waypoints, spawn points,
  saves, network state) must listen to `GOOrigin.origin_shifted`, or use `world_position()` / `local_position()`.
  Measure with `mode: "fly"` before and after.
- `export` changes `export_presets.cfg` only. The shader baker bakes at export time, in an editor that runs the
  preset's renderer: Direct3D 12 needs a Windows editor, Metal a macOS one. Export again and time the first launch.
- `physics` is gameplay risk: call `reset_physics_interpolation()` after every teleport, spawn and level change, and
  move cameras in `_physics_process`. Leave `max_steps` out for networked or replay-synced physics.
- On a machine without a GPU (a container, CI) frame times come from a software renderer, and the bench says the
  bound is `unknown (software renderer)`: trust draw calls, primitives, node counts and memory; treat milliseconds
  as relative. `bound.text` and `compare`'s `frame.text` say what bounds the frame on real hardware.
- State lives in `<project>/.gameoptimizer/` (journal, routes, benchmark reports and screenshots). It holds a
  `.gdignore`, so Godot does not import it. Add it to `.gitignore`. `gameoptimizer.json` and
  `gameoptimizer.baseline.json` sit at the project root and are committed.

## Working on this repository

```sh
npm test                      # node --test, no dependencies, no Godot needed
GO_TEST_GODOT=1 npm test      # also the tests that run Godot (set GODOT or have godot on PATH)
node bin/gameoptimizer.mjs --help
```

Node 20 or newer, ESM, zero runtime dependencies, no build step: `npx github:...` must work from a clean clone.

### Layout

- `bin/gameoptimizer.mjs`: entry point. `src/cli.mjs`: commands and text output. `src/mcp.mjs`: MCP over stdio
  (JSON-RPC, protocol versions). `src/mcp-extras.mjs`: MCP resources, prompts and completions.
- `src/tools.mjs`: the core tools (schema and handler) and `FIXES`; the CLI and the MCP server both read it.
  `src/tools/`: one module per further tool (`status`, `history`, `report`, `check`, `unused`, `experiment`, ...), listed in
  `src/tools/index.mjs`; a module can add a `cli` entry, a `text` formatter and an `exitCode`. A new tool or input goes
  in one of these, then into `README.md`, `llms.txt`, `skills/gameoptimizer/SKILL.md`, the plugin's skills and a
  test (`test/install.test.mjs` checks that the agent docs name only tools, inputs, fixes and topics that exist).
- `src/godot/`: readers without I/O policy: `variant.mjs` (Variant text and transform math), `tscn.mjs` (lossless
  sections of .tscn, .tres, project.godot, .import), `glb.mjs` (glTF, and the node tree with the names Godot's
  importer gives it: `godotTree`), `image.mjs` (image headers, VRAM estimate),
  `gdscript.mjs` (functions, loops and continuation lines by indentation).
- `src/project.mjs`: the project's files as Godot's editor scans them (no hidden entries, links followed), settings,
  import files, uid and ext_resource path resolution (`resolveExt(attrs, fromFile)`), the scenes the partition fix
  wrote (`streamedScenes()`); a Godot 3 project is refused. `src/world.mjs`: the world model (scenes flattened into
  objects with world transforms, boxes, triangles, surfaces; a glTF model as the scene importer makes it, with its
  root scale, name suffixes and skip_import: `importedModel`; nodes with a nan or inf transform: `nonFiniteFinding`).
  `src/costmap.mjs`: cost per cell, hotspots, route.
- `src/analyze/`: the rules. `world`, `textures`, `settings`, `scripts` and `shaders` run per scene or file; the
  families `audio`, `materials`, `environment`, `canvas` (2D), `physics` (also navigation, animation and physics
  feel), `loadtime`, `targets`, `runtime` and `export` each get `(project, ctx)` and may export their own `EXPLAIN`
  topics. `src/audit.mjs` runs them and builds the plan. `src/explain.mjs`: the texts of `optimizer_explain` and the
  one resolver for topics and finding ids.
- More families in `src/analyze/`, each with its own `EXPLAIN` topics and listed in `FAMILIES` (`src/audit.mjs`):
  `hotpath` (per-frame script rules that use `annotate` and `reachable` of `scripts.mjs`), `bodies` (contact
  monitors, concave shapes on moving bodies), `particles`, `ui`, `fonts`, `app` (input accumulation, low processor
  mode, tick rate, the mobile frame cap), `animation` (the import's animation optimizer; `src/fix/animation.mjs` is
  its fix) and `display` (2D textures drawn smaller than their size; `src/fix/display.mjs` is the `fit_display` part
  of the textures fix). `scenes.mjs` is what they share: the game's scenes, the root scenes with instances expanded
  once per audit, Control and container classes.
- `src/config.mjs`: `gameoptimizer.json` (target, ignores, budgets), checked strictly; `gameoptimizer.schema.json`
  describes the same file for editors. `src/sarif.mjs`: findings as SARIF 2.1.0. `src/deps.mjs`: the resource
  dependency graph behind the load-time rules and `optimizer_unused`.
- `src/size.mjs`: the size report and the .pck reader. `src/ci.mjs`: JUnit XML, GitHub annotations and the Markdown
  summary of a check. `src/trend.mjs`: the git commit of a run (read from `.git`, git is never run), the trend and
  the regression budget. `src/budgets-extra.mjs`: size, regression and custom-monitor budgets. `src/html.mjs`: the
  HTML report. `src/inputs.mjs`: strict input checks and the guard for output files.
- `src/stats.mjs`: statistics on repeated runs (Mann-Whitney exact, Hodges-Lehmann shift and interval, noise,
  detectable effect), without random numbers. `src/experiment.mjs`: the experiment loop (the copy, sample sets,
  `judgeSets`, replay, the evidence report); `src/tools/experiment.mjs` is its tool. Fixes on the copy go through
  `optimizer_fix` and are undone through the journal.
- `src/stutter.mjs`: frame time statistics and the cause of a hitch, from the `series` of a report (pure reading).
  `src/popin.mjs`: runs `runtime/tools/go_popin.gd` (a SceneTree script with no dependencies) and groups its events.
  `src/startup.mjs`: launches through `bench()` with `startup` (reports in `.gameoptimizer/startup/`), the probe's
  marks and the engine's `--benchmark-file`. The fixtures with known hitches, pop-in and phases are in `test/godot/`.
- `src/heatmap.mjs`: the `series` of a report and pop-in events per ground cell, next to `buildCostMap` on the same
  grid; measured and predicted values never share a field. `src/bisect.mjs`: the search over git commits. It is the
  only module that runs git (`git()`: no shell, no hooks), and only reads the user's repository: checkouts happen in a
  `--shared` clone under `.gameoptimizer/bisect/<name>/work`, which is removed at the end.
- `src/scale.mjs`: the machine's own limits, with `runtime/tools/go_scale.gd` in a temporary empty project.
  `docs/problems.md` lists the problems by rule; `test/scale.test.mjs` checks that every rule in it exists.
- `src/fix/`: the fixes (`settings.mjs` also holds the .import edits, `scene.mjs` lights, ranges and instancing,
  `partition.mjs`, `hlod.mjs` (runs `runtime/tools/go_hlod.gd` in a temporary folder, the only fix that is asynchronous),
  `install.mjs`, `audio.mjs` WAV compression in .import files, `physics.mjs` interpolation and the
  step cap in project.godot, `export.mjs` the shader baker and script export mode in export_presets.cfg, `origin.mjs`
  GOOrigin under the world root, whose `hasOrigin()` keeps the far-from-origin rules quiet). Every fix writes through
  a `Transaction` (`src/journal.mjs`): dry run and undo come from there, never write files directly. The Transaction
  refuses any path outside the project root, and undo refuses to overwrite a file that changed after the fix unless
  `force` is passed. The real path counts for a write (`Project.relInsideReal`): a folder that is a symbolic link out
  of the project is read, never written through. A commit is all or nothing: each file goes through a temporary
  file and a rename, and when a write fails everything is put back and the journal entry is dropped.
- Inputs: every tool's schema is closed (`additionalProperties: false`); `validateArgs` refuses an unknown input
  with the one that was meant, and enforces `integer`, `minimum` and `maximum`. Give a new numeric input its range.
- `src/census.mjs`: runs `runtime/tools/go_census.gd` (a SceneTree script with no dependencies) on a project or a
  pack and turns the report into findings.
- `src/bench.mjs`: runs Godot with the probe, imports, judges what bounds the frame (`frameBound`), compares reports
  and screenshots. `src/png.mjs`: PNG codec.
- `src/demo.mjs`: the demo open world (also the test fixture). `src/version.mjs`: the version from package.json.
- `runtime/addons/gameoptimizer/`: the GDScript kit that `install` copies into a game. Its `README.md` is the API.
- `plugins/gameoptimizer/`: the Claude Code plugin (skills, the `game-optimizer` agent, a command, `.mcp.json`);
  `.claude-plugin/marketplace.json` lists it. `gemini-extension.json` and `GEMINI.md`: the Gemini CLI extension.
- `scripts/sync-version.mjs`: writes package.json's version into `server.json`, the plugin and the extension
  (`npm version` runs it). `test/run.mjs`: runs every `test/*.test.mjs` with `node --test`.
- Releases: add the version's section to `CHANGELOG.md` (`## X.Y.Z`), run `npm version X.Y.Z` and merge. The
  Release workflow (`.github/workflows/release.yml`) sees the new version on main, makes the tag `vX.Y.Z` and the
  GitHub release with that section as its notes (pushing the tag yourself works too). Installs run from GitHub (`npx -y github:laaielichter/godotwright-gameoptimizer`), not from npm.

### Rules

- A rule must be quiet on a project that does it right: test both ways. Every setting path and default must exist
  in the Godot version named in the README; look it up, do not write it from memory.
- A fix must be exact (the tests count objects before and after), reversible (undo restores every byte) and
  idempotent (a second run changes nothing).
- Scene files are edited as sections; an untouched section is written back byte for byte.
- Numbers in the README come from `optimizer_bench` runs on the demo world; say which machine and renderer.
- Resolve a reference read from an override in the file that wrote it: other readers pass the owning file to
  `project.resolveExt(attrs, from)`.
- Changes to the runtime kit are run in Godot (`GO_TEST_GODOT=1 npm test` runs its self-test).
- Commits and credit: see `CLAUDE.md`.
