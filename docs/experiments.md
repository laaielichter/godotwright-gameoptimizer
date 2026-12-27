# Experiments: keep only what the runs prove

`optimizer_experiment` (`gameoptimizer experiment`) is the measured loop with the judgement built in. It tries the
plan's fixes one at a time on a copy of the project, measures every state several times, and keeps a fix only when
the runs show a significant win and no significant regression. Everything else is undone on the copy. Your project
is never changed: the result is an evidence report and the list of `optimizer_fix` calls that apply what was kept.

Why not one run before and one after? Because two runs of the same game differ. A single comparison cannot tell a
3% win from a 3% wobble, and an agent that keeps every fix that "looked faster once" collects regressions. The
experiment measures the wobble and only acts on what rises above it.

## The four actions

| Action | What it does | Godot |
| --- | --- | --- |
| `run` (default) | Copies the project, tries fixes one at a time, keeps the proven wins, writes the report. | yes, or `samples` |
| `judge` | The same verdict for any two groups of runs: your own code change, a pull request against main. | no |
| `measure` | Measures the project as it is, several times, into a named set (`before`, `after`). | yes |
| `status` | The experiments of the project and what each decided. | no |

## run

```sh
gameoptimizer experiment ./game                       # the audit's plan, 5 runs per state
gameoptimizer experiment ./game --fixes ranges,lights,instancing --runs 7
gameoptimizer experiment ./game --samples ./recorded  # replay recorded runs, no Godot needed
```

1. The project is copied to `.gameoptimizer/experiments/<name>/candidate` (or `--candidate`, a folder outside the
   project). `.gameoptimizer` holds a `.gdignore`, so Godot does not import the copy. `.git` is not copied.
2. The baseline is measured: `runs` runs of `optimizer_bench` on the copy (default 5).
3. For each fix, in order: `optimizer_fix` on the copy, the same number of runs, then the verdict against the
   state before it (the baseline, or the last kept fix). Kept, or undone through the journal.
4. The result lists every step with its decision and evidence, the total of the kept fixes against the baseline,
   and `patch`: the files that differ from your project and the calls that apply the kept fixes to it.

By default the list is the audit's plan without its optional and structural steps. `instancing`, `partition` and
`origin` are tried when you name them in `fixes`; `partition` and `origin` bring the `install` fix with them and
take it back with them. A fix that changes nothing, or that cannot be applied, is `skipped`.

Shortened output of a replay (three fixes, five recorded runs per state):

```text
Experiment experiment (replay, 95% confidence, effects above 2%): 1 kept, 2 reverted, 0 skipped
baseline: 5 runs, frame time p50 16.448 ms (16.191 to 16.582)

1. settings: REVERTED (no significant change)
   No metric is significantly better (largest move: frame_ms p99 -4% (25.196 -> 24.188, 95% interval -9.9% to
   +5%, p 0.3095)). These runs could show a change of the median frame time from about 2% (run-to-run noise 0.6%).

2. ranges: KEPT (improvement)
   metric            before   after  change          interval       p  noise  verdict
   frame_ms p50      16.448  11.273  -31.5%  -33.1% to -29.9%  0.0079   0.6%  better
   frame_ms p99      25.196  17.487  -30.6%  -33.8% to -23.6%  0.0079   1.4%  better
   draw calls (avg)    5200    2900  -44.2%             exact       -     0%  better

3. lights: REVERTED (regression)
   frame_ms p50      11.273  11.325   +0.5%    -0.7% to +3.1%  0.2222     1%  unclear
   frame_ms p99      17.487  21.281  +21.7%  +19.9% to +26.4%  0.0079   1.8%  worse

Kept ranges. Apply them to the project with the calls in patch.apply (in that order)
```

The numbers of this example are recorded runs written for the documentation, not a measurement of a real game.

`experiment.json` and `report.md` (the same evidence as Markdown, without local paths, for a pull request) are
written to `.gameoptimizer/experiments/<name>/` in the project, also when `--candidate` puts the copy elsewhere.
Inputs are checked before anything is written: a typo in `fixes` or a recording without a baseline leaves the copy
and the result of the last run as they were. The experiment's folder must really be inside the project: when a
symbolic link under `.gameoptimizer` leads elsewhere, the experiment refuses and deletes or writes nothing.

