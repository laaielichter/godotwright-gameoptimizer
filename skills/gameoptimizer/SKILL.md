---
name: gameoptimizer
description: Optimize the performance of a Godot 4 game with godotwright-gameoptimizer. Use when a Godot project is slow, stutters, judders, loads slowly, uses too much VRAM, needs world streaming, LOD, instancing, quality settings, an upscaler or a floating origin, has to run on mobile, web, Steam Deck or VR, should keep its performance in CI, or when asked to make an open world run well. Works from the project files; measuring needs Godot 4.
---

# Optimizing a Godot game

Tools come from the MCP server `godotwright-gameoptimizer` (`optimizer_*`). Without the server, run the same
commands through the CLI: `npx -y github:laaielichter/godotwright-gameoptimizer <command> [project] --json`.
A call without `project` uses `$GAMEOPTIMIZER_PROJECT`, else the current folder.

## The loop

0. `optimizer_status {project}`: whether Godot is found, the runtime kit and whether it is current, the fixes in the
   journal, the runs and the baseline, and `next`, the call to make now. Continue from there instead of starting over.
   Pass `baseline` when yours has another label (it finds `fly-baseline` or `mobile-baseline` by itself).
1. `optimizer_audit {project, cell_size?: number, target?: string}`. Optionally set `cell_size` in metres to control
   cost-map resolution; the default is chosen from world size. Pass `target` (`mobile`, `web`, `steamdeck`, `vr`)
   when the game ships there. Read `findings` (ranked, with evidence) and `plan.steps`.
2. `optimizer_bench {project, label: "baseline"}`. Skip only when there is no Godot; then say so in your report and
   rely on the static numbers (draws, triangles, nodes, VRAM estimate).
   Read `bound.text` of the baseline: it says what the frame waits for, and `bound.fixes` are the plan steps that
   matter most for it (GPU-bound: settings, textures, lods, lights, ranges; CPU-bound in rendering: ranges,
   instancing, partition; script-bound: the script findings; physics-bound: physics). `unknown (software
   renderer)` or `unknown (headless)`: trust draw calls, nodes and memory, not the milliseconds.
3. For each plan step, in order: `optimizer_fix {project, fix, ...}`. Then `optimizer_bench {label: "<fix>"}` and
   `optimizer_compare {run: "<fix>"}`. Pass `reimport: true` to the bench after `textures`, `lods` or `audio`.
   The same goes for `animation` (the import's animation optimizer back on for animated models; `compress: true`
   also compresses them, which is lossy) and for `textures` with `fit_display: true` (a size cap for 2D textures that
   only stretched TextureRects draw, see `textures/oversized-for-display`).
4. Verdict "improvement, picture unchanged": keep it and commit. "regression": `optimizer_undo`. "mixed" or "more
   hitches": look at the hitches, then tune or undo. "the picture changed": look at the screenshots in `shots`, then
   keep, tune (`pixels`, `load_radius`, `far_radius`) or undo. "the picture was not compared": measure both runs in
   `stations` mode with a display before you keep it. "not comparable": the runs differ in GPU, renderer or
   resolution; measure again like the baseline (`allow_different_hardware: true` judges them anyway).
   `frame.text` of the comparison says which part of the frame the fix moved. When it says that part did not limit
   the frame, the next fix should cut the part it names.
5. To undo explicitly, call `optimizer_undo {project, id?: number}`. Omit `id` to undo the latest
   journal entry. A supplied ID must be a positive integer that exists in the journal; invalid
   or unknown IDs return errors. A refused undo (a later fix changed the same files, or a file the fix wrote was
   edited since) is an error too, with the reason; `force: true` overrides only the edited-files refusal.
6. For findings without a fix, call `optimizer_explain {topic: "<finding id>"}` and change the code or content
   yourself. Re-run the audit: the finding should be gone.

