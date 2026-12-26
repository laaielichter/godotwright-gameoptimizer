# 109 performance problems, and what finds them

What goes wrong in Godot games, and which tool here finds it. `audit` reads the project's files and needs no Godot,
`census` counts the running game, and the names in code are commands. `gameoptimizer explain <rule>` says why it costs
time and what to change. A test checks that every rule and command in this list exists.

## Stutter and hitches

| # | Problem | Found by | Rule or answer |
| --- | --- | --- | --- |
| 1 | A material seen for the first time compiles its pipeline in the frame | `stutter`: shader-compile | `export/shader-baker-off`, GOPrewarm |
| 2 | An exported game compiles every shader on its first launch | audit | `export/shader-baker-off` |
| 3 | A scene is loaded in the frame that needs it | audit, `stutter`: resource-load | `script/load-in-frame` |
| 4 | Loading inside a loop | audit | `script/load-in-loop` |
| 5 | A load hides behind a function the frame calls | audit | `script/load-reachable-from-frame` |
| 6 | Many nodes are added in one frame | `stutter`: spawning | GOSpawnQueue, `script/instantiate-in-loop` |
| 7 | Enemies and bullets are made and freed all the time | audit | `script/spawn-free-churn` |
| 8 | A search through the whole tree on a timer | audit, `stutter`: rhythm | `script/whole-tree-search` |
| 9 | Navigation is baked on the main thread | audit | `navigation/bake-on-main-thread` |
| 10 | A mesh is built on the main thread | audit | `script/mesh-built-on-main-thread` |
| 11 | An image is filled pixel by pixel in script | audit | `script/image-pixel-loop` |
| 12 | The CPU waits for a picture from the GPU | audit | `script/gpu-readback-every-frame` |
| 13 | `OS.delay_msec` in game code | audit | `script/delay-in-game-code` |
| 14 | One slow frame makes physics catch up in the next | audit, `stutter`: physics | `physics/step-spiral` |
| 15 | A streamed chunk is attached whole | `stutter`: streaming-attach | GOStreamer `frame_budget_ms` |
| 16 | Trimesh colliders are made in a loop | audit | `script/trimesh-in-loop` |

## Script time in every frame

| # | Problem | Found by | Rule or answer |
| --- | --- | --- | --- |
| 17 | Thousands of nodes run `_process` | census, `scale` | `live/many-processing-nodes`, `script/many-process-callbacks` |
| 18 | Nodes are looked up by path every frame | audit | `script/lookup-every-frame` |
| 19 | Children are copied to a new array every frame | audit | `script/children-copied-every-frame` |
| 20 | Signals are connected every frame | audit | `script/connect-every-frame` |
| 21 | Timers are made every frame | audit | `script/timer-every-frame` |
| 22 | Files are read or written every frame | audit | `script/file-io-every-frame` |
| 23 | `print` every frame | audit | `script/print-every-frame` |
| 24 | Label text is set every frame | audit | `script/text-set-every-frame` |
| 25 | Physics queries in a loop | audit | `script/physics-query-in-loop` |
| 26 | `Time % n` fires many times or never | audit | `script/time-window-modulo` |
| 27 | The frame waits for scripts, and nobody knows | `bench`: bound | `script` as the bound |

## Draw calls and culling

| # | Problem | Found by | Rule or answer |
| --- | --- | --- | --- |
| 28 | The same mesh as thousands of nodes | audit, census | `world/repeated-mesh-nodes`, `live/repeated-mesh-nodes` |
| 29 | The same small scene placed thousands of times | audit | `world/repeated-scene-instances` |
| 30 | A mesh of its own for every object | census | `live/mesh-per-object`, `script/mesh-node-per-object` |
| 31 | A material of its own for every object | audit, census | `script/material-per-object`, `live/material-per-object` |
| 32 | The same material saved many times | audit | `materials/duplicate-materials` |
| 33 | Small objects are drawn at any distance | audit, census | `world/no-visibility-range`, `live/no-visibility-range` |
| 34 | Nothing hides what is behind a building | audit | `world/no-occluders` |
| 35 | A far plane of kilometres without fog | audit | `world/far-plane-without-fog` |
| 36 | Far chunks keep every mesh and material | fix | `hlod` |
| 37 | CSG shapes in a finished level | audit | `world/csg-in-level` |

