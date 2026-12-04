// Physics body rules read from the scenes: contact monitoring on many rigid bodies and concave (trimesh) shapes
// on bodies that move. Facts from the Godot 4.7 class reference: RigidBody3D/RigidBody2D contact_monitor and
// max_contacts_reported (both off and 0 by default), ConcavePolygonShape3D/2D ("intended to work with static
// CollisionShape nodes ... will likely not behave well for CharacterBodys or RigidBodys in a mode other than
// Static", "the slowest collision shape to check collisions against").
import { rootScenes, expanded, worldOf, parentPath, byFile, numberOr } from "./scenes.mjs";

/** Thresholds: monitored bodies in one scene tree, or reported contact slots over at least `fewBodies` bodies. */
export const CONTACTS = { bodies: 32, slots: 512, fewBodies: 8 };
const RIGID = new Set(["RigidBody3D", "RigidBody2D", "VehicleBody3D"]);
const MOVING = new Set(["RigidBody3D", "VehicleBody3D", "CharacterBody3D", "AnimatableBody3D", "RigidBody2D", "CharacterBody2D", "AnimatableBody2D"]);
const CONCAVE = new Set(["ConcavePolygonShape3D", "ConcavePolygonShape2D"]);
const FREEZE_MODE_STATIC = 0;

/** Triangles (3D: 3 vertices of 3 floats) or segments (2D: 2 points of 2 floats) of a concave shape section. */
function faces(shape) {
  const raw = shape.section?.rawOf(shape.type === "ConcavePolygonShape3D" ? "data" : "segments");
  if (!raw) return null;
  const inner = raw.slice(raw.indexOf("(") + 1, raw.lastIndexOf(")")).trim();
  if (!inner) return 0;
  return Math.floor(inner.split(",").length / (shape.type === "ConcavePolygonShape3D" ? 9 : 4));
}

export function analyze(project, ctx = {}) {
  const out = [];
  const world = worldOf(project, ctx);
  for (const scene of rootScenes(project, world)) {
    const { nodes, byPath } = expanded(world, scene);
    const add = (f) => out.push({ scene, ...f });

    // ---- contact monitoring on many bodies --------------------------------------------------------------------
    const monitored = [];
    for (const n of nodes) {
      if (!RIGID.has(n.type) || n.get("contact_monitor") !== true) continue;
      const max = numberOr(n.get("max_contacts_reported"), 0);
      if (max >= 1) monitored.push({ ...n, max });
    }
    const slots = monitored.reduce((a, n) => a + n.max, 0);
    if (monitored.length >= CONTACTS.bodies || (monitored.length >= CONTACTS.fewBodies && slots >= CONTACTS.slots)) {
      const instancedScenes = new Map();
      for (const n of monitored) if (n.depth > 0) instancedScenes.set(n.scene, (instancedScenes.get(n.scene) ?? 0) + 1);
      const top = [...instancedScenes.entries()].sort((a, b) => b[1] - a[1])[0];
      add({
        id: "physics/contact-monitor-many",
        severity: monitored.length >= 200 || slots >= 4096 ? "medium" : "low",
        category: "physics",
        title: `${monitored.length} rigid bodies monitor contacts (${slots} contact slots in all)`,
        detail:
          "With contact_monitor on, the physics server records up to max_contacts_reported contacts for the body on every step, and the body compares them with the last step's on the main thread to emit body_entered, body_exited and the shape signals. That is work per body per physics tick whether or not anything listens, and it grows with max_contacts_reported." +
          (top ? ` Most of them come from ${top[0]}, placed ${top[1]} times.` : "") +
          " Keep contact monitoring for the few bodies whose script uses the signals or get_colliding_bodies() (the player, projectiles), with max_contacts_reported as low as the script needs (1 to 4 is usual); turn contact_monitor off on props, debris and crates, or detect hits with one Area on the thing that cares.",
        evidence: byFile(monitored, 10, (n) => ({ max_contacts_reported: n.max })),
        metric: { bodies: monitored.length, contact_slots: slots },
        fix: null,
        risk: "gameplay",
      });
    }

    // ---- concave shapes on bodies that move ---------------------------------------------------------------------
    const concave = [];
    for (const n of nodes) {
      if (n.type !== "CollisionShape3D" && n.type !== "CollisionShape2D") continue;
      if (n.get("disabled") === true) continue;
      const shape = n.ref("shape");
      if (!shape || !CONCAVE.has(shape.type)) continue;
      const body = byPath.get(parentPath(n.path) ?? "");
      if (!body || !MOVING.has(body.type)) continue;
      // A frozen rigid body in the static freeze mode is a static body: the case the class reference allows.
      if (RIGID.has(body.type) && body.get("freeze") === true && numberOr(body.get("freeze_mode"), FREEZE_MODE_STATIC) === FREEZE_MODE_STATIC) continue;
      concave.push({ ...n, body: body.type, faces: faces(shape) });
    }
    if (concave.length) {
      const dynamic = concave.filter((c) => c.body.startsWith("RigidBody") || c.body === "VehicleBody3D").length;
      const total = concave.reduce((a, c) => a + (c.faces ?? 0), 0);
      add({
        id: "physics/concave-on-moving-body",
        severity: dynamic ? "medium" : "low",
        category: "physics",
        title: `${concave.length} concave (trimesh) collision shape${concave.length === 1 ? "" : "s"} on bodies that move`,
        detail:
          "A ConcavePolygonShape is a hollow soup of triangles. Godot's class reference: it is meant for static bodies and \"will likely not behave well for CharacterBodys or RigidBodys in a mode other than Static\", and it is the slowest shape to test. Two concave shapes do not collide with each other at all, a rigid body with one has no volume for its inertia, and small fast bodies pass through. " +
          (dynamic ? `${dynamic} of these are on rigid bodies. ` : "") +
          "Replace the shape with primitives (box, capsule, sphere) or with convex shapes: select the MeshInstance3D and use Mesh > Create Collision Shape > Simplified Convex or Multiple Convex (convex decomposition), or in 2D set the CollisionPolygon2D build mode to Solids. Keep trimesh for level geometry on a StaticBody. This is a different finding from world/many-trimesh-colliders, which counts trimesh shapes in a world whatever body they are on.",
        evidence: concave.slice(0, 10).map((c) => ({ file: c.scene, node: c.path, body: c.body, ...(c.faces !== null ? { faces: c.faces } : {}) })),
        metric: { shapes: concave.length, on_rigid_bodies: dynamic, faces: total },
        fix: null,
        risk: "gameplay",
      });
    }
  }
  return out;
}

