# Hitches, pop-in and start-up

Three things a player notices and an average frame rate does not show. Each has a tool that measures it, names the
cause where the measurement supports one, and says so where it does not.

## Hitches: `optimizer_stutter`

```sh
gameoptimizer bench ./game --mode fly --frames 1000 --label fly
gameoptimizer stutter ./game --run fly
```

The probe times every part of every frame and writes them all down. `stutter` reads them; it runs nothing.

- **A hitch** is a frame over twice the median and at least 4 ms longer.
- **Its cause** is the part that holds at least half of the extra time: script, physics, or the draw (in which CPU
  rendering, the GPU and waiting are told apart). What changed in the same frame narrows it: pipelines compiled, 25
  nodes or more added or freed, resources loaded from files, a streamer at work, video memory that grew.
- **How sure**: `measured` (the part was timed), `likely` (the part was timed, and the event is what changed in that
  frame), or `none`. When no part holds half of the extra time the cause is `unknown`.
- **Rhythm**: hitches at an even distance come from a timer, and the report gives the period.
- **Lows and budgets**: the 1% low is 1000 / the mean of the slowest 1% of the frames. p99.9 and the 0.1% low need 1000
  frames and are left out below that.

Limits: headless runs draw nothing, so hitches from drawing cannot show. On a software renderer drawing time says
nothing about a GPU. Godot 4.3 does not count pipeline compiles. Only time inside the frame is split: a hitch from the
operating system is `unknown`.

## Pop-in: `optimizer_popin`

```sh
gameoptimizer popin ./game --speed 30                       # a car
gameoptimizer popin ./game --speed 30 --label after --baseline popin
```

A camera flies along the route at `--speed` metres per second. Every mesh is followed with the rules the engine culls
by: visible in the tree, camera layers, far plane, and the visibility range with its margins, fades and visibility
parents (`RendererSceneCull::_visibility_range_check`). An object **pops** when that changes between two frames while
its centre is in view in both and it is at least `--min-size` percent of the screen high (default 1). It does not count
when:

- something with nearly its centre and size takes its place (a LOD, a stand-in), or one mesh for a group;
- it fades (Forward+ with a fade mode and a margin; Mobile and Compatibility do not fade);
- opaque meshes hide it in both frames.

The game runs in real time while it flies, so loading threads get the time they have in play. When the machine cannot
keep up the report says by how much.

It computes from objects and does not look at pictures. That is why it needs no display and can name what popped; it is
also its limit. Nothing behind a MultiMesh, a see-through or shader material, or a very dense mesh is known to be
hidden, so such an object is listed although a player may not see it. Lights, shadows, particles, GridMap cells, the
importer's mesh LODs and instances made straight on the RenderingServer are not followed. A MultiMesh that code fills
is invisible to a headless run; `--headless false` follows it.

A world built from code has no scene file to make a route from: pass `--route` with at least two stations.

### An example: the blink in our own streamer

The first world the detector was tried on was the demo with the `partition` fix. It found that GOStreamer freed a chunk
before its stand-in had loaded: houses and trees vanished for a frame and came back. The same flight before and after
the correction:

| | before | after |
| --- | --- | --- |
| objects that vanished or appeared in view | 1072 and 1074 (two runs) | 0 |
| changes with a stand-in in place | 4 and 2 | 609 |

Measured with Godot 4.7.2, headless, on a demo world of 1,200 trees, 500 rocks and 150 houses on 1 km (`demo --trees
1200 --rocks 500 --houses 150 --lamps 60 --fences 300 --extent 1000 --texture-size 256`), 420 m backwards at 30 m/s.
To check the detector itself, eight frames around the largest change were rendered at 1280x720 with both versions
(Compatibility, llvmpipe) and compared: 285 pixels differed in the one frame the detector had named, 4 or fewer in the
others. The blink lasted one frame there; on a slower disk it lasts longer.

## Start-up: `optimizer_startup`

```sh
gameoptimizer startup ./game --runs 5
gameoptimizer startup ./game --runs 5 --until-scene world/world.tscn
gameoptimizer startup ./game --runs 5 --label after --baseline startup
```

| Phase | From | To |
| --- | --- | --- |
| engine | the process starts | what is left after the phases below |
| autoloads | loading them | the last autoload's `_ready` is done |
| main scene | loading it | its `_ready` is done and the first frame runs |
| first picture | the first frame | the first frame is drawn |
| streaming | the first picture | every GOStreamer has loaded what is in range |

Loading is timed by Godot (`--benchmark-file`, an editor binary), `_ready` by the probe. A phase that a run cannot have
is "not measured", never 0. Scene changes are listed with their time, so a boot scene, a menu and a world can be told
apart.

Limits: it runs the project folder with a debug build, not an exported pack. Files and shaders are in caches after the
first launch, and a tool cannot empty the operating system's file cache, so the first launch is reported apart and is
not called a cold start. Use it to compare before and after on one machine.
