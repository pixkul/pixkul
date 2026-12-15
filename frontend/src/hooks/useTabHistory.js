import { useEffect, useRef } from "react";

/**
 * Makes the browser/hardware back button step back through PixKul's
 * own tabs (Gallery, Persons, Map, ...) instead of leaving the app
 * entirely -- a genuinely different pattern from
 * useBackButtonClose's boolean open/close overlays, since a tab is
 * always "open," just showing different content, and there are more
 * than two possible values.
 *
 * Usage: call once, at the top level where `tab` state actually
 * lives (App.jsx) -- useTabHistory(tab, setTab). Nothing needs to be
 * returned or threaded through, since ordinary tab-switch clicks
 * keep calling setTab(...) directly, exactly as before; this hook
 * only adds the back-button behavior on top; it changes nothing
 * about how tabs are switched going forward.
 */
export function useTabHistory(tab, setTab) {
  const isPoppingRef = useRef(false);
  const isFirstTabEffectRun = useRef(true);

  // Attaches state to the CURRENT (already-existing) history entry
  // rather than pushing a new one -- so the very first tab the app
  // opens on has a recorded value too, without adding an extra step
  // the user would need to press back through to leave the app
  // entirely.
  useEffect(() => {
    window.history.replaceState({ pixkulTab: tab }, "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Pushes one new entry per genuine tab switch -- but not on the
  // very first render (isFirstTabEffectRun; the replaceState above
  // already covers that moment), and not when the tab changed
  // BECAUSE of a popstate event just below (isPoppingRef) -- pushing
  // again in that case would fight the back-navigation that's
  // already happening and corrupt the position the browser is
  // tracking.
  useEffect(() => {
    if (isFirstTabEffectRun.current) {
      isFirstTabEffectRun.current = false;
      return;
    }
    if (isPoppingRef.current) {
      isPoppingRef.current = false;
      return;
    }
    window.history.pushState({ pixkulTab: tab }, "");
  }, [tab]);

  useEffect(() => {
    const handlePopState = (event) => {
      if (event.state && event.state.pixkulTab) {
        isPoppingRef.current = true;
        setTab(event.state.pixkulTab);
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
