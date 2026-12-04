// Particle rules that read each system's own settings: a visibility box the particles leave, a visibility rect or
// box so large the system is never culled, and heavy CPUParticles where the renderer runs GPU particles. They are
// the lower-threshold companions of world/heavy-particles (2000 or more particles in a 3D world), which they leave
// alone. Facts from the Godot 4.7 class reference: GPUParticles3D.visibility_aabb defaults to AABB(-4, -4, -4, 8,
// 8, 8) ("the region which needs to be visible on screen for the particle system to be active"),
// GPUParticles2D.visibility_rect to Rect2(-100, -100, 200, 200); ParticleProcessMaterial gravity defaults to
// (0, -9.8, 0), initial_velocity_max to 0, emission_sphere_radius and emission_box_extents to 1.
import { rootScenes, expanded, worldOf, byFile, vec, numberOr } from "./scenes.mjs";
import { targetRenderer } from "./targets.mjs";

/** Thresholds. reach: metres a particle travels from the node before a default 8 m box (4 m each way) is reported. */
export const PARTICLES = { reach: 8, hugeAabb: 1000, hugeRectScreens: 8, cpuAmount: 500, heavy: 2000 };
const SHAPE = { sphere: 1, sphereSurface: 2, box: 3, ring: 6 };

/** How far from the node a particle of this ParticleProcessMaterial can get in `lifetime` seconds, in metres; null when it cannot be read. */
function reach(mat, lifetime) {
  const s = mat?.section;
  if (!s || mat.type !== "ParticleProcessMaterial") return null;
  const shape = numberOr(s.get("emission_shape"), 0);
  let extent = 0;
  if (shape === SHAPE.sphere || shape === SHAPE.sphereSurface) extent = numberOr(s.get("emission_sphere_radius"), 1);
  else if (shape === SHAPE.box) extent = Math.max(...(vec(s.get("emission_box_extents"), "Vector3", 3) ?? [1, 1, 1]).map(Math.abs));
  else if (shape === SHAPE.ring) extent = numberOr(s.get("emission_ring_radius"), 2);
  else if (shape !== 0) return null; // points or a custom shape: positions come from a texture
  const speed = Math.abs(numberOr(s.get("initial_velocity_max"), 0));
  const g = vec(s.get("gravity"), "Vector3", 3) ?? [0, -9.8, 0];
  return extent + speed * lifetime + 0.5 * Math.hypot(...g) * lifetime * lifetime;
}

const round = (n) => Math.round(n * 10) / 10;

