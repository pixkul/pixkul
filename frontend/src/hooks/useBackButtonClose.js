import { useEffect, useRef } from "react";

/**
 * Makes the browser/hardware back button close an open overlay --
 * Lightbox, the Show Faces filmstrip, a family tree drill-down popup
 * -- instead of leaving the page entirely, which is what happens by
 * default: plain useState-driven overlays never touch the History
 * API at all, so the browser only ever has one history entry for the
 * whole session, and back has nothing to step through.
 *
 * IMPORTANT DESIGN NOTE: uses ONE shared, module-level stack and ONE
 * global popstate listener, not a separate listener per hook
 * instance. A separate listener per overlay would mean that when two
 * overlays are open at once -- Lightbox, then Show Faces opened on
 * top of it -- BOTH listeners fire on a single back press,
 * incorrectly closing both at once instead of just the innermost one.
 * Routing every overlay through one shared stack, where a single
 * global listener pops and calls only the TOP entry, is what makes a
 * single back press close exactly one level, innermost first.
 *
 * Usage:
 *   const closeAndPop = useBackButtonClose(isOpen, () => setOpen(false));
 *   ...
 *   <button onClick={closeAndPop}>Close</button>
 *
 * Pass the RETURNED function to every UI element that closes this
 * overlay (a close button, clicking outside, Cancel) -- never call
 * your own close handler directly from those. Both paths -- an
 * actual back-button press, and clicking an in-app close control --
 * end up going through the exact same stack-pop flow this way, which
 * is what keeps the browser's history position and every overlay's
 * open/closed state from ever drifting out of sync with each other.
 */
const overlayStack = [];

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    const closer = overlayStack.pop();
    if (closer) closer();
  });
}

export function useBackButtonClose(isOpen, onClose) {
  const wasOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  const entryRef = useRef(null);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      window.history.pushState({ pixkulOverlay: true }, "");
      const entry = () => onCloseRef.current();
      entryRef.current = entry;
      overlayStack.push(entry);
    } else if (!isOpen && wasOpenRef.current && entryRef.current) {
      // Closed some way OTHER than the global listener above popping
      // it (e.g. a direct state reset elsewhere, not this hook's own
      // returned close function) -- remove our own entry from the
      // shared stack so a later back-press never calls a stale closer
      // for something that isn't open anymore. Only removes it if
      // it's genuinely still present -- the normal close path already
      // popped it off via the listener before this effect even runs.
      const idx = overlayStack.indexOf(entryRef.current);
      if (idx !== -1) overlayStack.splice(idx, 1);
      entryRef.current = null;
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  // Unmounting while still open is the same cleanup as above -- e.g.
  // switching tabs directly while Lightbox is open, without going
  // through its own close button first.
  useEffect(() => {
    return () => {
      if (entryRef.current) {
        const idx = overlayStack.indexOf(entryRef.current);
        if (idx !== -1) overlayStack.splice(idx, 1);
        entryRef.current = null;
      }
    };
  }, []);

  return () => {
    // Deliberately does NOT call onClose() directly -- history.back()
    // triggers the shared global listener above, which pops the
    // stack (removing this entry) and calls it -- so there is only
    // ever one code path that actually flips any overlay's state
    // closed, regardless of which of the two ways the user chose to
    // close it.
    window.history.back();
  };
}
