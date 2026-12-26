// Gallery screen -- month-grouped grid with search, filters, and a
// lightbox. Exposes window.GalleryScreen.render(container), called by
// the router in app.js whenever the Gallery tab becomes active.
//
// NOTE: written carefully but not run against a real device or
// server -- see api-pixkul.js's own header for which endpoints are
// verified versus based on this project's documented history.

(function () {
  "use strict";

  const state = {
    items: [],
    // events = *event* search patterns.
    filters: { persons: [], locations: [], q: "", start_date: "", end_date: "", person_logic: "and", year: null, events: [] },
    // true once a gallery response carried event_text, i.e. the
    // server supports event names. Until then no 🏷 button and no
    // ✱ chips, so an older server never silently ignores an event filter.
    serverHasEvents: false,
    showTags: true,
    page: 1,
    hasMore: true,
    loading: false,
    currentIndex: null, // index into state.items when the lightbox is open
    // ONE select mode for everything done to several files at once:
    // Set date / place / event and Send to Memories. Kept as a
    // single ☑ so there are never two look-alike select icons.
    selectMode: false,
    selectedIds: new Set(),
    allMatching: false, // "All N" = every file matching the current filter, resolved by the server
    excludedIds: new Set(), // files tapped off while allMatching
    total: null, // gallery total for the current filter (page 1's "total")
    timeline: [], // every year/month with at least one file, repository-wide -- see loadTimeline()
    slideshowStartId: null, // the pinned "start slideshow here" photo, if any -- see the Slideshow feature below
  };

  let containerEl = null;
  let initialized = false;

  // Feature flags (generic system -- GET /api/config/feature-flags ->
  // { [flag_name]: { label, enabled } }): fetched once during this
  // screen's own init below, cached session-wide in api-pixkul.js
  // itself so this is the only place that needs to trigger the actual
  // fetch. isFeatureEnabled() defaults to false for a flag that hasn't
  // loaded yet (or doesn't exist at all) -- exactly the "hidden unless
  // explicitly enabled" behavior every gate using this should have,
  // not an assumption specific to any one flag.
  let featureFlags = {};
  function isFeatureEnabled(flagName) {
    return !!(featureFlags[flagName] && featureFlags[flagName].enabled);
  }

  // "Did you mean" chips under a location box. host = an empty element under the input; onPick(text)
  // runs after the box holds the chosen spelling. Answers for older text are dropped (reqId).
  function attachPlaceSuggestions(input, host, onPick) {
    let timer = null;
    let reqId = 0;
    let picked = null;
    const update = () => {
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 3 || q === picked) { host.innerHTML = ""; return; }
      const id = ++reqId;
      timer = setTimeout(async () => {
        const list = await window.PixKulAPI.suggestPlaces(q, 3);
        if (id !== reqId) return;
        host.innerHTML = list.length
          ? `<span class="place-suggestions-label">Did you mean</span>` + list.map((x, i) =>
            `<button type="button" class="place-suggestion-chip" data-i="${i}">${escapeHtml(x.text)}</button>`).join("")
          : "";
        host.querySelectorAll(".place-suggestion-chip").forEach((b) => b.addEventListener("click", () => {
          picked = list[Number(b.dataset.i)].text;
          input.value = picked;
          host.innerHTML = "";
          if (onPick) onPick(picked);
        }));
      }, 300);
    };
    input.addEventListener("input", update);
    update();
  }

  function escapeHtml(s) {
    const div = document.createElement("div");
    div.textContent = s == null ? "" : String(s);
    return div.innerHTML;
  }

  function monthKey(dateStr) {
    // true_datetime is "YYYY-MM-DD HH:MM:SS" -- group by year+month.
    return (dateStr || "").slice(0, 7);
  }

  function monthLabel(key) {
    if (!key) return "Unknown date";
    const [y, m] = key.split("-");
    const d = new Date(Number(y), Number(m) - 1, 1);
    return d.toLocaleDateString(undefined, { year: "numeric", month: "long" });
  }

  function groupByMonth(items) {
    const groups = [];
    let current = null;
    for (const item of items) {
      const key = monthKey(item.true_datetime);
      if (!current || current.key !== key) {
        current = { key, items: [] };
        groups.push(current);
      }
      current.items.push(item);
    }
    return groups;
  }

  async function loadFirstPage() {
    state.page = 1;
    state.hasMore = true;
    state.items = [];
    await loadNextPage();
  }

  async function loadNextPage() {
    if (state.loading || !state.hasMore) return;
    state.loading = true;
    try {
      const [galleryResult, tagsResult] = await Promise.all([
        window.PixKulAPI.fetchGallery(state.filters, state.page, 60),
        state.page === 1 ? window.PixKulAPI.fetchShowThumbnailTags().catch(() => ({ enabled: true })) : Promise.resolve(null),
      ]);
      if (tagsResult) state.showTags = !!tagsResult.enabled;
      if (state.page === 1 && galleryResult && galleryResult.total != null) state.total = galleryResult.total;
      const newItems = galleryResult.items || galleryResult || [];
      if (!state.serverHasEvents && newItems.some((it) => it && Object.prototype.hasOwnProperty.call(it, "event_text"))) {
        state.serverHasEvents = true; // see state.serverHasEvents
      }
      state.items = state.items.concat(newItems);
      state.hasMore = newItems.length >= 60;
      state.page += 1;
    } catch (err) {
      console.error("Gallery load failed:", err);
    } finally {
      state.loading = false;
    }
  }

  // Matches the desktop web app's SearchBar.jsx parseActive() exactly:
  // the LAST @ or # in the text (whichever comes later) starts an
  // active token, up to the next space. A few internal spaces are a
  // normal, expected part of typing a real multi-word name -- cutting
  // off on the FIRST space broke exactly that common case the moment
  // the space bar was pressed. Only give up once there are more than 4
  // spaces, generous enough to cover a real full name (including a
  // trailing space after a complete one) while still giving up once
  // the user has clearly moved on to an unrelated sentence.
  function parseActiveToken(value) {
    const atIdx = value.lastIndexOf("@");
    const hashIdx = value.lastIndexOf("#");
    const idx = Math.max(atIdx, hashIdx);
    if (idx === -1) return { kind: null, query: "", prefixIndex: null };
    const fragment = value.slice(idx + 1);
    const spaceCount = (fragment.match(/ /g) || []).length;
    if (spaceCount > 4) return { kind: null, query: "", prefixIndex: null };
    const kind = value[idx] === "@" ? "person" : "location";
    return { kind, query: fragment, prefixIndex: idx };
  }

  // *event* tokens, same rules as desktop SearchBar.jsx:
  // starts with "*", ends with a "*" followed by a space or the end; inner
  // "*" = any text; max 5 chips of 30 characters; matching ignores case.
  const EVENT_TOKEN_RE = /(^|\s)\*([^\s*][^]*?)\*(?=\s|$)/g;
  const EVENT_MAX_TOKENS = 5;
  const EVENT_MAX_LEN = 30;
  function extractEventTokens(value) {
    const found = [];
    const rest = value.replace(EVENT_TOKEN_RE, (m, lead, inner) => {
      const core = inner.replace(/^\*+|\*+$/g, "").trim().slice(0, EVENT_MAX_LEN);
      if (core.replace(/\*/g, "").trim()) found.push(core);
      return lead;
    });
    return { found, rest: rest.replace(/\s{2,}/g, " ").replace(/^\s+/, "") };
  }
  // moves complete *...* tokens from the search text into
  // state.filters.events. Returns true if anything was added.
  function absorbEventTokens(input) {
    if (!state.serverHasEvents) return false;
    const { found, rest } = extractEventTokens(input.value);
    if (found.length === 0) return false;
    const events = state.filters.events || (state.filters.events = []);
    let added = false;
    found.forEach((f) => {
      if (events.length < EVENT_MAX_TOKENS && !events.some((e) => e.toLowerCase() === f.toLowerCase())) {
        events.push(f);
        added = true;
      }
    });
    input.value = rest;
    state.filters.q = rest.trim();
    return true; // tokens were found and moved out of the text, even if all were already chips
  }

  function renderChip(label, onRemove) {
    const chip = document.createElement("span");
    chip.className = "filter-chip";
    chip.innerHTML = `${escapeHtml(label)} <i class="chip-x" data-tv-focusable tabindex="0">✕</i>`;
    chip.querySelector(".chip-x").addEventListener("click", onRemove);
    return chip;
  }

  function renderFilterRow() {
    const row = document.createElement("div");
    row.className = "gallery-filter-row";
    // the "No location" filter (replaces Places' Missing view). It lives in this row,
    // not the toolbar, so the search box keeps its width on a phone: off = an outlined toggle
    // at the start of the row; on = a removable chip like every other filter.
    if (state.filters.no_location) {
      row.appendChild(renderChip("📍 No location", () => {
        state.filters.no_location = undefined;
        loadFirstPage().then(renderAll);
      }));
    } else if (!document.body.classList.contains("tv-mode")) {
      const toggle = document.createElement("button");
      toggle.className = "person-logic-toggle gallery-no-location-toggle";
      toggle.title = "Show only photos and videos without a place";
      toggle.textContent = "📍 No location";
      toggle.addEventListener("click", () => {
        state.filters.no_location = true;
        loadFirstPage().then(renderAll);
      });
      row.appendChild(toggle);
    }
    if (state.filters.year) {
      row.appendChild(renderChip(`Year: ${state.filters.year}`, () => {
        state.filters.year = null;
        loadFirstPage().then(renderAll);
      }));
    }
    state.filters.persons.forEach((name) => {
      row.appendChild(renderChip(name, () => {
        state.filters.persons = state.filters.persons.filter((p) => p !== name);
        // renderAll(), not renderGrid() -- this callback needs to
        // rebuild THIS filter row too so the removed chip actually
        // disappears, not just re-run the grid query. A stale
        // renderGrid()-only version of this shipped with the original
        // chip-rendering code, before anything actually populated
        // these filter arrays -- the bug was latent (never
        // reachable/observed) until @/# token search made these chips
        // possible to add and then remove.
        loadFirstPage().then(renderAll);
      }));
    });
    state.filters.locations.forEach((loc) => {
      row.appendChild(renderChip(loc, () => {
        state.filters.locations = state.filters.locations.filter((l) => l !== loc);
        loadFirstPage().then(renderAll);
      }));
    });
    // ✱ event chips.
    (state.filters.events || []).forEach((ev) => {
      const chip = renderChip(`✱${ev}`, () => {
        state.filters.events = state.filters.events.filter((e) => e !== ev);
        loadFirstPage().then(renderAll);
      });
      chip.classList.add("filter-chip-event");
      row.appendChild(chip);
    });
    if (state.filters.persons.length > 1) {
      const toggle = document.createElement("button");
      toggle.className = "person-logic-toggle";
      toggle.setAttribute("data-tv-focusable", "");
      toggle.tabIndex = 0;
      toggle.title = "Toggle whether multiple @people must ALL appear together (AND) or ANY of them (OR)";
      toggle.textContent = `People: ${state.filters.person_logic.toUpperCase()}`;
      toggle.addEventListener("click", () => {
        state.filters.person_logic = state.filters.person_logic === "and" ? "or" : "and";
        loadFirstPage().then(renderAll);
      });
      row.appendChild(toggle);
    }
    return row;
  }

  function renderThumb(item) {
    const cell = document.createElement("div");
    cell.className = "gallery-thumb-cell" + (state.selectMode && isSelected(item) ? " selected" : "");
    cell.dataset.id = String(item.id); // long-press drag selection finds cells by id
    // Harmless on a touch phone (a plain div's own tabindex has no
    // visible effect without a physical keyboard); load-bearing in TV
    // mode, where tv-nav.js's D-pad spatial navigation only considers
    // elements carrying data-tv-focusable, and only a genuinely
    // focusable element (tabindex set) can ever receive that focus in
    // the first place. Always added rather than gated on TV-mode
    // detection here, so this file doesn't need its own copy of that
    // check -- one flag on <body>, one selector in tv-nav.js.
    cell.tabIndex = 0;
    cell.setAttribute("data-tv-focusable", "");
    const img = document.createElement("img");
    img.loading = "lazy";
    const thumbUrl = window.PixKulAPI.thumbnailUrl(item.id, item.shown_layer_id);
    img.src = thumbUrl;
    img.alt = "";
    // Real bug reported directly after live TV testing (this app's own
    // real-device standard: verify on the actual hardware, don't
    // assume): thumbnails intermittently showed as broken/blank on a
    // real TV's WiFi that never failed the same way on this project's
    // usual phone testing or the emulator (both on fast, low-latency
    // local networks) -- TV mode's own denser 6-column grid (see the
    // TV variant section) also means noticeably more thumbnail
    // requests fire close together than phone's 4-column grid ever
    // did, making a real device's weaker/higher-latency WiFi more
    // likely to have one request actually time out or drop rather than
    // permanently fail. A single dropped request isn't the same thing
    // as "this file is broken" -- retrying a couple of times with a
    // short backoff before giving up on it is what actually
    // distinguishes those two cases, instead of the previous single-
    // attempt code treating every failure as permanent.
    let retriesLeft = 2;
    img.addEventListener("error", function onThumbError() {
      if (retriesLeft > 0) {
        retriesLeft--;
        setTimeout(() => {
          // Cache-bust -- reusing the identical URL a browser just
          // failed to load can resolve straight from its own failed-
          // request cache on some WebView builds instead of genuinely
          // retrying the network request.
          img.src = `${thumbUrl}${thumbUrl.includes("?") ? "&" : "?"}retry=${retriesLeft}`;
        }, 600 * (3 - retriesLeft));
        return;
      }
      // Could be a format the WebView can't decode, a deleted file,
      // or something else server-side -- the URL itself is confirmed
      // correct at this point, so a plain placeholder instead of the
      // browser's own broken-image icon, rather than a visibly broken grid.
      img.classList.add("gallery-thumb-failed");
      img.removeAttribute("src");
      img.removeEventListener("error", onThumbError);
    });
    cell.appendChild(img);
    // original + enhanced versions under one tile.
    if (item.layer_count > 0) {
      cell.classList.add("gallery-thumb-layered");
      const lb = document.createElement("span");
      lb.className = "gallery-layers-badge";
      lb.textContent = `◈ ${item.layer_count + 1}`;
      cell.appendChild(lb);
    }
    if (item.file_type === "video") {
      const badge = document.createElement("span");
      badge.className = "gallery-video-badge";
      badge.textContent = "▶";
      cell.appendChild(badge);
    }
    if (state.showTags && item.persons && item.persons.length) {
      const tag = document.createElement("span");
      tag.className = "gallery-thumb-tag";
      tag.textContent = item.persons[0].name + (item.persons.length > 1 ? ` +${item.persons.length - 1}` : "");
      // Tapping the tag navigates to that person instead of opening
      // the lightbox underneath it -- stopPropagation so the cell's
      // own click (which opens the lightbox) doesn't also fire.
      tag.addEventListener("click", (e) => {
        e.stopPropagation();
        navigateToPersonFromPhoto(item.persons[0].id, item.id);
      });
      cell.appendChild(tag);
    }
    if (state.selectMode) {
      const check = document.createElement("span");
      check.className = "upload-thumb-check";
      check.textContent = "✓";
      cell.appendChild(check);
      cell.addEventListener("click", () => {
        if (consumeSuppressedClick()) return; // the tap that ended a long-press
        toggleSelectItem(item, cell);
      });
    } else {
      if (item.file_type === "video") {
        cell.addEventListener("click", () => handleVideoThumbTap(item, cell));
      } else {
        cell.addEventListener("click", () => openLightbox(state.items.indexOf(item)));
      }
      // The real Slideshow feature's own "pin" (matches the reference
      // desktop frontend's Gallery.jsx exactly, including its 📌 icon --
      // this had never actually been built in this mobile app before,
      // on either platform, until requested directly). Marks which
      // photo a later Slideshow should start from; only one can be
      // pinned at a time, so pinning a new one silently un-pins the
      // last (a full renderGrid() picks up both the old and new cell's
      // changed .gallery-thumb-cell-slideshow-start class in one pass,
      // matching how every other cross-cell state change in this file
      // already re-renders the whole grid rather than hand-patching two
      // specific cells).
      if (state.slideshowStartId === item.id) cell.classList.add("gallery-thumb-cell-slideshow-start");
      const pinBtn = document.createElement("button");
      pinBtn.className = "gallery-thumb-pin-btn" + (state.slideshowStartId === item.id ? " gallery-thumb-pin-btn-active" : "");
      pinBtn.title = state.slideshowStartId === item.id
        ? "Slideshow will start here -- tap to unset"
        : "Start slideshow from this photo";
      pinBtn.textContent = "📌";
      pinBtn.setAttribute("data-tv-focusable", "");
      pinBtn.tabIndex = 0;
      pinBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.slideshowStartId = state.slideshowStartId === item.id ? null : item.id;
        renderGrid();
      });
      cell.appendChild(pinBtn);
    }
    return cell;
  }

  // A video thumbnail's first tap plays a muted, controls-free preview
  // INLINE in the grid cell itself (autoplay, looping, no fullscreen
  // button) -- a passive preview only. While that preview is playing,
  // tapping ANYWHERE on the cell -- including directly on the playing
  // video -- opens the full lightbox viewer, which does its own real
  // autoplay with full native controls; the inline preview is never
  // paused or otherwise interacted with first, just abandoned in
  // place. Matches the real desktop web app's own Gallery.jsx, after a
  // few corrections there landed it on exactly this behavior (an
  // earlier desktop version made tapping the playing preview pause it
  // first, needing a second tap to actually open the viewer -- not
  // repeated here).
  //
  // The <video> element itself is created lazily, only on first tap --
  // not for every video cell up front -- so scrolling past dozens of
  // unwatched video thumbnails never starts a single extra network
  // request; the existing thumbnail <img> + ▶ badge stay exactly as
  // they were until a real tap asks for more.
  function handleVideoThumbTap(item, cell) {
    if (cell.dataset.videoPreviewPlaying === "1") {
      openLightbox(state.items.indexOf(item));
      return;
    }
    cell.dataset.videoPreviewPlaying = "1";
    const img = cell.querySelector("img");
    const badge = cell.querySelector(".gallery-video-badge");
    // Hiding via inline style rather than the `hidden` attribute --
    // `.gallery-thumb-cell img` already sets `display:block` with
    // higher CSS specificity than the browser's own default
    // `[hidden] { display:none }` rule, so `hidden` alone would
    // silently do nothing here.
    if (img) img.style.display = "none";
    if (badge) badge.style.display = "none";
    const video = document.createElement("video");
    video.className = "gallery-thumb-inline-video";
    // VOB/AVI/MKV/... play from a server-made copy; wait for it.
    video.poster = window.PixKulAPI.thumbnailUrl(item.id);
    window.PixKulAPI.whenPlayable(item.id, (st) => {
      if (st === "ready") { video.src = window.PixKulAPI.mediaUrl(item.id); video.play().catch(() => {}); }
    });
    video.muted = true;
    video.autoplay = true;
    video.playsInline = true;
    video.loop = true;
    video.addEventListener("click", (e) => {
      e.stopPropagation();
      openLightbox(state.items.indexOf(item));
    });
    cell.insertBefore(video, cell.firstChild);
    video.play().catch(() => {});
  }

  // ---- selection (desktop Gallery.jsx select mode) ----
  function isSelected(item) {
    return !state.excludedIds.has(item.id) && (state.allMatching || state.selectedIds.has(item.id));
  }

  function setItemSelected(id, on) {
    if (on) {
      state.excludedIds.delete(id);
      if (!state.allMatching) state.selectedIds.add(id);
    } else {
      state.selectedIds.delete(id);
      if (state.allMatching) state.excludedIds.add(id);
    }
    const cell = containerEl.querySelector(`.gallery-thumb-cell[data-id="${id}"]`);
    if (cell) cell.classList.toggle("selected", on);
    renderSelectBar();
  }

  function toggleSelectItem(item) {
    setItemSelected(item.id, !isSelected(item));
  }

  function clearSelection() {
    state.selectedIds = new Set();
    state.excludedIds = new Set();
    state.allMatching = false;
  }

  function enterSelectMode(firstId) {
    state.selectMode = true;
    clearSelection();
    if (firstId != null) state.selectedIds.add(firstId);
    renderAll();
  }

  function exitSelectMode() {
    state.selectMode = false;
    clearSelection();
    renderAll();
  }

  function selectedCount() {
    if (!state.allMatching) return state.selectedIds.size;
    return Math.max(0, (state.total == null ? state.items.length : state.total) - state.excludedIds.size);
  }

  // The selection as the server's bulk-edit body (desktop BulkEditBar).
  function buildSelection() {
    const f = state.filters;
    return {
      file_ids: [...state.selectedIds],
      groups: state.allMatching ? [{
        persons: f.persons || [], locations: f.locations || [], events: f.events || [],
        q: f.q || null, start_date: f.start_date || null, end_date: f.end_date || null,
        person_logic: f.person_logic || "and", year: f.year || null, no_location: !!f.no_location,
      }] : [],
      exclude_ids: [...state.excludedIds],
    };
  }

  function renderSelectBar() {
    const bar = containerEl.querySelector("#gallerySelectBar");
    if (!bar) return;
    const count = selectedCount();
    bar.classList.toggle("hidden", !state.selectMode);
    bar.querySelector("#gallerySelectCount").textContent = `${count.toLocaleString()} selected`;
    ["#gallerySelDateBtn", "#gallerySelPlaceBtn", "#gallerySelEventBtn", "#gallerySendToMemoriesBtn"].forEach((id) => {
      bar.querySelector(id).disabled = count === 0;
    });
    bar.querySelector("#gallerySelEventBtn").classList.toggle("hidden", !state.serverHasEvents);
    const allBtn = bar.querySelector("#gallerySelAllBtn");
    allBtn.textContent = state.allMatching ? "Clear" : `All ${state.total == null ? "" : state.total.toLocaleString()}`.trim();
  }

  // Long-press a thumbnail to start selecting (or, already selecting, to
  // paint): the same gesture as the Upload grid (app.js wireGridDragSelect):
  // a quick swipe cancels the timer, so scrolling is never hijacked; after
  // the long-press, moving the finger adds every cell it passes over.
  const GALLERY_LONG_PRESS_MS = 450;
  const GALLERY_MOVE_CANCEL_PX = 10;
  let suppressClickUntil = 0;
  function consumeSuppressedClick() {
    if (Date.now() < suppressClickUntil) { suppressClickUntil = 0; return true; }
    return false;
  }

  function wireGalleryLongPress(gridHost) {
    if (gridHost.dataset.longPressWired) return;
    gridHost.dataset.longPressWired = "1";
    let drag = null;
    gridHost.addEventListener("contextmenu", (e) => {
      if (e.target.closest(".gallery-thumb-cell")) e.preventDefault(); // no "save image" menu on long-press
    });
    gridHost.addEventListener("touchstart", (e) => {
      const cell = e.target.closest(".gallery-thumb-cell");
      if (!cell || e.touches.length > 1 || e.target.closest("button")) return;
      const t = e.touches[0];
      const id = Number(cell.dataset.id);
      drag = { active: false, cancelled: false, startX: t.clientX, startY: t.clientY, id, timer: null };
      drag.timer = setTimeout(() => {
        if (!drag || drag.cancelled) return;
        drag.active = true;
        suppressClickUntil = Date.now() + 1500;
        if (navigator.vibrate) navigator.vibrate(15);
        if (!state.selectMode) enterSelectMode(drag.id);
        else setItemSelected(drag.id, true);
      }, GALLERY_LONG_PRESS_MS);
    }, { passive: true });
    gridHost.addEventListener("touchmove", (e) => {
      if (!drag) return;
      const t = e.touches[0];
      if (!drag.active) {
        if (Math.hypot(t.clientX - drag.startX, t.clientY - drag.startY) >= GALLERY_MOVE_CANCEL_PX) {
          clearTimeout(drag.timer);
          drag.cancelled = true;
        }
        return;
      }
      e.preventDefault();
      const el = document.elementFromPoint(t.clientX, t.clientY);
      const cell = el && el.closest(".gallery-thumb-cell");
      if (cell && cell.dataset.id) setItemSelected(Number(cell.dataset.id), true);
    }, { passive: false });
    const end = () => { if (drag) clearTimeout(drag.timer); drag = null; };
    gridHost.addEventListener("touchend", end);
    gridHost.addEventListener("touchcancel", end);
  }

  // ---- bulk Set date / place / event sheet, with Undo ----
  function closeBulkEditSheet() {
    const el = document.getElementById("galleryBulkEditOverlay");
    if (el) el.remove();
  }

  function openBulkEditSheet(kind) {
    closeBulkEditSheet();
    const titles = { date: "Set date", location: "Set place", event: "Set event name" };
    const nouns = { date: "date", location: "place", event: "event name" };
    const overlay = document.createElement("div");
    overlay.id = "galleryBulkEditOverlay";
    overlay.className = "people-edit-overlay";
    overlay.innerHTML = `
      <div class="people-edit-card">
        <div class="people-edit-header">
          <div style="flex:1;"><strong>${titles[kind]}</strong></div>
          <button class="icon-btn bulk-edit-close" title="Close">✕</button>
        </div>
        <div class="people-edit-body">
          <div class="people-name-input-wrap">
            <input id="galleryBulkEditInput" class="people-name-input" style="width:100%;"
              type="${kind === "date" ? "date" : "text"}"
              ${kind === "event" ? 'maxlength="30" placeholder="e.g. Holi 2019 (empty clears it)"' : ""}
              ${kind === "location" ? 'placeholder="e.g. Goa, IN"' : ""} />
            <div id="galleryBulkEditSuggestions" class="people-suggestions hidden"></div>
          </div>
          <!-- "Did you mean" chips for Set place -->
          <div id="galleryBulkPlaceSuggestions" class="place-suggestions"></div>
          <div id="galleryBulkEditSummary" class="status-text" style="margin-top:8px;">Counting…</div>
          <div class="settings-row" style="margin-top:12px;">
            <button id="galleryBulkEditApply" class="primary" disabled>Apply</button>
          </div>
          <div id="galleryBulkEditStatus" class="status-text"></div>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const input = overlay.querySelector("#galleryBulkEditInput");
    const summary = overlay.querySelector("#galleryBulkEditSummary");
    const applyBtn = overlay.querySelector("#galleryBulkEditApply");
    const statusEl = overlay.querySelector("#galleryBulkEditStatus");
    const sugHost = overlay.querySelector("#galleryBulkEditSuggestions");
    overlay.querySelector(".bulk-edit-close").addEventListener("click", closeBulkEditSheet);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeBulkEditSheet(); });

    let timer = null;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const value = input.value.trim();
        try {
          const r = await window.PixKulAPI.bulkPreview({ ...buildSelection(), kind, value });
          let text = `${r.count.toLocaleString()} file${r.count === 1 ? "" : "s"} selected`;
          if (r.differs != null) text += `; ${r.differs.toLocaleString()} have a different ${nouns[kind]} now`;
          text += ". " + (kind === "date" ? "Each keeps its own time of day. " : "")
            + (kind === "location" ? "Exact duplicate copies get the same place. " : "")
            + "Only PixKul's records change; the original files are not touched. You can undo this.";
          summary.textContent = text;
          applyBtn.disabled = r.count === 0 || (kind !== "event" && !value);
          applyBtn.textContent = `Apply to ${r.count.toLocaleString()}`;
        } catch (err) {
          summary.textContent = err.message;
          applyBtn.disabled = true;
        }
      }, 250);
    };
    input.addEventListener("input", () => {
      refresh();
      if (kind !== "location") return;
      const q = input.value.trim();
      if (q.length < 2) { sugHost.classList.add("hidden"); return; }
      window.PixKulAPI.fetchSearchSuggestions("location", q).then((list) => {
        const items = (list || []).slice(0, 6);
        sugHost.innerHTML = items.map((x) => `<div class="people-suggestion-item">${escapeHtml(x)}</div>`).join("");
        sugHost.classList.toggle("hidden", items.length === 0);
        sugHost.querySelectorAll(".people-suggestion-item").forEach((el, i) => {
          el.addEventListener("click", () => { input.value = items[i]; sugHost.classList.add("hidden"); refresh(); });
        });
      }).catch(() => sugHost.classList.add("hidden"));
    });
    applyBtn.addEventListener("click", async () => {
      applyBtn.disabled = true;
      statusEl.textContent = "Applying…";
      try {
        const res = await window.PixKulAPI.bulkEdit({ ...buildSelection(), kind, value: input.value.trim() });
        closeBulkEditSheet();
        state.selectMode = false;
        clearSelection();
        await loadFirstPage();
        renderAll();
        showUndoSnackbar(res);
      } catch (err) {
        statusEl.textContent = `Couldn't apply: ${err.message}`;
        applyBtn.disabled = false;
      }
    });
    // offline "Did you mean" for the place box; a pick refreshes the counts like typing.
    if (kind === "location") attachPlaceSuggestions(input, overlay.querySelector("#galleryBulkPlaceSuggestions"), refresh);
    refresh();
    input.focus();
  }

  function showUndoSnackbar(res) {
    const old = document.getElementById("galleryUndoSnackbar");
    if (old) old.remove();
    const bar = document.createElement("div");
    bar.id = "galleryUndoSnackbar";
    bar.className = "gallery-undo-snackbar";
    bar.innerHTML = `<span>Changed ${Number(res.count).toLocaleString()} file(s).</span><button class="primary">Undo</button><button>✕</button>`;
    document.body.appendChild(bar);
    const [undoBtn, closeBtn] = bar.querySelectorAll("button");
    const remove = () => bar.remove();
    closeBtn.addEventListener("click", remove);
    undoBtn.addEventListener("click", async () => {
      undoBtn.disabled = true;
      try { await window.PixKulAPI.undoEdit(res.batch_id); } catch (e) { /* already undone */ }
      remove();
      await loadFirstPage();
      renderAll();
    });
    setTimeout(remove, 15000);
  }

  function renderGrid() {
    const gridHost = containerEl.querySelector("#galleryGridHost");
    if (!gridHost) return;
    gridHost.innerHTML = "";
    if (state.items.length === 0) {
      gridHost.innerHTML = '<div class="center-screen"><p>No photos match yet.</p></div>';
      renderYearSidebar();
      return;
    }
    const groups = groupByMonth(state.items);
    for (const group of groups) {
      const heading = document.createElement("div");
      heading.className = "gallery-month-heading";
      heading.id = `gallery-month-${group.key}`;
      heading.textContent = monthLabel(group.key);
      gridHost.appendChild(heading);

      const grid = document.createElement("div");
      grid.className = "gallery-grid";
      group.items.forEach((item) => grid.appendChild(renderThumb(item)));
      gridHost.appendChild(grid);
    }
    renderYearSidebar();
  }

  // ---- Year/month sidebar ----
  //
  // The year list itself comes from GET /api/timeline -- every
  // year/month that has at least one file anywhere in the repository,
  // fetched once (loadTimeline(), called from render()'s one-time init)
  // independently of which pages of /api/gallery have actually been
  // scrolled to and loaded so far. This used to derive the list from
  // state.items (already-loaded items only), which meant a year further
  // back than whatever had been scrolled to didn't even appear in the
  // list yet, let alone jump there -- real usability feedback: the
  // sidebar should show the whole repository's chronological span
  // up front, not fill in gradually as a side effect of scrolling.
  // Tapping a year now does a real server-side jump (GET /api/gallery
  // with a year= filter, same param desktop's own jumpToYear() uses)
  // rather than only being able to scrollIntoView a month heading that
  // happened to already be in the DOM.

  let yearPanelOpen = false;

  async function loadTimeline() {
    try {
      state.timeline = await window.PixKulAPI.fetchTimeline();
    } catch (err) {
      console.error("Timeline load failed:", err);
    }
    if (yearPanelOpen) renderYearSidebar();
  }

  function toggleYearPanel() {
    yearPanelOpen = !yearPanelOpen;
    renderYearSidebar();
  }

  function jumpToYear(year) {
    yearPanelOpen = false;
    state.filters.year = year;
    loadFirstPage().then(() => {
      renderAll();
      const gridHost = containerEl.querySelector("#galleryGridHost");
      if (gridHost) gridHost.scrollTop = 0;
    });
  }

  function renderYearSidebar() {
    const collapsed = containerEl.querySelector("#galleryYearSidebar");
    const panel = containerEl.querySelector("#galleryYearPanel");
    if (!collapsed || !panel) return;

    collapsed.classList.toggle("hidden", yearPanelOpen);
    panel.classList.toggle("hidden", !yearPanelOpen);
    if (!yearPanelOpen) return;

    if (state.timeline.length === 0) {
      panel.innerHTML = '<div class="gallery-year-panel-hint">Loading years…</div>';
      return;
    }

    // state.timeline is ascending (oldest first, per /api/timeline);
    // years are shown most-recent-first, matching the grid's own
    // newest-first order.
    const years = [...new Set(state.timeline.map((t) => t.year))].sort((a, b) => b.localeCompare(a));

    panel.innerHTML = "";
    years.forEach((year) => {
      const btn = document.createElement("button");
      btn.className = "gallery-year-panel-item" + (state.filters.year === year ? " active" : "");
      btn.textContent = year;
      btn.addEventListener("click", () => jumpToYear(year));
      panel.appendChild(btn);
    });
  }

  // ---- Lightbox ----

  // Whether the faces filmstrip is shown -- persists across
  // prev/next navigation within the lightbox (like state.showTags
  // does for thumbnail tags), reset only never; it's a session
  // preference, not per-photo state. facesPanelState itself IS
  // per-photo and gets reset every time a different photo opens.
  let showFacesPanel = false;
  let facesPanelState = { faces: [], loading: false, error: null, editingFaceId: null, suggestions: [] };

  // the list the open lightbox walks. null = the Gallery's own
  // state.items (every Gallery route); otherwise another screen's list
  // handed to openViewer() (the Map's pin list, Duplicates' pairs).
  let viewerSource = null;
  function lightboxItems() { return viewerSource ? viewerSource.items : state.items; }

  // open the one shared viewer on another screen's list. items are
  // objects shaped like /api/gallery items (id, file_type, true_datetime,
  // persons, location_text, event_text); the array is used as is, so a
  // Delete here removes the item from the caller's own list too.
  function openViewer(source) {
    if (!source || !Array.isArray(source.items)) return;
    closeLightbox();
    viewerSource = source;
    openLightbox(source.index || 0);
  }

  function openLightboxForItemId(fileId) {
    const idx = state.items.findIndex((i) => i.id === fileId);
    if (idx !== -1) openLightbox(idx);
  }

  // Used at every "tap a person tag on this photo" site (the grid's
  // thumbnail tag, the lightbox's person-tag row, and the faces
  // filmstrip's "View person" link): pushes a way back to THIS exact
  // photo before jumping to People, so the back button in the topbar
  // walks the user back to where they actually started, not just to
  // the Gallery tab in general.
  function navigateToPersonFromPhoto(personId, fileId) {
    // Close the lightbox before leaving Gallery -- it's a fixed,
    // full-screen, z-index:100 overlay, and switching screens
    // underneath it (via switchToScreen) never touches it. Left open,
    // it doesn't disappear -- it just gets visually COVERED by
    // whatever other z-index:100 overlay opens next (the Person
    // card), then reappears on top of Family Tree once that overlay
    // closes, hiding it entirely until the lightbox is closed by hand.
    // That exact symptom is what got reported and is fixed here.
    // a viewer opened from another screen returns there, not to Gallery.
    const src = viewerSource;
    closeLightbox();
    if (src && src.onNavigateAway) src.onNavigateAway();
    if (window.pushNavReturn) {
      window.pushNavReturn(() => {
        if (src && src.returnTo) { src.returnTo(fileId); return; }
        window.switchToScreen("gallery");
        openLightboxForItemId(fileId);
      });
    }
    // TV mode has no People screen at all -- it's out of the TV
    // variant's scope entirely (unstyled for D-pad, unreachable via
    // #tvNav), so the same "tap a person's name" interaction jumps
    // straight to Family Tree there instead of via the Person card the
    // phone path uses (requested directly: "click on tree icon from
    // the photo to land on family tree information of that person").
    // This deliberately diverges from the phone-only "go to the Person
    // card, not straight to the tree" decision recorded where the
    // faces filmstrip's View person link is built -- that reasoning
    // was about avoiding confusion on a phone that HAS a People
    // screen to land on; TV has nowhere else for this to go.
    if (document.body.classList.contains("tv-mode")) {
      if (window.switchToScreen) window.switchToScreen("familytree");
      if (window.FamilyTreeScreen && window.FamilyTreeScreen.selectPerson) {
        window.FamilyTreeScreen.selectPerson(personId);
      }
      return;
    }
    if (window.navigateToPerson) window.navigateToPerson(personId);
  }

  function openLightbox(index) {
    const items = lightboxItems();
    if (index < 0) return;
    if (index >= items.length) {
      // a foreign list may have more pages (the Map's pin list); fetch, then move on.
      const src = viewerSource;
      if (src && src.loadMore) {
        Promise.resolve(src.loadMore()).then(() => {
          if (viewerSource === src && index < src.items.length) openLightbox(index);
        }).catch(() => {});
      }
      return;
    }
    state.currentIndex = index;
    renderLightbox();
  }

  function closeLightbox() {
    closeEventEditOverlay();
    openOriginalCancel(); // a waiting video must not open after the viewer closed
    state.currentIndex = null;
    lightboxRenderToken++; // invalidates any pending diagnostic from the open lightbox
    const lb = document.getElementById("galleryLightbox");
    if (lb) lb.remove();
    // hand the viewer back to the Gallery's own list; tell the caller.
    const src = viewerSource;
    viewerSource = null;
    if (src && src.onClose) src.onClose();
  }

  let lightboxRenderToken = 0;
  // cancels a pending "Open original" of a video still being prepared (see app.js openOriginalMedia).
  let openOriginalCancel = () => {};

  // ---- Slideshow ----
  //
  // Matches the real desktop feature exactly (SlideshowView.jsx in the
  // reference frontend, ~/REPO/PixKul/frontend/src/components/) -- this
  // had never actually been built anywhere in this mobile app before,
  // on phone or TV, despite the app's own Configuration screen already
  // exposing a "slideshow duration" setting nothing ever read. Full-
  // screen, auto-advancing over whatever Gallery is currently showing
  // (respects the active @/# filter, matching desktop's own "respects
  // the active Smart Search filter" behavior) -- starts from the pinned
  // 📌 photo (state.slideshowStartId, set in renderThumb()) if one
  // exists, otherwise the first item in the current view. Position-based
  // pagination via GET /api/gallery/position (not "fetch the whole
  // filtered set upfront"), same reasoning as desktop: an unfiltered
  // slideshow over a very large library could otherwise mean a very
  // large initial payload.
  //
  // Deliberately kept OUT of state (the module's main render-everything
  // object) -- this is a self-contained overlay lifecycle much closer to
  // facesPanelState/smartQuery than to anything renderAll() touches, and
  // null-when-closed is a simpler "is a slideshow currently open" check
  // than adding yet another flag to state itself.
  let slideshow = null;
  const SLIDESHOW_PAGE_SIZE = 50;
  const SLIDESHOW_FADE_MS = 400;

  function closeSlideshow() {
    if (!slideshow) return;
    clearTimeout(slideshow.timer);
    const overlay = document.getElementById("gallerySlideshowOverlay");
    if (overlay) {
      const audioEl = overlay.querySelector("#slideshowMusic");
      if (audioEl) audioEl.pause();
      overlay.remove();
    }
    slideshow = null;
  }

  async function openSlideshow() {
    closeSlideshow(); // in case one was somehow already open
    const overlay = document.createElement("div");
    overlay.id = "gallerySlideshowOverlay";
    overlay.className = "slideshow-overlay";
    overlay.innerHTML = `<div id="slideshowBody"></div>`;
    document.body.appendChild(overlay);
    slideshow = {
      items: [], currentIndex: 0, nextPage: 1, hasMore: true,
      loading: true, error: null, paused: false, duration: 4,
      finished: false, musicSrc: null, musicMuted: false,
      timer: null, loadingMore: false,
    };
    renderSlideshowBody();

    try {
      const durationResult = await window.PixKulAPI.fetchSlideshowDuration().catch(() => ({ seconds: 4 }));
      if (!slideshow) return; // closed while awaiting
      slideshow.duration = Math.max(2, Number(durationResult.seconds) || 4);

      let startOffset = 0;
      if (state.slideshowStartId) {
        try {
          const pos = await window.PixKulAPI.fetchGalleryPosition(state.slideshowStartId, state.filters);
          startOffset = pos.offset;
        } catch (err) {
          startOffset = 0; // pinned photo no longer matches the current filter (deleted, filter changed) -- start from the beginning instead, same as desktop
        }
      }
      if (!slideshow) return;

      const startPage = Math.floor(startOffset / SLIDESHOW_PAGE_SIZE) + 1;
      const indexWithinPage = startOffset % SLIDESHOW_PAGE_SIZE;
      const data = await window.PixKulAPI.fetchGallery(state.filters, startPage, SLIDESHOW_PAGE_SIZE);
      if (!slideshow) return;
      slideshow.items = data.items;
      slideshow.currentIndex = Math.min(indexWithinPage, Math.max(0, data.items.length - 1));
      slideshow.hasMore = startPage * SLIDESHOW_PAGE_SIZE < data.total;
      slideshow.nextPage = startPage + 1;
      slideshow.loading = false;
      renderSlideshowBody();
      loadMoreSlideshowIfNeeded();
      scheduleSlideshowTimer();
    } catch (err) {
      if (!slideshow) return;
      slideshow.error = err.message;
      slideshow.loading = false;
      renderSlideshowBody();
    }
  }

  async function loadMoreSlideshowIfNeeded() {
    if (!slideshow || !slideshow.hasMore || slideshow.loadingMore) return;
    if (slideshow.currentIndex < slideshow.items.length - 5) return; // only load when getting close to the end
    slideshow.loadingMore = true;
    try {
      const data = await window.PixKulAPI.fetchGallery(state.filters, slideshow.nextPage, SLIDESHOW_PAGE_SIZE);
      if (!slideshow) return;
      slideshow.items = slideshow.items.concat(data.items);
      slideshow.hasMore = slideshow.nextPage * SLIDESHOW_PAGE_SIZE < data.total;
      slideshow.nextPage += 1;
    } catch (err) {
      // If loading more fails, the slideshow just ends at whatever's
      // already loaded rather than erroring out mid-playback.
      if (slideshow) slideshow.hasMore = false;
    } finally {
      if (slideshow) slideshow.loadingMore = false;
    }
  }

  function scheduleSlideshowTimer() {
    if (!slideshow) return;
    clearTimeout(slideshow.timer);
    if (slideshow.paused || slideshow.finished || slideshow.loading) return;
    const item = slideshow.items[slideshow.currentIndex];
    // Videos advance on their own "ended" event (wired in
    // renderSlideshowBody() where the <video> element itself is
    // created), never this fixed timer -- cutting a video off after a
    // few seconds just because that's the configured photo duration
    // would be a real regression, not a simplification.
    if (!item || item.file_type === "video") return;
    slideshow.timer = setTimeout(() => advanceSlideshowSlide(1), slideshow.duration * 1000);
  }

  function advanceSlideshowSlide(direction) {
    if (!slideshow || slideshow.finished) return;
    clearTimeout(slideshow.timer);
    // Fade the CURRENT slide out first, then swap content after the
    // fade completes -- matching desktop's own two-step
    // fadedOut-then-swap sequence (see SlideshowView.jsx), just done by
    // directly toggling a class here first rather than a state update,
    // since the full re-render below will recreate this element anyway
    // (a fresh element always paints at its default opacity: 1, so
    // there's nothing to fade IN -- only the fade OUT before the swap
    // needs the transition to actually play out).
    const slideEl = document.querySelector("#gallerySlideshowOverlay .slideshow-slide");
    if (slideEl) slideEl.classList.add("slideshow-slide-faded");
    setTimeout(() => {
      if (!slideshow) return;
      const next = slideshow.currentIndex + direction;
      if (next < 0) {
        // Nothing loaded before the start -- re-render as-is (clears the fade).
      } else if (next >= slideshow.items.length) {
        if (!slideshow.hasMore) {
          slideshow.finished = true;
        }
        // Else still waiting on loadMoreSlideshowIfNeeded() -- stay put; it'll catch up.
      } else {
        slideshow.currentIndex = next;
      }
      renderSlideshowBody();
      if (!slideshow.finished) {
        loadMoreSlideshowIfNeeded();
        if (!slideshow.paused) scheduleSlideshowTimer();
      }
    }, SLIDESHOW_FADE_MS);
  }

  function toggleSlideshowPause() {
    if (!slideshow) return;
    slideshow.paused = !slideshow.paused;
    const overlay = document.getElementById("gallerySlideshowOverlay");
    const btn = overlay && overlay.querySelector(".slideshow-pause-btn");
    if (btn) {
      btn.textContent = slideshow.paused ? "▶" : "⏸";
      btn.title = slideshow.paused ? "Play" : "Pause";
    }
    const item = slideshow.items[slideshow.currentIndex];
    const mediaEl = overlay && overlay.querySelector("#slideshowMedia");
    const audioEl = overlay && overlay.querySelector("#slideshowMusic");
    if (slideshow.paused) {
      clearTimeout(slideshow.timer);
      if (item && item.file_type === "video" && mediaEl) mediaEl.pause();
      if (audioEl) audioEl.pause();
    } else {
      if (item && item.file_type === "video" && mediaEl) mediaEl.play().catch(() => {});
      else if (audioEl) audioEl.play().catch(() => {});
      scheduleSlideshowTimer();
    }
  }

  function toggleSlideshowMute() {
    if (!slideshow) return;
    slideshow.musicMuted = !slideshow.musicMuted;
    const overlay = document.getElementById("gallerySlideshowOverlay");
    const audioEl = overlay && overlay.querySelector("#slideshowMusic");
    if (audioEl) audioEl.muted = slideshow.musicMuted;
    const btn = overlay && overlay.querySelector(".slideshow-mute-btn");
    if (btn) {
      btn.textContent = slideshow.musicMuted ? "🔇" : "🔊";
      btn.title = slideshow.musicMuted ? "Unmute music" : "Mute music";
    }
  }

  // The <audio> element is deliberately NEVER touched by
  // renderSlideshowBody()'s own innerHTML rebuild (it lives as a
  // sibling of #slideshowBody, not inside it) -- a real risk of this
  // vanilla-JS full-innerHTML-rebuild pattern (unlike React's own
  // keyed reconciliation the real desktop version relies on) is that
  // recreating an <audio>/<video> element on every single render
  // restarts its playback from 0, which would happen on every pause/
  // mute click and every slide advance if this weren't kept separate.
  function syncSlideshowMusic() {
    if (!slideshow) return;
    const overlay = document.getElementById("gallerySlideshowOverlay");
    if (!overlay) return;
    if (!slideshow.musicSrc) slideshow.musicSrc = window.PixKulAPI.slideshowMusicUrl();
    let audioEl = overlay.querySelector("#slideshowMusic");
    if (!audioEl) {
      audioEl = document.createElement("audio");
      audioEl.id = "slideshowMusic";
      overlay.insertBefore(audioEl, overlay.firstChild);
      audioEl.addEventListener("ended", () => {
        // Chain to a new random track for as long as the slideshow
        // keeps running -- same shuffle-bag endpoint, a fresh
        // cache-busted URL each time so this genuinely fetches a new
        // pick rather than the browser reusing a cached response.
        if (!slideshow) return;
        slideshow.musicSrc = window.PixKulAPI.slideshowMusicUrl();
        audioEl.src = slideshow.musicSrc;
        audioEl.play().catch(() => {});
      });
    }
    if (audioEl.src !== slideshow.musicSrc) audioEl.src = slideshow.musicSrc;
    audioEl.muted = slideshow.musicMuted;
    const item = slideshow.items[slideshow.currentIndex];
    if (!slideshow.paused && (!item || item.file_type !== "video")) {
      // A photo slide -- play/resume background music.
      audioEl.play().catch(() => {});
    } else {
      // A video slide -- let its own audio play instead of overlapping
      // with the background music, matching desktop's own behavior.
      audioEl.pause();
    }
  }

  function renderSlideshowBody() {
    const overlay = document.getElementById("gallerySlideshowOverlay");
    if (!overlay || !slideshow) return;
    const body = overlay.querySelector("#slideshowBody");
    if (!body) return;

    if (slideshow.loading) {
      body.innerHTML = `<div class="slideshow-loading">Loading slideshow...</div><button class="slideshow-close-btn" data-tv-focusable tabindex="0">✕</button>`;
      body.querySelector(".slideshow-close-btn").addEventListener("click", closeSlideshow);
      return;
    }
    if (slideshow.error || slideshow.items.length === 0) {
      body.innerHTML = `<div class="slideshow-loading">${escapeHtml(slideshow.error || "No photos or videos to show.")}</div><button class="slideshow-close-btn" data-tv-focusable tabindex="0">✕</button>`;
      body.querySelector(".slideshow-close-btn").addEventListener("click", closeSlideshow);
      return;
    }
    if (slideshow.finished) {
      body.innerHTML = `
        <div class="slideshow-finished">
          <p>Slideshow finished.</p>
          <div class="slideshow-finished-actions">
            <button id="slideshowRestartBtn" data-tv-focusable tabindex="0">↻ Play Again</button>
            <button id="slideshowCloseBtn2" data-tv-focusable tabindex="0">Close</button>
          </div>
        </div>
      `;
      body.querySelector("#slideshowRestartBtn").addEventListener("click", () => {
        if (!slideshow) return;
        slideshow.finished = false;
        slideshow.currentIndex = 0;
        slideshow.paused = false;
        renderSlideshowBody();
        scheduleSlideshowTimer();
      });
      body.querySelector("#slideshowCloseBtn2").addEventListener("click", closeSlideshow);
      return;
    }

    const item = slideshow.items[slideshow.currentIndex];
    const isVideo = item.file_type === "video";
    body.innerHTML = `
      <div class="slideshow-slide">
        ${isVideo
          ? `<video id="slideshowMedia" poster="${escapeHtml(window.PixKulAPI.thumbnailUrl(item.id))}" autoplay playsinline></video><div id="slideshowPreparing" class="video-preparing-note hidden">Preparing video for playback…</div>`
          : `<img id="slideshowMedia" src="${escapeHtml(window.PixKulAPI.mediaUrl(item.id))}" alt="" />`}
      </div>
      <div class="slideshow-controls">
        <button class="slideshow-prev-btn" title="Previous" data-tv-focusable tabindex="0">⏮</button>
        <button class="slideshow-pause-btn" title="${slideshow.paused ? "Play" : "Pause"}" data-tv-focusable tabindex="0">${slideshow.paused ? "▶" : "⏸"}</button>
        <button class="slideshow-next-btn" title="Next" data-tv-focusable tabindex="0">⏭</button>
        <button class="slideshow-mute-btn" title="${slideshow.musicMuted ? "Unmute music" : "Mute music"}" data-tv-focusable tabindex="0">${slideshow.musicMuted ? "🔇" : "🔊"}</button>
        <button class="slideshow-exit-btn" title="Exit slideshow" data-tv-focusable tabindex="0">✕ Exit</button>
      </div>
    `;
    body.querySelector(".slideshow-prev-btn").addEventListener("click", () => advanceSlideshowSlide(-1));
    body.querySelector(".slideshow-pause-btn").addEventListener("click", toggleSlideshowPause);
    body.querySelector(".slideshow-next-btn").addEventListener("click", () => advanceSlideshowSlide(1));
    body.querySelector(".slideshow-mute-btn").addEventListener("click", toggleSlideshowMute);
    body.querySelector(".slideshow-exit-btn").addEventListener("click", closeSlideshow);

    if (isVideo) {
      const videoEl = body.querySelector("#slideshowMedia");
      videoEl.addEventListener("ended", () => { if (slideshow && !slideshow.paused) advanceSlideshowSlide(1); });
      // src only once the server's playback copy exists; a video that cannot be converted is skipped.
      const slideItemId = item.id;
      window.PixKulAPI.whenPlayable(item.id, (st) => {
        if (!slideshow || !slideshow.items[slideshow.currentIndex] || slideshow.items[slideshow.currentIndex].id !== slideItemId) return;
        const note = body.querySelector("#slideshowPreparing");
        if (st === "preparing") { if (note) note.classList.remove("hidden"); return; }
        if (note) note.classList.add("hidden");
        if (st === "failed") { if (!slideshow.paused) advanceSlideshowSlide(1); return; }
        videoEl.src = window.PixKulAPI.mediaUrl(slideItemId);
        if (!slideshow.paused) videoEl.play().catch(() => {});
      });
      if (slideshow.paused) videoEl.pause();
    }
    syncSlideshowMusic();
  }

  // A real, VISIBLE date input inside a small overlay -- not a hidden
  // decoy input driven by showPicker()/click() tricks (an earlier
  // version of this used exactly that, and it silently failed to open
  // anything on-device: showPicker() can throw "the element is not
  // being rendered" for a fully transparent input on some WebView
  // builds, with no fallback that actually worked either). A tap on a
  // genuinely visible date field is the one thing every WebView
  // reliably supports, since it's just the browser's own default
  // handling of a normal user tap -- no JS-simulated activation needed.
  function closeDateEditOverlay() {
    const existing = document.getElementById("lightboxDateEditOverlay");
    if (existing) existing.remove();
  }

  function openDateEditOverlay(item) {
    closeDateEditOverlay();
    const current = (item.true_datetime || "").slice(0, 10);
    const overlay = document.createElement("div");
    overlay.id = "lightboxDateEditOverlay";
    overlay.className = "people-edit-overlay";
    overlay.innerHTML = `
      <div class="people-edit-card">
        <div class="people-edit-header">
          <div style="flex:1;"><strong>Change date</strong></div>
          <button class="icon-btn lightbox-date-edit-close" title="Close">✕</button>
        </div>
        <div class="people-edit-body">
          <input type="date" id="lightboxDateInput" class="people-name-input" value="${escapeHtml(current)}" style="width:100%;" />
          <div class="settings-row" style="margin-top:12px;">
            <button id="lightboxDateSaveBtn" class="primary">Save</button>
          </div>
          <div id="lightboxDateEditStatus" class="status-text"></div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector(".lightbox-date-edit-close").addEventListener("click", closeDateEditOverlay);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeDateEditOverlay(); });
    overlay.querySelector("#lightboxDateSaveBtn").addEventListener("click", async () => {
      const value = overlay.querySelector("#lightboxDateInput").value;
      const statusEl = overlay.querySelector("#lightboxDateEditStatus");
      if (!value) {
        statusEl.textContent = "Choose a date first.";
        return;
      }
      statusEl.textContent = "Saving...";
      try {
        const result = await window.PixKulAPI.setTrueDate(item.id, value);
        item.true_datetime = result.true_datetime;
        const dateTextEl = document.getElementById("lightboxDateText");
        if (dateTextEl) dateTextEl.textContent = result.true_datetime;
        closeDateEditOverlay();
      } catch (err) {
        statusEl.textContent = `Couldn't save: ${err.message}`;
      }
    });
  }

  // Same small-visible-overlay pattern as the date editor above, for
  // the same reason -- a real, visible input a WebView can reliably
  // handle a tap on. Reuses POST /api/locations/{file_id}, the same
  // endpoint desktop's own Lightbox.jsx saveLocation() call hits.
  // event name editor, same overlay pattern as
  // the location editor below. POST /api/files/{id}/event; max 30
  // characters; an empty value clears the event.
  function closeEventEditOverlay() {
    const existing = document.getElementById("lightboxEventEditOverlay");
    if (existing) existing.remove();
  }

  function openEventEditOverlay(item) {
    closeEventEditOverlay();
    const overlay = document.createElement("div");
    overlay.id = "lightboxEventEditOverlay";
    overlay.className = "people-edit-overlay";
    overlay.innerHTML = `
      <div class="people-edit-card">
        <div class="people-edit-header">
          <div style="flex:1;"><strong>Event name</strong></div>
          <button class="icon-btn lightbox-event-edit-close" title="Close" data-tv-focusable tabindex="0">✕</button>
        </div>
        <div class="people-edit-body">
          <input type="text" id="lightboxEventInput" class="people-name-input" maxlength="${EVENT_MAX_LEN}" placeholder="e.g. John's marriage" value="${escapeHtml(item.event_text || "")}" style="width:100%;" data-tv-focusable tabindex="0" />
          <div class="settings-row" style="margin-top:12px;">
            <button id="lightboxEventSaveBtn" class="primary" data-tv-focusable tabindex="0">Save</button>
          </div>
          <div class="status-text">Leave empty and Save to remove the event name.</div>
          <div id="lightboxEventEditStatus" class="status-text"></div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    const inputEl = overlay.querySelector("#lightboxEventInput");
    overlay.querySelector(".lightbox-event-edit-close").addEventListener("click", closeEventEditOverlay);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeEventEditOverlay(); });
    const save = async () => {
      const value = inputEl.value.trim().slice(0, EVENT_MAX_LEN);
      const statusEl = overlay.querySelector("#lightboxEventEditStatus");
      statusEl.textContent = "Saving...";
      try {
        await window.PixKulAPI.saveEventText(item.id, value);
        item.event_text = value || null;
        const eventEl = document.getElementById("lightboxEventText");
        if (eventEl) {
          eventEl.textContent = value ? `🏷 ${value}` : "";
          eventEl.classList.toggle("hidden", !value);
        }
        closeEventEditOverlay();
      } catch (err) {
        statusEl.textContent = `Couldn't save: ${err.message}`;
      }
    };
    overlay.querySelector("#lightboxEventSaveBtn").addEventListener("click", save);
    inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } });
    inputEl.focus();
  }

  function closeLocationEditOverlay() {
    const existing = document.getElementById("lightboxLocationEditOverlay");
    if (existing) existing.remove();
  }

  function openLocationEditOverlay(item) {
    closeLocationEditOverlay();
    const overlay = document.createElement("div");
    overlay.id = "lightboxLocationEditOverlay";
    overlay.className = "people-edit-overlay";
    overlay.innerHTML = `
      <div class="people-edit-card">
        <div class="people-edit-header">
          <div style="flex:1;"><strong>Set location</strong></div>
          <button class="icon-btn lightbox-location-edit-close" title="Close">✕</button>
        </div>
        <div class="people-edit-body">
          <input type="text" id="lightboxLocationInput" class="people-name-input" placeholder="e.g. Paris, France" value="${escapeHtml(item.location_text || "")}" style="width:100%;" />
          <!-- "Did you mean" chips for the viewer's Set location -->
          <div id="lightboxPlaceSuggestions" class="place-suggestions"></div>
          <div class="settings-row" style="margin-top:12px;">
            <button id="lightboxLocationSaveBtn" class="primary">Save</button>
          </div>
          <div id="lightboxLocationEditStatus" class="status-text"></div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector(".lightbox-location-edit-close").addEventListener("click", closeLocationEditOverlay);
    // offline "Did you mean" (a tap only fills the box; Save saves it).
    attachPlaceSuggestions(overlay.querySelector("#lightboxLocationInput"), overlay.querySelector("#lightboxPlaceSuggestions"));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeLocationEditOverlay(); });
    overlay.querySelector("#lightboxLocationSaveBtn").addEventListener("click", async () => {
      const value = overlay.querySelector("#lightboxLocationInput").value.trim();
      const statusEl = overlay.querySelector("#lightboxLocationEditStatus");
      if (!value) {
        statusEl.textContent = "Enter a location first.";
        return;
      }
      statusEl.textContent = "Saving...";
      try {
        await window.PixKulAPI.saveLocation(item.id, value);
        item.location_text = value;
        const locationTextEl = document.getElementById("lightboxLocationText");
        if (locationTextEl) locationTextEl.textContent = `📍 ${value}`;
        closeLocationEditOverlay();
      } catch (err) {
        statusEl.textContent = `Couldn't save: ${err.message}`;
      }
    });
  }

  function renderLightbox() {
    const thisRenderToken = ++lightboxRenderToken;
    let lb = document.getElementById("galleryLightbox");
    if (!lb) {
      lb = document.createElement("div");
      lb.id = "galleryLightbox";
      lb.className = "lightbox-overlay";
      document.body.appendChild(lb);
    }
    const items = lightboxItems();
    const item = items[state.currentIndex];
    if (!item) { closeLightbox(); return; }
    // a foreign list shows where you are ("n of N", plus the caller's label, e.g. "Flagged").
    let positionText = "";
    if (viewerSource) {
      const total = Math.max(typeof viewerSource.total === "function" ? viewerSource.total() : 0, items.length);
      const label = viewerSource.label ? viewerSource.label(item) : "";
      positionText = `${label ? label + " · " : ""}${state.currentIndex + 1} of ${total}`;
    }

    const isVideo = item.file_type === "video";
    const dateStr = item.true_datetime || "Unknown date";
    const personTagsHtml = (item.persons || []).map((p) =>
      `<span class="lightbox-person-tag" data-person-id="${p.id}" data-tv-focusable tabindex="0">${escapeHtml(p.name)}</span>`
    ).join("");

    // facesPanelState is per-photo -- reset on every navigation, even
    // though showFacesPanel (whether the panel is open at all) itself
    // persists across prev/next as a session preference.
    facesPanelState = { faces: [], loading: showFacesPanel, error: null, editingFaceId: null, suggestions: [] };

    lb.innerHTML = `
      <div class="lightbox-topbar">
        <button class="lightbox-close" aria-label="Close" data-tv-focusable tabindex="0">✕</button>
        <!-- "n of N" (and a label) only for a list from another screen -->
        ${positionText ? `<span class="muted lightbox-position" style="align-self:center; color:#bbb; font-size:13px;">${escapeHtml(positionText)}</span>` : ""}
        <div style="display:flex; gap:8px;">
          <button class="lightbox-faces-toggle" aria-label="Toggle faces" data-tv-focusable tabindex="0">${showFacesPanel ? "🙈" : "😀"}</button>
          <button class="lightbox-delete" aria-label="Delete" data-tv-focusable tabindex="0">🗑</button>
        </div>
      </div>
      <div class="lightbox-media" id="lightboxMediaHost"></div>
      <div id="lightboxFacesHost" class="${showFacesPanel ? "" : "hidden"}"></div>
      <div class="lightbox-meta">
        <div class="lightbox-date-row">
          <span id="lightboxDateText">${escapeHtml(dateStr)}</span>
          <button class="lightbox-date-edit-btn" aria-label="Change date">✎</button>
        </div>
        <!-- hidden until canOpenOriginal() confirms an app can open it; note = why it waits/fails -->
        <button class="lightbox-open-original lightbox-open-original-btn hidden">↗ Open Original</button>
        <div class="status-text lightbox-open-original-note hidden"></div>
        <button class="lightbox-open-original lightbox-rescan-toggle">🔄 Re-scan Faces</button>
        <div id="lightboxRescanOptions" class="hidden lightbox-rescan-options">
          <!-- one "Re-scan faces" block; a video gets Check / Continue instead of Start Rescan -->
          <div class="config-row-label">Re-scan faces</div>
          <label class="checkbox-row">
            <input type="checkbox" id="lightboxIncludeDeleted" />
            Also bring back faces I previously deleted from this ${isVideo ? "video" : "photo"}
          </label>
          ${!isVideo && isFeatureEnabled("high_detail_rescan") ? `
            <select id="lightboxHighDetailSelect" class="people-select" style="width:100%; margin-top:8px;">
              <option value="">Use default detection size</option>
              <option value="1600">1600×1600 -- High detail</option>
              <option value="2400">2400×2400 -- Very high detail</option>
              <option value="4096">4096×4096 -- Maximum ("4K", slow)</option>
            </select>
          ` : ""}
          ${isVideo ? "" : `<button id="lightboxStartRescanBtn" class="primary" style="width:100%; margin-top:8px;">Start Rescan</button>`}
          <div id="lightboxRescanMessage" class="status-text"></div>
          ${isVideo ? `
            <!-- group the same person in this video -->
            <div class="lightbox-video-rescan">
              <label class="checkbox-row">
                <input type="checkbox" id="lightboxVideoRedetect" />
                Read the video again (slower, finds more angles)
              </label>
              <div class="status-text">Check shows what would change; Continue does it. The same person is shown once; names are never changed.</div>
              <button id="lightboxVideoCheckBtn" style="width:100%; margin-top:8px;">Check</button>
              <button id="lightboxVideoRescanBtn" class="primary" style="width:100%; margin-top:8px;" disabled>Continue</button>
              <button id="lightboxVideoUndoBtn" class="hidden" style="width:100%; margin-top:8px;">Undo</button>
              <div id="lightboxVideoRescanMessage" class="status-text"></div>
            </div>` : ""}
        </div>
        <!-- always present (hidden when empty) so tags found later can be shown -->
        <div class="lightbox-persons ${personTagsHtml ? "" : "hidden"}">${personTagsHtml}</div>
        <div class="lightbox-date-row" style="margin-top:4px;">
          <span id="lightboxLocationText" class="lightbox-location" style="margin-top:0;">${item.location_text ? `📍 ${escapeHtml(item.location_text)}` : "No location"}</span>
          <button class="lightbox-date-edit-btn lightbox-location-edit-btn" aria-label="Set location">✎</button>
          ${state.serverHasEvents ? `<button class="lightbox-date-edit-btn lightbox-event-edit-btn" aria-label="Set event name" data-tv-focusable tabindex="0">🏷</button>` : ""}
        </div>
        ${state.serverHasEvents ? `<div id="lightboxEventText" class="lightbox-event ${item.event_text ? "" : "hidden"}">${item.event_text ? `🏷 ${escapeHtml(item.event_text)}` : ""}</div>` : ""}
      </div>
      <button class="lightbox-nav lightbox-prev" aria-label="Previous" data-tv-focusable tabindex="0">‹</button>
      <button class="lightbox-nav lightbox-next" aria-label="Next" data-tv-focusable tabindex="0">›</button>
    `;

    lb.querySelectorAll(".lightbox-person-tag").forEach((tag) => {
      tag.addEventListener("click", () => {
        navigateToPersonFromPhoto(Number(tag.dataset.personId), item.id);
      });
    });
    if (item.persons === undefined) fillPersonsFromFaces(item, thisRenderToken);

    // Built imperatively (not as an innerHTML string) so error
    // handling below can attach directly.
    const mediaHost = lb.querySelector("#lightboxMediaHost");
    const mediaEl = document.createElement(isVideo ? "video" : "img");
    if (isVideo) {
      mediaEl.controls = true;
      mediaEl.playsInline = true;
      // Explicit, not left to the browser default -- many mobile
      // browsers default video preload to "metadata" or even "none"
      // to save data, meaning opening the lightbox alone might never
      // request anything until Play is pressed. That would look
      // identical to "the URL is wrong" from the server's side (no
      // request either way), so this removes that ambiguity: a
      // request fires as soon as the lightbox opens, not only on Play.
      mediaEl.preload = "metadata";
      // Autoplays on phone too now, not just TV mode -- matching the
      // real desktop web app's own Lightbox.jsx (opening the full
      // viewer always starts playback immediately, full native
      // controls still available for pause/seek/fullscreen) and the
      // final behavior this project's own video-thumbnail work landed
      // on: an inline grid preview is a passive, muted "glance" only;
      // opening the actual full-size viewer is a real "watch this"
      // action, so it should just start playing rather than requiring
      // an extra tap once already there. Originally gated to TV mode
      // only (a TV user pressing select on a thumbnail needs it to
      // just start, since native <video controls>' own play button is
      // a WebView shadow-DOM overlay tv-nav.js's D-pad can't reach) --
      // that TV-specific reasoning still holds, it just turned out to
      // apply on phone too once actually checked against desktop's own
      // spec rather than assumed phone-specific-autoplay wasn't wanted.
      mediaEl.autoplay = true;
    } else {
      mediaEl.alt = "";
    }
    const url = window.PixKulAPI.mediaUrl(item.id);
    if (isVideo) {
      // VOB/AVI/MKV/MPG/MTS/WMV/... play from a copy the server makes on
      // first play; show the thumbnail and a note until it is ready.
      mediaEl.poster = window.PixKulAPI.thumbnailUrl(item.id);
      const note = document.createElement("div");
      note.className = "video-preparing-note hidden";
      mediaHost.appendChild(note);
      window.PixKulAPI.whenPlayable(item.id, (st) => {
        if (thisRenderToken !== lightboxRenderToken) return;
        if (st === "preparing") { note.textContent = "Preparing video for playback… (first time only)"; note.classList.remove("hidden"); return; }
        if (st === "failed") { note.textContent = "This video could not be converted for playback."; note.classList.remove("hidden"); return; }
        note.remove();
        mediaEl.src = url;
        mediaEl.play().catch(() => {});
      });
    } else {
      mediaEl.src = url;
    }
    mediaEl.addEventListener("error", async () => {
      // The URL path itself is confirmed correct against the real
      // backend -- a failure here needs a real reason, not another
      // guess. Video exposes a specific MediaError code directly from
      // the browser (network failure vs. can't decode vs. unsupported
      // format are genuinely different problems); img doesn't expose
      // this at all via the error event, so a diagnostic fetch to the
      // exact same URL is the only way to see the real HTTP status.
      let detail = "";
      if (isVideo && mediaEl.error) {
        const codes = {
          1: "the request was aborted",
          2: "a network error interrupted the request",
          3: "the file downloaded but this device couldn't decode it (likely an unsupported video codec)",
          4: "this device doesn't support this file's format at all",
        };
        detail = codes[mediaEl.error.code] || `MediaError code ${mediaEl.error.code}`;
      } else {
        try {
          const resp = await fetch(url);
          // Meaningful time can pass during the await above -- if the
          // user has since navigated to a different photo, lb.innerHTML
          // has already been replaced by a newer renderLightbox() call,
          // and this stale callback must not touch it. Without this
          // check, a slow diagnostic fetch from an old photo could
          // finish after navigating away and inject its result into
          // whatever's now on screen -- duplicated, misplaced content
          // is exactly the visible symptom that mismatch produces.
          if (thisRenderToken !== lightboxRenderToken) return;
          const contentType = resp.headers.get("content-type") || "(none)";
          if (resp.status >= 200 && resp.status < 300) {
            // A success status that still failed to display as an
            // image means the browser couldn't decode whatever body
            // came back -- the Content-Type header is the fastest way
            // to tell a genuinely corrupted image apart from the
            // server successfully responding with something that
            // isn't image bytes at all (an error payload returned
            // with a 200 status instead of a proper error status,
            // for example).
            const body = await resp.clone().arrayBuffer();
            if (thisRenderToken !== lightboxRenderToken) return;
            // Content-type and size both check out but the WebView
            // still couldn't decode it -- the far more likely
            // explanation isn't a corrupted file, it's a known
            // Android WebView limitation: very high-resolution photos
            // can exceed the WebView's own image decoder memory/
            // dimension limits, even when a full browser or the
            // phone's native gallery app would display the exact same
            // file without any trouble. Falling back to the thumbnail
            // (already confirmed working) rather than showing nothing
            // is more useful here than a purely diagnostic message.
            if (contentType.startsWith("image/") && !isVideo) {
              mediaEl.remove();
              const fallbackWrap = document.createElement("div");
              fallbackWrap.className = "lightbox-media-fallback-wrap";
              const fallbackImg = document.createElement("img");
              fallbackImg.src = window.PixKulAPI.thumbnailUrl(item.id);
              fallbackImg.alt = "";
              // If even the thumbnail fails, this needs its own
              // visible outcome too -- otherwise it fails a second
              // time completely silently, showing nothing at all.
              fallbackImg.addEventListener("error", () => {
                if (thisRenderToken !== lightboxRenderToken) return;
                mediaHost.innerHTML = '<div class="lightbox-media-error">Couldn\'t load this file, even as a lower-resolution preview.</div>';
              }, { once: true });
              fallbackWrap.appendChild(fallbackImg);
              const note = document.createElement("div");
              note.className = "lightbox-media-fallback-note";
              note.textContent = "Showing a lower-resolution preview -- the full-size photo is likely too high-resolution for this device's browser view to display directly.";
              fallbackWrap.appendChild(note);
              mediaHost.appendChild(fallbackWrap);
              return;
            }
            detail = `server responded HTTP ${resp.status} successfully, but with Content-Type "${contentType}" and ${body.byteLength} bytes -- `
              + (contentType.startsWith("image/") || contentType.startsWith("video/")
                ? "the content-type looks right, so the file itself may be corrupted or empty on the server"
                : `this doesn't look like image/video data at all (expected a Content-Type starting with "image/" or "video/")`);
          } else {
            detail = `server responded with HTTP ${resp.status}, Content-Type "${contentType}"`;
          }
        } catch (fetchErr) {
          if (thisRenderToken !== lightboxRenderToken) return;
          // This diagnostic fetch can itself fail for a reason
          // unrelated to whether the file actually loaded -- fetch()
          // is subject to CORS in a way <img>/<video> tags aren't, so
          // a server without permissive CORS headers would make this
          // check fail even on a file that's otherwise fine. Said
          // plainly rather than guessing which one it is.
          detail = "couldn't get a specific reason -- this diagnostic check itself may have been blocked by CORS, which doesn't necessarily mean the file itself is broken. Check your server's own logs for what status this request actually received.";
        }
      }
      if (thisRenderToken !== lightboxRenderToken) return;
      mediaHost.innerHTML = `<div class="lightbox-media-error">Couldn't load this file: ${escapeHtml(detail)}.</div>`;
    }, { once: true });
    mediaHost.appendChild(mediaEl);
    if (isVideo) {
      // Real finding, checked live on-device rather than trusted from
      // the `autoplay` attribute alone (which was set above): Chrome/
      // WebView's autoplay policy does NOT treat the declarative
      // `autoplay` HTML attribute as "started by a user gesture," even
      // when the element carrying it is created and inserted
      // synchronously inside a click handler -- confirmed via remote
      // debugging (Runtime.evaluate showed `paused:true` seconds after
      // opening, despite `autoplay:true` and `hasAttribute('autoplay')
      // :true` both being set, with no media error). An explicit
      // `.play()` call made synchronously in that same click handler's
      // call stack IS honored by the same policy (unmuted autoplay is
      // allowed when playback is "initiated by a user gesture," which
      // a direct `.play()` call here genuinely is, unlike the
      // attribute). The `autoplay` attribute stays set too, as a
      // harmless fallback for whatever WebView build might honor it.
      mediaEl.play().catch(() => {});
    }

    lb.querySelector(".lightbox-close").addEventListener("click", closeLightbox);
    lb.querySelector(".lightbox-prev").addEventListener("click", () => openLightbox(state.currentIndex - 1));
    lb.querySelector(".lightbox-next").addEventListener("click", () => openLightbox(state.currentIndex + 1));
    lb.querySelector(".lightbox-faces-toggle").addEventListener("click", () => {
      showFacesPanel = !showFacesPanel;
      lb.querySelector("#lightboxFacesHost").classList.toggle("hidden", !showFacesPanel);
      lb.querySelector(".lightbox-faces-toggle").textContent = showFacesPanel ? "🙈" : "😀";
      if (showFacesPanel) loadFacesForItem(item, thisRenderToken);
    });
    if (showFacesPanel) loadFacesForItem(item, thisRenderToken);
    lb.querySelector(".lightbox-delete").addEventListener("click", async () => {
      if (!confirm("Delete this file? It can be recovered from the deleted folder.")) return;
      try {
        await window.PixKulAPI.deleteMedia(item.id);
        // remove it from the list being viewed; a foreign list's owner refreshes itself.
        const src = viewerSource;
        const removedAt = state.currentIndex;
        items.splice(removedAt, 1);
        if (src) {
          if (src.onRemoved && src.onRemoved(item, removedAt) === "close") { closeLightbox(); return; }
        } else {
          renderGrid();
        }
        if (items.length === 0) closeLightbox();
        else openLightbox(Math.min(removedAt, items.length - 1));
      } catch (err) {
        alert("Couldn't delete: " + err.message);
      }
    });
    lb.querySelector(".lightbox-date-edit-btn").addEventListener("click", () => openDateEditOverlay(item));
    lb.querySelector(".lightbox-location-edit-btn").addEventListener("click", () => openLocationEditOverlay(item));
    // event name editor (only when the server supports it).
    const eventBtn = lb.querySelector(".lightbox-event-edit-btn");
    if (eventBtn) eventBtn.addEventListener("click", () => openEventEditOverlay(item));
    // was `window.location.href = mediaUrl(id)`, which relied on the WebView handing an off-origin
    // navigation to the system browser -- reported doing nothing on the phone. Now an explicit Intent through
    // the PhotoAccess plugin (app.js openOriginalMedia), shown only where some app can open it.
    openOriginalCancel();
    openOriginalCancel = () => {};
    const openOrigBtn = lb.querySelector(".lightbox-open-original-btn");
    const openOrigNote = lb.querySelector(".lightbox-open-original-note");
    const setOpenOrigNote = (text) => {
      openOrigNote.textContent = text;
      openOrigNote.classList.toggle("hidden", !text);
    };
    if (window.canOpenOriginal) {
      window.canOpenOriginal().then((ok) => {
        if (ok && thisRenderToken === lightboxRenderToken) openOrigBtn.classList.remove("hidden");
      });
    }
    openOrigBtn.addEventListener("click", () => {
      openOriginalCancel();
      openOriginalCancel = window.openOriginalMedia(item.id, isVideo, setOpenOrigNote);
    });
    lb.querySelector(".lightbox-rescan-toggle").addEventListener("click", () => {
      lb.querySelector("#lightboxRescanOptions").classList.toggle("hidden");
    });
    // a video has no Start Rescan button (Check / Continue instead).
    if (!isVideo) lb.querySelector("#lightboxStartRescanBtn").addEventListener("click", async () => {
      const btn = lb.querySelector("#lightboxStartRescanBtn");
      const msgEl = lb.querySelector("#lightboxRescanMessage");
      const includeDeleted = lb.querySelector("#lightboxIncludeDeleted").checked;
      // #lightboxHighDetailSelect only exists in the DOM at all when
      // the high_detail_rescan feature flag is enabled (see the
      // isFeatureEnabled() check in this lightbox's own markup above)
      // -- guarded rather than assumed present, so a Rescan with the
      // flag off still runs normally at the default detection size.
      const detSizeSelect = lb.querySelector("#lightboxHighDetailSelect");
      const detSizeValue = detSizeSelect ? detSizeSelect.value : "";
      btn.disabled = true;
      btn.textContent = "Scanning...";
      msgEl.textContent = "";
      try {
        const result = await window.PixKulAPI.regenerateFaces(
          item.id, includeDeleted, detSizeValue ? Number(detSizeValue) : null
        );
        const detailNote = detSizeValue ? ` (at ${detSizeValue}×${detSizeValue} detail)` : "";
        if (result.new_faces_added > 0) {
          msgEl.textContent = includeDeleted
            ? `Found ${result.new_faces_added} face(s)${detailNote}, including previously deleted ones -- ready for fresh tagging.`
            : `Found ${result.new_faces_added} new face(s)${detailNote}.`;
          // Refresh the filmstrip immediately if it's open, so the
          // newly-found faces actually show up without needing to
          // toggle it off and back on.
          if (showFacesPanel) loadFacesForItem(item, thisRenderToken);
        } else {
          msgEl.textContent = `No new faces found${detailNote}.`;
        }
      } catch (err) {
        msgEl.textContent = `Couldn't re-scan: ${err.message}`;
      } finally {
        btn.disabled = false;
        btn.textContent = "Start Rescan";
      }
    });

    // "Re-scan faces in this video" (videos only).
    const vCheck = lb.querySelector("#lightboxVideoCheckBtn");
    if (vCheck) {
      const vRun = lb.querySelector("#lightboxVideoRescanBtn");
      const vUndo = lb.querySelector("#lightboxVideoUndoBtn");
      const vMsg = lb.querySelector("#lightboxVideoRescanMessage");
      const vRedetect = lb.querySelector("#lightboxVideoRedetect");
      const blockedText = "The re-scan of all videos on the computer is running or paused; try again after it.";
      // "bring back deleted faces" means reading the video again.
      const vDeleted = lb.querySelector("#lightboxIncludeDeleted");
      const readAgain = () => vRedetect.checked || vDeleted.checked;
      vRedetect.addEventListener("change", () => { vRun.disabled = true; vMsg.textContent = ""; });
      vDeleted.addEventListener("change", () => {
        if (vDeleted.checked) vRedetect.checked = true;
        vRedetect.disabled = vDeleted.checked;
        vRun.disabled = true; vMsg.textContent = "";
      });
      vCheck.addEventListener("click", async () => {
        vCheck.disabled = true; vMsg.textContent = "Checking...";
        try {
          const r = await window.PixKulAPI.rescanOneVideo(item.id, true, readAgain(), vDeleted.checked);
          if (thisRenderToken !== lightboxRenderToken) return;
          if (r.status === "blocked") { vMsg.textContent = blockedText; return; }
          if (r.redetect) {
            vMsg.textContent = `Will read ${r.frames} frame(s)` +
              (r.estimated_seconds ? `, about ${Math.max(1, Math.round(r.estimated_seconds))} seconds on your computer.` : ".");
          } else {
            const st = r.stats || {};
            vMsg.textContent = `Faces to tag in this video: ${st.to_tag_before} now, ${st.to_tag_after} after.` +
              (st.faces_named ? ` ${st.faces_named} face(s) would get the name already given to that person.` : "") +
              (st.same_person_hidden ? ` ${st.same_person_hidden} face(s) of the same person would be hidden (already tagged the same).` : "") +
              (st.conflicts ? ` ${st.conflicts} group(s) with two different names would be left as they are.` : "");
          }
          vRun.disabled = false;
        } catch (err) {
          vMsg.textContent = `Couldn't check: ${err.message}`;
        } finally {
          vCheck.disabled = false;
        }
      });
      vRun.addEventListener("click", async () => {
        vRun.disabled = true; vCheck.disabled = true; vMsg.textContent = "Working...";
        try {
          const r = await window.PixKulAPI.rescanOneVideo(item.id, false, readAgain(), vDeleted.checked);
          if (thisRenderToken !== lightboxRenderToken) return;
          if (r.status === "blocked") { vMsg.textContent = blockedText; return; }
          vMsg.textContent = `Done. Faces to tag in this video: ${r.to_tag_before} before, ${r.to_tag_after} now` +
            (r.new_faces ? ` (${r.new_faces} new face(s) found).` : ".") +
            (r.conflicts && r.conflicts.length ? ` ${r.conflicts.length} group(s) with two names were left as they are.` : "");
          vUndo.classList.toggle("hidden", !r.changed_faces);
          if (showFacesPanel) loadFacesForItem(item, thisRenderToken);
        } catch (err) {
          vMsg.textContent = `Couldn't re-scan: ${err.message}`;
        } finally {
          vCheck.disabled = false;
        }
      });
      vUndo.addEventListener("click", async () => {
        vUndo.disabled = true;
        try {
          const r = await window.PixKulAPI.undoLastVideoRescan();
          if (thisRenderToken !== lightboxRenderToken) return;
          vMsg.textContent = r.status === "undone" ? `Undone: ${r.restored} face(s) put back.` : "Nothing to undo.";
          vUndo.classList.add("hidden");
          if (showFacesPanel) loadFacesForItem(item, thisRenderToken);
        } catch (err) {
          vMsg.textContent = `Couldn't undo: ${err.message}`;
        } finally {
          vUndo.disabled = false;
        }
      });
    }

    setupLayers(item, lb, mediaHost, mediaEl, thisRenderToken); // enhanced versions (photos only)

    // Basic swipe-to-navigate, matching the same touch pattern the
    // Duplicates screen will reuse. mediaHost (declared above) is the
    // same element as .lightbox-media -- it carries both the class
    // and the id, so no need to re-query it here.
    let touchStartX = null;
    mediaHost.addEventListener("touchstart", (e) => { touchStartX = e.touches[0].clientX; }, { passive: true });
    mediaHost.addEventListener("touchend", (e) => {
      if (touchStartX === null) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      if (Math.abs(dx) > 60) {
        if (dx > 0) openLightbox(state.currentIndex - 1);
        else openLightbox(state.currentIndex + 1);
      }
      touchStartX = null;
    }, { passive: true });
  }

  // ---- enhanced versions of a photo (same backend as the desktop LayerViewer) ----
  const LAYER_STRENGTHS = [["light", "Light"], ["medium", "Medium"], ["strong", "Strong"]];
  const LAYER_DEBLUR = ["deblur", "AI deblur"];
  const LAYER_CHIPS = { light: "L", medium: "M", strong: "S", deblur: "AI" }; // short method chips
  const layerLabel = (s) => ([...LAYER_STRENGTHS, LAYER_DEBLUR].find(([k]) => k === s) || [s, s])[1];
  // labels of a rotation (net clockwise turn against the original) and of any version.
  const rotLabel = (r) => ({ 90: "↻ Rotated 90° right", 180: "↻ Rotated 180°", 270: "↺ Rotated 90° left" }[r] || "Rotated");
  const verLabel = (l) => (l.strength === "rotate" ? rotLabel(l.rotation) : `✨ Enhanced (${layerLabel(l.strength)})`);
  const shortLabel = (l) => (l.strength === "rotate" ? rotLabel(l.rotation).slice(2) : layerLabel(l.strength));

  // Touch / pointer slider: the left picture over the right one. Its touches do not reach the swipe handler.
  function layerSlider(left, right, leftLabel, rightLabel) {
    const box = document.createElement("div");
    box.className = "lb-compare";
    box.innerHTML = `<img class="lb-compare-under" alt="" src="${escapeHtml(right)}" />
      <div class="lb-compare-top"><img alt="" src="${escapeHtml(left)}" /></div>
      <div class="lb-compare-bar"></div><div class="lb-compare-knob">‹ ›</div>
      <span class="lb-layer-tag lb-tag-left">${escapeHtml(leftLabel)}</span>
      <span class="lb-layer-tag lb-tag-right">${escapeHtml(rightLabel)}</span>`;
    const set = (pct) => {
      pct = Math.max(0, Math.min(100, pct));
      box.querySelector(".lb-compare-top").style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
      box.querySelector(".lb-compare-bar").style.left = pct + "%";
      box.querySelector(".lb-compare-knob").style.left = pct + "%";
    };
    const at = (x) => { const r = box.getBoundingClientRect(); set(((x - r.left) / r.width) * 100); };
    ["touchstart", "touchmove", "touchend"].forEach((t) => box.addEventListener(t, (e) => {
      e.stopPropagation();
      if (t !== "touchend") at(e.touches[0].clientX);
    }, { passive: true }));
    let down = false;
    box.addEventListener("mousedown", (e) => { down = true; at(e.clientX); });
    box.addEventListener("mousemove", (e) => { if (down) at(e.clientX); });
    window.addEventListener("mouseup", () => { down = false; });
    set(50);
    return box;
  }

  async function setupLayers(item, lb, mediaHost, mediaEl, token) {
    if (item.file_type === "video") return;
    const API = window.PixKulAPI;
    const bar = document.createElement("div");
    bar.className = "lb-layer-bar";
    mediaHost.after(bar);
    mediaHost.classList.add("lb-layer-host");
    const st = { layers: [], show: true, idx: 0, cand: null, strength: "medium", compare: false, busy: false, msg: "",
      ai: false, turn: 0, tools: false }; // ai = AI deblur; turn = preview turn, tools = 🛠 open
    const alive = () => token === lightboxRenderToken;

    async function reload(keepIdx) {
      try {
        const r = await API.fetchLayers(item.id);
        if (!alive()) return;
        st.layers = r.layers; st.show = r.show_enhanced;
        if (!keepIdx) st.idx = 0;
        item.layer_count = r.layers.length;
        item.shown_layer_id = r.shown_layer_id;
        const cell = document.querySelector(`.gallery-thumb-cell[data-id="${item.id}"]`);
        if (cell && !viewerSource) cell.replaceWith(renderThumb(item));
      } catch (e) { /* older server: no versions */ }
    }
    const src = (l) => (l ? API.layerImageUrl(l.id) : API.originalMediaUrl(item.id));
    async function run(fn) {
      st.busy = true; draw();
      try { await fn(); } catch (e) { st.msg = e.message; }
      st.busy = false;
      if (alive()) draw();
    }
    // turn the shown picture by st.turn, scaled so the turned picture still fits the viewer.
    function fitTurn() {
      const t = st.turn;
      if (!t) { mediaEl.style.transform = ""; return; }
      const w = mediaEl.clientWidth, h = mediaEl.clientHeight;
      const W = mediaHost.clientWidth || w, H = mediaHost.clientHeight || h;
      const side = t === 90 || t === 270;
      const s = side && w && h ? Math.min(1, W / h, H / w) : 1;
      mediaEl.style.transition = "transform 0.15s ease-out";
      mediaEl.style.transform = `rotate(${t}deg) scale(${s})`;
    }
    const seg = (cur, attr) => `<span class="lb-seg">${(st.ai ? [...LAYER_STRENGTHS, LAYER_DEBLUR] : LAYER_STRENGTHS).map(([k, t]) =>
      `<button data-${attr}="${k}" class="lb-chip ${k === cur ? "on" : ""}" aria-label="${t}" ${st.busy ? "disabled" : ""}>${LAYER_CHIPS[k] || t}</button>`).join("")}</span>`;

    function draw() {
      if (!alive()) return;
      const n = st.layers.length;
      const cur = st.idx < n ? st.layers[st.idx] : null;
      const flags = isFeatureEnabled("blur_finder");
      mediaHost.querySelectorAll(".lb-compare, .lb-layer-tag").forEach((el) => el.remove());
      let html = "";
      if (st.cand) {
        const base = st.cand.base_layer_id ? st.layers.find((l) => l.id === st.cand.base_layer_id) : null;
        mediaEl.style.display = "none";
        mediaHost.appendChild(layerSlider(src(base), API.layerImageUrl(st.cand.layer_id),
          base ? `Current (${shortLabel(base)})` : "Original", `New (${layerLabel(st.cand.strength)})`));
        // one compact row (chips, Keep, Discard); a busy label only while it works.
        html = `${st.busy ? `<div class="status-text">${st.strength === "deblur" ? "AI deblur… (about a minute)" : "Sharpening…"}</div>` : ""}
          <div class="lb-layer-row">${seg(st.cand.strength, "redo")}
          <button class="primary" data-act="keep" ${st.busy ? "disabled" : ""}>✓ Keep</button>
          <button data-act="discard" ${st.busy ? "disabled" : ""}>✕ Discard</button></div>`;
      } else if (n && st.compare) {
        mediaEl.style.display = "none";
        const l = cur || st.layers[0];
        mediaHost.appendChild(layerSlider(API.originalMediaUrl(item.id), src(l), "Original", shortLabel(l)));
      } else {
        mediaEl.style.display = "";
        if (n) {
          const want = src(cur);
          if (mediaEl.src !== want) mediaEl.src = want;
          const tag = document.createElement("span");
          tag.className = "lb-layer-tag lb-tag-left" + (cur ? " lb-tag-enh" : "");
          tag.textContent = cur ? verLabel(cur) : "Original"; // rotation label
          mediaHost.appendChild(tag);
        }
      }
      if (!st.cand) {
        // one short row (‹ n / m ›, 🛠, Keep / Discard of a turn); the tools open under it on 🛠.
        const dis = st.busy ? "disabled" : "";
        html += `<div class="lb-layer-row">
            ${n ? `<button data-act="newer" ${st.idx === 0 || st.compare ? "disabled" : ""} aria-label="Newer version">‹</button>
            <span class="lb-layer-pos">${st.idx + 1} / ${n + 1}</span>
            <button data-act="older" ${st.idx >= n || st.compare ? "disabled" : ""} aria-label="Older version or original">›</button>` : ""}
            ${st.compare ? `<button data-act="compare">◫ Back</button>` : ""}
            <button class="lb-tools-btn ${st.tools ? "on" : ""}" data-act="tools" aria-label="Edit tools" aria-expanded="${st.tools}">🛠</button>
            ${st.turn ? `<button class="primary" data-act="keepturn" ${dis}>${st.busy ? "Rotating…" : "✓ Keep"}</button>
            <button data-act="discardturn" ${dis}>✕ Discard</button>` : ""}
          </div>`;
        if (st.tools && !st.compare) {
          html += `<div class="lb-layer-row lb-rotate-row"><span class="lb-compass ${st.busy ? "off" : ""}" data-compass role="button"
              aria-label="Rotate, now ${st.turn}°: tap to turn 90° right, drag the needle to point it">
              <span class="lb-compass-n">N</span><span class="lb-compass-needle" style="transform:rotate(${st.turn}deg)"></span>
              <span class="lb-compass-deg">${st.turn}°</span></span>
              ${flags && !st.turn ? `${seg(st.strength, "str")}
              <button data-act="sharpen" ${dis}>${st.busy ? (st.strength === "deblur" ? "AI deblur…" : "Sharpening…") : n ? "✨ Enhance" : "✨ Sharpen"}</button>` : ""}
            </div>`;
          if (n) {
            html += `<div class="lb-layer-row"><span class="lb-seg">
                <button data-show="1" class="${st.show ? "on" : ""}">Show: Newest</button>
                <button data-show="0" class="${st.show ? "" : "on"}">Original</button></span>
                <button data-act="compare" aria-label="Compare with the original">⇆</button>
                ${cur ? `<button class="duplicate-delete-btn" data-act="delete" aria-label="Delete this version" ${st.busy || st.turn ? "disabled" : ""}>🗑</button>` : ""}
              </div>`;
          }
        }
      }
      if (st.msg) html += `<div class="status-text">${escapeHtml(st.msg)}</div>`;
      bar.innerHTML = html;
      bar.classList.toggle("hidden", !html);
      fitTurn();

      bar.querySelectorAll("[data-str]").forEach((b) => b.addEventListener("click", () => { st.strength = b.dataset.str; draw(); }));
      bar.querySelectorAll("[data-redo]").forEach((b) => b.addEventListener("click", () => run(async () => {
        st.strength = b.dataset.redo; // the busy label names the method
        st.cand = await API.enhanceFile(item.id, b.dataset.redo);
      })));
      bar.querySelectorAll("[data-show]").forEach((b) => b.addEventListener("click", () => run(async () => {
        await API.setLayerShow(item.id, b.dataset.show === "1"); await reload(true);
      })));
      const on = (act, fn) => { const b = bar.querySelector(`[data-act="${act}"]`); if (b) b.addEventListener("click", fn); };
      on("newer", () => { st.idx = Math.max(0, st.idx - 1); st.msg = ""; st.turn = 0; draw(); }); // reset turn
      on("older", () => { st.idx = Math.min(n, st.idx + 1); st.msg = ""; st.turn = 0; draw(); });
      // Keep writes one version from the picture on screen.
      on("discardturn", () => { st.turn = 0; draw(); });
      on("tools", () => { st.tools = !st.tools; draw(); });
      // compass. A tap turns 90° right; dragging points the needle to the nearest quarter turn.
      const dial = bar.querySelector("[data-compass]");
      if (dial && !st.busy) {
        let d = null;
        const angleAt = (e) => {
          const r = dial.getBoundingClientRect();
          const a = (Math.atan2(e.clientX - (r.left + r.width / 2), -(e.clientY - (r.top + r.height / 2))) * 180) / Math.PI;
          return (Math.round(((a + 360) % 360) / 90) % 4) * 90;
        };
        ["touchstart", "touchmove", "touchend"].forEach((t) => dial.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
        dial.addEventListener("pointerdown", (e) => { d = { x: e.clientX, y: e.clientY, moved: false }; dial.setPointerCapture(e.pointerId); });
        dial.addEventListener("pointermove", (e) => {
          if (!d || (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 8)) return;
          d.moved = true;
          const a = angleAt(e);
          if (a !== st.turn) { st.turn = a; dial.querySelector(".lb-compass-needle").style.transform = `rotate(${a}deg)`;
            dial.querySelector(".lb-compass-deg").textContent = `${a}°`; fitTurn(); }
        });
        dial.addEventListener("pointerup", () => {
          const moved = d && d.moved; d = null;
          if (!moved) st.turn = (st.turn + 90) % 360;
          st.msg = ""; draw();
        });
      }
      on("keepturn", () => run(async () => {
        const base = n ? (cur ? cur.id : "original") : undefined;
        const r = await API.rotateFile(item.id, st.turn, base);
        await API.keepLayer(r.layer_id);
        st.turn = 0; await reload();
        st.msg = ""; // no "Kept" message; the label shows it
      }));
      on("compare", () => { st.compare = !st.compare; draw(); });
      on("sharpen", () => run(async () => { st.msg = ""; st.cand = await API.enhanceFile(item.id, st.strength); }));
      on("keep", () => run(async () => {
        const c = st.cand; await API.keepLayer(c.layer_id); st.cand = null; await reload(); // faces looked for on it
        st.msg = ""; // no "Kept" message
      }));
      on("discard", () => run(async () => {
        await API.discardLayer(st.cand.layer_id); st.cand = null; st.msg = "Discarded. Nothing was added.";
      }));
      on("delete", () => {
        if (!confirm("Delete this version? It goes to the Bin (restorable for 30 days). The original photo, its faces, names and place stay as they are.")) return;
        run(async () => { await API.deleteLayer(cur.id); await reload(); st.msg = "That enhanced version was moved to the Bin."; });
      });
    }

    if (item.layer_count !== 0) await reload();
    if (isFeatureEnabled("blur_finder") && isFeatureEnabled("ai_deblur")) {
      try { st.ai = !!(await API.fetchDeblurModel()).present; } catch (e) { st.ai = false; }
    }
    if (!alive()) return;
    if (st.layers.length) draw(); else { mediaEl.style.display = ""; draw(); }
  }

  // ---- Lightbox faces filmstrip -- matches the desktop web app's
  // PhotoFacesPanel.jsx: a horizontal strip of every face detected in
  // this one photo, tap a face to name/correct/remove it. Native touch
  // scroll handles horizontal scrolling here (no need for desktop's
  // click-to-scroll ‹ › buttons on a touch device). ----

  async function loadFacesForItem(item, renderToken) {
    facesPanelState.loading = true;
    renderFacesPanel(item, renderToken);
    try {
      const result = await window.PixKulAPI.fetchFileFaces(item.id);
      if (renderToken !== lightboxRenderToken) return; // navigated away meanwhile
      facesPanelState.faces = result.faces || [];
      facesPanelState.loading = false;
      renderFacesPanel(item, renderToken);
    } catch (err) {
      if (renderToken !== lightboxRenderToken) return;
      facesPanelState.loading = false;
      facesPanelState.error = err.message;
      renderFacesPanel(item, renderToken);
    }
  }

  function closeFaceEdit() {
    facesPanelState.editingFaceId = null;
    facesPanelState.suggestions = [];
  }

  async function confirmFaceName(item, renderToken, faceId, name) {
    if (!name || !name.trim()) return;
    try {
      await window.PixKulAPI.reassignFace(faceId, name.trim());
      closeFaceEdit();
      await loadFacesForItem(item, renderToken);
      syncItemPersonsFromFaces(item);
    } catch (err) {
      facesPanelState.error = err.message;
      renderFacesPanel(item, renderToken);
    }
  }

  async function deleteFaceHandler(item, renderToken, faceId) {
    if (!confirm("Delete this face from this photo? The photo itself stays in your gallery.")) return;
    try {
      await window.PixKulAPI.deleteFace(faceId);
      await loadFacesForItem(item, renderToken);
      syncItemPersonsFromFaces(item);
    } catch (err) {
      facesPanelState.error = err.message;
      renderFacesPanel(item, renderToken);
    }
  }

  // Keeps the item's own .persons list (used by the grid's thumbnail
  // tag and the lightbox's person-tag row) in sync after a face is
  // renamed or removed here, the same way desktop's PhotoFacesPanel
  // notifies its parent (onFacesChanged) to do the same -- without
  // this, naming someone via the filmstrip wouldn't show up as a tag
  // anywhere until Gallery's next full reload.
  function syncItemPersonsFromFaces(item) {
    const seen = new Map();
    for (const f of facesPanelState.faces) {
      if (f.person_id && f.person_name) seen.set(f.person_id, { id: f.person_id, name: f.person_name });
    }
    item.persons = [...seen.values()];
    renderLightboxPersonTags(item);
    renderGrid(); // refreshes this item's thumbnail tag too
  }

  // (re)draws the open lightbox's person-tag row for item (split out of
  // syncItemPersonsFromFaces so a foreign list's item can be filled in too).
  function renderLightboxPersonTags(item) {
    const lb = document.getElementById("galleryLightbox");
    if (!lb) return;
    const personsHost = lb.querySelector(".lightbox-persons");
    if (!personsHost) return;
    const persons = item.persons || [];
    personsHost.innerHTML = persons.map((p) =>
      `<span class="lightbox-person-tag" data-person-id="${p.id}" data-tv-focusable tabindex="0">${escapeHtml(p.name)}</span>`
    ).join("");
    personsHost.classList.toggle("hidden", persons.length === 0);
    personsHost.querySelectorAll(".lightbox-person-tag").forEach((tag) => {
      tag.addEventListener("click", () => {
        navigateToPersonFromPhoto(Number(tag.dataset.personId), item.id);
      });
    });
  }

  // an item from a list that carries no person tags (Duplicates' pairs:
  // persons === undefined) gets them from its faces, the same names Gallery shows.
  async function fillPersonsFromFaces(item, renderToken) {
    try {
      const result = await window.PixKulAPI.fetchFileFaces(item.id);
      if (renderToken !== lightboxRenderToken) return;
      const seen = new Map();
      for (const f of (result && result.faces) || []) {
        if (f.person_id && f.person_name) seen.set(f.person_id, { id: f.person_id, name: f.person_name });
      }
      item.persons = [...seen.values()];
      renderLightboxPersonTags(item);
    } catch (err) {
      // no tags is the same as before; the 😀 faces strip still works
    }
  }

  function renderFacesPanel(item, renderToken) {
    if (renderToken !== lightboxRenderToken) return;
    const lb = document.getElementById("galleryLightbox");
    if (!lb) return;
    const host = lb.querySelector("#lightboxFacesHost");
    if (!host) return;

    const s = facesPanelState;
    const label = s.loading ? "Loading faces..." : s.error ? s.error :
      s.faces.length === 0 ? "No faces detected in this photo." :
      `${s.faces.length} face${s.faces.length === 1 ? "" : "s"} detected -- tap any to name, correct, or remove`;

    host.innerHTML = `
      <div class="filmstrip-label-row">
        <span class="filmstrip-label">${escapeHtml(label)}</span>
      </div>
      ${s.faces.length > 0 ? `
        <div class="filmstrip-track">
          ${s.faces.map((f) => `
            <div class="filmstrip-frame ${s.editingFaceId === f.id ? "selected" : ""}" data-face-id="${f.id}" data-tv-focusable tabindex="0">
              <img class="face-thumb" alt="" src="${escapeHtml(window.PixKulAPI.faceCropUrl(f.id))}" />
              <div class="fs-name ${f.person_name ? "" : "unnamed"}">${escapeHtml(f.person_name || "Unnamed")}</div>
              ${/* the same person's other faces in this video */ ""}
              ${f.hidden_angles > 0 ? `<div class="fs-angles">+${f.hidden_angles} angles</div>` : ""}
            </div>
          `).join("")}
        </div>
      ` : ""}
      ${s.editingFaceId != null ? renderFaceEditPanelHtml(s.faces.find((f) => f.id === s.editingFaceId)) : ""}
    `;

    host.querySelectorAll(".filmstrip-frame").forEach((frame) => {
      frame.addEventListener("click", () => {
        const faceId = Number(frame.dataset.faceId);
        s.editingFaceId = s.editingFaceId === faceId ? null : faceId;
        s.suggestions = [];
        renderFacesPanel(item, renderToken);
      });
    });

    const editPanel = host.querySelector(".fs-edit-panel");
    if (editPanel) {
      const editingFace = s.faces.find((f) => f.id === s.editingFaceId);
      const input = editPanel.querySelector(".fs-edit-input");
      const suggestHost = editPanel.querySelector(".people-suggestions");
      let debounceTimer = null;
      input.addEventListener("input", () => {
        clearTimeout(debounceTimer);
        const value = input.value.trim();
        if (!value) {
          suggestHost.classList.add("hidden");
          suggestHost.innerHTML = "";
          return;
        }
        debounceTimer = setTimeout(() => {
          window.PixKulAPI.fetchSearchSuggestions("person", value).then((names) => {
            if (names.length === 0) {
              suggestHost.classList.add("hidden");
              suggestHost.innerHTML = "";
              return;
            }
            suggestHost.innerHTML = names.map((n) => `<div class="people-suggestion-item">${escapeHtml(n)}</div>`).join("");
            suggestHost.classList.remove("hidden");
            suggestHost.querySelectorAll(".people-suggestion-item").forEach((el) => {
              el.addEventListener("click", () => confirmFaceName(item, renderToken, editingFace.id, el.textContent));
            });
          }).catch(() => {});
        }, 200);
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") confirmFaceName(item, renderToken, editingFace.id, input.value);
      });
      editPanel.querySelector(".fs-save").addEventListener("click", () => confirmFaceName(item, renderToken, editingFace.id, input.value));
      editPanel.querySelector(".fs-cancel").addEventListener("click", () => { closeFaceEdit(); renderFacesPanel(item, renderToken); });
      editPanel.querySelector(".fs-delete").addEventListener("click", () => deleteFaceHandler(item, renderToken, editingFace.id));
      const personLink = editPanel.querySelector(".fs-view-person");
      if (personLink) personLink.addEventListener("click", () => {
        // Per the user's explicit drilldown spec: this link opens the
        // Person card (with relationships) -- it does NOT jump
        // straight to Family Tree. That confused a 🌳-icon version of
        // this same button in an earlier build, since the tree icon
        // implied "go to the tree," not "go to the person." Family
        // Tree is reached from a SECOND, deliberate tap -- the 🌳
        // button already on the Person card itself (see people.js).
        navigateToPersonFromPhoto(editingFace.person_id, item.id);
      });
    }
  }

  function renderFaceEditPanelHtml(face) {
    if (!face) return "";
    return `
      <div class="fs-edit-panel">
        <img class="face-thumb-sm" alt="" src="${escapeHtml(window.PixKulAPI.faceCropUrl(face.id))}" />
        <div class="fs-edit-input-wrap">
          <input type="text" class="fs-edit-input" placeholder="Who is this?" value="${escapeHtml(face.person_name || "")}" autocomplete="off" />
          <div class="people-suggestions hidden"></div>
        </div>
        <div class="fs-actions">
          <button class="fs-save primary" data-tv-focusable tabindex="0">Save</button>
          ${face.person_id ? `<button class="fs-view-person" data-tv-focusable tabindex="0">View person &rsaquo;</button>` : ""}
          <button class="fs-cancel" data-tv-focusable tabindex="0">Cancel</button>
          <button class="fs-delete duplicate-delete-btn" data-tv-focusable tabindex="0">Delete</button>
        </div>
      </div>
    `;
  }

  // ---- Public entry point ----

  async function render(container) {
    containerEl = container;
    if (!initialized) {
      container.innerHTML = `
        <div class="gallery-toolbar-row gallery-toolbar-row-flex">
          <div style="position:relative; flex:1; min-width:0;">
            <input id="gallerySearchInput" class="gallery-search-input" placeholder="Search, @person, #place" autocomplete="off" data-tv-focusable tabindex="0" />
            <div id="gallerySearchSuggestions" class="people-suggestions hidden"></div>
          </div>
          <button id="gallerySmartQueryBtn" class="icon-btn gallery-toolbar-icon-phone-only" title="Smart Query">🧭</button>
          <button id="gallerySelectToggleBtn" class="icon-btn gallery-toolbar-icon-phone-only" title="Select (set date, place or event, or send to Memories). Tip: long-press a photo.">☑</button>
          <button id="galleryRefreshBtn" class="icon-btn" title="Refresh" data-tv-focusable tabindex="0">↻</button>
          <button id="gallerySlideshowBtn" class="icon-btn" title="Slideshow" data-tv-focusable tabindex="0">▶</button>
          <button id="galleryBinBtn" class="icon-btn gallery-toolbar-icon-phone-only" title="Bin">🗑</button>
          <button id="galleryVoiceBtn" class="icon-btn gallery-toolbar-icon-phone-only" title="Voice command">🎤</button>
        </div>
        <div id="galleryFilterRowHost"></div>
        <div class="gallery-scroll-wrap">
          <div id="galleryGridHost" class="gallery-scroll"></div>
          <div id="galleryYearSidebar" class="gallery-year-sidebar-collapsed"></div>
          <div id="galleryYearPanel" class="gallery-year-panel hidden"></div>
        </div>
        <div id="gallerySelectBar" class="places-bulk-bar gallery-select-bar hidden">
          <div class="gallery-select-head">
            <strong id="gallerySelectCount">0 selected</strong>
            <button id="gallerySelAllBtn">All</button>
            <button id="galleryCancelSelectBtn" class="primary">Done</button>
          </div>
          <div class="gallery-select-actions">
            <button id="gallerySelDateBtn">📅 Date</button>
            <button id="gallerySelPlaceBtn">📍 Place</button>
            <button id="gallerySelEventBtn">✱ Event</button>
            <button id="gallerySendToMemoriesBtn">🎞 Memories</button>
          </div>
        </div>
      `;
      containerEl.querySelector("#galleryYearSidebar").addEventListener("click", toggleYearPanel);
      containerEl.querySelector("#gallerySmartQueryBtn").addEventListener("click", openSmartQuery);
      containerEl.querySelector("#gallerySlideshowBtn").addEventListener("click", openSlideshow);
      containerEl.querySelector("#galleryBinBtn").addEventListener("click", openBin);
      containerEl.querySelector("#galleryVoiceBtn").addEventListener("click", startVoiceAssistant);
      containerEl.querySelector("#galleryRefreshBtn").addEventListener("click", async () => {
        // Gallery only ever loaded its list once, on first entry to
        // the tab (matching People/Places' own "cheap re-render from
        // memory, no re-fetch" pattern) -- but unlike those screens,
        // Gallery's whole reason for existing is showing files a
        // background pipeline elsewhere (Upload, or the server's own
        // processing) can add at any time, so nothing ever prompted a
        // re-fetch. Reported directly: uploading from the phone
        // didn't show up here until the app was force-closed and
        // relaunched. An explicit refresh button (matching Upload's
        // own ↻) fixes the immediate need without auto-reloading (and
        // losing scroll position) on every single tab switch.
        const btn = containerEl.querySelector("#galleryRefreshBtn");
        btn.disabled = true;
        await Promise.all([loadFirstPage(), loadTimeline()]);
        renderAll();
        btn.disabled = false;
      });
      containerEl.querySelector("#gallerySelectToggleBtn").addEventListener("click", () => {
        if (state.selectMode) exitSelectMode(); else enterSelectMode();
      });
      containerEl.querySelector("#galleryCancelSelectBtn").addEventListener("click", exitSelectMode);
      // bulk edits from the one select mode.
      containerEl.querySelector("#gallerySelDateBtn").addEventListener("click", () => openBulkEditSheet("date"));
      containerEl.querySelector("#gallerySelPlaceBtn").addEventListener("click", () => openBulkEditSheet("location"));
      containerEl.querySelector("#gallerySelEventBtn").addEventListener("click", () => openBulkEditSheet("event"));
      containerEl.querySelector("#gallerySelAllBtn").addEventListener("click", () => {
        const wasAll = state.allMatching;
        clearSelection();
        state.allMatching = !wasAll;
        renderGrid();
        renderSelectBar();
      });
      wireGalleryLongPress(container.querySelector("#galleryGridHost"));
      containerEl.querySelector("#gallerySendToMemoriesBtn").addEventListener("click", () => {
        // the Memory Configurator takes the selected files that are
        // loaded (with "All N", the ones scrolled into view so far).
        const items = state.items.filter((i) => isSelected(i));
        if (items.length === 0) return;
        exitSelectMode();
        if (window.navigateToMemoriesConfigurator) window.navigateToMemoriesConfigurator(items);
      });
      wireSearchTokenInput(
        container.querySelector("#gallerySearchInput"),
        container.querySelector("#gallerySearchSuggestions")
      );

      const gridHost = container.querySelector("#galleryGridHost");
      gridHost.addEventListener("scroll", () => {
        if (gridHost.scrollTop + gridHost.clientHeight > gridHost.scrollHeight - 400) {
          loadNextPage().then(renderGrid);
        }
      });

      initialized = true;
      loadTimeline(); // independent of the grid's own paging -- fire in parallel, not awaited
      // Same "fire in parallel, don't block the grid on it" treatment
      // as loadTimeline() above. A failure here just leaves every
      // flag-gated option at its safe default (hidden), not a broken
      // screen -- see isFeatureEnabled()'s own default-false behavior.
      window.PixKulAPI.fetchFeatureFlags().then((flags) => { featureFlags = flags || {}; }).catch(() => {});
      await loadFirstPage();
    }
    renderAll();
  }

  // @person / #location token search, matching the desktop web app's
  // SearchBar.jsx: typing @ or # (with no space yet after it) shows
  // live suggestions of that kind; picking one adds it as a removable
  // filter chip (via the existing renderFilterRow) and strips that
  // fragment back out of the free-text input. Anything typed with no
  // active token (including an abandoned @/# once a space follows it)
  // is plain free text, debounced into state.filters.q exactly as
  // before this was added.
  function wireSearchTokenInput(input, suggestHost) {
    let searchDebounce = null;
    let tokenDebounce = null;
    let activeKind = null;
    let suggestions = [];

    function renderSuggestions() {
      if (!activeKind || suggestions.length === 0) {
        suggestHost.classList.add("hidden");
        suggestHost.innerHTML = "";
        return;
      }
      suggestHost.innerHTML = suggestions.map((s) =>
        `<div class="people-suggestion-item" data-tv-focusable tabindex="0">${activeKind === "person" ? "@" : "#"}${escapeHtml(s)}</div>`
      ).join("");
      suggestHost.classList.remove("hidden");
      suggestHost.querySelectorAll(".people-suggestion-item").forEach((el, i) => {
        el.addEventListener("click", () => addToken(activeKind, suggestions[i]));
      });
    }

    function addToken(kind, value) {
      const arr = kind === "person" ? state.filters.persons : state.filters.locations;
      if (!arr.includes(value)) arr.push(value);
      const { prefixIndex } = parseActiveToken(input.value);
      input.value = prefixIndex != null ? input.value.slice(0, prefixIndex) : "";
      suggestions = [];
      activeKind = null;
      renderSuggestions();
      loadFirstPage().then(renderAll);
      input.focus();
    }

    input.addEventListener("input", () => {
      // "*...*" followed by a space becomes a ✱ chip at once.
      if (/\*\s$/.test(input.value) && absorbEventTokens(input)) {
        suggestions = [];
        activeKind = null;
        renderSuggestions();
        clearTimeout(searchDebounce);
        loadFirstPage().then(renderAll);
        return;
      }
      const { kind, query } = parseActiveToken(input.value);
      activeKind = kind;
      if (!kind) {
        suggestions = [];
        renderSuggestions();
        clearTimeout(searchDebounce);
        // while a *event* token is still being typed (no closing *
        // yet), don't search it as free text -- that would briefly show
        // zero results; it is searched once it becomes a ✱ chip.
        if (state.serverHasEvents && /(^|\s)\*[^\s*]/.test(input.value)) return;
        searchDebounce = setTimeout(async () => {
          state.filters.q = input.value.trim();
          await loadFirstPage();
          renderAll();
        }, 400);
        return;
      }
      clearTimeout(tokenDebounce);
      tokenDebounce = setTimeout(() => {
        window.PixKulAPI.fetchSearchSuggestions(kind, query)
          .then((result) => { suggestions = result; renderSuggestions(); })
          .catch(() => { suggestions = []; renderSuggestions(); });
      }, 200);
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && activeKind && suggestions.length > 0) {
        e.preventDefault();
        addToken(activeKind, suggestions[0]);
      } else if (e.key === "Enter" && absorbEventTokens(input)) {
        // Enter (the keyboard's Search key) turns *...* into a chip.
        e.preventDefault();
        clearTimeout(searchDebounce);
        loadFirstPage().then(renderAll);
      } else if (e.key === "Backspace" && input.value === "") {
        if ((state.filters.events || []).length > 0) state.filters.events.pop();
        else if (state.filters.locations.length > 0) state.filters.locations.pop();
        else if (state.filters.persons.length > 0) state.filters.persons.pop();
        else return;
        loadFirstPage().then(renderAll);
      }
    });
  }

  function renderAll() {
    const filterHost = containerEl.querySelector("#galleryFilterRowHost");
    filterHost.innerHTML = "";
    filterHost.appendChild(renderFilterRow());
    renderGrid();
    renderSelectBar();
  }

  // ==================================================================
  // Smart Query -- Person(s) -> locations visited, or Location(s) ->
  // persons present. Matches the desktop web app's own
  // SmartQueryPanel.jsx feature exactly (same two endpoints, same
  // @/# token inputs, same AND/OR person-logic toggle, same grouped-
  // vs-flat response handling) rather than inventing new behavior --
  // verified directly against smart_query.py's real response shapes
  // (both endpoints return BOTH a flat key and a "groups" key; exactly
  // one is populated depending on whether the selection is ambiguous
  // enough to need grouping, per that file's own docstring) before
  // this was written.
  // ==================================================================

  const smartQuery = {
    mode: "person-to-locations", // or "location-to-persons"
    personTokens: [], personLogic: "and", personResult: null,
    locationTokens: [], startDate: "", endDate: "", locationResult: null,
    loading: false, error: null,
  };

  function closeSmartQuery() {
    const existing = document.getElementById("smartQueryOverlay");
    if (existing) existing.remove();
  }

  function viewSmartQueryResultInGallery(filters) {
    closeSmartQuery();
    state.filters = {
      persons: filters.persons || [], locations: filters.locations || [],
      q: "", start_date: filters.start_date || "", end_date: filters.end_date || "",
      person_logic: filters.person_logic || "and", year: null, events: [],
    };
    loadFirstPage().then(renderAll);
  }

  function wireSmartQueryTokenInput(input, suggestHost, kind, tokens, onChange) {
    const runSuggest = debounce_(() => {
      const { kind: parsedKind, query } = parseActiveToken(input.value);
      if (parsedKind !== kind) {
        suggestHost.classList.add("hidden");
        suggestHost.innerHTML = "";
        return;
      }
      window.PixKulAPI.fetchSearchSuggestions(kind, query).then((results) => {
        if (results.length === 0) {
          suggestHost.classList.add("hidden");
          suggestHost.innerHTML = "";
          return;
        }
        suggestHost.innerHTML = results.map((s) =>
          `<div class="people-suggestion-item">${kind === "person" ? "@" : "#"}${escapeHtml(s)}</div>`
        ).join("");
        suggestHost.classList.remove("hidden");
        suggestHost.querySelectorAll(".people-suggestion-item").forEach((el, i) => {
          el.addEventListener("click", () => {
            if (!tokens.includes(results[i])) tokens.push(results[i]);
            const { prefixIndex } = parseActiveToken(input.value);
            input.value = prefixIndex != null ? input.value.slice(0, prefixIndex) : "";
            suggestHost.classList.add("hidden");
            suggestHost.innerHTML = "";
            onChange();
          });
        });
      }).catch(() => {});
    }, 200);
    input.addEventListener("input", runSuggest);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Backspace" && input.value === "" && tokens.length > 0) {
        tokens.pop();
        onChange();
      }
    });
  }

  function debounce_(fn, ms) {
    let t = null;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  }

  function tokenChipsHtml(tokens, prefix) {
    return tokens.map((t, i) =>
      `<span class="filter-chip" style="margin:0 6px 6px 0;">${prefix}${escapeHtml(t)} <i class="chip-x" data-idx="${i}">✕</i></span>`
    ).join("");
  }

  async function runPersonQuery() {
    if (smartQuery.personTokens.length === 0) return;
    smartQuery.loading = true;
    smartQuery.error = null;
    renderSmartQueryBody();
    try {
      smartQuery.personResult = await window.PixKulAPI.fetchPersonLocationTimeline(
        smartQuery.personTokens, smartQuery.personLogic
      );
    } catch (err) {
      smartQuery.error = err.message;
    } finally {
      smartQuery.loading = false;
      renderSmartQueryBody();
    }
  }

  async function runLocationQuery() {
    if (smartQuery.locationTokens.length === 0) return;
    smartQuery.loading = true;
    smartQuery.error = null;
    renderSmartQueryBody();
    try {
      smartQuery.locationResult = await window.PixKulAPI.fetchPersonsAtLocation(
        smartQuery.locationTokens, smartQuery.startDate, smartQuery.endDate
      );
    } catch (err) {
      smartQuery.error = err.message;
    } finally {
      smartQuery.loading = false;
      renderSmartQueryBody();
    }
  }

  function visitsTableHtml(visits, filterPersons, filterPersonLogic) {
    if (visits.length === 0) return '<p class="muted">No geotagged photos found.</p>';
    return `
      <div class="smartquery-results-list">
        ${visits.map((v) => `
          <div class="smartquery-result-row" data-location="${escapeHtml(v.location_text)}"
               data-start="${escapeHtml((v.start_date || "").slice(0, 10))}" data-end="${escapeHtml((v.end_date || "").slice(0, 10))}">
            <div>
              <div class="smartquery-result-title">${escapeHtml(v.location_text)}</div>
              <div class="muted">${(v.start_date || "").slice(0, 10)} – ${(v.end_date || "").slice(0, 10)} &middot; ${v.photo_count} photo(s)</div>
            </div>
            <button class="smartquery-view-btn">View in Gallery</button>
          </div>
        `).join("")}
      </div>
    `;
  }

  function personGridHtml(persons, filterLocations) {
    if (persons.length === 0) return '<p class="muted">No tagged people found.</p>';
    return `
      <div class="smartquery-person-grid">
        ${persons.map((p) => `
          <div class="smartquery-person-card" data-person-name="${escapeHtml(p.name)}">
            <div class="people-avatar-circle">
              ${p.sample_face_id ? `<img alt="" src="${escapeHtml(window.PixKulAPI.faceCropUrl(p.sample_face_id))}" onerror="this.remove()" />` : ""}
            </div>
            <div class="smartquery-person-name">${escapeHtml(p.name)}</div>
            <div class="muted">${(p.first_seen || "").slice(0, 10)} – ${(p.last_seen || "").slice(0, 10)} &middot; ${p.photo_count}</div>
            <button class="smartquery-view-btn">View in Gallery</button>
          </div>
        `).join("")}
      </div>
    `;
  }

  function wireVisitButtons(host, filterPersons, filterPersonLogic) {
    host.querySelectorAll(".smartquery-result-row").forEach((row) => {
      row.querySelector(".smartquery-view-btn").addEventListener("click", () => {
        viewSmartQueryResultInGallery({
          persons: filterPersons, person_logic: filterPersonLogic,
          locations: [row.dataset.location], start_date: row.dataset.start, end_date: row.dataset.end,
        });
      });
    });
  }

  function wirePersonCardButtons(host, filterLocations) {
    host.querySelectorAll(".smartquery-person-card").forEach((card) => {
      card.querySelector(".smartquery-view-btn").addEventListener("click", () => {
        viewSmartQueryResultInGallery({
          persons: [card.dataset.personName], locations: filterLocations,
          start_date: smartQuery.startDate, end_date: smartQuery.endDate,
        });
      });
    });
  }

  function renderSmartQueryBody() {
    const overlay = document.getElementById("smartQueryOverlay");
    if (!overlay) return;
    const bodyEl = overlay.querySelector("#smartQueryBody");

    if (smartQuery.mode === "person-to-locations") {
      bodyEl.innerHTML = `
        <div class="smartquery-input-row">
          <div class="people-name-input-wrap" style="flex:1;">
            ${tokenChipsHtml(smartQuery.personTokens, "@")}
            <input id="smartQueryPersonInput" class="people-name-input" placeholder="Type @ then a name..." autocomplete="off" />
            <div id="smartQueryPersonSuggestions" class="people-suggestions hidden"></div>
          </div>
          ${smartQuery.personTokens.length > 1 ? `<button id="smartQueryPersonLogicBtn" class="person-logic-toggle">People: ${smartQuery.personLogic.toUpperCase()}</button>` : ""}
          <button id="smartQueryRunPersonBtn" class="primary">Run Query</button>
        </div>
        <div id="smartQueryPersonResults" class="smartquery-results"></div>
      `;
      const input = bodyEl.querySelector("#smartQueryPersonInput");
      wireSmartQueryTokenInput(input, bodyEl.querySelector("#smartQueryPersonSuggestions"), "person", smartQuery.personTokens, renderSmartQueryBody);
      bodyEl.querySelectorAll(".chip-x").forEach((x) => {
        x.addEventListener("click", () => { smartQuery.personTokens.splice(Number(x.dataset.idx), 1); renderSmartQueryBody(); });
      });
      const logicBtn = bodyEl.querySelector("#smartQueryPersonLogicBtn");
      if (logicBtn) logicBtn.addEventListener("click", () => {
        smartQuery.personLogic = smartQuery.personLogic === "and" ? "or" : "and";
        if (smartQuery.personResult) runPersonQuery(); else renderSmartQueryBody();
      });
      bodyEl.querySelector("#smartQueryRunPersonBtn").addEventListener("click", runPersonQuery);

      const resultsEl = bodyEl.querySelector("#smartQueryPersonResults");
      if (smartQuery.loading) {
        resultsEl.innerHTML = '<div class="center-screen"><p>Loading...</p></div>';
      } else if (smartQuery.error) {
        resultsEl.innerHTML = `<p style="color:#e8776b;">${escapeHtml(smartQuery.error)}</p>`;
      } else if (smartQuery.personResult) {
        const r = smartQuery.personResult;
        if (r.groups) {
          resultsEl.innerHTML = `<h4>${r.persons.join(" or ")} — grouped by person</h4>` +
            r.groups.map((g) => `
              <div class="smartquery-group">
                <h5 class="smartquery-group-header">@${escapeHtml(g.person)}</h5>
                ${visitsTableHtml(g.visits, [g.person], "and")}
              </div>
            `).join("");
          resultsEl.querySelectorAll(".smartquery-group").forEach((groupEl, i) => {
            wireVisitButtons(groupEl, [r.groups[i].person], "and");
          });
        } else {
          resultsEl.innerHTML = `<h4>${r.persons.length > 1 ? r.persons.join(" + ") + " together" : r.persons[0]} — locations visited</h4>` +
            visitsTableHtml(r.visits, r.persons, r.person_logic);
          wireVisitButtons(resultsEl, r.persons, r.person_logic);
        }
      }
    } else {
      bodyEl.innerHTML = `
        <div class="smartquery-input-row">
          <div class="people-name-input-wrap" style="flex:1;">
            ${tokenChipsHtml(smartQuery.locationTokens, "#")}
            <input id="smartQueryLocationInput" class="people-name-input" placeholder="Type # then a place..." autocomplete="off" />
            <div id="smartQueryLocationSuggestions" class="people-suggestions hidden"></div>
          </div>
          <button id="smartQueryRunLocationBtn" class="primary">Run Query</button>
        </div>
        <div class="smartquery-input-row">
          <input id="smartQueryStartDate" type="date" class="people-name-input" value="${smartQuery.startDate}" />
          <input id="smartQueryEndDate" type="date" class="people-name-input" value="${smartQuery.endDate}" />
        </div>
        <div id="smartQueryLocationResults" class="smartquery-results"></div>
      `;
      const input = bodyEl.querySelector("#smartQueryLocationInput");
      wireSmartQueryTokenInput(input, bodyEl.querySelector("#smartQueryLocationSuggestions"), "location", smartQuery.locationTokens, renderSmartQueryBody);
      bodyEl.querySelectorAll(".chip-x").forEach((x) => {
        x.addEventListener("click", () => { smartQuery.locationTokens.splice(Number(x.dataset.idx), 1); renderSmartQueryBody(); });
      });
      bodyEl.querySelector("#smartQueryStartDate").addEventListener("change", (e) => { smartQuery.startDate = e.target.value; });
      bodyEl.querySelector("#smartQueryEndDate").addEventListener("change", (e) => { smartQuery.endDate = e.target.value; });
      bodyEl.querySelector("#smartQueryRunLocationBtn").addEventListener("click", runLocationQuery);

      const resultsEl = bodyEl.querySelector("#smartQueryLocationResults");
      if (smartQuery.loading) {
        resultsEl.innerHTML = '<div class="center-screen"><p>Loading...</p></div>';
      } else if (smartQuery.error) {
        resultsEl.innerHTML = `<p style="color:#e8776b;">${escapeHtml(smartQuery.error)}</p>`;
      } else if (smartQuery.locationResult) {
        const r = smartQuery.locationResult;
        if (r.groups) {
          resultsEl.innerHTML = `<h4>Any of: ${r.locations.join(", ")} — grouped by location</h4>` +
            r.groups.map((g) => `
              <div class="smartquery-group">
                <h5 class="smartquery-group-header">#${escapeHtml(g.location)}</h5>
                ${personGridHtml(g.persons, [g.location])}
              </div>
            `).join("");
          resultsEl.querySelectorAll(".smartquery-group").forEach((groupEl, i) => {
            wirePersonCardButtons(groupEl, [r.groups[i].location]);
          });
        } else {
          resultsEl.innerHTML = `<h4>${r.locations[0]} — persons present</h4>` + personGridHtml(r.persons, r.locations);
          wirePersonCardButtons(resultsEl, r.locations);
        }
      }
    }
  }

  function openSmartQuery() {
    closeSmartQuery();
    const overlay = document.createElement("div");
    overlay.id = "smartQueryOverlay";
    overlay.className = "lightbox-overlay";
    overlay.innerHTML = `
      <div class="lightbox-topbar">
        <strong style="color:#fff; padding-left:6px;">Smart Query</strong>
        <button id="smartQueryCloseBtn">✕</button>
      </div>
      <div id="smartQueryModes" class="people-segment-row">
        <button class="people-segment-btn ${smartQuery.mode === "person-to-locations" ? "active" : ""}" data-mode="person-to-locations">Person → Locations</button>
        <button class="people-segment-btn ${smartQuery.mode === "location-to-persons" ? "active" : ""}" data-mode="location-to-persons">Location → Persons</button>
      </div>
      <div id="smartQueryBody" class="smartquery-body"></div>
    `;
    // Appended to document.body, same #screenHost overflow:hidden
    // clipping workaround used everywhere else in this app (see
    // CLAUDE.md's note on this WebView behavior).
    document.body.appendChild(overlay);
    overlay.querySelector("#smartQueryCloseBtn").addEventListener("click", closeSmartQuery);
    overlay.querySelectorAll("#smartQueryModes .people-segment-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        smartQuery.mode = btn.dataset.mode;
        overlay.querySelectorAll("#smartQueryModes .people-segment-btn").forEach((b) => {
          b.classList.toggle("active", b.dataset.mode === smartQuery.mode);
        });
        renderSmartQueryBody();
      });
    });
    renderSmartQueryBody();
  }

  // ==================================================================
  // Bin -- files deleted from Gallery (the lightbox's 🗑 button) or
  // purged from Duplicates both land here first, not gone immediately
  // -- both actions already route through the same backend soft-delete
  // (bin_management.soft_delete_file, confirmed directly against
  // backend/main.py + bin_management.py + duplicate_review.py), so no
  // change was needed on either of those two actions themselves for
  // this to already be true. Matches desktop's own BinTab.jsx:
  // reachable only via this dedicated 🗑 icon in Gallery's own
  // toolbar, not living inside Configuration, list/restore/permanently
  // delete one at a time, or empty the whole bin -- the server itself
  // also auto-purges anything past 30 days regardless of whether this
  // screen is ever opened.
  // ==================================================================

  function closeBin() {
    const existing = document.getElementById("binOverlay");
    if (existing) existing.remove();
  }

  function daysRemainingText(days) {
    if (days > 0) return `Auto-removed in ${days} day${days === 1 ? "" : "s"}`;
    return "Due to be auto-removed soon";
  }

  // Bin rows of enhanced versions have layer_id instead of id.
  const binKey = (item) => (item.layer_id ? `L${item.layer_id}` : String(item.id));

  function renderBinBody(overlay, items) {
    const bodyEl = overlay.querySelector("#binBody");
    if (items.length === 0) {
      bodyEl.innerHTML = '<div class="center-screen"><p>The bin is empty.</p></div>';
      return;
    }
    bodyEl.innerHTML = `
      <p class="status-text">Files deleted from Gallery or purged from Duplicates land here
        first, not gone immediately -- restore one if it was a mistake, or permanently remove
        it yourself. Anything left untouched is automatically removed after 30 days.</p>
      <div class="settings-row" style="padding:0 16px 10px;">
        <button id="binEmptyBtn" class="duplicate-delete-btn" style="flex:1;">Empty Bin (${items.length})</button>
      </div>
      <ul id="binList" class="media-list">
        ${items.map((item) => `
          <!-- an enhanced version is keyed L<layer_id> -->
          <li class="media-item" data-file-id="${binKey(item)}">
            <div class="checkbox-row" style="align-items:center;">
              <img class="media-thumb" alt="" src="${escapeHtml(item.layer_id ? window.PixKulAPI.layerThumbUrl(item.layer_id) : window.PixKulAPI.thumbnailUrl(item.id))}" />
              <span style="flex:1; min-width:0;">
                <div>${escapeHtml(item.filename)}</div>
                <div class="muted">${daysRemainingText(item.days_remaining)}</div>
              </span>
            </div>
            <div class="settings-row" style="margin-top:6px;">
              <button class="primary bin-restore-btn" data-file-id="${binKey(item)}" style="flex:1;">Restore</button>
              <button class="duplicate-delete-btn bin-purge-btn" data-file-id="${binKey(item)}" style="flex:1;">Delete Forever</button>
            </div>
            <div class="status-text bin-row-status" data-file-id="${binKey(item)}"></div>
          </li>
        `).join("")}
      </ul>
    `;
    bodyEl.querySelector("#binEmptyBtn").addEventListener("click", async () => {
      if (!confirm(`Permanently delete all ${items.length} file(s) in the bin? This cannot be undone.`)) return;
      const btn = bodyEl.querySelector("#binEmptyBtn");
      btn.disabled = true;
      try {
        await window.PixKulAPI.emptyBin();
        renderBinBody(overlay, []);
      } catch (err) {
        alert("Couldn't empty the bin: " + err.message);
        btn.disabled = false;
      }
    });
    function updateEmptyBtnCount() {
      const remaining = bodyEl.querySelectorAll(".media-item").length;
      if (remaining === 0) { renderBinBody(overlay, []); return; }
      const btn = bodyEl.querySelector("#binEmptyBtn");
      if (btn) btn.textContent = `Empty Bin (${remaining})`;
    }
    bodyEl.querySelectorAll(".bin-restore-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.fileId; // "L<layer_id>" for an enhanced version
        const row = bodyEl.querySelector(`.media-item[data-file-id="${id}"]`);
        const statusEl = row.querySelector(".bin-row-status");
        row.querySelectorAll("button").forEach((b) => { b.disabled = true; });
        statusEl.textContent = "Restoring...";
        try {
          if (id.startsWith("L")) await window.PixKulAPI.restoreBinnedLayer(Number(id.slice(1)));
          else await window.PixKulAPI.restoreBinnedFile(Number(id));
          row.remove();
          updateEmptyBtnCount();
        } catch (err) {
          statusEl.textContent = `Couldn't restore: ${err.message}`;
          row.querySelectorAll("button").forEach((b) => { b.disabled = false; });
        }
      });
    });
    bodyEl.querySelectorAll(".bin-purge-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!confirm("Permanently delete this file? This cannot be undone.")) return;
        const id = btn.dataset.fileId; // "L<layer_id>" for an enhanced version
        const row = bodyEl.querySelector(`.media-item[data-file-id="${id}"]`);
        const statusEl = row.querySelector(".bin-row-status");
        row.querySelectorAll("button").forEach((b) => { b.disabled = true; });
        statusEl.textContent = "Deleting...";
        try {
          if (id.startsWith("L")) await window.PixKulAPI.purgeBinnedLayer(Number(id.slice(1)));
          else await window.PixKulAPI.purgeBinnedFile(Number(id));
          row.remove();
          updateEmptyBtnCount();
        } catch (err) {
          statusEl.textContent = `Couldn't delete: ${err.message}`;
          row.querySelectorAll("button").forEach((b) => { b.disabled = false; });
        }
      });
    });
  }

  async function loadBinList(overlay) {
    const bodyEl = overlay.querySelector("#binBody");
    bodyEl.innerHTML = '<div class="center-screen"><p>Loading bin...</p></div>';
    try {
      const items = await window.PixKulAPI.fetchBin();
      renderBinBody(overlay, items);
    } catch (err) {
      bodyEl.innerHTML = `<div class="center-screen"><p>Couldn't load the bin: ${escapeHtml(err.message)}</p></div>`;
    }
  }

  function openBin() {
    closeBin();
    const overlay = document.createElement("div");
    overlay.id = "binOverlay";
    overlay.className = "lightbox-overlay";
    overlay.innerHTML = `
      <div class="lightbox-topbar">
        <strong style="color:#fff; padding-left:6px;">Bin</strong>
        <button id="binCloseBtn">✕</button>
      </div>
      <div id="binBody" class="smartquery-body"></div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector("#binCloseBtn").addEventListener("click", closeBin);
    loadBinList(overlay);
  }

  // ==================================================================
  // Voice assistant -- exactly two intents, both fully on-device via
  // @capgo/capacitor-speech-recognition's useOnDeviceRecognition: true
  // (inline mode only -- Android rejects on-device + popup together).
  // Deliberately rule-based/pattern-matching parsing, not an LLM call,
  // so nothing about this feature reopens the cloud-processing
  // question -- the transcript itself never leaves the device either,
  // since on-device recognition doesn't send audio anywhere to get it.
  //
  //   a. Voice search: "show me photos of X" / "...in Y" / "...from Z"
  //      -> the same @/# filter chips Gallery's own typed search uses.
  //   b. Relationship adding: "X is Y's <relationship>" -> fuzzy-matches
  //      both spoken names against the real People list and calls the
  //      existing add-relationship endpoint.
  // ==================================================================

  // ex-husband / ex-wife first, so "ex wife" is not read as "wife". Spoken forms
  // ("ex wife", "exwife", "ex-wife") are normalised to the stored type by relWordToType().
  const RELATIONSHIP_WORDS = ["ex-husband", "ex husband", "exhusband", "ex-wife", "ex wife", "exwife",
    "father", "mother", "husband", "wife", "son", "daughter", "brother", "sister", "friend", "relative"];
  function relWordToType(word) {
    const w = word.toLowerCase().replace(/\s+/g, " ");
    if (/^ex[- ]?husband$/.test(w)) return "ex-husband";
    if (/^ex[- ]?wife$/.test(w)) return "ex-wife";
    return w;
  }
  // Below this, a spoken name is treated as "no confident match" and
  // the user is shown a picker instead of guessing wrong silently.
  const VOICE_MATCH_AUTO_ACCEPT = 0.78;

  // ISO 3166-1 country names (English short names, lowercase) -> alpha-2
  // code, plus a handful of common everyday synonyms/abbreviations.
  // Standard public data, not app-specific -- needed because PixKul's
  // own geocoding stores location_text as "City, Region, CC" (e.g.
  // "Aalsmeer, North Holland, NL") -- the country's actual NAME never
  // appears in that string at all, only its 2-letter code, so saying
  // the country name out loud would otherwise never match anything no
  // matter how well it's transcribed.
  const COUNTRY_NAME_TO_CODE = {
    "afghanistan": "AF", "albania": "AL", "algeria": "DZ", "andorra": "AD", "angola": "AO",
    "argentina": "AR", "armenia": "AM", "australia": "AU", "austria": "AT", "azerbaijan": "AZ",
    "bahamas": "BS", "bahrain": "BH", "bangladesh": "BD", "barbados": "BB", "belarus": "BY",
    "belgium": "BE", "belize": "BZ", "benin": "BJ", "bhutan": "BT", "bolivia": "BO",
    "bosnia": "BA", "bosnia and herzegovina": "BA", "botswana": "BW", "brazil": "BR",
    "brunei": "BN", "bulgaria": "BG", "burkina faso": "BF", "burundi": "BI", "cambodia": "KH",
    "cameroon": "CM", "canada": "CA", "chad": "TD", "chile": "CL", "china": "CN",
    "colombia": "CO", "costa rica": "CR", "croatia": "HR", "cuba": "CU", "cyprus": "CY",
    "czech republic": "CZ", "czechia": "CZ", "denmark": "DK", "djibouti": "DJ",
    "dominican republic": "DO", "ecuador": "EC", "egypt": "EG", "el salvador": "SV",
    "estonia": "EE", "ethiopia": "ET", "fiji": "FJ", "finland": "FI", "france": "FR",
    "gabon": "GA", "gambia": "GM", "georgia": "GE", "germany": "DE", "ghana": "GH",
    "greece": "GR", "greenland": "GL", "guatemala": "GT", "guinea": "GN", "haiti": "HT",
    "honduras": "HN", "hong kong": "HK", "hungary": "HU", "iceland": "IS", "india": "IN",
    "indonesia": "ID", "iran": "IR", "iraq": "IQ", "ireland": "IE", "israel": "IL",
    "italy": "IT", "jamaica": "JM", "japan": "JP", "jordan": "JO", "kazakhstan": "KZ",
    "kenya": "KE", "kosovo": "XK", "kuwait": "KW", "kyrgyzstan": "KG", "laos": "LA",
    "latvia": "LV", "lebanon": "LB", "lesotho": "LS", "liberia": "LR", "libya": "LY",
    "liechtenstein": "LI", "lithuania": "LT", "luxembourg": "LU", "macau": "MO",
    "madagascar": "MG", "malawi": "MW", "malaysia": "MY", "maldives": "MV", "mali": "ML",
    "malta": "MT", "mauritania": "MR", "mauritius": "MU", "mexico": "MX", "moldova": "MD",
    "monaco": "MC", "mongolia": "MN", "montenegro": "ME", "morocco": "MA", "mozambique": "MZ",
    "myanmar": "MM", "burma": "MM", "namibia": "NA", "nepal": "NP",
    "netherlands": "NL", "the netherlands": "NL", "holland": "NL",
    "new zealand": "NZ", "nicaragua": "NI", "niger": "NE", "nigeria": "NG",
    "north korea": "KP", "north macedonia": "MK", "macedonia": "MK", "norway": "NO",
    "oman": "OM", "pakistan": "PK", "palestine": "PS", "panama": "PA",
    "papua new guinea": "PG", "paraguay": "PY", "peru": "PE", "philippines": "PH",
    "poland": "PL", "portugal": "PT", "qatar": "QA", "romania": "RO", "russia": "RU",
    "rwanda": "RW", "saudi arabia": "SA", "senegal": "SN", "serbia": "RS", "singapore": "SG",
    "slovakia": "SK", "slovenia": "SI", "somalia": "SO", "south africa": "ZA",
    "south korea": "KR", "korea": "KR", "south sudan": "SS", "spain": "ES",
    "sri lanka": "LK", "sudan": "SD", "suriname": "SR", "sweden": "SE", "switzerland": "CH",
    "syria": "SY", "taiwan": "TW", "tajikistan": "TJ", "tanzania": "TZ", "thailand": "TH",
    "togo": "TG", "trinidad and tobago": "TT", "tunisia": "TN", "turkey": "TR", "turkiye": "TR",
    "turkmenistan": "TM", "uganda": "UG", "ukraine": "UA",
    "united arab emirates": "AE", "uae": "AE",
    "united kingdom": "GB", "uk": "GB", "britain": "GB", "great britain": "GB", "england": "GB",
    "scotland": "GB", "wales": "GB",
    "united states": "US", "united states of america": "US", "usa": "US", "america": "US",
    "uruguay": "UY", "uzbekistan": "UZ", "venezuela": "VE", "vatican": "VA",
    "vietnam": "VN", "yemen": "YE", "zambia": "ZM", "zimbabwe": "ZW",
  };

  // A spoken country NAME resolves to a search for the trailing
  // ", <ISO code>" this project's own location strings always end
  // with, rather than the literal country name (which would never
  // appear in the stored text at all). The leading ", " is
  // deliberate, not cosmetic: `location_text LIKE '%value%'` is the
  // only filtering the real `/api/gallery` endpoint supports (a plain
  // substring match, confirmed directly against `gallery_query.py` --
  // no backend change made or needed for this), so searching for the
  // bare 2-letter code alone (`LIKE '%NL%'`) could false-positive on
  // any place whose city/region name happens to contain those same
  // two letters anywhere. Since every one of this app's location
  // strings is consistently "City, Region, CC", anchoring the search
  // to right after the last comma (", NL") reliably lands on the
  // trailing country-code segment specifically, matching what was
  // actually asked for ("last 2 characters") using only the substring
  // matching the backend already provides -- not a perfect suffix
  // anchor (SQL LIKE via this endpoint can't express "ends with"), but
  // a reliable one for this project's own consistent data shape.
  function countryCodeSearchValue(spokenLocation) {
    const normalized = spokenLocation.trim().toLowerCase().replace(/^the\s+/, "");
    const code = COUNTRY_NAME_TO_CODE[normalized];
    return code ? `, ${code}` : null;
  }

  function levenshteinDistance(a, b) {
    const m = a.length, n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    const dp = new Array(n + 1);
    for (let j = 0; j <= n; j++) dp[j] = j;
    for (let i = 1; i <= m; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1; j <= n; j++) {
        const temp = dp[j];
        dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
        prev = temp;
      }
    }
    return dp[n];
  }

  // Normalized 0..1 similarity (1 = identical) -- a plain edit-distance
  // ratio is a well-understood, dependency-free way to handle the kind
  // of phonetic near-misses speech transcription actually produces
  // ("Jon" heard for "John"), without pulling in a fuzzy-match
  // library for one feature.
  function nameSimilarity(a, b) {
    const s1 = (a || "").toLowerCase().trim();
    const s2 = (b || "").toLowerCase().trim();
    if (!s1 || !s2) return 0;
    if (s1 === s2) return 1;
    return 1 - levenshteinDistance(s1, s2) / Math.max(s1.length, s2.length);
  }

  function rankPersonMatches(spokenName, persons) {
    return persons
      .map((p) => ({ person: p, score: nameSimilarity(spokenName, p.name || "") }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
  }

  // ---- Parsing: rule-based only ----

  // "X is Y's <relationship>" -- tolerant of a missing apostrophe
  // (on-device transcripts routinely drop punctuation entirely, e.g.
  // "annas" instead of "Anna's").
  function parseRelationshipCommand(text) {
    const relWords = RELATIONSHIP_WORDS.join("|");
    const re = new RegExp(`^(.+?)\\s+is\\s+(.+?)'?s\\s+(${relWords})s?\\b`, "i");
    const m = text.trim().match(re);
    if (!m) return null;
    return { subjectName: m[1].trim(), ownerName: m[2].trim(), relationshipType: relWordToType(m[3]) };
  }

  // "show me photos of X", "...in Y", "...from Z" -- "of" -> a person
  // token (who's IN the photo, matching how @person already works),
  // "in"/"from" -> a location token. Scans for every occurrence so a
  // single sentence can combine both ("photos of Alex in Amsterdam"),
  // matching how Gallery's own filter chips already combine.
  // "alex and sam" / "alex or sam" -> multiple names plus which
  // connective was used (mixed or absent -> no logic opinion, caller
  // keeps whatever AND/OR is already set). A bare "of X" with no
  // connective is unaffected -- still a single-name list.
  function splitNameList(value) {
    if (/\band\b/.test(value)) {
      return { names: value.split(/\s+and\s+/).map((s) => s.trim()).filter(Boolean), logic: "and" };
    }
    if (/\bor\b/.test(value)) {
      return { names: value.split(/\s+or\s+/).map((s) => s.trim()).filter(Boolean), logic: "or" };
    }
    return { names: [value], logic: null };
  }

  // "show me photos of X" / "...in Y" / "...from Z", now also:
  //   - "of X and Y" / "of X or Y" -> multiple person tokens, and sets
  //     the AND/OR toggle to match (mirrors Gallery's own typed-search
  //     AND/OR chip toggle -- this is voice control for that same
  //     existing feature, not a new filtering capability).
  //   - "in <year>" / "between <year> and <year>" / "since <year>" /
  //     "before <year>" -> a whole-year (or open-ended) date range,
  //     into the same start_date/end_date Gallery's own search already
  //     supports. "in <year>" is disambiguated from "in <place>" by
  //     requiring the captured value to be exactly a bare 4-digit year
  //     -- "in Amsterdam" is untouched by this.
  function parseSearchCommand(text) {
    let working = text.trim().toLowerCase();
    if (!/\b(photo|photos|picture|pictures|pics?)\b/.test(working) && !/^(show|find)\b/.test(working)) return null;

    let startDate = null;
    let endDate = null;
    const yearNum = (y) => Number(y);
    const isPlausibleYear = (y) => yearNum(y) >= 1990 && yearNum(y) <= 2100;
    let m;
    if ((m = working.match(/\bbetween\s+((?:19|20)\d{2})\s+and\s+((?:19|20)\d{2})\b/)) && isPlausibleYear(m[1]) && isPlausibleYear(m[2])) {
      startDate = `${m[1]}-01-01`;
      endDate = `${m[2]}-12-31`;
      working = working.replace(m[0], " ");
    } else if ((m = working.match(/\bsince\s+((?:19|20)\d{2})\b/)) && isPlausibleYear(m[1])) {
      startDate = `${m[1]}-01-01`;
      working = working.replace(m[0], " ");
    } else if ((m = working.match(/\bbefore\s+((?:19|20)\d{2})\b/)) && isPlausibleYear(m[1])) {
      endDate = `${m[1]}-12-31`;
      working = working.replace(m[0], " ");
    }
    if ((m = working.match(/\bin\s+((?:19|20)\d{2})\b/)) && isPlausibleYear(m[1])) {
      startDate = startDate || `${m[1]}-01-01`;
      endDate = endDate || `${m[1]}-12-31`;
      working = working.replace(m[0], " ");
    }

    const persons = [];
    const locations = [];
    let personLogic = null;
    const re = /\b(of|in|from)\s+(.+?)(?=\s+\b(?:of|in|from)\b|[.?!]*$)/g;
    while ((m = re.exec(working))) {
      const value = m[2].trim().replace(/[.?!]+$/, "");
      if (!value) continue;
      if (m[1] === "of") {
        const { names, logic } = splitNameList(value);
        persons.push(...names);
        if (logic) personLogic = logic;
      } else {
        locations.push(value);
      }
    }
    if (persons.length === 0 && locations.length === 0 && !startDate && !endDate) return null;
    return { persons, locations, personLogic, startDate, endDate };
  }

  function parseVoiceCommand(text) {
    const relationship = parseRelationshipCommand(text);
    if (relationship) return { intent: "relationship", ...relationship };
    const search = parseSearchCommand(text);
    if (search) return { intent: "search", ...search };
    return { intent: "unknown" };
  }

  // ---- Overlay UI (same small people-edit-overlay pattern the date/
  // location editors already use -- this is a transient dialog, not a
  // full-screen surface like Smart Query/Bin). ----

  function closeVoiceOverlay() {
    const existing = document.getElementById("voiceOverlay");
    if (existing) existing.remove();
    const SR = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SpeechRecognition;
    if (SR) SR.forceStop().catch(() => {});
  }

  function voiceStatusEl() {
    const overlay = document.getElementById("voiceOverlay");
    return overlay && overlay.querySelector("#voiceStatusBody");
  }

  function showVoiceStatus(html, opts) {
    const body = voiceStatusEl();
    if (!body) return;
    body.innerHTML = html;
    if (opts && opts.autoClose) setTimeout(closeVoiceOverlay, 1400);
  }

  function openVoiceOverlay() {
    closeVoiceOverlay();
    const overlay = document.createElement("div");
    overlay.id = "voiceOverlay";
    overlay.className = "people-edit-overlay";
    overlay.innerHTML = `
      <div class="people-edit-card">
        <div class="people-edit-header">
          <div style="flex:1;"><strong>Voice command</strong></div>
          <button class="icon-btn voice-overlay-close" title="Close">✕</button>
        </div>
        <div class="people-edit-body">
          <div id="voiceStatusBody" class="status-text">Starting...</div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector(".voice-overlay-close").addEventListener("click", closeVoiceOverlay);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeVoiceOverlay(); });
    return overlay;
  }

  // ---- Relationship-intent name resolution: auto-accept a
  // confident fuzzy match, otherwise show a face-crop picker rather
  // than silently failing or guessing wrong. ----

  function renderNamePicker(spokenName, ranked, onPick) {
    const body = voiceStatusEl();
    if (!body) return;
    const candidates = ranked.filter((r) => r.score > 0.25);
    if (candidates.length === 0) {
      body.innerHTML = `<p>Heard "${escapeHtml(spokenName)}" but no one in People matches that closely.</p>
        <div class="settings-row"><button id="voiceRetryBtn" class="primary">Try again</button></div>`;
      body.querySelector("#voiceRetryBtn").addEventListener("click", startVoiceAssistant);
      return;
    }
    body.innerHTML = `
      <p>Heard "${escapeHtml(spokenName)}" -- did you mean:</p>
      <div class="people-avatar-grid" style="grid-template-columns:repeat(4,1fr);">
        ${candidates.map((r, i) => `
          <button class="people-avatar-cell voice-name-candidate" data-idx="${i}">
            <div class="people-avatar-circle">
              <img alt="" src="${escapeHtml(window.PixKulAPI.faceCropUrl(r.person.sample_face_id))}" />
            </div>
            <span class="people-avatar-name">${escapeHtml(r.person.name)}</span>
          </button>
        `).join("")}
      </div>
    `;
    body.querySelectorAll(".voice-name-candidate").forEach((btn) => {
      btn.addEventListener("click", () => onPick(candidates[Number(btn.dataset.idx)].person));
    });
  }

  function resolvePersonName(spokenName, persons, onResolved) {
    const ranked = rankPersonMatches(spokenName, persons);
    if (ranked.length && ranked[0].score >= VOICE_MATCH_AUTO_ACCEPT) {
      onResolved(ranked[0].person);
      return;
    }
    renderNamePicker(spokenName, ranked, onResolved);
  }

  // ---- Intent execution ----

  async function applyVoiceSearch(transcript, { persons, locations, personLogic, startDate, endDate }) {
    showVoiceStatus(`Heard: "${escapeHtml(transcript)}"<br>Searching...`);
    const resolvedPersons = [];
    for (const name of persons) {
      try {
        const suggestions = await window.PixKulAPI.fetchSearchSuggestions("person", name);
        resolvedPersons.push(suggestions[0] || name);
      } catch (err) {
        resolvedPersons.push(name);
      }
    }
    const resolvedLocations = [];
    const locationLabels = [];
    for (const loc of locations) {
      const countryValue = countryCodeSearchValue(loc);
      if (countryValue) {
        // A country NAME never appears in the stored "City, Region, CC"
        // text at all -- search by the trailing country code instead
        // of the raw spoken name, which would otherwise match nothing.
        resolvedLocations.push(countryValue);
        locationLabels.push(`${loc} (country → ${countryValue.trim()})`);
        continue;
      }
      try {
        const suggestions = await window.PixKulAPI.fetchSearchSuggestions("location", loc);
        // No suggestion found is NOT treated as failure -- fall back to
        // the raw spoken text itself as the filter value. The backend's
        // own location filter is already a plain substring match (`LIKE
        // '%value%'`, confirmed directly against gallery_query.py), so
        // "aalsmeer" alone still correctly matches a stored value like
        // "Aalsmeer, North Holland, NL" without needing to be resolved
        // to that exact full string first -- a suggestion match is a
        // nicer chip when it's available, never a requirement for the
        // search itself to work.
        const resolved = suggestions[0] || loc;
        resolvedLocations.push(resolved);
        locationLabels.push(resolved);
      } catch (err) {
        resolvedLocations.push(loc);
        locationLabels.push(loc);
      }
    }
    resolvedPersons.forEach((n) => { if (!state.filters.persons.includes(n)) state.filters.persons.push(n); });
    resolvedLocations.forEach((n) => { if (!state.filters.locations.includes(n)) state.filters.locations.push(n); });
    if (personLogic) state.filters.person_logic = personLogic;
    if (startDate) state.filters.start_date = startDate;
    if (endDate) state.filters.end_date = endDate;
    await loadFirstPage();
    renderAll();
    const chips = [
      ...resolvedPersons.map((n) => "@" + n),
      ...locationLabels.map((n) => "#" + n),
    ].join(resolvedPersons.length > 1 && personLogic === "or" ? " OR " : " ");
    const dateNote = startDate || endDate ? ` (${startDate || "..."} to ${endDate || "..."})` : "";
    showVoiceStatus(`Heard: "${escapeHtml(transcript)}"<br>Applied: ${escapeHtml(chips)}${escapeHtml(dateNote)}`, { autoClose: true });
  }

  async function applyVoiceRelationship(transcript, { subjectName, ownerName, relationshipType }) {
    showVoiceStatus(`Heard: "${escapeHtml(transcript)}"<br>Looking up "${escapeHtml(subjectName)}" and "${escapeHtml(ownerName)}"...`);
    let allPersons;
    try {
      allPersons = (await window.PixKulAPI.fetchPersons()).filter((p) => !p.needs_tagging);
    } catch (err) {
      showVoiceStatus(`Couldn't load People: ${escapeHtml(err.message)}`);
      return;
    }
    if (allPersons.length === 0) {
      showVoiceStatus("No named people yet to match against.");
      return;
    }
    resolvePersonName(subjectName, allPersons, (subjectPerson) => {
      resolvePersonName(ownerName, allPersons, async (ownerPerson) => {
        showVoiceStatus(`Adding: ${escapeHtml(subjectPerson.name)} is ${escapeHtml(ownerPerson.name)}'s ${escapeHtml(relationshipType)}...`);
        try {
          await window.PixKulAPI.addRelationship(ownerPerson.id, subjectPerson.id, relationshipType);
          // People's own screen only re-fetches on first visit each
          // session (see people.js) -- a relationship added from here
          // bypasses that entirely, so its cache needs an explicit
          // nudge or the next visit would show stale data.
          if (window.PeopleScreen && window.PeopleScreen.refreshData) window.PeopleScreen.refreshData();
          showVoiceStatus(`Added: ${escapeHtml(subjectPerson.name)} is ${escapeHtml(ownerPerson.name)}'s ${escapeHtml(relationshipType)}.`, { autoClose: true });
        } catch (err) {
          showVoiceStatus(`Couldn't add relationship: ${escapeHtml(err.message)}`);
        }
      });
    });
  }

  async function handleTranscript(transcript) {
    const parsed = parseVoiceCommand(transcript);
    if (parsed.intent === "search") {
      await applyVoiceSearch(transcript, parsed);
    } else if (parsed.intent === "relationship") {
      await applyVoiceRelationship(transcript, parsed);
    } else {
      showVoiceStatus(`Didn't understand that as a command.<br>Heard: "${escapeHtml(transcript)}"<br>
        <span class="muted">Try "show me photos of &lt;name&gt;" or "&lt;name&gt; is &lt;name&gt;'s &lt;relationship&gt;".</span>`);
    }
  }

  async function startVoiceAssistant() {
    openVoiceOverlay();
    const SR = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SpeechRecognition;
    if (!SR) {
      showVoiceStatus("Voice recognition isn't available in this build.");
      return;
    }
    try {
      showVoiceStatus("Checking microphone permission...");
      let perm = await SR.checkPermissions();
      if (perm.speechRecognition !== "granted") {
        perm = await SR.requestPermissions();
        if (perm.speechRecognition !== "granted") {
          showVoiceStatus("Microphone permission is required for voice commands.");
          return;
        }
      }
      const language = (navigator.language || "en-US");
      showVoiceStatus("Checking on-device recognition for this device's language...");
      const avail = await SR.isOnDeviceRecognitionAvailable({ language });
      if (!avail.available) {
        showVoiceStatus(
          `On-device voice recognition isn't available for "${escapeHtml(language)}" on this device.` +
          ` This feature only ever runs on-device -- there is no cloud fallback -- so voice commands aren't available here.`
        );
        return;
      }
      showVoiceStatus(`🎤 Listening...<br><span class="muted">Try "show me photos of &lt;name&gt;" or "&lt;name&gt; is &lt;name&gt;'s &lt;relationship&gt;"</span>`);
      let result;
      try {
        result = await SR.start({ popup: false, useOnDeviceRecognition: true, partialResults: false, language, maxResults: 5 });
      } catch (err) {
        const msg = (err && err.message) || "Unknown error";
        if (msg.indexOf("MODEL_DOWNLOAD_SCHEDULED") !== -1 || msg.toLowerCase().indexOf("model download was scheduled") !== -1) {
          showVoiceStatus("Downloading the on-device speech model for this language for the first time -- this only happens once. Try again in a moment.");
        } else {
          showVoiceStatus(`Voice recognition failed: ${escapeHtml(msg)}`);
        }
        return;
      }
      const transcript = (result && result.matches && result.matches[0]) || "";
      if (!transcript) {
        showVoiceStatus("Didn't catch that -- try again.");
        return;
      }
      await handleTranscript(transcript);
    } catch (err) {
      showVoiceStatus(`Voice command failed: ${escapeHtml(err.message)}`);
    }
  }

  // openViewer (open the lightbox on another screen's list) and closeViewer (its owner closes it).
  window.GalleryScreen = { render, openLightboxForItemId, enterSelectMode, openViewer, closeViewer: closeLightbox };
})();
