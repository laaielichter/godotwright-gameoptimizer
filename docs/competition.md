# Other tools, and where this one fits

What other profilers and streaming addons say they do, and what that meant for this project. Looked up in December
2026; each row links its source. "Not stated" means the page does not say, not that the tool lacks it. Corrections are
welcome as an issue.

## Profilers and measuring

| Tool | Runs where | What it gives | An agent can use it | Changes the game, and back | Licence |
| --- | --- | --- | --- | --- | --- |
| [Godot's profiler and Visual Profiler](https://docs.godotengine.org/en/stable/tutorials/scripting/debug/the_profiler.html) | Godot's editor | Time per script function; time per render pass | By hand | No | MIT, part of Godot |
| [Tracy with Godot](https://docs.godotengine.org/en/4.6/engine_details/development/profiling/tracy.html) | A Godot built with `profiler=tracy` | A timeline of engine events, and sampling | By hand | No | See the project |
| [Render Lens 2.0](https://godotengine.org/asset-library/asset/5527) | Addon, Godot 4.4+ | Frame percentiles, GPU pass times (Forward+, Mobile), script profiles, stutter, video memory, compiles; 703 rules with sources | Yes: MCP server in the editor, 18 tools | Tries a change in the running game and reports the saving against the noise; keeping or undoing it is not stated | MIT |
| [Sentry for Godot 2.4](https://blog.sentry.io/godot-performance-metrics-xo/) | SDK in the game, data goes to Sentry | Frame time, draw calls, memory, network from real players, linked to traces | Yes, through Sentry's MCP server | No | See the project |
| **GameOptimizer** | Command line and MCP, no editor needed | Audit without Godot; percentiles, what bounds the frame, the cause of hitches, pop-in, start-up phases | Yes: 26 tools, JSON | Yes: every fix has a dry run and an undo that restores every byte, and is kept only when measured | MIT |

Where others are ahead: Tracy and the Visual Profiler look deeper into one frame than the probe here, which times the
frame in five parts. Render Lens reports GPU time per pass; this project reports GPU time per viewport and draw calls
per pass. Sentry sees the machines of real players; this project sees the one it runs on.

## Streaming a large world

| Tool | How it loads | Far away | Looks ahead by speed | Finds pop-in | Licence |
| --- | --- | --- | --- | --- | --- |
| [Unreal World Partition](https://dev.epicgames.com/documentation/en-us/unreal-engine/world-partition-hierarchical-level-of-detail-in-unreal-engine) | Cells around streaming sources | HLOD actors in six kinds, built offline; the unload of a cell waits 5 frames by default so that the HLOD is ready | Not looked up | Not stated | Unreal's |
| [Open World Database](https://github.com/DigitallyTailored/Godot-Open-World-Database) | Batches with a time limit per frame; multiplayer | Not stated | Not stated | Not stated | MIT |
| [Chunx](https://github.com/SlashScreen/chunx) | Chunks saved to disk, loaded around the camera | A larger radius per chunk size | Not stated | Not stated | MIT |
| **GOStreamer** (this project) | Loader threads, attached within a time budget per frame; worlds built from code too | A stand-in per chunk: one MultiMesh per mesh, or one simplified mesh after the `hlod` fix | Yes | Yes, `optimizer_popin` | MIT |

Unreal delays the unload of a cell until its HLOD is ready. GOStreamer did not, and blinked (see
[Hitches, pop-in and start-up](feel.md)); it now waits for the stand-in itself instead of a number of frames.

Where others are ahead: Unreal can merge, simplify and approximate the geometry of a cell and bake its materials into
one, in several kinds and with baked textures. The `hlod` fix here simplifies and joins too, but bakes one colour per
material, not a texture. Open World Database has multiplayer.

## What a plugin can and cannot do in Godot

- **From scripts and the command line** (all of this project): settings, scenes, imports, streaming, visibility ranges,
  time per viewport, draw calls per pass, the engine's own start-up times.
- **With a GDExtension**: heavier per-object work without the cost of GDScript, mesh simplification at run time.
- **With an outside tool**: time per GPU pass and per shader, bandwidth, overdraw: RenderDoc, NVIDIA Nsight, AMD Radeon
  GPU Profiler, Intel GPA, PIX, Xcode.
- **Only by changing the engine**: Nanite-like geometry, new culling stages.

Not looked into yet: Terrain3D, Zylann's voxel tools, the profilers of the GPU vendors, Unity, Bevy and three.js.