export const EXPLAIN = {
  "contact-monitoring": {
    title: "Contact monitoring on rigid bodies",
    findings: ["physics/contact-monitor-many"],
    text: `RigidBody3D and RigidBody2D report collisions only when contact_monitor is true and max_contacts_reported is above 0 (both are off by default). Then, on every physics tick, the server copies up to max_contacts_reported contacts into the body's state and the body walks them against the last tick's to emit body_entered, body_exited, body_shape_entered and body_shape_exited: per body, per tick, on the main thread, and awake bodies in a pile each report several contacts. The audit reports it from ${CONTACTS.bodies} monitored bodies in one scene tree (instanced scenes counted once per placement), or from ${CONTACTS.slots} contact slots over at least ${CONTACTS.fewBodies} bodies. What to change: open the scene named in the evidence, select the body, and (1) if no script connects its body_entered signal or calls get_colliding_bodies(), turn contact_monitor off; (2) otherwise lower max_contacts_reported to what the script reads (1 for "did I hit something", 4 for a few distinct hits); (3) for pickups and triggers use an Area on the one object that needs to know, instead of monitoring every body.`,
    check: "optimizer_bench: timing.physics_ms and monitors.physics_active_objects at the same station before and after; play the collisions the game reacts to (damage, sounds) and check they still fire.",
  },
  "concave-shapes": {
    title: "Concave (trimesh) shapes on moving bodies",
    findings: ["physics/concave-on-moving-body"],
    text: "ConcavePolygonShape3D (what Create Trimesh Collision makes) and ConcavePolygonShape2D are hollow: triangles or segments without an inside. The engine supports them on static bodies. On a RigidBody3D, VehicleBody3D, CharacterBody3D or AnimatableBody3D the class reference says they will likely not behave well: concave against concave is never tested, so such a body falls through trimesh level geometry; depenetration has no volume to work with; and every test against the shape walks its triangles. What to change: delete the CollisionShape named in the evidence and add (1) one or more primitive shapes that approximate the object, the cheapest and most stable; or (2) convex shapes from the mesh: select the MeshInstance3D, Mesh menu, Create Collision Shape, then Simplified Convex (one hull) or Multiple Convex (a decomposition); in a model's import settings set Physics > Shape Type to Decomposed Convex or Simple Convex for the mesh. In 2D set CollisionPolygon2D.build_mode to Solids. A rigid body that is frozen in the static freeze mode is left out. world/many-trimesh-colliders is the count of trimesh shapes in a world; this finding is about the body they sit on.",
    check: "Run the scene: the body should rest on trimesh ground instead of falling through, and optimizer_bench's timing.physics_ms should drop where many of these bodies are awake.",
  },
};
