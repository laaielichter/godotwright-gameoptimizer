// Explanations an agent can ask for: what a finding means in Godot, how the fix works, what to check after.
import { EXPLAIN as AUDIO } from "./analyze/audio.mjs";
import { EXPLAIN as MATERIALS } from "./analyze/materials.mjs";
import { EXPLAIN as ENVIRONMENT } from "./analyze/environment.mjs";
import { EXPLAIN as CANVAS } from "./analyze/canvas.mjs";
import { EXPLAIN as PHYSICS } from "./analyze/physics.mjs";
import { EXPLAIN as LOADTIME } from "./analyze/loadtime.mjs";
import { EXPLAIN as TARGETS } from "./analyze/targets.mjs";
import { EXPLAIN as RUNTIME } from "./analyze/runtime.mjs";
import { EXPLAIN as EXPORT } from "./analyze/export.mjs";
import { EXPLAIN as WEBTARGET } from "./analyze/webtarget.mjs";
import { EXPLAIN as HOTPATH } from "./analyze/hotpath.mjs";
import { EXPLAIN as BODIES } from "./analyze/bodies.mjs";
import { EXPLAIN as PARTICLES } from "./analyze/particles.mjs";
import { EXPLAIN as UI } from "./analyze/ui.mjs";
import { EXPLAIN as FONTS } from "./analyze/fonts.mjs";
import { EXPLAIN as APP } from "./analyze/app.mjs";
import { EXPLAIN as ANIMATION } from "./analyze/animation.mjs";
import { EXPLAIN as DISPLAY } from "./analyze/display.mjs";
export const EXPLAIN = {
  workflow: {
    title: "The loop: audit, baseline, fix, measure, keep or undo",
    text: "1. optimizer_audit: findings and a plan. 2. optimizer_bench with label baseline: real numbers on a route through the predicted hotspots. 3. One optimizer_fix at a time, in the plan's order (dry_run first if unsure). 4. optimizer_bench with a new label, optimizer_compare against the baseline. 5. Keep the fix when the verdict is an improvement with the picture unchanged; optimizer_undo when it is a regression. Findings without a fix are code or content changes: optimizer_explain tells you what to change.",
    check: "Each fix is one journal entry. Commit to git between steps so structural fixes are easy to review.",
  },
  census: {
    title: "The live census and the world policy",
    findings: ["live/"],
    text: "A scene file can be read from disk. A world that scripts build at run time, or a game that only exists as a .pck, cannot: the files say what the code is, not what it makes. The census starts a scene with a SceneTree script, gives the world time to build and walks the live tree. It reports nodes by class and by script, and for every group of nodes the nearest script above them (who built this), mesh instances by mesh and material, objects without a visibility range, textures with their GPU format, nodes that process every frame, SubViewports and canvas items. GOWorldPolicy is the fix that needs no change in the building code: it listens for nodes entering the tree and gives each mesh and light a visibility range from its own size, a shadow rule and a distance fade, within a time budget per frame. Merging repeated nodes into MultiMeshes, sharing meshes and materials and baking run-time textures are changes in the script the finding names.",
    check: "Run the census again with another label after each change and compare the counts. A headless census counts the same nodes; only the draw-call monitors are zero.",
  },
  streaming: {
    title: "World streaming (partition + GOStreamer)",
    findings: ["world/monolithic-scene", "world/repeated-scene-instances", "world/many-bodies"],
    text: "Godot has no built-in world streaming (proposals 11728 and 7144): a scene is loaded, instantiated and kept in memory as a whole. The partition fix cuts the children of each container node into chunk scenes on a grid and turns the container into a GOStreamer. The streamer loads chunks around the camera with ResourceLoader.load_threaded_request, attaches their nodes within a per-frame time budget (frame_budget_ms), loads chunks ahead of the camera's movement first (predictive), and frees far chunks spread over frames. Unloading a chunk must not empty the skyline, so every chunk gets a stand-in scene: one MultiMesh per mesh of only the parts that are large enough to be seen beyond the load radius, without physics, lights or scripts. The streamer draws the stand-in while the chunk is not loaded. Things a stand-in cannot draw (models placed as .glb scenes, skinned meshes, lights that shine far) stay real nodes in far chunks with a long radius. Resources that several chunks use are written once to a shared folder, so chunks share meshes and the renderer can still batch across them.",
    check: "Scripts that looked up moved nodes by path must wait for GOStreamer.chunk_loaded, or find them by group. Measure with optimizer_bench mode fly: the hitch list shows frames where a chunk attach went over budget; lower frame_budget_ms or turn on threaded_instantiate.",
  },
  "frame-time": {
    title: "Frame times and hitches: percentiles, lows, budgets and causes",
    text: "An average hides what a player feels. optimizer_stutter reads a saved run frame by frame. The budgets are 1000 / fps: 16.67 ms for 60, 8.33 for 120, 6.94 for 144. The 1% low is 1000 divided by the mean of the slowest 1% of the frames; p99.9 and the 0.1% low need 1000 frames or more and are left out below that. A hitch is a frame over twice the median and at least 4 ms longer. Its extra time is laid beside the extra time of each part the probe timed (script, physics, the draw with the CPU render time and the wait for the GPU in it). The part that holds at least half of it is the cause, narrowed by what changed in that frame: pipelines compiled, 25 nodes or more added or freed, resources loaded from files, a streamer at work, video memory that grew by 1 MB. measured means the part was timed; likely means the part was timed and the event is what changed in that frame, which something else in the part may still outweigh. When no part holds half of the extra time the cause is unknown: that time went outside the engine's frame, and naming a cause would be a guess. Hitches at an even distance come from a timer.",
    check: "Measure again in the same mode with the same number of frames (fly, 1000 or more) and read optimizer_stutter on that run: the group you worked on should be gone or lose less time.",
  },
  "pop-in": {
    title: "Pop-in: what appears or vanishes while the player looks at it",
    text: "optimizer_popin flies through the running game and follows every mesh with the rules the engine culls by: visible in the tree, camera layers, far plane, and the visibility range with its margins, fades and visibility parents. An object pops when that changes between two frames while its centre is in view in both, it is at least min_size of the screen high, nothing of about its size is drawn in its place, and no opaque mesh hides it. Four causes and their cures. A visibility range that ends too near: raise visibility_range_end (size on screen halves when the distance doubles, so an object that pops at 2% needs twice the range to pop at 1%), hand over to a LOD, or fade it on Forward+ with visibility_range_fade_mode and an end margin; Mobile and Compatibility do not fade. Streaming that brings a chunk in too late: a larger load_radius or look_ahead_seconds, or a stand-in (lod_scene) that is there before it. The far plane: raise it or hide it in fog. Code that adds, frees or toggles in view. It computes, it does not look: a MultiMesh, a see-through material or a very dense mesh is not used as cover, so some of what it lists may be behind one, and lights, shadows, particles, GridMap cells and importer mesh LODs are not looked at.",
    check: "optimizer_popin with a new label and baseline set to the first one, at the same speed and seconds. Fly at the highest speed the player can reach as well, and look at the place yourself: every group has a position.",
  },
  hlod: {
    title: "HLOD: one light mesh for a far chunk",
    text: "The partition fix gives every chunk a stand-in that shows its large parts while it is not loaded: one MultiMesh per mesh, with all the triangles and textures of the originals. The hlod fix lets Godot make one mesh of it. Each part is simplified as far as its silhouette moves less than `pixels` (default 1) at the distance the chunk loads at, so nothing nearer is ever seen in that form; its material becomes one colour, the mean of the albedo texture in linear light times the albedo colour, kept per vertex; the parts are joined, so the chunk is one draw; and the joined mesh gets LODs of its own for farther away. Parts that one colour cannot stand for keep their MultiMesh: cut-out leaves, glass, shaders, emission, metal, colours per instance. A chunk that would not gain is left alone. The old stand-in stays on disk as lod_source in the manifest, a second run changes nothing, and running partition again starts over. What it costs: detail in far textures, and a mesh file per chunk instead of a list of transforms (mesh_mb in the result).",
    check: "optimizer_bench in stations mode before and after, from places with a wide view: draw calls and primitives go down, the picture stays the same. optimizer_popin with the same baseline: the hand-over from the joined mesh to the chunk must not show as pop-in. When it does, lower pixels or raise the partition's load_radius.",
  },
  instancing: {
    title: "Instancing per world cell",
    findings: ["world/repeated-mesh-nodes", "script/mesh-node-per-object", "script/material-per-object"],
    text: "A MeshInstance3D per object costs a node, a culled instance and scene-tree memory each. It does not cost a draw call each: Forward+ and Mobile draw identical mesh and material pairs in one instanced call. So instancing is about the scene tree, culling work and load time, and it is a trade: every MultiMesh is its own draw call and is culled as a whole. Apply it for tens of thousands of identical props and keep it only if the benchmark agrees. A MultiMesh draws thousands of copies of one mesh in one call, but Godot culls a MultiMesh as one box and gives it one LOD (proposal 10669): a single MultiMesh for a whole forest is always drawn in full. The instancing fix makes one MultiMesh per world cell, placed at the cell centre (which also keeps the floats small), each with a visibility range from the size of its largest instance. Cells behind the camera or out of range are culled as before.",
    check: "Merged nodes no longer exist by name. Per-instance colour or custom data is available through MultiMesh.use_colors / use_custom_data.",
  },
  "visibility-ranges": {
    title: "Visibility ranges sized from the object",
    findings: ["world/no-visibility-range", "world/tiny-shadow-casters", "world/far-plane-without-fog", "world/heavy-particles"],
    text: "Godot culls by the view frustum and the far plane; a 20 cm pebble 2 km away is still an instance to cull and a draw. visibility_range_end removes an object beyond a distance. The ranges fix computes that distance per object: where its box is smaller than N pixels on a 1080p screen (default 6). Nothing visible changes at 1080p; the margin gives hysteresis so objects do not flicker at the boundary. GOQuality's lod_bias scales all ranges per quality tier at run time. HLOD (a far proxy that replaces a group) is the same property with visibility_range_begin on the proxy. Particles: a GPUParticles3D is simulated only on frames where it passes culling (its visibility_aabb in view and within its visibility range), so a range also stops far simulations; a CPUParticles3D simulates on the CPU every frame while it is visible in the tree, wherever the camera is.",
    check: "Compare screenshots with optimizer_compare. Raise pixels for a more aggressive cut on low tiers through lod_bias, not in the scene.",
  },
  "quality-tiers": {
    title: "Quality tiers (GOQuality)",
    findings: ["runtime/no-quality-tiers", "settings/native-high-resolution", "world/sdfgi-open-world"],
    text: "Project settings are read at start; most render settings must be changed through the Viewport and the RenderingServer to take effect in a running game. GOQuality does that: five tiers (low, medium, high, ultra, cinematic) in quality_tiers.json set resolution scale and upscaler (bilinear, FSR 1, FSR 2), anti-aliasing, shadow atlas sizes and filter quality, mesh LOD threshold, visibility-range bias, SSAO, SSIL, SSR, SDFGI, glow, volumetric fog, anisotropic filtering, vsync and the frame cap. A tier never switches on an effect the scene's artist did not use. auto_detect picks a tier for the machine; set_value changes one key for a settings menu; save keeps the player's choice.",
    check: "Run optimizer_bench with tier low and tier ultra to see the range the tiers give this game.",
  },
  governor: {
    title: "Adaptive quality (GOGovernor)",
    text: "Godot has no dynamic resolution. GOGovernor holds a target frame rate by moving scaling_3d_scale between a minimum and a maximum, from a smoothed frame time; single hitches (a chunk load, a shader compile) are ignored so they do not drop the resolution. When the lowest scale is still too slow it steps down a ladder of settings (shadow quality, LOD threshold, SSR, volumetric fog), and climbs back when there is headroom. It uses overrides, so the player's saved settings are untouched.",
    check: "GOGovernor.start(60) after loading; GOGovernor.get_state() shows scale and ladder level.",
  },
  "shader-stutter": {
    title: "Shader and pipeline compilation stutter",
    text: "Godot 4.4 added ubershaders and pipeline precompilation at load time for Forward+ and Mobile, which removed most first-sight stutter. Still not covered: features that turn on mid-game (a new MSAA level, the first VoxelGI), material overrides set on nodes at run time, content that arrives by streaming after the load screen, and driver caches wiped by a driver update. GOPrewarm draws every unique material and vertex format (also as shadow caster and as MultiMesh) a few centimetres across for a few frames behind the loading screen, so the pipelines exist before the player sees the object. The probe counts pipeline compilations per frame, so optimizer_bench shows whether hitches come from compiles. A second kind of hitch has no compiles in it: Godot saves its whole pipeline cache again each time it grew by rendering/rendering_device/pipeline_cache/save_chunk_size_mb (3 by default), and rendering waits for that. In a big game the cache is hundreds of MB (user://vulkan/pipelines.*.cache) and one save costs 70-145 ms. Keep the default behind the loading screen and raise it with ProjectSettings.set_setting() to a few thousand when play starts; what is new then is saved at the next loading screen or at a clean exit.",
    check: "optimizer_bench mode fly: pipeline_compiles and the hitches' compile counts.",
  },
  textures: {
    title: "Texture memory",
    findings: ["textures/uncompressed-3d", "textures/no-mipmaps-3d", "textures/oversized", "textures/embedded-in-models", "textures/not-imported"],
    text: "Godot 4.7 has no texture streaming (proposal 3177; an experimental StreamedTexture2D arrives in 4.8): every texture of every loaded scene is in VRAM in full. A lossless or lossy texture is small on disk but uploaded at 4 bytes per pixel; VRAM compression (S3TC/BPTC) is 4 to 8 times smaller and samples faster. The editor switches a texture to VRAM compression the first time it sees it on a 3D material, but a project assembled on the command line or by an agent never gets that pass. The textures fix sets compression and mipmaps in the .import files of textures used by 3D materials and turns on import_s3tc_bptc (not when every export preset ships only ETC2/ASTC textures, as an Android-only game does); with size_limit it also caps their longer side at import (process/size_limit), which the plan passes for textures/oversized (4096) and for phones (2048). With world streaming, texture memory also follows what is loaded.",
    check: "Re-import (optimizer_import or optimizer_bench with reimport), then compare texture memory. Normal maps keep their own detection.",
  },
  shadows: {
    title: "Shadows and lights",
    findings: ["world/lights-without-distance-fade", "world/many-cube-shadow-omnis", "world/several-shadowed-suns", "live/several-shadowed-suns", "live/heavy-shadow-casters", "world/sun-shadow-distance", "settings/shadow-atlas-size"],
    text: "A shadowed omni light renders the scene 6 times (cube) or 2 times (dual paraboloid); a sun renders it once per cascade. Any moving object in a light's range re-renders that shadow map. Distance fade switches a light, and earlier its shadow, off beyond a distance: the lights fix sets it from each light's range. Tiny objects are taken out of the shadow passes by the ranges fix. A dense mesh without LODs is drawn in full in every cascade: give it LODs, or a simplified copy with cast_shadow = Shadows Only and turn the shadow of the detailed one off. Match the cull mode of the copy to the original, or walls seen from inside start to block light. Tiers change atlas sizes and filter quality at run time.",
    check: "optimizer_compare: draw calls at the stations in towns drop; the pictures stay the same within the fade distance.",
  },
  geometry: {
    title: "Heavy geometry: mesh LODs, dense meshes and CSG",
    findings: ["models/lods-disabled", "world/heavy-meshes", "world/csg-in-level"],
    text: "Godot generates mesh LODs when it imports a 3D scene (meshes/generate_lods in the model's .import file, on by default) and at run time draws each mesh at the level its size on screen allows: rendering/mesh_lod/lod_change/threshold_pixels (default 1.0; 0 turns automatic LOD off) sets the threshold for the project, GeometryInstance3D.lod_bias scales it per node. A model imported with generate_lods off, or an ArrayMesh built in code without ImporterMesh.generate_lods, is drawn at full detail at any distance. The lods fix turns generate_lods back on, and meshes/create_shadow_meshes, which gives the shadow passes a copy of each mesh with its vertices welded (less memory bandwidth, same shadows). LODs do not help a mesh that is large on screen from everywhere (a terrain, a whole block of buildings): split it into parts that can be culled and given their own visibility ranges. CSG shapes are built on the CPU: a CSG root computes its mesh when its scene is instantiated, so on every load, and again whenever one of its child shapes moves, changes or is shown or hidden. Bake finished CSG into a mesh before shipping: CSGShape3D.bake_static_mesh() and bake_collision_shape(), or the editor's CSG menu (Bake Mesh Instance, Bake Collision Shape), both from Godot 4.4.",
    check: "Re-import after the lods fix (optimizer_import, or optimizer_bench with reimport), then compare primitives at the stations with optimizer_compare. After baking CSG, optimizer_audit should no longer report world/csg-in-level.",
  },
  "reflection-probes": {
    title: "Reflection probes",
    findings: ["world/probes-update-always"],
    text: "A ReflectionProbe renders the scene around it into the six faces of a cube map and then filters it into the reflection atlas. In UPDATE_ONCE mode (the default) that happens when the probe is added, moved or changed, one step per frame and one probe at a time, so the cost is spread over the frames after a change. In UPDATE_ALWAYS mode every probe in view renders all six faces and the filtering again on every frame: six more renders of the scene per probe. Godot's class reference recommends at most one Always probe per scene, for fast-moving objects such as cars. Any probe renders less with a smaller max_distance, a cull_mask that keeps only large objects, enable_shadows off and a higher mesh_lod_threshold.",
    check: "Set update_mode to Once where the surroundings do not move, then compare frame times and draw calls with optimizer_bench and optimizer_compare; only the reflections of moving objects change.",
  },
  settings: {
    title: "Project settings that cost frame time",
    findings: ["settings/recommended", "settings/msaa-with-temporal-aa", "settings/msaa-8x", "settings/uncapped-fps", "settings/compatibility-renderer"],
    text: "Most rendering settings in project.godot are read once, when the game starts; a running game changes them through its Viewport and the RenderingServer, which is what GOQuality does. settings/recommended lists what the settings fix writes, each with its reason in the evidence, chosen from what the audit found (3D or 2D, an open world, many bodies) and the target hardware. MSAA (rendering/anti_aliasing/quality/msaa_3d: 1 is 2x, 2 is 4x, 3 is 8x) samples every polygon edge several times per pixel; TAA (use_taa) and FSR 2 (rendering/scaling_3d/mode 2) already smooth the same edges over frames, so MSAA on top pays twice, and 8x costs far more than 4x for little to see. With V-Sync off (display/window/vsync/vsync_mode 0) and application/run/max_fps at 0 the GPU draws as many frames as it can, in menus too. The Compatibility renderer (rendering_method gl_compatibility) has no SDFGI, SSIL, SSR, volumetric fog, VoxelGI, TAA or FSR: fine for low-end targets, not for a heavy 3D world on desktop.",
    check: "optimizer_fix settings with dry_run lists every change with its reason. Anti-aliasing, V-Sync and the frame cap are the player's choice in a settings menu: GOQuality's tiers and set_value change them at run time.",
  },
  shaders: {
    title: "Shader cost per pixel",
    findings: ["shader/"],
    text: "A spatial shader's fragment code runs for every pixel its material covers, in every pass that draws it, so its cost follows how much of the screen it covers, not how many objects use it. The shader rules read the project's .gdshader files of shader_type spatial. Reading the screen or depth texture (hint_screen_texture, hint_depth_texture) puts the material in the transparent pass (Forward+ and Mobile): it is drawn after the opaque scene, reading a copy of the screen or depth buffer made for it, sorted back to front, and kept out of the depth prepass and the shadow passes unless render_mode depth_prepass_alpha is set. discard lets the fragment shader decide whether a pixel survives, so the GPU cannot settle depth before it shades and rejects fewer hidden pixels early for that material. A loop of texture reads multiplies the cost of every pixel by its step count.",
    check: "optimizer_bench at a station where the material fills the screen, before and after the change; optimizer_compare shows the frame time and the picture. Drive loop counts from a uniform or a global shader parameter so the quality tiers can lower them.",
  },
  occlusion: {
    title: "Occlusion culling",
    findings: ["world/no-occluders"],
    text: "Without occluders Godot draws everything in the view frustum, also what is behind a hill or a building. Occlusion culling needs OccluderInstance3D nodes with baked occluders (the editor bakes them from the meshes under the node) and the project setting rendering/occlusion_culling/use_occlusion_culling. Use terrain, buildings and large walls as occluders; keep them simple. Streamed chunks can each carry their occluder.",
    check: "The settings fix turns the setting on; baking is done in the editor (select the OccluderInstance3D, Bake Occluders).",
  },
  precision: {
    title: "Large worlds and float precision",
    findings: ["world/far-from-origin", "world/non-finite-transform"],
    text: "Positions are 32-bit floats: 8 km from the origin the smallest step is about a millimetre and shadows, physics and animation start to jitter; at 50 km it is centimetres. Either build Godot with double precision (also the export templates and every GDExtension), or shift the origin: keep the player near 0,0,0 by moving the world back. The origin fix (optimizer_fix origin, after install) adds a GOOrigin node, the runtime kit's floating origin, as the last child of the world scene's root; a world built from code adds GOOrigin.new() under its root itself. When the camera gets farther than the threshold (default 2000 m) from the origin, GOOrigin moves the root's Node3D children back by whole cells in one physics frame: rigid bodies keep their velocity, kinematic bodies do not get the jump, GOStreamer nodes are told instead of moved, so they keep what they loaded and their own coordinates. Positions the game keeps itself (waypoints, saves, network state) must follow GOOrigin.origin_shifted(offset), or be kept as world positions with world_position() and local_position(). With a GOOrigin in the scene (or a game script that adds one) the audit no longer reports world/far-from-origin. world/non-finite-transform names nodes whose saved transform (or mesh) holds nan or inf: they have no position at all, the audit leaves them out of the cost map, and every node under them inherits the same; set a finite transform in the editor and find the script or physics step that wrote it.",
    check: "optimizer_bench with mode fly before and after the origin fix, and look for jitter at the far corners of the map; Jolt also limits the world boundary shape size.",
  },
  physics: {
    title: "Physics at scale",
    findings: ["world/many-trimesh-colliders", "settings/high-physics-tick", "script/trimesh-in-loop", "physics/run-on-separate-thread"],
    text: "Every body in the tree is in the physics space, awake or not. Concave (trimesh) shapes are the slowest and only valid on static bodies. Jolt is several times faster than Godot Physics with many bodies; physics on a separate thread takes the step off the main thread. Streaming removes the bodies of far chunks. A high tick rate multiplies all of it and all _physics_process code. With physics/3d/run_on_separate_thread on, the physics server's state is only there during physics process: direct_space_state, body_get_direct_state and the ray and shape queries made through them work in _physics_process and _integrate_forces, but from _process, _input, a timer or a button handler they return null with \"Space state is inaccessible right now\" or \"Body state is inaccessible right now\" (Godot Physics and Jolt alike). The settings fix leaves it off for that reason: move such queries into _physics_process, then set it by hand, play the game and watch the debugger for those errors.",
    check: "optimizer_bench splits every frame: read timing.physics_ms (every _physics_process and the physics step), the median at each station in stations[].timing (the bench result and report.stations[].timing in its report file) and over the run in timing, and monitors.physics_active_objects. Not the report's top-level physics_ms: it is the slowest frame of the last second, not a part of each frame.",
  },
  scripts: {
    title: "Per-frame script cost and hitches",
    findings: ["script/"],
    text: "GDScript calls every _process and _physics_process of every node, each frame, visible or not. Node lookups by path or group inside them walk the tree each time. load(), instantiate() and add_child() run on the main thread: in a loop they are one long frame. Fixes: cache nodes in @onready variables; stop processing far objects; move repeated work into one manager; load with ResourceLoader.load_threaded_request; attach through GOSpawnQueue, which spends a fixed time per frame; build meshes on WorkerThreadPool and assign them with call_deferred.",
    check: "optimizer_bench splits every frame: read timing.script_ms (every _process, timers, tweens) and timing.physics_ms (every _physics_process and the physics step), the medians at each station in stations[].timing (the bench result and report.stations[].timing in its report file) and over the run in timing; the bound says when scripts limit the frame. Not the report's top-level process_ms: it is the slowest frame of the last second and includes rendering.",
  },
  "worker-threads": {
    title: "GDScript on worker threads: rare crashes",
    text: "In Godot 4.8 a GDScript function that several threads run for the first time at the same moment can crash the game without a script error: a jump to address 0 inside the script VM. An operator whose types the compiler did not settle keeps its evaluator in the bytecode at its first run, and the VM (OPCODE_OPERATOR in gdscript_vm.cpp) stores the type signature before the function pointer; a second thread that reads in between calls a null pointer. After the first complete run the line is safe until the game restarts. These kinds of code take that path: operators on a value without a static type (d.x of a Dictionary, an element of an untyped Array, var x = ...); == and != on an object, also a typed one, such as node == null; match with a named constant as pattern, or on an untyped value; and % or / between two ints, even when both are typed. In functions that run in parallel (add_group_task, several add_task calls at once): assign to typed variables before calculating, write if/elif on a typed variable instead of match, write if node: instead of if node != null:, and for values that are never negative use posmod(i, n) for i % n and floori(i / 5.0) for i / 5. The chance per line is tiny, so start with the functions that many tasks enter together, not with a rewrite. Fill static caches and lazy tables on the main thread before the tasks start: a table that each task fills when it finds it empty is a race of its own.",
    check: "A crash dump with address 0 as instruction pointer on a worker thread and a clean log point here; a crash on the main thread inside the graphics driver does not. A rare race is not disproved by a few good runs: at 1 crash in 12 runs, 20 good runs in a row still happen about 1 time in 6.",
  },
};

