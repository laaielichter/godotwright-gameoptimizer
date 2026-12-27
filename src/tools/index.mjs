// Tools beyond the core loop, one module each. Every module exports `TOOLS`: an array of definitions in the same
// shape as the core tools in ../tools.mjs ({name, title, description, inputSchema, annotations, handler}), plus
// three optional fields for the command line:
//   cli:      { command: "status", positional: ["project"], summary: "one line for --help" }
//   text:     (result) => string        readable output without --json (default: the JSON)
//   exitCode: (result) => number        exit code of the command (default 0)
import { TOOLS as STATUS } from "./status.mjs";
import { TOOLS as HISTORY } from "./history.mjs";
import { TOOLS as REPORT } from "./report.mjs";
import { TOOLS as CHECK } from "./check.mjs";
import { TOOLS as UNUSED } from "./unused.mjs";
import { TOOLS as SIZE } from "./size.mjs";
import { TOOLS as DOCTOR } from "./doctor.mjs";
import { TOOLS as PLAN } from "./plan.mjs";
import { TOOLS as EXPERIMENT } from "./experiment.mjs";
import { TOOLS as STUTTER } from "./stutter.mjs";
import { TOOLS as POPIN } from "./popin.mjs";
import { TOOLS as STARTUP } from "./startup.mjs";
import { TOOLS as HEATMAP } from "./heatmap.mjs";
import { TOOLS as BISECT } from "./bisect.mjs";
import { TOOLS as SCALE } from "./scale.mjs";

export const EXTRA_TOOLS = [...STATUS, ...HISTORY, ...REPORT, ...CHECK, ...UNUSED, ...SIZE, ...DOCTOR, ...PLAN, ...EXPERIMENT, ...STUTTER, ...POPIN, ...STARTUP, ...HEATMAP, ...BISECT, ...SCALE];
