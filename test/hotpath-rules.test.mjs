// Per-frame script rules of src/analyze/hotpath.mjs: each fires on the pattern and stays quiet on the near miss.
import { test } from "node:test";
import assert from "node:assert/strict";
import { call } from "./helpers.mjs";
import { project, audit, ids, find, scene, withProjects } from "./fixture.mjs";

const game = (script, extra = {}) => project({ files: { "main.tscn": scene(""), "game.gd": script, ...extra } });

test("queue_redraw() every frame is reported when _draw does real work, not when it is guarded or _draw is trivial", () => {
  const heavyDraw = "func _draw():\n\tfor p in points:\n\t\tdraw_circle(p, 4.0, Color.WHITE)\n";
  const bad = game(`extends Node2D\nvar points: Array[Vector2] = []\nfunc _process(delta: float) -> void:\n\tqueue_redraw()\n${heavyDraw}`);
  const guarded = game(`extends Node2D\nvar points: Array[Vector2] = []\nvar dirty := false\nfunc _process(delta: float) -> void:\n\tif dirty:\n\t\tdirty = false\n\t\tqueue_redraw()\n${heavyDraw}`);
  const trivial = game("extends Node2D\nfunc _process(delta: float) -> void:\n\tqueue_redraw()\nfunc _draw():\n\tdraw_line(Vector2.ZERO, Vector2.ONE, Color.RED)\n");
  const other = game(`extends Node2D\nvar points: Array[Vector2] = []\n@onready var chart: Node2D = $Chart\nfunc _process(delta: float) -> void:\n\tchart.queue_redraw()\n${heavyDraw}`);
  const setter = game(`extends Node2D\nvar points: Array[Vector2] = []:\n\tset(v):\n\t\tpoints = v\n\t\tqueue_redraw()\n${heavyDraw}`);
  withProjects([bad, guarded, trivial, other, setter], () => {
    const f = find(audit(bad.dir), "script/queue-redraw-every-frame");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "low");
    assert.deepEqual(f.evidence.map((e) => [e.file, e.line, e.func]), [["game.gd", 4, "_process"]]);
    assert.equal(f.evidence[0].draw_loops, true);
    assert.equal(f.metric.places, 1);
    for (const p of [guarded, trivial, other, setter]) assert.ok(!ids(audit(p.dir)).includes("script/queue-redraw-every-frame"), p.dir);
  });
});

test("a RichTextLabel rebuilt every frame is reported; an untyped receiver, a guarded call and text = are not", () => {
  const bad = game("extends Control\n@onready var log_box: RichTextLabel = $Log\nvar fps := 0\nfunc _process(_delta: float) -> void:\n\tlog_box.clear()\n\tlog_box.append_text(\"[b]%d[/b]\" % fps)\n");
  const own = game("extends RichTextLabel\nfunc _process(_delta: float) -> void:\n\tclear()\n\tappend_text(str(Engine.get_frames_per_second()))\n");
  const guarded = game("extends Control\n@onready var log_box: RichTextLabel = $Log\nvar fps := 0\nvar last := -1\nfunc _process(_delta: float) -> void:\n\tif fps != last:\n\t\tlast = fps\n\t\tlog_box.clear()\n\t\tlog_box.append_text(str(fps))\n");
  const array = game("extends Node\nvar queue: Array[int] = []\nfunc _process(_delta: float) -> void:\n\tqueue.clear()\n");
  const text = game("extends Control\n@onready var log_box: RichTextLabel = $Log\nfunc _process(_delta: float) -> void:\n\tlog_box.text = str(Engine.get_frames_per_second())\n");
  withProjects([bad, own, guarded, array, text], () => {
    const f = find(audit(bad.dir), "script/richtext-set-every-frame");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "medium");
    assert.deepEqual(f.evidence.map((e) => [e.line, e.call]), [[5, "clear"], [6, "append_text"]]);
    assert.equal(find(audit(own.dir), "script/richtext-set-every-frame").metric.places, 2);
    for (const p of [guarded, array, text]) assert.ok(!ids(audit(p.dir)).includes("script/richtext-set-every-frame"), p.dir);
    // `text =` each frame is the existing rule's, reported once.
    const r = audit(text.dir);
    assert.ok(ids(r).includes("script/text-set-every-frame"));
    assert.ok(!ids(audit(bad.dir)).includes("script/text-set-every-frame"));
  });
});