// The rule families keep their topics next to their rules.
Object.assign(EXPLAIN, AUDIO, MATERIALS, ENVIRONMENT, CANVAS, PHYSICS, LOADTIME, TARGETS, RUNTIME, EXPORT);
Object.assign(EXPLAIN, WEBTARGET);
Object.assign(EXPLAIN, HOTPATH, BODIES, PARTICLES, UI, FONTS, APP, ANIMATION, DISPLAY);

/**
 * The topic name for a topic or a finding id, or null: the one lookup behind optimizer_explain and the explain
 * resources. In order: a topic name; an id a topic lists exactly (the first topic that lists it); the longest prefix
 * entry (one ending in "/", such as "live/") the id starts with, across all topics; then the loose match
 * optimizer_explain always had (a listed id the key starts with, or a topic name inside the key). A prefix entry
 * therefore beats a topic name that merely occurs in the id: physics/continuous-cd-on-many is physics-at-scale.
 */
export function resolveExplain(key) {
  const k = String(key ?? "").trim().toLowerCase();
  if (!k) return null;
  if (Object.hasOwn(EXPLAIN, k)) return k;
  const topics = Object.entries(EXPLAIN);
  const exact = topics.find(([, e]) => e.findings?.includes(k));
  if (exact) return exact[0];
  let prefix = null;
  for (const [topic, e] of topics) {
    for (const f of e.findings ?? []) if (f.endsWith("/") && k.startsWith(f) && f.length > (prefix?.length ?? 0)) prefix = { topic, length: f.length };
  }
  if (prefix) return prefix.topic;
  return topics.find(([topic, e]) => e.findings?.some((f) => k.startsWith(f)) || k.includes(topic))?.[0] ?? null;
}
