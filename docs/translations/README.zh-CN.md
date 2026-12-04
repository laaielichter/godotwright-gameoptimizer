<p align="center">
  <a href="https://laaielichter.github.io/godotwright-gameoptimizer/"><img src="../assets/banner.svg" alt="Godotwright Game Optimizer：找出是什么拖慢了你的 Godot 4 游戏，修好它，再用基准测试证明" width="100%"></a>
</p>

<p align="center">
  <a href="https://github.com/laaielichter/godotwright-gameoptimizer/actions/workflows/ci.yml"><img src="https://github.com/laaielichter/godotwright-gameoptimizer/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/Godot-4.3%2B-478cbf?logo=godotengine&logoColor=white" alt="Godot 4.3+">
  <img src="https://img.shields.io/badge/node-20%2B-339933?logo=node.js&logoColor=white" alt="Node 20+">
  <img src="https://img.shields.io/badge/MCP-server-7c3aed" alt="MCP server">
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen" alt="Zero dependencies">
</p>

<p align="center">
  <a href="https://laaielichter.github.io/godotwright-gameoptimizer/"><b>官网</b></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#工作流">工作流</a> ·
  <a href="#050-新增">0.5.0 新增</a> ·
  <a href="#为你的智能体安装">安装</a> ·
  <a href="../../README.md#tools">工具</a> ·
  <a href="../../README.md#in-ci">接入 CI</a> ·
  <a href="../../README.md#measured">实测数据</a> ·
  <a href="../../README.md#limits">限制</a>
</p>

> 本页译到「为你的智能体安装」一节为止。其余章节（工具参考、CI、实测数据、限制）请见[英文原版](../../README.md)。

# Godotwright Game Optimizer

**找出让 Godot 4 游戏变慢的原因，把它修好，再用基准测试证明修好了。** 这是一个面向编程智能体（Claude Code、Codex、Gemini CLI、Cursor、VS Code）以及与之协作的开发者的 MCP 服务器和 CLI。为大型开放世界而做；2D、音频、脚本、加载耗时与导出的规则则适用于任何游戏。

- **从文件里就能找到问题。** 审计不需要 Godot。在 19 368 个节点的演示世界上，耗时不到一秒。
- **可回滚地修复。** 世界流式加载、可见距离、灯光淡出、纹理与音频压缩、画质档位、物理插值、着色器预烘焙、浮动原点。每一处改动都有日志记录，`undo` 会逐字节还原。
- **能证明效果。** 同一条相机路径，改前改后各跑一次：帧时间、卡顿、绘制调用、内存、每张截图的逐像素对比，以及这一帧到底被什么卡住。没有收益的修复会被撤销。
- **用证据做决定。** `experiment` 在工程副本上一次试一个修复，每个状态都测多次，只有当多次运行显示出显著的提升、
  且没有任何退步时才保留这个修复。在你应用保留下来的修复之前，你的工程不会被改动。
- **让性能一直稳，包体不变大。** `check` 会让破坏性能预算或包体大小预算的拉取请求直接失败，并把问题项以 SARIF、
  GitHub 注解、任务摘要或 JUnit XML 的形式交给该请求。

