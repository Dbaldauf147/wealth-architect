import { describe, it, expect } from 'vitest';
import { existsSync } from 'fs';
import { chartFontOptions, chartTextRenders } from './chartFont.js';

describe('chart font', () => {
  it('hands resvg the bundled font by path, with system fonts off', () => {
    const o = chartFontOptions();
    expect(o.loadSystemFonts).toBe(false);
    expect(o.defaultFontFamily).toBe('DejaVu Sans');
    expect(o.fontFiles).toHaveLength(1);
    expect(existsSync(o.fontFiles[0])).toBe(true);
    // The native build ignores buffers; a buffer here means charts with no words.
    expect(o).not.toHaveProperty('fontBuffers');
  });

  it('draws text with nothing but that font', () => {
    expect(chartTextRenders()).toBe(true);
  });
});
