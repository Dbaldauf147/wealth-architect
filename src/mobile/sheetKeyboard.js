import { useState, useEffect } from 'react';

/* Where the keyboard is, so the sheet can sit on top of it.

   The sheet is anchored to the bottom of the layout viewport, and opening the
   keyboard does not shrink that viewport on iOS — so tapping the search box
   slides the list it filters underneath the keyboard, which is exactly where
   you cannot read it. The visual viewport does know where the keyboard ends;
   measure the gap between the two and lift the sheet by it. */
export function useKeyboardInset() {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return undefined;
    const update = () => {
      const gap = window.innerHeight - vv.height - vv.offsetTop;
      // A collapsing URL bar and sub-pixel rounding both land in this gap.
      // Only something keyboard-sized is worth moving the sheet for.
      setInset(gap > 90 ? Math.round(gap) : 0);
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);
  return inset;
}

// Riding above the keyboard costs the sheet that much of its own height, or
// the top of it would run off the screen instead.
export function sheetStyle(inset) {
  return inset ? { bottom: inset, maxHeight: `calc(88dvh - ${inset}px)` } : undefined;
}
