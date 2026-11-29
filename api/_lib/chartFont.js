/* The font the emailed charts are lettered in.

   Charts are rasterized to PNG with resvg, and the serverless runtime has no
   system fonts, so the font is bundled (api/_assets/DejaVuSans.ttf) and handed
   to resvg by PATH, as `fontFiles`.

   By path, not as a buffer: the native @resvg/resvg-js build ignores
   `fontBuffers` (that option belongs to the wasm build). Passing a buffer
   looked fine on any machine with fonts installed and produced charts with
   bars and no words in production — every label, total and axis missing. */

import { existsSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { Resvg } from '@resvg/resvg-js';

const FAMILY = 'DejaVu Sans';

let FONT_PATH; // undefined = not looked for yet, null = not found
function fontPath() {
  if (FONT_PATH !== undefined) return FONT_PATH;
  // Beside the deployed module, or under the project root, where
  // vercel.json's includeFiles puts it.
  const places = [
    () => fileURLToPath(new URL('../_assets/DejaVuSans.ttf', import.meta.url)),
    () => join(process.cwd(), 'api', '_assets', 'DejaVuSans.ttf'),
  ];
  FONT_PATH = null;
  for (const place of places) {
    try {
      const p = place();
      if (existsSync(p)) { FONT_PATH = p; break; }
    } catch { /* try the next place */ }
  }
  if (!FONT_PATH) console.warn('Chart font not found: charts will have no text');
  return FONT_PATH;
}

/** resvg's `font` option: the bundled font only, or system fonts if it's missing. */
export function chartFontOptions() {
  const path = fontPath();
  return path
    ? { fontFiles: [path], loadSystemFonts: false, defaultFontFamily: FAMILY }
    : { loadSystemFonts: true };
}

/** Whether text actually comes out: draws a word and looks for ink. */
export function chartTextRenders() {
  try {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 30"><text x="2" y="22" font-size="20" fill="#000" font-family="-apple-system,'Segoe UI',sans-serif">Income</text></svg>`;
    const { pixels } = new Resvg(svg, { fitTo: { mode: 'width', value: 120 }, font: chartFontOptions() }).render();
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 0) return true;
    return false;
  } catch {
    return false;
  }
}