## Geometry

| # | Problem | Found by | Rule or answer |
| --- | --- | --- | --- |
| 38 | Dense meshes without LODs | audit | `world/heavy-meshes` |
| 39 | LOD generation is off in the import | audit | `models/lods-disabled` |
| 40 | Dense meshes go through every shadow cascade | census | `live/heavy-shadow-casters` |
| 41 | Closed meshes are drawn on both sides | audit | `materials/double-sided-many` |

## Shadows and light

| # | Problem | Found by | Rule or answer |
| --- | --- | --- | --- |
| 42 | Two suns with shadows | audit, census | `world/several-shadowed-suns`, `live/several-shadowed-suns` |
| 43 | Sun shadows reach too far | audit | `world/sun-shadow-distance` |
| 44 | Tiny objects cast shadows | audit, census | `world/tiny-shadow-casters`, `live/tiny-shadow-casters` |
| 45 | Lamps never fade out | audit, census | `world/lights-without-distance-fade`, `live/lights-without-distance-fade` |
| 46 | Many omni lights with cube shadows | audit | `world/many-cube-shadow-omnis` |
| 47 | A shadow atlas larger than needed | audit | `settings/shadow-atlas-size` |
| 48 | Too many lights on one mesh for the renderer | audit | `target/lights-per-mesh` |
| 49 | Reflection probes that update always | audit | `world/probes-update-always` |
| 50 | SDFGI in an open world | audit | `world/sdfgi-open-world` |
| 51 | VoxelGI at the highest subdivision | audit | `environment/voxelgi-subdiv-512` |
| 52 | Many shadowed 2D lights | audit | `canvas/many-shadowed-2d-lights` |

## Pixels: overdraw, effects and resolution

| # | Problem | Found by | Rule or answer |
| --- | --- | --- | --- |
| 53 | Several costly effects at once | audit | `environment/expensive-effects` |
| 54 | Long screen space reflection marches | audit | `environment/ssr-max-steps` |
| 55 | Volumetric fog at a raised resolution | audit | `environment/volumetric-fog-resolution` |
| 56 | Alpha blending where cut-out would do | audit | `materials/alpha-blend-on-many` |
| 57 | `discard` in large opaque surfaces | audit | `shader/discard` |
| 58 | Texture reads in long shader loops | audit | `shader/long-texture-loops` |
| 59 | Shaders that read the screen | audit | `shader/screen-reads` |
| 60 | 8x MSAA | audit | `settings/msaa-8x` |
| 61 | MSAA and temporal antialiasing together | audit | `settings/msaa-with-temporal-aa` |
| 62 | Native 4K without upscaling | audit | `settings/native-high-resolution` |
| 63 | Transparent layers over the whole screen | audit | `ui/full-screen-transparent-layers` |
| 64 | Large SubViewports that render every frame | census | `live/subviewports-always-updating` |
| 65 | Particle systems too heavy for the CPU | audit | `particles/cpu-particles-heavy` |
| 66 | Particles with a huge visibility box | audit | `particles/huge-visibility-rect` |

## Memory

| # | Problem | Found by | Rule or answer |
| --- | --- | --- | --- |
| 67 | 3D textures without GPU compression | audit, census | `textures/uncompressed-3d`, `live/uncompressed-textures` |
| 68 | 3D textures without mipmaps | audit | `textures/no-mipmaps-3d` |
| 69 | Textures larger than anyone sees | audit | `textures/oversized` |
| 70 | UI pictures shown far smaller than they are | audit | `textures/oversized-for-display` |
| 71 | Textures made at run time stay uncompressed | audit | `script/textures-made-at-run-time` |
| 72 | Music as uncompressed WAV | audit | `audio/long-uncompressed-wav` |
| 73 | An autoload holds a level in memory | audit | `load/autoload-preloads-heavy` |
| 74 | Huge fonts load whole | audit | `fonts/huge-font-at-startup` |
| 75 | Font sizes each get their own glyphs | audit | `fonts/many-sizes-no-msdf` |