export function analyze(project, ctx = {}) {
  const out = [];
  const world = worldOf(project, ctx);
  const gpuRenderer = targetRenderer(project, ctx.target ?? "desktop") !== "gl_compatibility";
  const viewW = numberOr(project.setting("display/window/size/viewport_width"), 1152);
  const hugeRect = Math.max(10000, viewW * PARTICLES.hugeRectScreens);
  for (const scene of rootScenes(project, world)) {
    const { nodes } = expanded(world, scene);
    const add = (f) => out.push({ scene, ...f });
    const small = [];
    const huge = [];
    const cpu = [];
    for (const n of nodes) {
      if (n.get("visible") === false) continue;
      if (n.type === "GPUParticles3D") {
        const box = vec(n.get("visibility_aabb"), "AABB", 6);
        const custom = n.get("custom_aabb") !== undefined;
        const lifetime = numberOr(n.get("lifetime"), 1);
        if (box && !custom && Math.max(box[3], box[4], box[5]) >= PARTICLES.hugeAabb) huge.push({ ...n, size: `${round(box[3])} x ${round(box[4])} x ${round(box[5])} m` });
        else if (box && !custom && Math.min(box[3], box[4], box[5]) <= 0) small.push({ ...n, box: "zero size", why: "visibility_aabb has no volume" });
        else if (!box && !custom) {
          const r = reach(n.ref("process_material"), lifetime);
          if (r !== null && r >= PARTICLES.reach) small.push({ ...n, box: "default (4 m each way)", reach_m: round(r) });
        }
      } else if (n.type === "GPUParticles2D") {
        const rect = vec(n.get("visibility_rect"), "Rect2", 4);
        if (rect && Math.max(rect[2], rect[3]) >= hugeRect) huge.push({ ...n, size: `${Math.round(rect[2])} x ${Math.round(rect[3])} px` });
      } else if (n.type === "CPUParticles3D" || n.type === "CPUParticles2D") {
        const amount = numberOr(n.get("amount"), 8);
        if (n.get("emitting") === false || amount < PARTICLES.cpuAmount) continue;
        if (n.type === "CPUParticles3D" && amount >= PARTICLES.heavy) continue; // world/heavy-particles
        cpu.push({ ...n, amount });
      }
    }
    if (small.length) {
      add({
        id: "particles/missing-visibility-aabb",
        severity: "low",
        category: "particles",
        title: `${small.length} GPUParticles3D ${small.length === 1 ? "system has" : "systems have"} a visibility box the particles leave`,
        detail: "A GPUParticles3D is drawn and simulated only while its visibility_aabb is on screen, and the box is not computed from the particles: the default is 8 m around the node (4 m each way). These systems emit, throw or drop their particles further than that (reach_m: emission shape + initial velocity x lifetime + gravity over the lifetime, from the process material), or have a box with no volume. When the node's box leaves the view the whole effect vanishes while its particles are still on screen, and it restarts when the box comes back. Select the node and use GPUParticles3D > Generate AABB in the editor's toolbar, or set visibility_aabb to cover the reach.",
        evidence: small.slice(0, 10).map((n) => ({ file: n.scene, node: n.path, box: n.box, ...(n.reach_m !== undefined ? { reach_m: n.reach_m } : {}) })),
        metric: { systems: small.length },
        fix: null,
        risk: "visual",
      });
    }
    if (huge.length) {
      add({
        id: "particles/huge-visibility-rect",
        severity: "low",
        category: "particles",
        title: `${huge.length} particle ${huge.length === 1 ? "system has" : "systems have"} a visibility area so large it is never culled`,
        detail: `The visibility rect (2D) or box (3D) is what Godot culls a GPU particle system by. One of ${hugeRect} pixels or ${PARTICLES.hugeAabb} m or more is on screen from almost anywhere, so the system is simulated and drawn for the whole level even when none of its particles can be seen. Size the area to where the particles really go (Generate Visibility Rect or Generate AABB in the editor), and for weather that follows the camera attach a small system to the camera instead of covering the level.`,
        evidence: huge.slice(0, 10).map((n) => ({ file: n.scene, node: n.path, type: n.type, size: n.size })),
        metric: { systems: huge.length },
        fix: null,
        risk: "visual",
      });
    }
    if (cpu.length && gpuRenderer) {
      const total = cpu.reduce((a, n) => a + n.amount, 0);
      add({
        id: "particles/cpu-particles-heavy",
        severity: total >= 20000 ? "medium" : "low",
        category: "particles",
        title: `${cpu.length} CPUParticles ${cpu.length === 1 ? "system emits" : "systems emit"} ${PARTICLES.cpuAmount} particles or more (${total} in all)`,
        detail: `CPUParticles move every particle in a loop on the main thread and upload the result to the GPU each frame; they are meant for small effects and for devices without good GPU particle support. This project renders with ${targetRenderer(project, ctx.target ?? "desktop")}, where GPUParticles simulate on the GPU. Convert the large systems: select the node, then CPUParticles > Convert to GPUParticles in the editor's toolbar (it copies the settings into a ParticleProcessMaterial), and set a visibility box or rect that covers the effect.${cpu.some((n) => n.type === "CPUParticles3D") ? ` CPUParticles3D of ${PARTICLES.heavy} particles or more are reported as world/heavy-particles.` : ""}`,
        evidence: byFile(cpu, 10, (n) => ({ amount: n.amount })),
        metric: { systems: cpu.length, particles: total },
        fix: null,
        risk: "visual",
      });
    }
  }
  return out;
}

export const EXPLAIN = {
  particles: {
    title: "Particles: visibility boxes and CPU particles",
    findings: ["particles/"],
    text: `Godot culls a GPU particle system by a box you give it, not by where its particles are. GPUParticles3D.visibility_aabb defaults to 8 m around the node and GPUParticles2D.visibility_rect to 200 pixels around it. Too small and the effect pops out of existence while its particles are still in view (particles/missing-visibility-aabb: the audit estimates the reach from the ParticleProcessMaterial, emission shape + initial_velocity_max x lifetime + half of gravity x lifetime squared, and reports a default box from ${PARTICLES.reach} m of reach, or a box with no volume; a ShaderMaterial is not read). Too large and the system never stops simulating (particles/huge-visibility-rect: ${PARTICLES.hugeAabb} m or more in 3D, ${PARTICLES.hugeRectScreens} screens or 10000 pixels in 2D). What to change: select the node and use Generate AABB (3D) or Generate Visibility Rect (2D) in the toolbar above the viewport, which runs the effect and fits the area; check it against the largest spread the effect has in game. particles/cpu-particles-heavy lists CPUParticles of ${PARTICLES.cpuAmount} particles or more when the renderer for the target is Forward+ or Mobile: convert them with CPUParticles > Convert to GPUParticles. Under Compatibility the rule is quiet, since CPUParticles are often the deliberate choice there. world/heavy-particles keeps the systems of ${PARTICLES.heavy} particles or more in a 3D world. A system that is hidden (visible = false) or, for CPUParticles, not emitting in the scene file is not counted.`,
    check: "Fly past the effect with optimizer_bench (mode fly) or by hand: it should neither vanish at the screen edge nor show in the profiler when it is out of view. Compare timing.script_ms and the frame time at a station near the effects.",
  },
};
