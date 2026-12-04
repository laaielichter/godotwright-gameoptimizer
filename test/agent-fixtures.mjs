// Fixtures of the size, CI, trend and doctor tests: a small project from a map of files, fake benchmark reports,
// tiny image and WAV files, and the command line with its output captured.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encodePng } from "../src/png.mjs";
import { main as cliMain } from "../src/cli.mjs";

export const SETTINGS = 'config_version=5\n\n[application]\n\nconfig/name="Mini"\nrun/main_scene="res://main.tscn"\nconfig/features=PackedStringArray("4.4", "Forward Plus")\n';
export const MAIN = '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n';

/** A project folder holding `files` ({path: string or Buffer}); project.godot and main.tscn are there unless given. */
export function mini(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "go-agent-"));
  put(dir, { "project.godot": SETTINGS, "main.tscn": MAIN, ...files });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function put(dir, files) {
  for (const [f, data] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), data);
  }
}

export const png = (size, shade = 128) => encodePng(size, size, Buffer.alloc(size * size * 4, shade));

/** The .import file of a texture: compress/mode and, when given, the imported artefacts it names. */
export function textureImport(file, { mode = 0, dest = null, limit = 0, mipmaps = false } = {}) {
  const paths = dest ?? [];
  return `[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\n${paths.length === 1 ? `path="res://${paths[0]}"\n` : paths.map((p) => `path.${/\.(\w+)\.ctex$/.exec(p)?.[1] ?? "x"}="res://${p}"\n`).join("")}\n[deps]\n\nsource_file="res://${file}"\ndest_files=[${paths.map((p) => `"res://${p}"`).join(", ")}]\n\n[params]\n\ncompress/mode=${mode}\nmipmaps/generate=${mipmaps}\nprocess/size_limit=${limit}\n`;
}

/** A PCM WAV: 16-bit, `seconds` long. */
export function wav(seconds, { rate = 44100, channels = 2 } = {}) {
  const data = Math.floor(seconds * rate) * channels * 2;
  const b = Buffer.alloc(44 + data);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(36 + data, 4);
  b.write("WAVEfmt ", 8, "latin1");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * channels * 2, 28);
  b.writeUInt16LE(channels * 2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36, "latin1");
  b.writeUInt32LE(data, 40);
  return b;
}

export const wavImport = (file, mode = 0) => `[remap]\n\nimporter="wav"\ntype="AudioStreamWAV"\n\n[deps]\n\nsource_file="res://${file}"\n\n[params]\n\nforce/8_bit=false\nforce/mono=false\nforce/max_rate=false\ncompress/mode=${mode}\n`;

let clock = Date.UTC(2026, 0, 1) / 1000;
/**
 * A benchmark report as the probe writes it, saved as .gameoptimizer/bench/<label>.json. Each call is one minute
 * newer than the one before (the runs are ordered by file time).
 */
export function fakeRun(dir, label, { p50 = 10, p99 = 14, hitches = 0, draws = 1000, video = 512, adapter = "Test GPU", renderer = "forward_plus", mode = "stations", custom, git, stations = [], extra = {} } = {}) {
  const bench = join(dir, ".gameoptimizer", "bench");
  mkdirSync(bench, { recursive: true });
  const report = { version: 2, renderer, adapter, resolution: [1920, 1080], mode, frames: 300, frame_ms: { p50, p95: (p50 + p99) / 2, p99, max: p99 * 1.5 }, hitch_count: hitches, monitors: { draw_calls: { avg: draws, max: draws * 1.5 }, video_mem_mb: { avg: video, max: video }, nodes: { avg: 3000, max: 3100 } }, stations, ...(custom ? { custom_monitors: custom } : {}), ...(git ? { git } : {}), ...extra };
  const file = join(bench, `${label}.json`);
  writeFileSync(file, JSON.stringify(report));
  clock += 60;
  utimesSync(file, clock, clock);
  return file;
}

/** Runs the command line: {code, out, err}. */
export async function cli(argv) {
  const out = [];
  const err = [];
  const o = process.stdout.write;
  const e = process.stderr.write;
  process.stdout.write = (s) => (out.push(String(s)), true);
  process.stderr.write = (s) => (err.push(String(s)), true);
  try {
    const code = await cliMain(argv);
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}