`optimizer_experiment {project}` runs steps 2 to 4 with proof: it copies the project, applies the plan's fixes one
at a time, measures each state 5 times (`runs`) and keeps a fix only when a metric is significantly better and none
is significantly worse; the rest is undone on the copy, and your project is not changed. Read each step's
`decision`, `reason` and `metrics` (change, confidence interval, p, noise), then apply what was kept with the calls
in `patch.apply`. Name structural fixes to try them: `optimizer_experiment {project, fixes: ["instancing"]}`. Without
Godot, replay runs recorded elsewhere: `optimizer_experiment {project, samples: "<folder>"}`. For a change of your
own: `optimizer_experiment {project, action: "measure", set: "before"}`, change one thing, measure `set: "after"`,
then `optimizer_experiment {project, action: "judge"}`. "no significant change" means take it back or measure more
runs, not keep it.

What the averages hide has its own tools. `optimizer_bench {project, mode: "fly", frames: 1000, label: "fly"}`, then
`optimizer_stutter {project, run: "fly"}`: the cause of every hitch, with how sure that is, and the budgets missed.
`optimizer_popin {project, speed: 30}`: what appears or vanishes in view (use the player's real speed); after a
change `optimizer_popin {project, label: "after", baseline: "popin"}`. `optimizer_startup {project}`: how long each
phase of the start takes. A cause of `unknown` is an answer: do not name one yourself.
After `partition`, `optimizer_fix {project, fix: "hlod"}` makes one light mesh of each far stand-in. Compare the pictures
from places with a wide view, and fly `optimizer_popin` again.
`optimizer_heatmap {project, run: "fly"}` shows where in the world the time goes, beside what the files predict.
When the game became slower and nobody knows when: `optimizer_bisect {project, good: "<commit or tag>"}` finds the
commit. It takes minutes per commit; `metric: "nodes", runs: 2, headless: true` is quick.

`optimizer_history {project}` lists every run against the baseline; `optimizer_history {project, trend: true}` adds
the slope per metric and the run (and git commit) where it jumped. `optimizer_plan {project}` gives the plan as a
checklist with every call (`format: "markdown"` for a pull request). `optimizer_doctor {project}` checks the machine
first: Node, Godot, a display, the import cache, export presets.

## Worlds built from code, and games that are a .pck

When `optimizer_audit` finds no world scene (few or no mesh instances) but the game clearly has a world, the
world is built by scripts. Then:

1. `optimizer_census {project}` or `{pack: "game.pck"}`; give a large world more `seconds`. Use `headless: true`
   on a machine without a GPU.
2. `optimizer_fix {fix: "policy"}` when the census reports objects without a range, tiny shadow casters or lights
   without a fade. Run the census again with another `label`: those counts should be near zero.
3. For `live/repeated-mesh-nodes`, `live/mesh-per-object` and `live/material-per-object`, open the script named in
   `made_by` and change the loop: share the mesh and the material, fill a MultiMesh per world cell.
4. For `live/uncompressed-textures` with run-time textures: bake them to compressed files; `Image.compress` does
   not exist in an exported game.
5. To stream the world, wrap the loop that builds one area in a GOStreamer generator source:
   `register_source(name, cell_size, build, release)`. `build(cell: Vector3i) -> Node` runs on a worker thread and
   must not touch the scene tree. Bench with `mode: "fly"` before and after.

## Choosing parameters

- `pixels` (ranges, instancing, partition): 6 is invisible at 1080p. 12 to 20 suits low-end targets; prefer the
  `lod_bias` key of the quality tiers over raising it in the scene.
- `cell_size`: the default follows the size of the world. Smaller cells cull better and load in smaller steps, but
  mean more draw calls and more files. 64 m for dense towns, 128 to 256 m for forests and terrain.
- `load_radius` (partition): at least 2 cells. Things that must exist far away (gameplay, not looks) stay out of
  the containers: put them under another parent before the fix (it also leaves alone nodes that a connection, a
  NodePath or a unique name refers to). `GOStreamer.load_all_blocking()` is for baking and tests: while the streamer
  runs it unloads the chunks out of range again on the next frame (call `stop()` first to keep them).
- `instancing` is optional: Forward+ already batches identical meshes. Apply it when node count or load time is
  the problem (tens of thousands of identical props), and keep it only if `optimizer_compare` agrees.
- `stand_ins: false` (partition) keeps large objects as real nodes in far chunks instead of MultiMesh stand-ins:
  fewer draw calls, more nodes.
- `mode: "fly"` in the bench exercises streaming; `stations` gives comparable pictures.
- `min_seconds` (audio): WAV files at least this long are compressed (default 10 s); short effects stay WAV.
- `physics`: run it as the plan gives it. `max_steps` is ticks / 20, rounded up, so game time stays real down to 20
  fps. Leave it out (and ignore `physics/step-spiral`) for networked or replay-synced physics. Afterwards, call
  `reset_physics_interpolation()` after every teleport, spawn and level change. Move cameras in `_physics_process`,
  or for 3D set the camera's `physics_interpolation_mode` to OFF and read the target's
  `get_global_transform_interpolated()` in `_process`.
- `export`: `preset` limits it to one preset by name. Export again with the editor running that preset's renderer:
  the baker needs it. Direct3D 12 needs a Windows editor and Metal a macOS one.
- `origin` (for `world/far-from-origin`, after `install`): `threshold` 2000 m suits most worlds; lower it (1000) for
  fast flight. Afterwards make every position your scripts keep (waypoints, spawn points, saves, network) follow
  `GOOrigin.origin_shifted`, or keep it with `world_position()` / `local_position()`. Turn on `vertical` on the node
  only for flight and space games.

## After the fixes: wire the runtime kit

- At start: `GOQuality.load_saved()` or `GOQuality.apply_tier(GOQuality.auto_detect())`. Offer the tiers in the
  settings menu with `GOQuality.tiers()`, `apply_tier`, `set_value`, `save`. The audit reports
  `runtime/kit-not-applied` while no tier is ever applied.
- After loading: `GOGovernor.start(60)` to hold the frame rate with dynamic resolution.
- Behind the loading screen: `var prewarm := GOPrewarm.new(); add_child(prewarm); await prewarm.run(paths);
  prewarm.queue_free()` to compile pipelines. Calling `run()` again while one is going adds to that run.
- Spawning at run time: `GOSpawnQueue.instantiate_async(path, parent, callback)` instead of `load` + `add_child`.

The API of every script is in `addons/gameoptimizer/README.md` after `install`.

## Keeping it fast in CI

Budgets go in `gameoptimizer.json` at the project root (`budgets`, `ignore`, `target`). `optimizer_check {project}`
judges them (exit code 1 on a fail); `optimizer_check {project, save_baseline: true}` writes
`gameoptimizer.baseline.json` to commit, and `new_only: true` then fails only on new findings. `sarif` writes the
findings for GitHub code scanning. `optimizer_report {project}` gives a pull request the same as Markdown
(`format: "html"` for one self-contained page). `junit`, `annotations` and `summary` are the outputs for a CI job.

`optimizer_size {project}` reports what the build weighs by type and folder, the largest files, duplicates and
shipped files nothing refers to, each large item with the call that shrinks it (`optimizer_size {pack}` reads an
exported .pck). Budgets `size_mb_max`, `size_textures_mb_max`, `size_audio_mb_max` and `largest_file_mb_max` keep it
small; `regression_percent_max` fails a run that is worse than the median of the runs before it.

## Report to the user

Give the before and after of p50 and p99 frame time, hitches, draw calls, nodes and memory from
`optimizer_compare`, name the fixes kept and undone, and list the findings that still need a human decision. Name the
bound of the baseline and of the last run (`bound.text`). On a software renderer say that the milliseconds are
relative.