## How a change is judged

The sample is the run, not the frame: the frames of one run share its machine state and are not independent. For
each metric the runs before are compared with the runs after:

- **change**: the median after against the median before, in percent.
- **interval**: the Hodges-Lehmann shift (the median of every pairwise difference) with its distribution-free
  confidence interval, in percent of the median before.
- **p**: the Mann-Whitney test, two-sided, exact (every way to split the runs into two groups is counted, so ties
  are handled) up to 200 000 splits, the normal approximation beyond.
- **noise**: the run-to-run spread, 1.4826 x the median absolute deviation, in percent.
- `detectable_percent` (in the JSON): the smallest change these runs would show in four out of five experiments,
  an approximation from the spread and the number of runs.

No random numbers are used: the same runs always give the same verdict.

A metric is **better** or **worse** when p is at most 1 - `confidence` (default 0.95), the interval excludes 0,
and the change is larger than `min_effect` percent (default 2). A count that follows from the content and is the
same in every run of each group (a node count, the draw calls of a fixed view, memory, the build size) needs no
test: it is `exact`, and judged on its values. Frame times and hitches vary by chance, so they always go through
the test, even when a few runs happen to agree (two runs with 0 hitches against two with 1 prove nothing); only
when every run of both groups has the same value are they `exact` and the same. Everything else is **unclear**:
not shown to differ, which is not the same as shown to be equal.

The metrics: frame time p50, p95 and p99, hitches, draw calls, primitives, video, texture and static memory, node
count, and in `run` the build size of the copy. Lower is better for all of them. The time of the GPU, of rendering on
the CPU, of the scripts and of the physics stands beside them.

**Frames that wait for the display.** The probe turns V-Sync off, but a graphics driver, a compositor or a frame cap
can still hold the game at the refresh rate. The frame time is then the refresh interval before and after every fix.
When that is so in every run of both sets, the frame times decide nothing (a frame that comes a whole interval late
still does) and the parts of the frame decide: a part has to move by more than `min_effect` percent and by 0.05 ms.
While the game itself sets the pace it is the other way round: the frame times decide and the parts are shown, marked
`judged: false`, unless you name one as `objective`. A GPU that waits may run at a lower clock, so its milliseconds
compare two states of the game; they do not say what frame rate it could reach.

An example from a desktop GPU with a 240 Hz display (demo world, Godot 4.7.2, Forward+, 5 runs per state). The frame
time was 4.16 ms in every state:

| Fix | GPU | CPU rendering | Draw calls | Decision |
| --- | ---: | ---: | ---: | --- |
| `ranges` | -8.0% | -22.9% | -24.3% | keep |
| `instancing` after it | +12.1% | -35.4% | +107.7% | revert |

| Verdict | Decision | When |
| --- | --- | --- |
| improvement | keep | a metric is better, none is worse, the picture is not changed |
| regression | revert | a metric is worse, even when others are better |
| picture changed | revert | the screenshots of the first runs differ by more than `visual_limit` percent |
| regression not ruled out | revert | only with `max_regression`: an interval reaches above it, or an exact change is above it |
| no significant change | revert | nothing is better; the reason names what the runs could have shown |
| not comparable | revert | fewer than 2 runs in a set, or the runs differ in GPU, renderer, resolution, mode or scene |
| not measured | revert | `run` with `samples`: the recording has no set for this state |

Things to know:

- **Runs.** With 3 runs per state no varying metric can be significant at 95% (the smallest possible p is 0.1);
  4 is the minimum, 5 the default, and a small expected effect needs more. The result says so when the runs are
  too few. With groups of different sizes what counts is both: 3 runs against 10 can be significant (p 0.007),
  2 against 4 cannot.
- **`objective`** narrows what counts as a win (`--objective frame_p99,hitches`). Every metric still guards
  against a regression. The build size is the exception: it trades against speed by design (a visibility range is
  a line in a scene file), so it is always shown and can be a win, but it only guards when you name `size` as an
  objective.
