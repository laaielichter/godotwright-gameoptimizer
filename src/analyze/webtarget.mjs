// Web-build rules (target "web"): what a browser has to download and hold in memory, and what the hosting has to
// provide. The other target rules (renderer, ETC2/ASTC import, lights per mesh) are in targets.mjs; a web or mobile
// build whose export is refused without ETC2/ASTC import is its target/etc2-astc-off. Quiet for every other target.
// Checked against the Godot 4.3 to 4.5 web export plugin (platform/web/export): variant/thread_support,
// vram_texture_compression/for_desktop and for_mobile, progressive_web_app/*.
import { sizeReport, mb } from "../size.mjs";
import { exportPresets, versionAtLeast } from "./targets.mjs";
import { wavInfo, defaultCompressMode, COMPRESS } from "./audio.mjs";

const MB = 1048576;
/** The whole pack: a first visit downloads all of it before the game starts. */
export const WEB_DOWNLOAD_MB = { medium: 50, high: 150 };
/** One file: it sits in the downloaded pack and is copied into the WebAssembly heap when it loads. */
export const WEB_FILE_MB = { low: 50, medium: 200 };
/** Uncompressed WAV in the download. */
export const WEB_PCM_MB = { low: 10, medium: 40 };

export function analyze(project, ctx = {}) {
  if (ctx.target !== "web") return [];
  const out = [];
  const presets = exportPresets(project);
  const web = presets.filter((p) => p.platform === "Web");
  const where = (list) => list.map((p) => ({ file: "export_presets.cfg", preset: p.name, platform: p.platform }));
  let size = null;
  try {
    size = sizeReport(project, { preset: web[0]?.name, limit: 5 });
  } catch {
    size = null; // an export_presets.cfg this cannot read: the export rules report it
  }
  if (size) {
    const basis = size.preset ? `preset "${size.preset}"` : "every resource (no Web export preset)";
    const est = size.estimated.files ? ` ${size.estimated.mb} MB of it is an estimate: ${size.estimated.files} files are not imported yet.` : "";
    // ---- the download ---------------------------------------------------------------------------------------
    if (size.total_bytes >= WEB_DOWNLOAD_MB.medium * MB) {
      const types = Object.entries(size.by_type).filter(([, v]) => v.bytes > 0).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 3).map(([t, v]) => `${t} ${v.mb} MB`);
      out.push({
        id: "web/download-large",
        severity: size.total_bytes >= WEB_DOWNLOAD_MB.high * MB ? "high" : "medium",
        category: "loading",
        title: `The web build downloads about ${size.total_mb} MB before it starts`,
        detail: `A web export has no installer: the browser fetches the whole .pck (and the engine's .wasm, not counted here) before the first frame, on every first visit, and keeps it in memory. Counted from ${basis}: ${types.join(", ")}.${est} Players on phones and slow lines leave long before ${WEB_DOWNLOAD_MB.medium} MB arrive. Ship less in the first pack (compress audio, cap texture sizes, leave unused files out with exclude_filter), and load the rest later from extra packs with ProjectSettings.load_resource_pack. Serving the files with Brotli or gzip helps the .wasm and scenes, not compressed textures or audio.`,
        evidence: size.largest.map((x) => ({ file: x.file, mb: x.mb, type: x.type, ...(x.estimated ? { estimated: true } : {}) })),
        metric: { mb: size.total_mb, files: size.files },
        fix: null,
        gain: "a shorter first load",
        risk: "none",
      });
    }
    // ---- single files ---------------------------------------------------------------------------------------
    const big = size.items.filter((x) => x.bytes >= WEB_FILE_MB.low * MB);
    if (big.length) {
      out.push({
        id: "web/file-too-large",
        severity: big.some((x) => x.bytes >= WEB_FILE_MB.medium * MB) ? "medium" : "low",
        category: "memory",
        title: `${big.length} ${big.length === 1 ? "file" : "files"} of ${WEB_FILE_MB.low} MB or more ${big.length === 1 ? "ships" : "ship"} in the web build`,
        detail: `The browser holds the downloaded pack in memory, and loading a resource copies it into the WebAssembly heap: a ${WEB_FILE_MB.low} MB file costs that twice while it loads, in a tab that browsers stop at a few hundred MB on phones and at 2 to 4 GB on desktops. Nothing is streamed from disk. Split such a file (a texture atlas into its parts, a long recording into tracks), store it smaller (Ogg Vorbis, a lower size limit), or leave it out of the web build.`,
        evidence: big.slice(0, 10).map((x) => ({ file: x.file, mb: mb(x.bytes), type: x.type, ...(x.estimated ? { estimated: true } : {}) })),
        fix: null,
        risk: "none",
      });
    }
    // ---- uncompressed audio ---------------------------------------------------------------------------------
    const fallback = defaultCompressMode(project.engineVersion);
    const pcm = [];
    for (const x of size.items) {
      if (!/\.wav$/i.test(x.file)) continue;
      const imp = project.importOf(x.file);
      if (!imp || imp.importer !== "wav") continue;
      const explicit = imp.param("compress/mode");
      if ((typeof explicit === "number" ? explicit : fallback) !== COMPRESS.pcm) continue;
      const info = wavInfo(project.abs(x.file));
      if (!info?.importable) continue;
      pcm.push({ file: x.file, bytes: x.bytes, seconds: Math.round(info.seconds * 10) / 10 });
    }
    const pcmBytes = pcm.reduce((a, x) => a + x.bytes, 0);
    if (pcmBytes >= WEB_PCM_MB.low * MB) {
      out.push({
        id: "web/uncompressed-audio",
        severity: pcmBytes >= WEB_PCM_MB.medium * MB ? "medium" : "low",
        category: "loading",
        title: `${mb(pcmBytes)} MB of the web download is uncompressed WAV (${pcm.length} ${pcm.length === 1 ? "file" : "files"})`,
        detail: "PCM audio is about 10 MB per minute of stereo, and HTTP compression barely shrinks it. On the web every byte is downloaded before the game starts. Keep PCM for short effects only: import music, ambience and long voice lines as Ogg Vorbis, or set the WAV importer's compressed mode (Quite OK Audio from Godot 4.3, IMA-ADPCM before). `optimizer_fix audio` does that for the files of min_seconds or longer (10 by default); re-import after.",
        evidence: pcm.sort((a, b) => b.bytes - a.bytes).slice(0, 10).map((x) => ({ file: x.file, mb: mb(x.bytes), seconds: x.seconds })),
        metric: { mb: mb(pcmBytes), files: pcm.length },
        fix: null,
        gain: "a smaller download",
        risk: "reimport",
      });
    }
  }
  // ---- threads and hosting ------------------------------------------------------------------------------------
  const pwaHeaders = (p) => p.option("progressive_web_app/enabled") === true && p.option("progressive_web_app/ensure_cross_origin_isolation_headers") !== false;
  const old = project.engineVersion && !versionAtLeast(project, 4, 3);
  const threaded = web.filter((p) => (old || p.option("variant/thread_support") === true) && !pwaHeaders(p));
  if (threaded.length) {
    out.push({
      id: "web/threads-need-cross-origin-isolation",
      severity: "info",
      category: "settings",
      title: old ? "The web build needs a cross-origin isolated page (Godot before 4.3 always uses threads)" : `Web preset${threaded.length === 1 ? "" : "s"} with thread support: the host must send cross-origin isolation headers`,
      detail: `${old ? "Web exports of Godot 4.0 to 4.2 need SharedArrayBuffer" : "variant/thread_support builds the game with threads, which need SharedArrayBuffer"}: browsers only provide it on a cross-origin isolated page, one served with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp. Without the headers the game does not start. itch.io has a switch for it (SharedArrayBuffer support); GitHub Pages and other static hosts that cannot set headers need the export's progressive web app option (progressive_web_app/enabled with ensure_cross_origin_isolation_headers), whose service worker adds them. Isolation also blocks third-party scripts and iframes that do not opt in (ads, some SDKs).${old ? " From Godot 4.3 a web export runs without threads by default." : " A build without thread support runs anywhere, with audio and loading on the main thread."}`,
      evidence: [...where(threaded), ...(old ? [] : [{ option: "variant/thread_support", now: true }])],
      fix: null,
      risk: "none",
    });
  }
  // ---- texture formats for phones' browsers -------------------------------------------------------------------
  const desktopOnly = web.filter((p) => p.option("vram_texture_compression/for_mobile") !== true);
  if (desktopOnly.length) {
    const vram = project.ext(".png", ".jpg", ".jpeg", ".webp", ".tga", ".bmp", ".exr", ".hdr", ".svg").filter((f) => project.importOf(f)?.importer === "texture" && project.importOf(f).param("compress/mode") === 2);
    if (vram.length) {
      out.push({
        id: "web/no-mobile-texture-format",
        severity: "info",
        category: "memory",
        title: `The web build packs ${vram.length} VRAM-compressed ${vram.length === 1 ? "texture" : "textures"} without ETC2/ASTC copies`,
        detail: "vram_texture_compression/for_mobile is off in the Web preset, so the pack holds only the S3TC/BPTC copies of VRAM-compressed textures. Desktop browsers use them as they are; the GPUs of phones and tablets do not support S3TC or BPTC. If the game is meant to run in mobile browsers too, turn for_mobile on (it needs rendering/textures/vram_compression/import_etc2_astc, and a re-import); the pack then carries both copies, which adds to the download. A desktop-only web game can leave it off.",
        evidence: [...where(desktopOnly), ...vram.slice(0, 5).map((f) => ({ file: f }))],
        fix: null,
        risk: "reimport",
      });
    }
  }
  return out;
}

