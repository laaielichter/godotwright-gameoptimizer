// The display-size part of the textures fix (fit_display): process/size_limit for the 2D textures that are only
// ever drawn by TextureRects that stretch them to their own rect, at the largest size they are shown. Only those
// .import files are edited, through the transaction.
import { displaySizes } from "../analyze/display.mjs";
import { setImportParams } from "./settings.mjs";

const mb = (b) => Math.round((b / 1048576) * 10) / 10;

export function fixTexturesForDisplay(project, tx) {
  const { candidates, skipped, assumptions } = displaySizes(project);
  const done = [];
  const manual = [];
  let before = 0;
  let after = 0;
  for (const c of candidates) {
    if (!c.fixable) {
      manual.push({ file: c.file, source: `${c.width}x${c.height}`, size_limit: c.limit, why: "drawn at the texture's own size (sprite, nine-patch, keep or tile mode): resize it and rescale the node" });
      continue;
    }
    if (!setImportParams(project, tx, c.file, { "process/size_limit": c.limit })) continue;
    done.push({ file: c.file, source: `${c.width}x${c.height}`, displayed_max: `${c.displayed.width}x${c.displayed.height}`, set: { "process/size_limit": c.limit } });
    before += c.vram;
    after += c.vramAfter;
  }
  return { textures: done.length, vram_mb_before: mb(before), vram_mb_after: mb(after), files: done.slice(0, 40), ...(manual.length ? { not_capped: manual.slice(0, 20) } : {}), ...(Object.keys(skipped).length ? { skipped } : {}), assumed: assumptions };
}
