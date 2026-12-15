// TV shell: mode detection + D-pad spatial navigation.
//
// Single APK, dual launcher (see AndroidManifest.xml's two intent
// filters on the same MainActivity) -- this file is what makes the
// SAME web UI actually behave differently once it's genuinely running
// on an Android TV, per Google's own guidance that a TV experience
// should render differently rather than reuse the phone's touch
// layout as-is. Detection itself is native-only (see TvModePlugin.java
// -- UiModeManager.getCurrentModeType(), not derivable from screen
// size or touch support alone), exposed here the same
// zero-extra-JS-wiring way PhotoAccess and SpeechRecognition already
// are (window.Capacitor.Plugins.<Name>, populated by the native bridge
// with no bundler and no per-plugin JS file needed -- see CLAUDE.md's
// own note on this from the voice assistant work).

(function () {
  "use strict";

  function applyTvMode(isTv) {
    document.body.classList.toggle("tv-mode", isTv);
    // #tvNav ships in index.html with both "tv-nav" and "hidden" on it
    // (hidden by default so a phone build with this script missing/
    // failing never shows it). ".hidden" is `display: none !important`
    // (see styles.css) specifically so nothing can accidentally show a
    // hidden screen/overlay via a plain CSS rule -- but that same
    // !important also means the stylesheet's own ".tv-mode .tv-nav
    // { display: flex }" rule can never win against it. A real bug
    // found this way on the TV emulator: tv-mode was detected and
    // applied correctly, but neither nav bar ever appeared, because
    // this "hidden" class was never actually removed here. Toggling it
    // directly on the element (not just relying on the .tv-mode body
    // class) is the fix.
    const tvNav = document.getElementById("tvNav");
    if (tvNav) tvNav.classList.toggle("hidden", !isTv);
    window.dispatchEvent(new CustomEvent("tvModeDetected", { detail: { isTv } }));
  }

  async function detectTvMode() {
    const TvMode = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TvMode;
    if (!TvMode) {
      // Not present at all (e.g. a build without the plugin synced
      // in) -- default to the phone UI rather than leave the app in
      // an undecided visual state.
      applyTvMode(false);
      return;
    }
    try {
      const result = await TvMode.isTelevision();
      applyTvMode(!!result.isTelevision);
    } catch (err) {
      applyTvMode(false);
    }
  }
  detectTvMode();

  // ---- D-pad spatial navigation ----
  //
  // Investigated directly rather than assumed this would just work:
  // Android's WebView forwards a D-pad press to web content as a
  // plain ArrowUp/Down/Left/Right keydown event once the WebView
  // itself holds Android View focus, but implements no 2D "move focus
  // to the nearest element in that direction" behavior of its own --
  // that's ordinary browser behavior (Tab-order only), not a WebView
  // gap. A visually 2D focusable layout (Gallery's thumbnail grid,
  // Family Tree's absolutely-positioned nodes) needs this written in
  // JS. See CLAUDE.md for how this was actually confirmed against a
  // real D-pad rather than assumed from reading about WebView.
  // Real bug found live on a real Android TV: D-pad-ing down from the
  // Settings overlay's own close button jumped straight through to a
  // Gallery thumbnail sitting behind it, not to the URL input inside
  // the overlay itself -- moveFocus() searched the entire document with
  // no awareness that a full-screen modal was covering the screen, so
  // background content geometrically "closer" than the modal's own
  // controls kept winning. Every overlay this app uses (Settings,
  // Gallery's lightbox/Smart Query/Bin, Family Tree's relatives/friends
  // popup, the voice assistant overlay) is a full-screen
  // `position:fixed; inset:0` layer painted on top of everything else
  // (see CLAUDE.md's cross-screen navigation note on this pattern) --
  // when one of these is open, D-pad focus must be trapped inside it,
  // the same way any real modal dialog traps keyboard/D-pad focus.
  function activeOverlayRoot() {
    // Deliberately NOT checking el.offsetParent here (unlike
    // focusableElements()'s own visibility filter below) -- a real bug
    // found live on a real Android TV: every one of these overlays is
    // `position: fixed` (see CLAUDE.md's cross-screen navigation note),
    // and per spec a fixed-position element's own offsetParent is null
    // regardless of whether it's actually visible on screen, which made
    // this function always return null -- silently never trapping focus
    // at all -- even while an overlay was genuinely open and covering
    // the whole screen. Each selector below already encodes its own
    // "is this actually showing" condition instead: the five dynamically
    // created overlays only exist in the DOM at all while open (created
    // via appendChild, `.remove()`d on close -- see each screen's own
    // close function), and #settingsPanel's `:not(.hidden)` mirrors the
    // one case that's always present and toggled by a class instead.
    const selectors = [
      "#voiceOverlay",
      "#gallerySlideshowOverlay",
      "#galleryLightbox",
      "#smartQueryOverlay",
      "#binOverlay",
      "#familyTreeBadgeOverlay",
      "#settingsPanel:not(.hidden)",
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function focusableElements() {
    const root = activeOverlayRoot() || document;
    return Array.from(root.querySelectorAll("[data-tv-focusable]:not([disabled])")).filter(
      (el) => el.offsetParent !== null && !el.closest(".hidden")
    );
  }

  function moveFocus(direction) {
    const all = focusableElements();
    if (all.length === 0) return;
    const active = document.activeElement;
    if (!active || !all.includes(active)) {
      all[0].focus();
      return;
    }
    const rect = active.getBoundingClientRect();
    const originX = rect.left + rect.width / 2;
    const originY = rect.top + rect.height / 2;
    let best = null;
    let bestScore = Infinity;
    for (const el of all) {
      if (el === active) continue;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const dx = x - originX;
      const dy = y - originY;
      let primary;
      let cross;
      if (direction === "up") {
        if (dy >= -1) continue;
        primary = -dy;
        cross = Math.abs(dx);
      } else if (direction === "down") {
        if (dy <= 1) continue;
        primary = dy;
        cross = Math.abs(dx);
      } else if (direction === "left") {
        if (dx >= -1) continue;
        primary = -dx;
        cross = Math.abs(dy);
      } else {
        if (dx <= 1) continue;
        primary = dx;
        cross = Math.abs(dy);
      }
      // Cross-axis distance weighted heavier than primary-axis
      // distance -- keeps "right" inside the same visual row moving to
      // the immediately adjacent cell, rather than jumping to the next
      // row just because it's geometrically a little closer overall.
      const score = primary + cross * 3;
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }
    if (best) {
      best.focus();
      best.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  document.addEventListener("keydown", (e) => {
    if (!document.body.classList.contains("tv-mode")) return;
    const map = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
    const dir = map[e.key];
    if (dir) {
      moveFocus(dir);
      e.preventDefault();
      return;
    }
    // A plain <div tabindex="0"> (Gallery thumbs, Family Tree nodes --
    // neither is a real <button>) doesn't fire "click" on Enter/D-pad
    // center the way a real <button> natively does; this makes every
    // data-tv-focusable element behave as if it were one, without
    // having to rebuild each of those as an actual <button>.
    if (e.key === "Enter" || e.key === " ") {
      const active = document.activeElement;
      if (active && active.hasAttribute("data-tv-focusable") && active.tagName !== "BUTTON" && active.tagName !== "A") {
        e.preventDefault();
        active.click();
      }
    }
  });

  window.TvNav = { moveFocus, focusableElements };
})();