## Open worlds

| # | Problem | Found by | Rule or answer |
| --- | --- | --- | --- |
| 76 | The whole world is one scene | audit | `world/monolithic-scene` |
| 77 | Objects pop in while the player looks | `popin` | cause per group |
| 78 | Chunks blink when they stream out | `popin` | GOStreamer since 0.6 |
| 79 | Streaming cannot keep up at speed | `popin --speed` | `load_radius`, `look_ahead_seconds` |
| 80 | Positions tremble far from the origin | audit, census | `world/far-from-origin`, `live/far-from-origin` |
| 81 | A tree of 30,000 nodes and more | census | `live/large-tree` |
| 82 | Nobody knows where in the world it is slow | `costmap`, `heatmap` | worst cells |
| 83 | A world built from code cannot be read from files | census | `fix policy`, generator sources |

## Physics, navigation and animation

| # | Problem | Found by | Rule or answer |
| --- | --- | --- | --- |
| 84 | Trimesh colliders everywhere | audit, census | `world/many-trimesh-colliders`, `live/trimesh-colliders` |
| 85 | A concave shape on a moving body | audit | `physics/concave-on-moving-body` |
| 86 | Contact monitoring on many bodies | audit | `physics/contact-monitor-many` |
| 87 | Continuous collision detection on many bodies | audit | `physics/continuous-cd-on-many` |
| 88 | Every body checks every layer | audit | `physics/masks-all-layers` |
| 89 | Areas that both monitor and are monitored | audit | `physics/areas-monitor-and-monitorable` |
| 90 | A physics tick rate that is too high | audit | `settings/high-physics-tick` |
| 91 | Motion shakes on fast screens without long frames | audit | `settings/physics-interpolation-off`, `script/camera-follows-physics` |
| 92 | Many agents with avoidance | audit | `navigation/many-avoidance-agents` |
| 93 | Navigation is baked every frame | audit | `navigation/bake-per-frame` |
| 94 | Animations run off screen | audit | `animation/off-screen` |
| 95 | Animations are imported without the optimizer | audit | `animation/import-unoptimized` |

## Start, size and platforms

| # | Problem | Found by | Rule or answer |
| --- | --- | --- | --- |
| 96 | Too much loads before the first frame | audit, `startup` | `load/heavy-startup` |
| 97 | A file is missing from the export | audit | `load/missing-from-export` |
| 98 | Files nothing uses are shipped | `unused`, `size` | `assets/unused` |
| 99 | The web download is too large | audit | `web/download-large` |
| 100 | Web threads without the headers they need | audit | `web/threads-need-cross-origin-isolation` |
| 101 | Phones without ETC2 or ASTC textures | audit | `target/etc2-astc-off` |
| 102 | A renderer that does not fit the device | audit | `target/renderer-not-for-target` |
| 103 | Temporal antialiasing in VR | audit | `target/vr-temporal-aa` |
| 104 | A phone that renders as fast as it can | audit | `settings/max-fps-uncapped-mobile` |

## Working on performance

| # | Problem | Found by | Rule or answer |
| --- | --- | --- | --- |
| 105 | Nobody knows which commit made it slow | `bisect` | the commit, with proof |
| 106 | A fix looks faster, and it is noise | `experiment` | statistics over repeated runs |
| 107 | An optimization removes something from the picture | `compare` | `worst_spot` |
| 108 | The slowest part is not the part that was fixed | `compare`: frame | what limits the frame |
| 109 | Nobody knows what the target machine can take | `scale` | counts per budget |

## Not found by any tool here

- Time per GPU pass, per shader and per material, bandwidth, and overdraw per pixel: use a GPU profiler (RenderDoc,
  Nsight, Radeon GPU Profiler).
- Time per C# or GDScript function: use Godot's own profiler.
- Heat and battery on phones: only a long run on the phone itself shows them.
- Slow C++ in a GDExtension: use a C++ profiler with debug symbols.
- Network traffic and its cost.