作者 [laaielichter](https://github.com/laaielichter)。MIT 许可。Node 20+，零依赖，无需构建步骤。
属于 **Godotwright** 系列：[Godotwright](https://github.com/laaielichter/Godotwright) 保证智能体写的 Godot
代码是正确的，Game Optimizer 让游戏跑得快。[两者一起用](../../README.md#use-it-with-godotwright)。

**把它加到你的智能体里**（更多客户端和选项见[安装](#为你的智能体安装)一节）：

| 客户端 | 添加方式 |
| --- | --- |
| Claude Code | 先 `/plugin marketplace add laaielichter/godotwright-gameoptimizer`，再 `/plugin install gameoptimizer@godotwright-gameoptimizer` |
| Codex | `codex mcp add gameoptimizer -- npx -y github:laaielichter/godotwright-gameoptimizer mcp` |
| Gemini CLI | `gemini extensions install https://github.com/laaielichter/godotwright-gameoptimizer` |
| Cursor | [添加到 Cursor](https://cursor.com/en/install-mcp?name=gameoptimizer&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImdpdGh1YjpsYWFpZWxpY2h0ZXIvZ29kb3R3cmlnaHQtZ2FtZW9wdGltaXplciIsIm1jcCJdfQ%3D%3D) |
| VS Code | [在 VS Code 中安装](https://insiders.vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522gameoptimizer%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522github%253Alaaielichter%252Fgodotwright-gameoptimizer%2522%252C%2522mcp%2522%255D%257D)（Copilot 智能体模式） |

然后对你的智能体说：*「优化我的 Godot 游戏，每个修复都用基准测试证明。」*

<p align="center">
  <img src="../assets/audit.svg" alt="在演示世界上运行 gameoptimizer audit 的终端输出：得分 7/100，高危问题如 16k 个相同网格被拆成独立节点、260 盏灯从不淡出，每项都附带修复命令，以及后续计划。" width="100%">
</p>

## 快速开始

不到一分钟，在一个重量级演示世界上试一试，不需要装 Godot：

```sh
npx -y github:laaielichter/godotwright-gameoptimizer demo ./world
npx -y github:laaielichter/godotwright-gameoptimizer audit ./world
npx -y github:laaielichter/godotwright-gameoptimizer costmap ./world
```

`audit` 在演示世界上的输出（有删节，路径做了缩短）：

```text
Open World Demo  (Godot 4.7, forward_plus, 27 files, 2 scripts)
  world/world.tscn: 19368 nodes, 17837 mesh instances (11 unique), 0 multimesh instances, 4846k triangles, ...
    worst view: 4787k triangles, 17403 surfaces in range (cells of 128 m)
  textures: 7, about 28 MB of VRAM
  score 7/100   high 4  medium 7  low 5

HIGH   16k identical meshes are separate nodes (5 kinds)   [world/repeated-mesh-nodes]
       fix: gameoptimizer fix instancing ./world --scene world/world.tscn
HIGH   14k small objects are drawn at any distance   [world/no-visibility-range]
       fix: gameoptimizer fix ranges ./world --scene world/world.tscn
HIGH   260 of 260 omni and spot lights never fade out (260 cast shadows)   [world/lights-without-distance-fade]
       fix: gameoptimizer fix lights ./world --scene world/world.tscn
HIGH   One scene holds a 2400 m world with 17k placed objects   [world/monolithic-scene]
       fix: gameoptimizer fix partition ./world --scene world/world.tscn
...
Plan:
  1. Install the runtime kit (quality tiers, governor, streamer, spawn queue, prewarm, probe)
     gameoptimizer fix install ./world   (safe)
  2. Write the recommended project settings
     gameoptimizer fix settings ./world   (safe)
  3. VRAM-compress and mipmap the textures used in 3D, then re-import
     gameoptimizer fix textures ./world   (reimport)
  ...
Measure first: gameoptimizer bench --label baseline. After each step: bench --label <name>, compare <name>.
```

每个问题项都带着证据（节点、文件、行号）和能修好它的命令。换成你自己的游戏：`audit path/to/project`。
想让智能体跑完整个流程，就[加上 MCP 服务器](#为你的智能体安装)。

<p align="center">
  <img src="../assets/costmap.svg" alt="2.4 公里演示世界的成本地图：16×16 个单元格，中心最热，一条虚线上有八个编号基准站点。最差视角 480 万三角面。" width="70%">
</p>

## 工作流

审计 → 修一步 → 跑基准 → 对比。有收益的留下，没有的撤销。（下面这段是命令与输出说明，保持英文原样。）

```text
optimizer_status                        where am I, and the next call        no Godot
optimizer_audit                         findings + plan                      no Godot
optimizer_bench   label=baseline        frame times, hitches, draws, memory, screenshots, what bounds the frame
optimizer_fix     fix=<step>            one step of the plan (dry_run to preview)
optimizer_bench   label=<step>
optimizer_compare run=<step>            better / same / worse, picture same / changed, which part moved
        keep it, or optimizer_undo
optimizer_check                         budgets in CI (exit 1 on a fail)     no Godot
```

`optimizer_experiment`（`experiment`）会替你跑完这个流程，用多次运行加统计检验，而不是改前改后各跑一次：
见[实验](../experiments.md)（英文）。

在 CLI 上，同样的步骤是 `status`、`audit`、`bench --label baseline`、`fix <step>`、`bench --label <step>`、
`compare <step>`、`undo` 和 `check`。流程之外还有三个命令：`doctor` 在第一次运行前检查机器和工程，`plan` 把审计的计划
列成清单并给出每个修复的确切调用，`size` 告诉你构建包有多大。

只有当 `compare` 输出「有提升，画面未变」时才留下这次修复。如果结果是「混合」（p50 更快但 p99 更慢）或
「卡顿变多」，先去看卡顿，再做微调或撤销。如果这一轮没能对比画面（飞行模式、无头、没有显示器），先用
`stations` 模式在带显示器的环境里把两次都测一遍。基线的瓶颈说明了哪些步骤才重要：当帧受限于 GPU 时，
设置和纹理比节点更重要；当瓶颈在 CPU 渲染时，可见距离、实例化和分块才是关键。审计给出的计划会标出这些步骤。

## 0.5.0 新增

**只留下多次运行能证明的修复。** 改前跑一次、改后跑一次，分不清 3% 的提升和同一个游戏两次运行之间 3% 的波动。
`experiment`（`optimizer_experiment`）先把这种波动测出来，只对超出波动的变化采取行动：

```sh
gameoptimizer experiment ./game                        # the audit's plan, 5 runs per state
gameoptimizer experiment ./game --fixes ranges,lights --runs 7
gameoptimizer experiment ./game --samples ./recorded   # replay recorded runs, no Godot needed
```

1. **在副本上做。** 工程会被复制到 `.gameoptimizer/experiments/<name>/candidate`（或 `--candidate` 指定的目录）。
   你的工程不会被改动：结果是每个修复的证据，以及 `patch.apply` 里那些能把保留下来的修复应用到工程上的
   `optimizer_fix` 调用。
2. **一次一个修复，每个状态测多次。** 基线和之后的每个修复都测 `--runs` 次（默认 5 次）。只有当某项指标显著变好、
   且没有任何指标显著变差时才保留；退步、没有显著变化，或者画面变了（在比较截图的情况下），都会在副本上撤销。
   默认试的是审计计划里去掉可选步骤和结构性步骤之后的修复；`instancing`、`partition` 和 `origin` 要在 `--fixes`
   里点名才会试。
3. **每项指标都有证据。** 改前改后的中位数、Hodges-Lehmann 置信区间、精确的 Mann-Whitney p 值、运行间噪声，
   以及这些运行能检测到的最小变化。样本是「一次运行」而不是「一帧」，也不用随机数：同样的运行永远得出同样的结论。
   可以用 `--confidence`（0.95）、`--min-effect`（2%）、`--objective` 和更严格的 `--max-regression` 来调整。
4. **你自己的改动，或者一个拉取请求。** 先 `--action measure --set before`，改一处，再 `--set after`，最后
   `--action judge`。`judge` 可以比较任意两组运行，出现退步时退出码为 1，所以能在 CI 里当关卡用。

实时流程需要 Godot 4.3 或更新版本：它会在副本上跑 `bench`。`--samples` 会回放在另一台机器上录下的运行
（实时运行会自动保存它们），所以同一个流程在没有 Godot 的地方也能跑，比如容器里，或者从带 GPU 的机器拿到
运行记录作为产物的 CI 任务里。通过 MCP，新的提示词 `prove-fixes` 会带着智能体走完这个流程。完整指南（统计方法和
各种判定）：[docs/experiments.md](../experiments.md)（英文）。

0.4.0 带来了 `size`（构建包有多大，可来自工程或 `.pck`，并有大小预算）、29 条审计规则、`check` 输出的 JUnit XML、
GitHub 注解和任务摘要、`history --trend` 与预算 `regression_percent_max`、`plan`、`doctor`、`report --format html`、
修复 `animation` 以及 `fix textures --fit-display`。0.3.0 带来了每帧瓶颈的判定、`check` 里的预算与 SARIF、`export`、
`physics` 和 `origin` 三个修复、GOStreamer 的生成器数据源、目标平台（`target`）、Claude Code 插件与 Gemini CLI 扩展。
完整列表见 [CHANGELOG](../../CHANGELOG.md)。

## 它解决什么问题

Godot 4 的渲染很漂亮，但大型世界每次都会撞上同一堵墙。下表每一行都是引擎留给你自己解决的一个问题，以及这个工具的对策。

| Godot 4 里的问题 | 优化器怎么做 |
| --- | --- |
| **没有世界流式加载。** 场景被整体加载、实例化并常驻内存。 | `partition` 按网格把世界场景切成区块场景。**GOStreamer** 在工作线程上围绕相机加载它们，在每帧时间预算内挂载节点，并按相机的移动方向提前加载。 |
| **没有 HLOD。** 卸载一个区块，它的建筑就从天际线上消失了。 | 每个区块都生成一个**替身场景**：只保留大到能从远处看到的部件，每种网格一个 MultiMesh，不含物理、灯光和脚本。区块未加载时绘制它，画面保持不变。 |
| **只有一个远裁剪面。** 2 公里外的一颗小石子仍然要参与剔除。 | `ranges` 根据物体在屏幕上的自身尺寸计算可见距离（默认小于 6 像素即不可见），并把小物体从阴影渲染中剔除。 |
| **MultiMesh 整体按一个包围盒剔除。** 一片森林用一个 MultiMesh，永远整体绘制；而一根草一个节点又会压垮场景树。 | `instancing` 把相同网格合并成**每格一个 MultiMesh**，各自带可见距离。这里有权衡（见实测数据）：除非节点数很高，计划里会把它标为可选。 |
| **没有纹理流式加载。** 已加载场景的每张纹理都整张放进 VRAM；在编辑器之外构建的项目永远得不到 VRAM 压缩。 | `textures` 为 3D 材质用到的纹理设置 VRAM 压缩和 mipmap（内存降到 4 到 8 分之一）。配合流式加载，纹理内存就跟着已加载内容走。 |
| **没有动态分辨率，也没有画质预设。** 项目设置是启动时读一次的。 | **GOQuality**：五档画质（从 low 到 cinematic）在运行时应用：FSR 1/2 与缩放、AA、阴影、GI、SSAO、SSR、雾、LOD 偏移。**GOGovernor** 通过调整分辨率缩放、再逐级调整设置，把帧率稳在目标值。 |
| **主线程加载造成卡顿。** `load`、`instantiate` 和 `add_child` 都会卡住当前帧。 | **GOSpawnQueue** 在工作线程上加载，并在时间预算内挂载。审计会找出那些用慢方式做这件事的循环。 |
| **着色器编译卡顿**，出现在加载画面之后才到达的内容上。 | **GOPrewarm** 在加载画面背后把每种材质和顶点格式都绘制一次。探针在 Godot 4.4 及更新版本上统计每帧的管线编译次数，能让你看到它在起作用（Godot 4.3 没有这个计数器，那里计数恒为 0）。 |
| **灯光从不熄灭。** 每盏带阴影的全向光要把场景渲染六遍。 | `lights` 按每盏灯的范围设置距离淡出；可选双抛面阴影。 |
| **世界是用代码搭出来的**，或者游戏只有一个 `.pck`：没有场景文件可读。 | **现场普查**会启动游戏，让世界构建完成，再统计场景树里真正存在的东西：每个脚本生成的节点数、重复网格、每个物体各自的网格或材质、没有可见距离的物体、在 VRAM 中未压缩的纹理、每帧都处理的节点。**GOWorldPolicy** 随后在物体进入场景树时，为每个网格和灯光设置可见距离、阴影规则与距离淡出。 |
| **代码构建的世界不会流式加载。** 因为没有区块场景可加载。 | GOStreamer 的**生成器数据源**（`register_source`）会在工作线程上、在单元格进入范围时向你的代码索要该格的节点，并在帧预算内挂载。 |
| **离原点越远，精度越差。** 32 位坐标大约在 8 公里外开始抖动。 | `origin` 加入 **GOOrigin**：走出 2 公里后，世界在一个物理帧内整格回移。刚体保持速度，流式加载器保持已加载内容。 |
| **到底是 GPU 还是 CPU？** Godot 的 process time 是过去一秒里最慢的那帧，还把渲染算了进去。 | `bench` 把每帧拆成脚本、物理、CPU 渲染和 GPU 时间，并按站点说明瓶颈在哪；`compare` 说明这次修复动了哪个环节。 |
| **120 Hz 屏幕上的抖动。** 刚体在 60 Hz 的物理 tick 上移动。 | 审计会发现在 tick 上移动却没开插值的情况，以及让一个慢帧拖慢下一帧的步数上限。`physics` 打开插值并调整上限。 |
| **每个玩家首次启动导出包时都要编译所有着色器。** | `export` 在 `export_presets.cfg` 里打开着色器烘焙（Godot 4.5+）和二进制脚本。 |
| **哪里慢？** 只能靠飞来飞去摸索。 | **世界成本地图**从文件预测每格的三角面、绘制调用和带阴影灯光，找出热点，并写出一条穿过热点的基准路线。 |
| **优化把画面改坏了没有？** | `bench` 在每个站点截图；`compare` 把截图与数字并排逐像素比较。运行使用固定时间步，所以太阳和动画在两次运行中处于同一状态。 |
| **跑一次基准说明不了什么。** 同一个游戏跑两次结果就不一样，改前改后各跑一次，可能把波动当成提升。 | `experiment` 在副本上把每个状态都测多次，只有多次运行显示出显著提升、且没有显著退步时才保留修复，并给出每项指标的证据。`--action judge` 对你自己的改动做同样的判断。 |
| **一个拉取请求让性能变慢**，却没人发现。 | 预算被打破时 `check` 让 CI 任务失败，并把问题项以 SARIF、注解或任务摘要的形式贴到该拉取请求上。 |
| **性能是几周里一点点变慢的**，每次提交只慢一点。 | 每次运行都记下 git 提交。`history --trend` 给出每项指标的斜率和发生跳变的那次运行；`regression_percent_max` 会让比此前运行的中位数更差的运行失败。 |
| **包体越来越大**，却没人清楚里面装了什么。 | `size` 按类型和目录报告导出预设打包的内容、最大的文件、重复文件，以及打进包里却无人引用的文件；不需要 Godot，也可以直接读 `.pck`。大小预算会让把包体变大的拉取请求失败。 |
| **在没有 GPU 的机器上导入会卡住**，卡在 VRAM 压缩纹理上（GPU 压缩器跑在软件驱动上）。 | `import` 和 `bench` 会在整个导入期间选用 CPU 压缩器。 |

智能体改动的每一项都有日志：`undo` 会逐字节还原。

## 为你的智能体安装

服务器通过 stdio 讲 MCP。一条命令，无需安装步骤：

```sh
npx -y github:laaielichter/godotwright-gameoptimizer mcp
```

**Claude Code 插件**：包含服务器、四个技能、`game-optimizer` 子智能体和 `/gameoptimizer:perf-check`。

```text
/plugin marketplace add laaielichter/godotwright-gameoptimizer
/plugin install gameoptimizer@godotwright-gameoptimizer
```

它会问你要 Godot 工程目录和 Godot 4 可执行文件，两者都可以不填。Claude 会自己使用这些技能，
你也可以手动启动：`/gameoptimizer:optimize`（完整的实测流程）、`/gameoptimizer:stutter`（卡顿与加载）、
`/gameoptimizer:vram`（内存与导出体积）、`/gameoptimizer:ci`（预算与 SARIF）。详见
[插件的 README](../../plugins/gameoptimizer/README.md)。只要服务器的话：

```sh
claude mcp add gameoptimizer -- npx -y github:laaielichter/godotwright-gameoptimizer mcp
```

**Gemini CLI 扩展**：包含服务器、[GEMINI.md](../../GEMINI.md) 和 `gameoptimizer` 技能。

```sh
gemini extensions install https://github.com/laaielichter/godotwright-gameoptimizer
gemini extensions config godotwright-gameoptimizer GODOT   # optional: the Godot 4 binary, for measuring
```

**Cursor**（一键）：[添加到 Cursor](https://cursor.com/en/install-mcp?name=gameoptimizer&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImdpdGh1YjpsYWFpZWxpY2h0ZXIvZ29kb3R3cmlnaHQtZ2FtZW9wdGltaXplciIsIm1jcCJdfQ%3D%3D)

**VS Code**（Copilot 智能体模式，一键）：[在 VS Code 中安装](https://insiders.vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522gameoptimizer%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522github%253Alaaielichter%252Fgodotwright-gameoptimizer%2522%252C%2522mcp%2522%255D%257D) · [VS Code Insiders](https://insiders.vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522gameoptimizer%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522github%253Alaaielichter%252Fgodotwright-gameoptimizer%2522%252C%2522mcp%2522%255D%257D)，或者从终端执行：

```sh
code --add-mcp '{"name":"gameoptimizer","type":"stdio","command":"npx","args":["-y","github:laaielichter/godotwright-gameoptimizer","mcp"]}'
```

**Codex**：`codex mcp add gameoptimizer -- npx -y github:laaielichter/godotwright-gameoptimizer mcp`，或者写进
`~/.codex/config.toml`：

```toml
[mcp_servers.gameoptimizer]
command = "npx"
args = ["-y", "github:laaielichter/godotwright-gameoptimizer", "mcp"]
```

**Windsurf、Cline 以及其他 MCP 客户端**（在它们的 JSON 配置里写 `mcpServers`）

```json
{
  "mcpServers": {
    "gameoptimizer": {
      "command": "npx",
      "args": ["-y", "github:laaielichter/godotwright-gameoptimizer", "mcp"]
    }
  }
}
```

在 Windows 上，如果客户端里 `npx` 起不来：`"command": "cmd", "args": ["/c", "npx", "-y", ...]`。

**用哪个工程。** 没有指定 `project` 的调用会使用 `GAMEOPTIMIZER_PROJECT`，否则用服务器所在目录。
插件和扩展会从各自的设置里填这个值；其他情况下放进服务器的环境变量：
`GAMEOPTIMIZER_PROJECT=~/games/forest npx -y github:laaielichter/godotwright-gameoptimizer mcp`。

**不用 MCP？** 每个工具也是一个带 `--json` 的 CLI 命令。[AGENTS.md](../../AGENTS.md) 和 [llms.txt](../../llms.txt)
描述了整个流程；[skills/gameoptimizer](../../skills/gameoptimizer/SKILL.md) 就是同样内容的智能体技能。通过 MCP，
服务器还提供资源（流程、技能、运行时 API、`gameoptimizer://explain/{topic}`，以及当前工程的包体报告
`gameoptimizer://project/size` 和基准趋势 `gameoptimizer://project/trend`）和八个提示词：
`optimize`、`fix-stutter`、`reduce-vram`、`optimize-for-mobile`、`ci-budget`、`size-diet`、`ci-setup`、`prove-fixes`。

实测需要 Godot 4（4.3 或更新；开发时用的是 4.7.2）：传入 `godot` 或设置 `GODOT`。路径不存在或跑不起来就是报错，
绝不会退回到 PATH 上的另一个 godot。审计、成本地图、不带实测预算的 `check`，以及所有修复，都不需要 Godot。

---

其余章节（工具参考、CI、实测数据、限制）尚未翻译，请见[英文 README](../../README.md)。
如果你愿意接手后续章节的翻译，欢迎在 [issue #9](https://github.com/laaielichter/godotwright-gameoptimizer/issues/9) 留言。