- **`max_regression`** is the strict mode. Without it a change is undone only when a metric is significantly
  worse. With it, every metric must also rule out a regression above that many percent, which takes more runs: a
  varying metric by the upper end of its interval, an exact one by its change (an exact +1.5% fails a limit of
  1%). From a median of 0 (no hitches) any rise is unbounded in percent, so there the interval itself must end at
  0.
- **The picture** is compared when both sets have screenshots (stations mode with a display), as
  `optimizer_compare` does. Otherwise it says `not compared`: look before you keep a fix that changes what is
  drawn.
- **A software renderer** (no GPU) gives relative milliseconds. The counts are exact and still decide.

## Replay: recorded runs instead of Godot

A live `run` stores what it measured under `.gameoptimizer/experiments/<name>/samples/`:

```text
samples/
  baseline/      set.json {"stack": []}                     run-1.json ... run-5.json
  01-settings/   set.json {"stack": ["settings"]}           run-1.json ...
  02-ranges/     set.json {"stack": ["ranges"]}             (settings was undone)
  03-lights/     set.json {"stack": ["ranges", "lights"]}   (ranges was kept)
```

Each `run-N.json` is a report as `optimizer_bench` writes it. `set.json` names the fixes that were applied when
the set was measured. `--samples <folder>` replays such a folder: the fixes are applied to a fresh copy exactly as
in a live run, and the measurements come from the files. That is how the loop runs where there is no Godot: in a
container, in a CI job that gets the samples as an artifact from a machine with a GPU, or when you want to judge
the same runs again with another `confidence`, `min_effect` or `objective`.

A replay only uses a set that was measured on the state it is asked for. When your settings decide an earlier step
differently than the recording did, the later sets no longer fit: those steps are `not measured` and undone, never
judged on runs of another state. Sets collected by hand (no `set.json`) are found by folder name (`baseline`,
`ranges` or `02-ranges`) and reported as unverified. Sets of `action measure` say `"origin": "measure"` in their
`set.json` and record no stack: they measured your code as it was, so a replay never takes one as a state of the
loop, even when they sit in the same folder.

A live `run` replaces the sets it writes itself (`baseline`, `01-settings`, ...) and leaves every other set in the
folder alone, so the `before` and `after` of `action measure` survive a run under the same name. For that reason
`measure` refuses those names.

## judge: your own change, or a pull request

```sh
gameoptimizer experiment ./game --action measure --set before
# change one thing: a script, a scene, a shader, a setting
gameoptimizer experiment ./game --action measure --set after
gameoptimizer experiment ./game --action judge
```

`before` and `after` each take a list: sets of the experiment, folders of reports, report files, or labels of
`optimizer_bench` runs (`--before base-1,base-2,base-3,base-4 --after new-1,new-2,new-3,new-4`), looked up in that
order, so a stray `after/` folder in the current folder never replaces the set `after`. Pass `--name` to `measure`
and `judge` alike when the experiment has another name than `experiment`; the `next` of `measure` gives the exact
judge call. A report without frame data is listed as unreadable and not counted, so a broken run gives `not
comparable`, never a pass. `measure` keeps its runs out of the project's benchmark history, so `history`, the trend
and `regression_percent_max` are not filled with samples.

In CI, `judge` exits 1 on `regression`, `regression not ruled out`, `picture changed` and `not comparable`, and 0
otherwise:

```sh
gameoptimizer experiment . --action judge --before artifacts/main --after artifacts/pr --json
```

## What it does not do

- The live path (`run` without `samples`, and `measure`) needs Godot 4.3 or newer. This repository's tests run the
  whole loop with recorded runs and with a stand-in for the benchmark; the test that measures in a real Godot runs
  only with `GO_TEST_GODOT=1`.
- States are measured one after the other, not interleaved. On a machine that warms up or throttles during the
  experiment, later states look slower: keep the machine in a steady state, and measure again when a result
  surprises you.
- Load time is not a metric: the probe does not report it.
- The fixes it tries are the fixes of `optimizer_fix`. For anything else, change it yourself and use `judge`.