test("untyped arithmetic in a hot loop is reported with its variables; typed, inferred, small and cold loops are quiet", () => {
  const body = (decl, param, loop) => `extends Node2D\n${decl}\nvar enemies = []\nfunc _physics_process(delta):\n\t_step(delta)\nfunc _step(${param}):\n\t${loop}\n\t\tvar d = e.position.x - 4.0\n\t\ttotal += d * dt\n\t\te.position.x += speed * dt\n`;
  const bad = game(body("var speed = 5.0\nvar total = 0.0", "dt", "for e in enemies:"));
  const typed = game(body("var speed: float = 5.0\nvar total := 0.0", "dt: float", "for e: Node2D in enemies:").replace("var enemies = []", "var enemies: Array[Node2D] = []").replace("var d = ", "var d := "));
  const small = game(body("var speed = 5.0\nvar total = 0.0", "dt", "for e in enemies:").replace("for e in enemies:", "for i in 4:").replace(/\be\./g, "self."));
  const cold = game(body("var speed = 5.0\nvar total = 0.0", "dt", "for e in enemies:").replace("_physics_process(delta)", "_ready()").replace("_step(delta)", "_step(0.1)"));
  const strings = game("extends Node\nvar names = []\nvar prefix = \"a\"\nfunc _process(_delta: float) -> void:\n\tfor n in 100:\n\t\tvar s = prefix + \"x\"\n\t\tprint_debug(\"%s\" % s)\n\t\tnames.append(s)\n");
  // `delta` of an engine callback is not counted: two lines with a member are below the threshold of three.
  const callback = game("extends Node2D\nvar speed = 5.0\nvar xs: Array[float] = []\nfunc _process(delta):\n\tfor i in xs.size():\n\t\txs[i] += delta\n\t\txs[i] += speed * delta\n\t\txs[i] -= speed\n");
  withProjects([bad, typed, small, cold, strings, callback], () => {
    assert.ok(!ids(audit(callback.dir)).includes("script/untyped-hot-loop"));
    const f = find(audit(bad.dir), "script/untyped-hot-loop");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "low");
    assert.equal(f.metric.places, 3);
    assert.deepEqual(f.evidence.map((e) => e.line), [9, 10, 11]);
    assert.deepEqual(f.evidence[1].variables.sort(), ["d", "dt", "total"]);
    assert.equal(f.evidence[0].func, "_step");
    assert.equal(f.evidence[0].via, "called from a per-frame function");
    for (const p of [typed, small, cold, strings]) assert.ok(!ids(audit(p.dir)).includes("script/untyped-hot-loop"), p.dir);
  });
});

test("a scene instantiated on every frame without a pool is reported; a guarded, pooled or freeing script is not", () => {
  const head = "extends Node2D\nconst Bullet := preload(\"res://bullet.tscn\")\n";
  const files = { "bullet.tscn": scene("") };
  const bad = game(`${head}func _process(_delta: float) -> void:\n\tvar b := Bullet.instantiate()\n\tadd_child(b)\n`, files);
  const guarded = game(`${head}func _process(_delta: float) -> void:\n\tif Input.is_action_just_pressed("fire"):\n\t\tvar b := Bullet.instantiate()\n\t\tadd_child(b)\n`, files);
  const pooled = game(`${head}var pool: Array[Node] = []\nfunc _process(_delta: float) -> void:\n\tvar b := Bullet.instantiate() if pool.is_empty() else pool.pop_back()\n\tadd_child(b)\n`, files);
  const churn = game(`${head}var last: Node\nfunc _process(_delta: float) -> void:\n\tif last:\n\t\tlast.queue_free()\n\tlast = Bullet.instantiate()\n\tadd_child(last)\n`, files);
  withProjects([bad, guarded, pooled, churn], () => {
    const f = find(audit(bad.dir), "script/instantiate-in-frame-no-pool");
    assert.ok(f, "finding expected");
    assert.equal(f.severity, "medium");
    assert.deepEqual(f.evidence.map((e) => [e.file, e.line]), [["game.gd", 4]]);
    for (const p of [guarded, pooled, churn]) assert.ok(!ids(audit(p.dir)).includes("script/instantiate-in-frame-no-pool"), p.dir);
    // Spawn and free on a per-frame path stays with the churn rule: one finding, not two.
    assert.ok(ids(audit(churn.dir)).includes("script/spawn-free-churn"));
  });
});

test("every new script finding has an explain topic that says what to change", () => {
  for (const id of ["script/queue-redraw-every-frame", "script/richtext-set-every-frame", "script/untyped-hot-loop", "script/instantiate-in-frame-no-pool"]) {
    const e = call("optimizer_explain", { topic: id });
    assert.ok(e.title && e.findings.includes(id), id);
    assert.match(e.text, /What to change/, id);
  }
});