export const EXPLAIN = {
  "web-build": {
    title: "Web builds: download size, memory and hosting",
    findings: ["web/"],
    text: "A web export is fetched, not installed: the browser downloads the engine's .wasm and the whole .pck before the first frame and keeps the pack in memory; nothing is read from disk later. So the size of the pack is the first load time, and a large file costs memory twice while it loads. web/download-large counts what the Web preset packs (optimizer_size, with estimates marked for files that are not imported yet) and fires from 50 MB; web/file-too-large lists single files of 50 MB or more; web/uncompressed-audio adds up WAV files imported as PCM once they pass 10 MB. Cut the first pack: compressed audio, capped texture sizes, unused files excluded, later content in extra packs loaded with ProjectSettings.load_resource_pack. web/threads-need-cross-origin-isolation: a build with thread support (variant/thread_support; always before Godot 4.3) needs SharedArrayBuffer, which browsers give only to pages served with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp; hosts that cannot set headers need the progressive web app option, whose service worker adds them. web/no-mobile-texture-format: a Web preset without vram_texture_compression/for_mobile packs only S3TC/BPTC copies of VRAM-compressed textures, which phone GPUs do not support.",
    check: "optimizer_size with the Web preset shows the pack by type and the largest files; export, then optimizer_size with pack for the real bytes. Open the exported page from the host you ship on: a missing header shows as an error about SharedArrayBuffer or cross-origin isolation in the browser console.",
  },
};
