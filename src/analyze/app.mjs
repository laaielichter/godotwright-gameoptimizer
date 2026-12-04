// Settings advisors about how the game runs rather than how it renders: input accumulation, low processor mode for
// applications, very high physics tick rates and an uncapped frame rate on phones. Checked against the Godot 4.7
// class reference: Input.use_accumulated_input (default true; there is no project setting for it in Godot 4, it is
// set from code), application/run/low_processor_mode (default false), physics/common/physics_ticks_per_second
// (default 60), application/run/max_fps (default 0 = no cap). The existing settings/high-physics-tick (above 60
// ticks with interpolation on, in 3D) and settings/uncapped-fps (V-Sync off and no cap, in 3D) are left alone:
// these rules stay quiet where those report.
import { scanScript } from "../godot/gdscript.mjs";
import { gameScenes, worldOf, isControl, numberOr } from "./scenes.mjs";

export const APP = { ticks: 120, controlScenes: 5 };
const SKIP_FILES = /(^|\/)(addons|tests?|qa|tools|gut|gdunit4?)\//;
const ACCUMULATE_OFF = /\bInput\s*\.\s*(?:use_accumulated_input\s*=\s*false\b|set_use_accumulated_input\s*\(\s*false\s*\))/;
const ACCUMULATE_ON = /\bInput\s*\.\s*(?:use_accumulated_input\s*=(?!=)\s*(?!false\b)\S|set_use_accumulated_input\s*\(\s*(?!false\b)\S)/;
// Node classes a game has and a tool does not.
const GAME_NODE = /^(?:Sprite2D|AnimatedSprite2D|TileMap|TileMapLayer|Camera2D|Camera3D|CharacterBody[23]D|RigidBody[23]D|Area[23]D|StaticBody[23]D|GPUParticles[23]D|CPUParticles[23]D|Parallax\w*|NavigationAgent[23]D|AnimationTree|Path2D|Line2D|PointLight2D|MeshInstance3D)$/;

export function analyze(project, ctx = {}) {
  const out = [];
  const cur = (path) => project.setting(path);
  const scripts = project.ext(".gd").filter((f) => !SKIP_FILES.test(f));

  // ---- input accumulation turned off --------------------------------------------------------------------------------
  const off = [];
  let turnedBackOn = false;
  for (const f of scripts) {
    const text = project.text(f);
    if (!text || !/accumulated_input/.test(text)) continue;
    for (const l of scanScript(text).lines) {
      if (ACCUMULATE_ON.test(l.code)) turnedBackOn = true;
      if (ACCUMULATE_OFF.test(l.code)) off.push({ file: f, line: l.n, func: l.func ?? null, code: l.raw.trim().slice(0, 140) });
    }
  }
  if (off.length && !turnedBackOn) {
    out.push({
      id: "settings/input-accumulation-off",
      severity: "low",
      category: "scripts",
      title: "Input accumulation is turned off and never turned back on",
      detail: "With Input.use_accumulated_input on (the default) Godot merges the mouse-motion and touch-drag events of one frame into one event. Off, _input and _unhandled_input run for every event the device sends: a 1000 Hz mouse or a 240 Hz touch screen calls every input handler in the tree several times per frame (many times when the frame rate drops), and each call walks the tree. That is intended while the player draws a freehand line or for aim that needs every sample; nothing else gains from it. Turn it off only while that mode is active and back on afterwards (Input.use_accumulated_input = true), and keep the handlers that see the events short. No script in this project turns it back on.",
      evidence: off.slice(0, 10),
      metric: { places: off.length },
      fix: null,
      risk: "code",
    });
  }

  // ---- low processor mode for an application --------------------------------------------------------------------------
  if (ctx.is3d === false && cur("application/run/low_processor_mode") !== true && !scripts.some((f) => /low_processor_usage_mode/.test(project.text(f) ?? ""))) {
    const world = worldOf(project, ctx);
    let controlRoots = 0;
    let gameNodes = 0;
    let scenes = 0;
    for (const f of gameScenes(project)) {
      const sc = world.scene(f);
      if (!sc?.nodes.root) continue;
      scenes++;
      const root = sc.nodes.root;
      if (isControl({ type: root.type ?? "", get: (k) => root.section.get(k) })) controlRoots++;
      for (const n of sc.nodes.list) if (n.type && GAME_NODE.test(n.type)) gameNodes++;
    }
    const perFrame = scripts.filter((f) => /^\s*func\s+_(?:physics_)?process\s*\(/m.test(project.text(f) ?? "")).length;
    const main = project.mainScene ? world.scene(project.mainScene)?.nodes.root : null;
    const mainIsControl = !!main && isControl({ type: main.type ?? "", get: (k) => main.section.get(k) });
    if (mainIsControl && gameNodes === 0 && perFrame === 0 && controlRoots >= APP.controlScenes && controlRoots === scenes) {
      out.push({
        id: "settings/low-processor-mode",
        severity: "info",
        category: "settings",
        title: "This project looks like an application, and it redraws every frame",
        detail: `All ${scenes} scenes are Control trees, no script has a _process or _physics_process and there are no game nodes (sprites, bodies, cameras, particles): a tool or a menu-driven app. By default Godot still renders every frame at the screen's refresh rate. With application/run/low_processor_mode on it redraws only when something changed and sleeps in between (application/run/low_processor_mode_sleep_usec, default 6900), which is what keeps a laptop cool and a phone's battery alive. Do not turn it on for a game: animations that do not mark the canvas as changed would stall, and frame pacing gets uneven.`,
        evidence: [{ setting: "application/run/low_processor_mode", now: cur("application/run/low_processor_mode") ?? null, set: true, control_scenes: controlRoots }],
        metric: { control_scenes: controlRoots },
        fix: null,
        risk: "none",
      });
    }
  }

  // ---- a very high physics tick rate --------------------------------------------------------------------------------
  const ticks = numberOr(cur("physics/common/physics_ticks_per_second"), 60);
  // settings/high-physics-tick already reports a 3D project that has interpolation on.
  const reportedElsewhere = ctx.is3d !== false && cur("physics/common/physics_interpolation") === true;
  if (ticks > APP.ticks && !reportedElsewhere) {
    out.push({
      id: "settings/physics-ticks-high",
      severity: ticks >= 240 ? "medium" : "low",
      category: "physics",
      title: `${ticks} physics ticks per second`,
      detail: `Every tick runs the physics step and every _physics_process in the game: at ${ticks} ticks that is ${Math.round((ticks / 60) * 10) / 10} times the work of the default 60, on the main thread, at any frame rate, and when a frame takes longer than ${Math.round(1000 / ticks * 10) / 10} ms several ticks run inside it. Above ${APP.ticks} is rarely needed: tunnelling is what continuous_cd on the few fast bodies is for, and smooth motion on fast screens is what physics/common/physics_interpolation is for (then 60 ticks look smooth at any refresh rate). Lower physics/common/physics_ticks_per_second to 60 or 120 and turn interpolation on; keep a high rate only for a simulation that is unstable below it.`,
      evidence: [{ setting: "physics/common/physics_ticks_per_second", now: ticks, set: 60 }],
      metric: { ticks },
      fix: null,
      risk: "gameplay",
    });
  }

  // ---- no frame cap on a phone ------------------------------------------------------------------------------------
  if (ctx.target === "mobile") {
    const cap = numberOr(cur("application/run/max_fps.mobile"), numberOr(cur("application/run/max_fps"), 0));
    const vsync = numberOr(cur("display/window/vsync/vsync_mode"), 1);
    const inCode = scripts.some((f) => /\bEngine\s*\.\s*(?:max_fps\b|set_max_fps\s*\()/.test(project.text(f) ?? ""));
    // V-Sync off and no cap in a 3D project is settings/uncapped-fps.
    const reported = ctx.is3d !== false && vsync === 0 && cap === 0;
    if (cap === 0 && !inCode && !reported && cur("application/run/low_processor_mode") !== true) {
      out.push({
        id: "settings/max-fps-uncapped-mobile",
        severity: "low",
        category: "settings",
        title: "No frame-rate cap on a phone build",
        detail: `application/run/max_fps is 0 and no script sets Engine.max_fps, so the game renders as fast as ${vsync === 0 ? "the device can (V-Sync is off)" : "the screen refreshes: 90, 120 or 144 times per second on current phones"}. On a phone the frame rate is paid in battery and heat, and a hot device throttles its CPU and GPU until the game stutters. Cap it: set application/run/max_fps.mobile = 60 (a feature override: desktop builds keep their own value), or 30 for slow-paced games, and offer the higher rate as a player setting through Engine.max_fps.`,
        evidence: [{ setting: "application/run/max_fps", now: 0, set: 60, vsync_mode: vsync }],
        metric: { max_fps: 0 },
        fix: null,
        risk: "none",
      });
    }
  }
  return out;
}

export const EXPLAIN = {
  "input-accumulation": {
    title: "Input accumulation",
    findings: ["settings/input-accumulation-off"],
    text: "Input.use_accumulated_input (true by default) merges similar input events of one frame, so handlers run at most once per frame per kind of event. Godot 4 has no project setting for it: it is turned off from code (Input.use_accumulated_input = false or Input.set_use_accumulated_input(false)). Off, every mouse-motion and drag event the OS delivers reaches _input, _gui_input and _unhandled_input: with a high-polling-rate mouse that is many calls per frame, and more per frame the slower the game runs. It is the right choice while drawing freehand lines and for aim that integrates every sample. The audit reports a script that turns it off when no script turns it back on. What to change: turn it off when the drawing or aiming mode starts and on again when it ends; if it must stay off, make sure no _input handler does heavy work per event (collect the samples, act on them once in _process).",
    check: "optimizer_bench: timing.script_ms while moving the mouse fast, before and after. Drawing and aiming must feel the same.",
  },
  "low-processor-mode": {
    title: "Low processor mode for applications and tools",
    findings: ["settings/low-processor-mode"],
    text: `application/run/low_processor_mode (OS.low_processor_usage_mode at run time) makes Godot redraw only when something on screen changed and sleep between checks (application/run/low_processor_mode_sleep_usec). For a tool, a launcher or a menu-only app that is most of the time: near-zero CPU and GPU use while idle. For a game it is wrong: frames are no longer evenly paced. The audit only suggests it (severity info) when the project has no 3D, its main scene and every scene are Control trees (at least ${APP.controlScenes}), no scene holds a game node and no script has a per-frame callback or sets the mode itself. What to change: Project Settings > Application > Run > Low Processor Mode on. Animated parts (a spinner, a video) still redraw while they play.`,
    check: "Watch the process in the OS task manager while the window is idle: CPU and GPU use should fall to near zero, and input should still feel immediate.",
  },
  "tick-rate-and-frame-cap": {
    title: "Physics tick rate and frame caps",
    findings: ["settings/physics-ticks-high", "settings/max-fps-uncapped-mobile"],
    text: `physics/common/physics_ticks_per_second sets how often the physics step and every _physics_process run, independent of the frame rate. The audit reports more than ${APP.ticks} (settings/physics-ticks-high); a 3D project with interpolation on is reported from 61 as settings/high-physics-tick instead. What to change: set it to 60 (or 120 for fast vehicles), turn physics/common/physics_interpolation on for smooth motion on fast screens (the physics fix turns interpolation on), and use continuous_cd on the few bodies that tunnel. settings/max-fps-uncapped-mobile is reported only for the mobile target when application/run/max_fps (or its .mobile override) is 0, no script sets Engine.max_fps and low processor mode is off: phones refresh at 90 to 144 Hz and pay for every frame in battery and heat. What to change: add application/run/max_fps.mobile = 60 to project.godot (Project Settings > Application > Run > Max FPS, then Add Override for mobile), and expose 30/60/120 as a player option. V-Sync off with no cap in a 3D project is settings/uncapped-fps.`,
    check: "optimizer_bench before and after: timing.physics_ms and the physics steps per frame for the tick rate; for the cap, the frame time should sit at the cap's interval and the device should stay cooler over a ten-minute session.",
  },
};
