// Memories screen -- lives under the More grid, not the bottom nav.
// Rendered into a container more.js owns and hands to
// window.MemoriesScreen.render(container).
//
// Genuinely a server-side VIDEO GENERATION system, not a
// browse-photos-as-story-cards feature -- confirmed directly against
// backend/main.py + memories.py and the desktop web app's own
// Memories.jsx/api.js before this was built, replacing an earlier,
// unverified guess at what this screen should be. Three ways to make
// a memory, matching desktop exactly:
//   1. On This Day -- auto-generates one video per past year that has
//      2+ files on today's (or a chosen) month/day.
//   2. Create From Search -- @/# token + date-range filters, server
//      picks effects/music automatically.
//   3. Memory Configurator -- an explicit, ordered, manually curated
//      list (fed from Gallery's own multi-select mode, per the user's
//      instruction to reuse it rather than build a separate picker),
//      each item with its own effect/audio choice, plus a specific
//      music track.
// All three just start a background job server-side; this screen
// only starts jobs and polls/displays their status, same as desktop.
//
// FILE-COUNT SAFETY CAP + SELECTION (a Create-From-Search matching
// thousands of files sent straight into video rendering can overload
// the server). The principle, applied to every
// flow that builds a memory from a broader set of matches:
//   - DISPLAY is never restricted: every match / every candidate photo
//     is browsable, however many there are.
//   - Only the SELECTION -- what actually goes into the memory -- is
//     capped, at GET /api/config/max-files-per-memory (state.maxFiles).
//     Tapping a tile toggles it; once the cap is reached further taps
//     are refused until one is deselected.
//   - Generation sends the EXPLICIT selected ids (file_ids), never the
//     raw filters or "everything on that date" for the server to
//     re-derive.
// The server still enforces the cap itself in every generation path
// (that is the real safety net -- this screen's own limit can be stale
// or bypassed), but it does so inside the background job, so a rejected
// request still returns 200 and only later shows up as a memory row
// with status "failed". state.watchedIds exists to surface that failure
// clearly instead of leaving it buried at the bottom of the page.

(function () {
  "use strict";

  const MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
  ];

  function daysInMonth(month) {
    return new Date(2000, month, 0).getDate();
  }

  const today = new Date();

  const state = {
    tier: null,
    memories: [],
    onThisDay: null,
    selectedMonth: today.getMonth() + 1,
    selectedDay: today.getDate(),
    useCustomDate: false,
    // Selection of candidate photos per On This Day year, keyed by the
    // year's full date (YYYY-MM-DD) rather than just the year -- picking
    // a different month/day shows the same years again with different
    // files, and those picks must not bleed across.
    onThisDaySelections: {},
    generatingYearDate: null,

    // Server-side cap on files per memory. 25 is the server's own
    // default; only used until the real value loads (or if that fetch
    // fails), never a reason to permit more than the server would.
    maxFiles: 25,

    searchPersons: [], searchLocations: [], searchPersonLogic: "and",
    // *event* patterns and whether the
    // server supports them (detected once: gallery items carry event_text).
    searchEvents: [], serverHasEvents: false, eventSupportChecked: false,
    searchText: "", searchStartDate: "", searchEndDate: "",
    generatingFromSearch: false,
    // Every match of the current search, loaded a page at a time as the
    // grid is scrolled (display is uncapped) -- plus the user's explicit
    // selection out of them.
    searchItems: [], searchTotal: 0, searchPage: 0, searchLoadingMore: false,
    searchPreviewStatus: "idle", // idle | loading | ready | error
    searchFilterKey: "",
    searchSelected: new Set(),

    // Memory ids just sent for generation, watched until they finish so
    // a server-side rejection (e.g. over the file cap) gets shown.
    watchedIds: new Set(),
    lastSig: null,

    configuratorItems: [], itemConfigs: {}, musicTracks: [],
    selectedMusic: "", configuratorTitle: "", generatingFromConfigurator: false,

    error: null,
  };

  let containerEl = null;
  let initialized = false;
  let pollTimer = null;

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  function debounce(fn, ms) {
    let t = null;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  }

  // Same @/# token parsing as Gallery's search box and the desktop web
  // app's SearchBar.jsx: the LAST @ or # in the text (whichever comes
  // later) starts an active token, up to the next space. Only give up
  // once there are more than 4 spaces after the prefix -- generous
  // enough to cover a real multi-word name/place (including a trailing
  // space after a complete one) -- rather than on the first space,
  // which broke that common case the moment the space bar was pressed.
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

  // *event* tokens -- same rules as Gallery's search
  // and desktop SearchBar.jsx: "*" ... "*" followed by a space or
  // the end; inner "*" = any text; at most 5 chips of 30 characters.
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
  // state.searchEvents; returns true if any were found.
  function absorbEventTokens(input) {
    if (!state.serverHasEvents) return false;
    const { found, rest } = extractEventTokens(input.value);
    if (found.length === 0) return false;
    found.forEach((f) => {
      if (state.searchEvents.length < EVENT_MAX_TOKENS && !state.searchEvents.some((e) => e.toLowerCase() === f.toLowerCase())) {
        state.searchEvents.push(f);
      }
    });
    input.value = rest;
    state.searchText = rest;
    return true;
  }
  // one small gallery request per visit tells whether the server
  // has event names; without them * stays text.
  async function checkEventSupport() {
    if (state.eventSupportChecked) return;
    state.eventSupportChecked = true;
    try {
      const r = await window.PixKulAPI.fetchGallery({}, 1, 1);
      const items = (r && r.items) || [];
      state.serverHasEvents = items.some((it) => it && Object.prototype.hasOwnProperty.call(it, "event_text"));
    } catch (e) { state.serverHasEvents = false; }
  }

  function currentMonthDay() {
    if (!state.useCustomDate) return null;
    return `${String(state.selectedMonth).padStart(2, "0")}-${String(state.selectedDay).padStart(2, "0")}`;
  }

  // ---- Load + poll ----

  // What actually matters for deciding whether a poll tick needs to
  // repaint: memory statuses/errors and each year's own memory linkage.
  // A poll that finds nothing changed must NOT rebuild the page --
  // rebuilding resets the scroll position of every selection grid and
  // would make browsing/picking photos in one year impossible while a
  // different year's memory is still rendering (polling runs the whole
  // time anything is "processing").
  function stateSignature() {
    return JSON.stringify([
      state.memories.map((m) => [m.id, m.status, m.error_message]),
      state.onThisDay ? state.onThisDay.years.map((y) => [y.date, y.file_count, y.memory_id, y.status]) : null,
    ]);
  }

  // A selected file that's no longer a candidate for its year (deleted,
  // re-dated) is dropped rather than left counting toward the cap.
  function pruneOnThisDaySelections() {
    if (!state.onThisDay) return;
    state.onThisDay.years.forEach((y) => {
      const sel = state.onThisDaySelections[y.date];
      if (!sel) return;
      const valid = new Set((y.files || []).map((f) => f.id));
      sel.forEach((id) => { if (!valid.has(id)) sel.delete(id); });
    });
  }

  // Finds memories we just sent for generation that have since FAILED
  // (the server's file-cap rejection arrives this way -- see the header
  // comment) and returns their messages. The failed card is also shown
  // in place, but that can be far down the page from the button that
  // was just tapped, so the caller raises an alert too.
  function collectWatchedFailures() {
    const failures = [];
    [...state.watchedIds].forEach((id) => {
      const m = findMemoryById(id);
      if (!m) { state.watchedIds.delete(id); return; }
      if (m.status === "failed") {
        state.watchedIds.delete(id);
        failures.push(m.error_message || "Unknown error");
      } else if (m.status === "done") {
        state.watchedIds.delete(id);
      }
    });
    return failures;
  }

  async function loadAll(quiet) {
    let failures = [];
    try {
      // fetchTier() is cached session-wide in api-pixkul.js -- cheap to
      // call again on every poll tick (see updatePolling() below), not
      // a repeated network request. A failure here shouldn't break the
      // rest of Memories; falls back to state.tier staying whatever it
      // already was (null on first load), which the render below
      // treats as "don't gate" -- a transient tier-check failure should
      // never block the Configurator.
      // Same isolation for the file cap: on failure state.maxFiles just
      // keeps its last known value (the server enforces it regardless).
      const [memories, onThisDay, tierResult, maxFilesResult] = await Promise.all([
        window.PixKulAPI.fetchMemories(),
        window.PixKulAPI.fetchOnThisDay(currentMonthDay()),
        window.PixKulAPI.fetchTier().catch(() => null),
        window.PixKulAPI.fetchMaxFilesPerMemory().catch(() => null),
      ]);
      state.memories = memories;
      state.onThisDay = onThisDay;
      if (tierResult) state.tier = tierResult.tier;
      if (maxFilesResult && maxFilesResult.value >= 1) state.maxFiles = maxFilesResult.value;
      state.error = null;
      pruneOnThisDaySelections();
      failures = collectWatchedFailures();
    } catch (err) {
      state.error = err.message;
    }
    const sig = stateSignature();
    if (quiet && !state.error && failures.length === 0 && sig === state.lastSig) {
      updatePolling();
      return;
    }
    state.lastSig = sig;
    renderBody();
    updatePolling();
    if (failures.length > 0) {
      // Deferred so the failed card is already painted behind the dialog.
      setTimeout(() => alert(`Memory couldn't be generated:\n\n${failures.join("\n\n")}`), 0);
    }
  }

  function updatePolling() {
    const hasProcessing = state.memories.some((m) => m.status === "processing");
    if (hasProcessing && !pollTimer) {
      pollTimer = setInterval(() => loadAll(true), 4000);
    } else if (!hasProcessing && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function findMemoryById(id) {
    return state.memories.find((m) => m.id === id);
  }

  // ---- Selection (shared by On This Day years and Create From Search) ----

  function counterHtml(n) {
    let note = "";
    if (state.maxFiles < 2) note = " -- the limit is below the 2 files a memory needs; raise it in Configuration";
    else if (n > state.maxFiles) note = ` -- over the limit, deselect ${n - state.maxFiles}`;
    else if (n >= state.maxFiles) note = " -- limit reached, deselect one to pick another";
    return `<strong>${n} / ${state.maxFiles} selected</strong>${note}`;
  }

  function setCounter(el, n) {
    if (!el) return;
    el.innerHTML = counterHtml(n);
    el.classList.toggle("over", n > state.maxFiles || state.maxFiles < 2);
  }

  function canGenerateSelection(n) {
    return n >= 2 && n <= state.maxFiles;
  }

  // Toggles one id in a selection Set, refusing to grow it past the cap.
  // Returns true if the set changed, false if the tap was refused.
  function togglePick(set, id, tileEl, counterEl) {
    if (set.has(id)) {
      set.delete(id);
    } else if (set.size < state.maxFiles) {
      set.add(id);
    } else {
      // Refused: briefly flash the counter so it's clear WHY nothing
      // happened, rather than a tap that silently does nothing.
      if (counterEl) {
        counterEl.classList.add("flash");
        setTimeout(() => counterEl.classList.remove("flash"), 500);
      }
      return false;
    }
    tileEl.classList.toggle("selected", set.has(id));
    return true;
  }

  function pickTileHtml(item, selected) {
    return `<div class="memory-pick-tile${selected ? " selected" : ""}" data-file-id="${item.id}" data-tv-focusable tabindex="0">` +
      `<img alt="" loading="lazy" src="${escapeHtml(window.PixKulAPI.thumbnailUrl(item.id))}" />` +
      (item.file_type === "video" ? '<span class="memory-pick-video">▶</span>' : "") +
      '<span class="memory-pick-check">✓</span></div>';
  }

  // ---- On This Day ----

  function handleMonthChange(month) {
    state.selectedMonth = month;
    state.useCustomDate = true;
    const maxDay = daysInMonth(month);
    if (state.selectedDay > maxDay) state.selectedDay = maxDay;
    loadAll();
  }

  function handleDayChange(day) {
    state.selectedDay = day;
    state.useCustomDate = true;
    loadAll();
  }

  function handleResetToToday() {
    state.useCustomDate = false;
    state.selectedMonth = today.getMonth() + 1;
    state.selectedDay = today.getDate();
    loadAll();
  }

  function yearSelection(date) {
    if (!state.onThisDaySelections[date]) state.onThisDaySelections[date] = new Set();
    return state.onThisDaySelections[date];
  }

  function refreshYearControls(card, date) {
    const n = yearSelection(date).size;
    setCounter(card.querySelector(".memory-pick-counter"), n);
    const btn = card.querySelector(".memory-year-generate-btn");
    if (btn) btn.disabled = state.generatingYearDate === date || !canGenerateSelection(n);
  }

  function handleYearTileTap(date, fileId, tile, card) {
    togglePick(yearSelection(date), fileId, tile, card.querySelector(".memory-pick-counter"));
    refreshYearControls(card, date);
  }

  // Generates ONE year's memory from exactly the photos picked for it --
  // replaces the old bulk "Generate Missing" button, which fired every
  // eligible year at once with no review of what would go in.
  async function handleGenerateYear(date) {
    const selected = yearSelection(date);
    if (selected.size < 2) {
      alert("Select at least 2 photos/videos for this year before generating.");
      return;
    }
    if (selected.size > state.maxFiles) {
      alert(`Select at most ${state.maxFiles} photos/videos (the limit in Configuration).`);
      return;
    }
    state.generatingYearDate = date;
    renderBody();
    try {
      const result = await window.PixKulAPI.generateOnThisDayYear(date, Array.from(selected));
      if (result && result.memory_id != null) state.watchedIds.add(result.memory_id);
      state.onThisDaySelections[date] = new Set();
      state.generatingYearDate = null;
      await loadAll();
    } catch (err) {
      state.error = err.message;
    } finally {
      state.generatingYearDate = null;
      renderBody();
    }
  }

  // A failed year (e.g. the server rejected it) has no selection grid --
  // just its error. Removing the failed row is what puts the year back
  // to "pick photos and generate" so it can be retried; without this the
  // year would be stuck showing its failure with no way forward, since
  // the bulk button that used to retry it no longer exists.
  async function handleRetryYear(memoryId) {
    try {
      await window.PixKulAPI.deleteMemory(memoryId);
      await loadAll();
    } catch (err) {
      state.error = err.message;
      renderBody();
    }
  }

  // ---- Create From Search ----

  const SEARCH_PAGE_SIZE = 120;

  function hasAnySearchFilter() {
    return state.searchPersons.length > 0 || state.searchLocations.length > 0 ||
      state.searchEvents.length > 0 ||
      state.searchText.trim() || state.searchStartDate || state.searchEndDate;
  }

  function currentSearchFilters() {
    return {
      persons: state.searchPersons, locations: state.searchLocations,
      q: state.searchText.trim(), start_date: state.searchStartDate, end_date: state.searchEndDate,
      person_logic: state.searchPersonLogic,
      events: state.searchEvents,
    };
  }

  // Live browsable list of EVERY match, replacing the old fixed preview
  // of the first 24: the DISPLAY must never be restricted (only what's
  // selected is capped). Matches are loaded a page at a time as the grid
  // is scrolled instead of in one giant request, since a search can
  // legitimately match thousands of files (the case the cap exists for)
  // and a phone shouldn't download and lay out every
  // one of them up front just to show the first screenful.
  //
  // Deliberately does NOT go through renderBody() (which would rebuild
  // the search input mid-keystroke, and reset the grid's scroll) --
  // patches just the #memSearchPreview host via renderSearchPreviewOnly().
  // A monotonically increasing request id guards against a slow, stale
  // response landing after a newer search.
  let searchPreviewRequestId = 0;
  const scheduleSearchPreview = debounce(() => {
    if (!hasAnySearchFilter()) {
      searchPreviewRequestId++;
      state.searchItems = []; state.searchTotal = 0; state.searchPage = 0;
      state.searchSelected = new Set();
      state.searchPreviewStatus = "idle"; state.searchFilterKey = "";
      renderSearchPreviewOnly();
      return;
    }
    const key = JSON.stringify(currentSearchFilters());
    // Typing inside an @/# token re-fires this without changing the
    // effective filters -- don't throw away the loaded matches and the
    // user's selection for that.
    if (key === state.searchFilterKey && (state.searchPreviewStatus === "ready" || state.searchPreviewStatus === "loading")) return;
    state.searchFilterKey = key;
    state.searchItems = []; state.searchTotal = 0; state.searchPage = 0;
    // A new result set invalidates the old picks (they may not even be
    // matches any more) -- same as desktop.
    state.searchSelected = new Set();
    state.searchPreviewStatus = "loading";
    renderSearchPreviewOnly();
    loadSearchPage(++searchPreviewRequestId);
  }, 300);

  function loadSearchPage(requestId) {
    const page = state.searchPage + 1;
    state.searchLoadingMore = true;
    return window.PixKulAPI.fetchGallery(currentSearchFilters(), page, SEARCH_PAGE_SIZE)
      .then((result) => {
        if (requestId !== searchPreviewRequestId) return;
        const items = result.items || [];
        state.searchTotal = result.total || 0;
        state.searchPage = page;
        state.searchItems = state.searchItems.concat(items);
        state.searchPreviewStatus = "ready";
        if (page === 1) renderSearchPreviewOnly();
        else appendSearchTiles(items);
      })
      .catch(() => {
        if (requestId !== searchPreviewRequestId) return;
        state.searchPreviewStatus = "error";
        renderSearchPreviewOnly();
      })
      .finally(() => {
        if (requestId !== searchPreviewRequestId) return;
        state.searchLoadingMore = false;
        refreshSearchMore();
      });
  }

  function searchHasMore() {
    return state.searchItems.length < state.searchTotal;
  }

  function searchPreviewHtml() {
    if (!hasAnySearchFilter()) return '<p class="muted">Search above, then tap the photos and videos to include.</p>';
    if (state.searchPreviewStatus === "error") return '<p class="muted">Couldn\'t load matches -- check the connection and edit the search to retry.</p>';
    if (state.searchPreviewStatus !== "ready") return '<p class="muted">Checking what matches...</p>';
    if (state.searchItems.length === 0) return '<p class="muted">No photos or videos match this search yet.</p>';
    const total = state.searchTotal;
    return `
      <div class="memory-search-preview">
        <p class="muted memory-pick-hint">${total} match${total === 1 ? "" : "es"} -- tap to pick, scroll for more.
          <span class="memory-pick-counter${state.searchSelected.size > state.maxFiles ? " over" : ""}">${counterHtml(state.searchSelected.size)}</span></p>
        <div class="memory-pick-grid" data-scroll-key="search">
          ${state.searchItems.map((item) => pickTileHtml(item, state.searchSelected.has(item.id))).join("")}
        </div>
        <p id="memSearchMore" class="muted memory-pick-more ${searchHasMore() ? "" : "hidden"}">Loading more...</p>
      </div>
    `;
  }

  function searchGenerateDisabled() {
    return state.generatingFromSearch || !canGenerateSelection(state.searchSelected.size);
  }

  function refreshSearchControls() {
    const host = containerEl && containerEl.querySelector("#memSearchPreview");
    if (host) setCounter(host.querySelector(".memory-pick-counter"), state.searchSelected.size);
    const btn = containerEl && containerEl.querySelector("#memGenerateFromSearchBtn");
    if (btn) btn.disabled = searchGenerateDisabled();
  }

  function renderSearchPreviewOnly() {
    const el = containerEl && containerEl.querySelector("#memSearchPreview");
    if (el) el.innerHTML = searchPreviewHtml();
    refreshSearchControls();
  }

  function appendSearchTiles(items) {
    const grid = containerEl && containerEl.querySelector("#memSearchPreview .memory-pick-grid");
    if (!grid) return;
    grid.insertAdjacentHTML("beforeend", items.map((item) => pickTileHtml(item, state.searchSelected.has(item.id))).join(""));
  }

  function refreshSearchMore() {
    const more = containerEl && containerEl.querySelector("#memSearchMore");
    if (more) more.classList.toggle("hidden", !searchHasMore());
  }

  function maybeLoadMoreSearch(grid) {
    if (state.searchLoadingMore || !searchHasMore()) return;
    if (grid.scrollTop + grid.clientHeight < grid.scrollHeight - 240) return;
    loadSearchPage(searchPreviewRequestId);
  }

  function handleSearchTileTap(fileId, tile) {
    const host = containerEl.querySelector("#memSearchPreview");
    togglePick(state.searchSelected, fileId, tile, host && host.querySelector(".memory-pick-counter"));
    refreshSearchControls();
  }

  async function handleGenerateFromSearch() {
    if (!hasAnySearchFilter()) {
      alert("Enter at least one search criterion before generating.");
      return;
    }
    if (state.searchSelected.size < 2) {
      alert("Select at least 2 photos/videos from the matches above before generating.");
      return;
    }
    if (state.searchSelected.size > state.maxFiles) {
      alert(`Select at most ${state.maxFiles} photos/videos (the limit in Configuration).`);
      return;
    }
    const titleParts = [];
    if (state.searchPersons.length) titleParts.push(state.searchPersons.join(" & "));
    if (state.searchLocations.length) titleParts.push(state.searchLocations.join("/"));
    // event text in the default title ("*" shown as a space).
    if (state.searchEvents.length) titleParts.push(state.searchEvents.map((e) => e.replace(/\*+/g, " ").trim()).join(" / "));
    if (state.searchStartDate || state.searchEndDate) {
      titleParts.push(`${state.searchStartDate || "..."} to ${state.searchEndDate || "..."}`);
    }
    const title = titleParts.length ? titleParts.join(" -- ") : (state.searchText || "Custom Memory");

    state.generatingFromSearch = true;
    renderBody();
    try {
      // file_ids is the user's explicit pick -- the server uses exactly
      // these instead of re-deriving every filter match. The filters are
      // still sent alongside (the server's own contract), but never on
      // their own.
      const result = await window.PixKulAPI.generateMemoryFromSearch({
        ...currentSearchFilters(), title, file_ids: Array.from(state.searchSelected),
      });
      if (result && result.memory_id != null) state.watchedIds.add(result.memory_id);
      state.searchSelected = new Set();
      state.generatingFromSearch = false;
      await loadAll();
    } catch (err) {
      state.error = err.message;
    } finally {
      state.generatingFromSearch = false;
      renderBody();
    }
  }

  // ---- Memory Configurator ----

  function setConfiguratorItems(items) {
    state.configuratorItems = items;
    state.itemConfigs = {};
    items.forEach((item) => {
      state.itemConfigs[item.id] = { effect: "random", audio_choice: "native" };
    });
    if (items.length > 0 && state.musicTracks.length === 0) {
      window.PixKulAPI.fetchMusicTracks().then((d) => {
        state.musicTracks = d.tracks || [];
        renderBody();
      }).catch(() => {});
    }
    renderBody();
  }

  function clearConfigurator() {
    state.configuratorItems = [];
    state.itemConfigs = {};
    state.configuratorTitle = "";
    state.selectedMusic = "";
    renderBody();
  }

  function removeConfiguratorItem(fileId) {
    state.configuratorItems = state.configuratorItems.filter((i) => i.id !== fileId);
    delete state.itemConfigs[fileId];
    renderBody();
  }

  async function handleGenerateFromConfigurator() {
    if (state.configuratorItems.length < 2) {
      alert("Select at least 2 photos/videos before generating.");
      return;
    }
    state.generatingFromConfigurator = true;
    renderBody();
    try {
      const items = state.configuratorItems.map((item) => ({
        file_id: item.id,
        effect: state.itemConfigs[item.id]?.effect || "random",
        audio_choice: item.file_type === "video" ? (state.itemConfigs[item.id]?.audio_choice || "native") : undefined,
      }));
      const result = await window.PixKulAPI.generateMemoryFromSelection({
        items, title: state.configuratorTitle || "Custom Memory",
        music_filename: state.selectedMusic || null,
      });
      if (result && result.memory_id != null) state.watchedIds.add(result.memory_id);
      clearConfigurator();
      await loadAll();
    } catch (err) {
      state.error = err.message;
    } finally {
      state.generatingFromConfigurator = false;
      renderBody();
    }
  }

  async function handleDelete(id) {
    if (!confirm("Delete this memory? This can't be undone.")) return;
    try {
      await window.PixKulAPI.deleteMemory(id);
      await loadAll();
    } catch (err) {
      state.error = err.message;
      renderBody();
    }
  }

  // ---- Rendering ----

  function memoryStatusHtml(m, fileCount) {
    if (!m) return `<div class="memory-status">${fileCount != null ? `${fileCount} file(s) available` : ""}</div>`;
    if (m.status === "processing") return '<div class="memory-status processing">Generating...</div>';
    if (m.status === "failed") return `<div class="memory-status failed">⚠ Failed: ${escapeHtml(m.error_message || "Unknown error")}</div>`;
    if (m.status === "done") {
      // data-tv-focusable so a memory's video is D-pad reachable at
      // all -- native <video controls> render as a WebView shadow-DOM
      // overlay tv-nav.js can't see or attach focus to (the same
      // caveat as Gallery's own lightbox video). Unlike the lightbox
      // (one video at a time), a memory grid can show several videos
      // at once, so autoplay-on-render isn't appropriate here the way
      // it is there -- D-pad select instead relies on the same native
      // "click the video to toggle play/pause" behavior a phone tap
      // already uses, which tv-nav.js's own Enter/Space-to-click
      // forwarding triggers for exactly this reason.
      return `<div class="memory-video-frame"><video src="${escapeHtml(window.PixKulAPI.memoryVideoUrl(m.id))}" controls data-tv-focusable tabindex="0"></video></div>`;
    }
    return "";
  }

  // One year's card. An eligible year with no memory yet shows its own
  // selectable grid of EVERY candidate photo (uncapped display), its own
  // "N / max selected" counter and its own Generate button -- full width
  // (memory-card-wide) since a half-width card is too cramped to browse
  // thumbnails in. Every other state (too few files, generating, done,
  // failed) keeps the compact card it always had.
  function renderYearCard(y) {
    const memory = y.memory_id ? findMemoryById(y.memory_id) : null;
    if (!y.eligible) {
      return `<div class="memory-card">
        <div class="memory-year-badge">${y.year}</div>
        <div class="memory-status">Only ${y.file_count} file(s) -- need 2+</div>
        <div class="memory-title">${escapeHtml(y.date)}</div>
      </div>`;
    }
    if (memory) {
      return `<div class="memory-card">
        <div class="memory-year-badge">${y.year}</div>
        ${memoryStatusHtml(memory)}
        <div class="memory-title">${escapeHtml(y.date)}</div>
        ${memory.status === "done"
          ? `<button class="memory-delete-btn" data-memory-id="${memory.id}" data-tv-focusable tabindex="0">Delete</button>` : ""}
        ${memory.status === "failed"
          ? `<button class="memory-retry-btn" data-memory-id="${memory.id}" data-tv-focusable tabindex="0">Pick photos again</button>` : ""}
      </div>`;
    }
    const sel = yearSelection(y.date);
    const generating = state.generatingYearDate === y.date;
    return `<div class="memory-card memory-card-wide" data-year-date="${escapeHtml(y.date)}">
      <div class="memory-year-badge">${y.year}</div>
      <p class="muted memory-pick-hint">${y.file_count} file(s) available -- tap to pick.
        <span class="memory-pick-counter${sel.size > state.maxFiles ? " over" : ""}">${counterHtml(sel.size)}</span></p>
      <div class="memory-pick-grid" data-scroll-key="year-${escapeHtml(y.date)}">
        ${(y.files || []).map((f) => pickTileHtml(f, sel.has(f.id))).join("")}
      </div>
      <button class="primary memory-year-generate-btn" data-year-date="${escapeHtml(y.date)}" data-tv-focusable tabindex="0" ${generating || !canGenerateSelection(sel.size) ? "disabled" : ""}>
        ${generating ? "Generating..." : "Generate This Year's Memory"}
      </button>
      <div class="memory-title">${escapeHtml(y.date)}</div>
    </div>`;
  }

  function renderOnThisDaySection() {
    const od = state.onThisDay;
    const monthDayOptions = Array.from({ length: daysInMonth(state.selectedMonth) }, (_, i) => i + 1);
    return `
      <section class="memories-section">
        <div class="memories-section-header">
          <h3>On This Day${od ? ` — ${escapeHtml(od.today_label)}` : ""}</h3>
        </div>
        <div class="date-picker-row">
          <select id="memMonthSelect" data-tv-focusable tabindex="0">
            ${MONTH_NAMES.map((n, i) => `<option value="${i + 1}" ${i + 1 === state.selectedMonth ? "selected" : ""}>${n}</option>`).join("")}
          </select>
          <select id="memDaySelect" data-tv-focusable tabindex="0">
            ${monthDayOptions.map((d) => `<option value="${d}" ${d === state.selectedDay ? "selected" : ""}>${d}</option>`).join("")}
          </select>
          ${state.useCustomDate ? `<button id="memTodayBtn" data-tv-focusable tabindex="0">Reset to Today</button>` : ""}
        </div>
        <p class="muted">For each year, pick up to ${state.maxFiles} photos/videos to include, then generate that year's memory.</p>
        ${!od
          ? '<p class="muted">Loading...</p>'
          : od.years.length === 0
          ? '<p class="muted">No photos or videos found for this day in any year yet.</p>'
          : `<div class="memory-grid">${od.years.map(renderYearCard).join("")}</div>`}
      </section>
    `;
  }

  function renderSearchTokenChips() {
    const personChips = state.searchPersons.map((p, i) =>
      `<span class="filter-chip">@${escapeHtml(p)} <i class="chip-x" data-kind="person" data-idx="${i}" data-tv-focusable tabindex="0">✕</i></span>`
    ).join("");
    const locationChips = state.searchLocations.map((l, i) =>
      `<span class="filter-chip">#${escapeHtml(l)} <i class="chip-x" data-kind="location" data-idx="${i}" data-tv-focusable tabindex="0">✕</i></span>`
    ).join("");
    // ✱ event chips.
    const eventChips = state.searchEvents.map((e, i) =>
      `<span class="filter-chip filter-chip-event">✱${escapeHtml(e)} <i class="chip-x" data-kind="event" data-idx="${i}" data-tv-focusable tabindex="0">✕</i></span>`
    ).join("");
    return personChips + locationChips + eventChips;
  }

  function renderSearchSection() {
    return `
      <section class="memories-section">
        <h3>Create From Search</h3>
        <p class="muted">Use @person and #location tokens, free text, and/or a date range -- just like Gallery's search. Every match is shown; tap the ones to include (up to ${state.maxFiles}) and only those go into the memory.</p>
        <div class="smartquery-input-row">
          <div class="people-name-input-wrap" style="flex:1;">
            ${renderSearchTokenChips()}
            <input id="memSearchInput" class="people-name-input" placeholder="Search, @person, #place" value="${escapeHtml(state.searchText)}" autocomplete="off" data-tv-focusable tabindex="0" />
            <div id="memSearchSuggestions" class="people-suggestions hidden"></div>
          </div>
        </div>
        <div class="smartquery-input-row">
          <input id="memStartDate" type="date" class="people-name-input" value="${state.searchStartDate}" data-tv-focusable tabindex="0" />
          <input id="memEndDate" type="date" class="people-name-input" value="${state.searchEndDate}" data-tv-focusable tabindex="0" />
        </div>
        <div id="memSearchPreview">${searchPreviewHtml()}</div>
        <div class="memory-generate">
          <button id="memGenerateFromSearchBtn" class="primary" data-tv-focusable tabindex="0" ${searchGenerateDisabled() ? "disabled" : ""}>
            ${state.generatingFromSearch ? "Generating..." : "Generate Memory From Search"}
          </button>
        </div>
      </section>
    `;
  }

  function renderAllMemoriesSection() {
    const custom = state.memories.filter((m) => m.memory_type !== "on_this_day");
    return `
      <section class="memories-section">
        <h3>All Memories</h3>
        ${custom.length === 0
          ? '<p class="muted">No custom memories generated yet.</p>'
          : `<div class="memory-grid">${custom.map((m) => `
              <div class="memory-card">
                ${memoryStatusHtml(m)}
                <div class="memory-title">${escapeHtml(m.title || m.memory_date || "")}</div>
                ${m.status !== "processing" ? `<button class="memory-delete-btn" data-memory-id="${m.id}" data-tv-focusable tabindex="0">Delete</button>` : ""}
              </div>
            `).join("")}</div>`}
      </section>
    `;
  }

  function renderConfiguratorSection() {
    return `
      <section class="memories-section">
        <h3>Build Your Memory</h3>
        <p class="muted">${state.configuratorItems.length} / ${state.maxFiles} photo(s)/video(s) queued, in the order they'll play -- use "Send to Memories" from Gallery's Select mode again any time to add more.</p>
        ${state.configuratorItems.length > state.maxFiles
          ? `<p class="memory-status failed" style="text-align:left;">Over the limit of ${state.maxFiles} per memory -- remove ${state.configuratorItems.length - state.maxFiles} before generating.</p>` : ""}
        <div class="memory-configurator-queue">
          ${state.configuratorItems.map((item) => `
            <div class="memory-configurator-item" data-file-id="${item.id}">
              <img alt="" src="${escapeHtml(window.PixKulAPI.thumbnailUrl(item.id))}" />
              ${item.file_type === "video" ? '<span class="gallery-video-badge">▶</span>' : ""}
              <button class="memory-configurator-remove-btn" data-file-id="${item.id}" title="Remove">✕</button>
              ${item.file_type === "video" ? `
                <select class="memory-configurator-effect-select" data-file-id="${item.id}" data-field="audio_choice">
                  <option value="native" ${state.itemConfigs[item.id]?.audio_choice === "native" ? "selected" : ""}>Video's own audio</option>
                  <option value="music" ${state.itemConfigs[item.id]?.audio_choice === "music" ? "selected" : ""}>Use music instead</option>
                </select>
              ` : `
                <select class="memory-configurator-effect-select" data-file-id="${item.id}" data-field="effect">
                  <option value="random" ${state.itemConfigs[item.id]?.effect === "random" ? "selected" : ""}>Random effect</option>
                  <option value="zoom" ${state.itemConfigs[item.id]?.effect === "zoom" ? "selected" : ""}>Zoom</option>
                  <option value="pan" ${state.itemConfigs[item.id]?.effect === "pan" ? "selected" : ""}>Pan</option>
                  <option value="fade" ${state.itemConfigs[item.id]?.effect === "fade" ? "selected" : ""}>Fade</option>
                  <option value="merge" ${state.itemConfigs[item.id]?.effect === "merge" ? "selected" : ""}>Merge with next</option>
                </select>
              `}
            </div>
          `).join("")}
        </div>
        <div class="memory-configurator-settings">
          <input type="text" id="memConfigTitleInput" class="memory-configurator-title-input" placeholder="Memory title (optional)" value="${escapeHtml(state.configuratorTitle)}" />
          <select id="memConfigMusicSelect" class="memory-configurator-music-select">
            <option value="">Random music</option>
            ${state.musicTracks.map((t) => `<option value="${escapeHtml(t)}" ${state.selectedMusic === t ? "selected" : ""}>${escapeHtml(t)}</option>`).join("")}
          </select>
        </div>
        <div class="memory-generate settings-row">
          <button id="memGenerateConfigBtn" class="primary" ${state.generatingFromConfigurator || state.configuratorItems.length < 2 || state.configuratorItems.length > state.maxFiles ? "disabled" : ""} style="flex:1;">
            ${state.generatingFromConfigurator ? "Generating..." : "Generate Memory"}
          </button>
          <button id="memClearConfigBtn">Clear</button>
        </div>
      </section>
    `;
  }

  function renderBody() {
    if (!containerEl) return;
    const bodyEl = containerEl.querySelector("#memoriesBody");
    if (!bodyEl) return;

    // The current computer always answers tier "pro", so the Configurator
    // is always available. Only an older computer can answer "free"; then
    // a short line is shown instead of the Configurator (also when items
    // were already queued from Gallery's "Send to Memories"), because
    // that computer would refuse the request.
    const configuratorGated = state.tier === "free";
    const showConfigurator = !configuratorGated && state.configuratorItems.length > 0;

    // Rebuilding the body would otherwise snap the page and every
    // selection grid back to the top. Save and restore their scroll
    // offsets so a rebuild (a memory finishing, a tile-count change) is
    // invisible mid-browse.
    const bodyScroll = bodyEl.scrollTop;
    const gridScroll = {};
    bodyEl.querySelectorAll("[data-scroll-key]").forEach((g) => { gridScroll[g.dataset.scrollKey] = g.scrollTop; });

    bodyEl.innerHTML = `
      ${state.error ? `<p style="color:#e8776b; padding:0 14px;">${escapeHtml(state.error)}</p>` : ""}
      <div class="memories-toolbar">
        ${configuratorGated
          ? '<p class="muted" style="margin:0;">The Memory Configurator needs a newer PixKul on your computer.</p>'
          : `<button id="memConfiguratorEntryBtn" data-tv-focusable tabindex="0">🎬 Memory Configurator${state.configuratorItems.length > 0 ? ` (${state.configuratorItems.length} selected)` : ""}</button>`}
      </div>
      ${showConfigurator
        ? renderConfiguratorSection()
        : renderOnThisDaySection() + renderSearchSection() + renderAllMemoriesSection()}
    `;

    wireBody(bodyEl, showConfigurator);

    bodyEl.scrollTop = bodyScroll;
    bodyEl.querySelectorAll("[data-scroll-key]").forEach((g) => {
      if (gridScroll[g.dataset.scrollKey] != null) g.scrollTop = gridScroll[g.dataset.scrollKey];
    });
  }

  function wireBody(bodyEl, showConfigurator) {
    const entryBtn = bodyEl.querySelector("#memConfiguratorEntryBtn");
    if (entryBtn) entryBtn.addEventListener("click", () => {
      if (state.configuratorItems.length === 0) {
        // No queue yet -- send the user to Gallery's Select mode to
        // build one (per the user's explicit instruction to reuse
        // Gallery's own multi-select rather than build a separate
        // picker here).
        if (window.switchToScreen) window.switchToScreen("gallery");
        if (window.GalleryScreen && window.GalleryScreen.enterSelectMode) {
          window.GalleryScreen.enterSelectMode();
        }
      }
    });

    if (showConfigurator) {
      bodyEl.querySelectorAll(".memory-configurator-remove-btn").forEach((btn) => {
        btn.addEventListener("click", () => removeConfiguratorItem(Number(btn.dataset.fileId)));
      });
      bodyEl.querySelectorAll(".memory-configurator-effect-select").forEach((sel) => {
        sel.addEventListener("change", () => {
          const fileId = Number(sel.dataset.fileId);
          state.itemConfigs[fileId] = { ...state.itemConfigs[fileId], [sel.dataset.field]: sel.value };
        });
      });
      bodyEl.querySelector("#memConfigTitleInput").addEventListener("input", (e) => { state.configuratorTitle = e.target.value; });
      bodyEl.querySelector("#memConfigMusicSelect").addEventListener("change", (e) => { state.selectedMusic = e.target.value; });
      bodyEl.querySelector("#memGenerateConfigBtn").addEventListener("click", handleGenerateFromConfigurator);
      bodyEl.querySelector("#memClearConfigBtn").addEventListener("click", clearConfigurator);
      return;
    }

    // On This Day
    bodyEl.querySelector("#memMonthSelect").addEventListener("change", (e) => handleMonthChange(Number(e.target.value)));
    bodyEl.querySelector("#memDaySelect").addEventListener("change", (e) => handleDayChange(Number(e.target.value)));
    const todayBtn = bodyEl.querySelector("#memTodayBtn");
    if (todayBtn) todayBtn.addEventListener("click", handleResetToToday);
    bodyEl.querySelectorAll(".memory-year-generate-btn").forEach((btn) => {
      btn.addEventListener("click", () => handleGenerateYear(btn.dataset.yearDate));
    });
    bodyEl.querySelectorAll(".memory-retry-btn").forEach((btn) => {
      btn.addEventListener("click", () => handleRetryYear(Number(btn.dataset.memoryId)));
    });

    // Search
    const searchInput = bodyEl.querySelector("#memSearchInput");
    const suggestHost = bodyEl.querySelector("#memSearchSuggestions");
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
        el.addEventListener("click", () => {
          const arr = activeKind === "person" ? state.searchPersons : state.searchLocations;
          if (!arr.includes(suggestions[i])) arr.push(suggestions[i]);
          const { prefixIndex } = parseActiveToken(searchInput.value);
          searchInput.value = prefixIndex != null ? searchInput.value.slice(0, prefixIndex) : "";
          state.searchText = searchInput.value;
          suggestions = [];
          activeKind = null;
          renderBody();
          scheduleSearchPreview();
        });
      });
    }
    const runSuggest = debounce(() => {
      // "*...*" followed by a space becomes a ✱ chip.
      if (/\*\s$/.test(searchInput.value) && absorbEventTokens(searchInput)) {
        suggestions = [];
        activeKind = null;
        renderBody();
        scheduleSearchPreview();
        return;
      }
      const parsed = parseActiveToken(searchInput.value);
      activeKind = parsed.kind;
      if (!parsed.kind) {
        // an unfinished *token is not searched as free text.
        if (state.serverHasEvents && /(^|\s)\*[^\s*]/.test(searchInput.value)) return;
        state.searchText = searchInput.value;
        suggestions = [];
        renderSuggestions();
        scheduleSearchPreview();
        return;
      }
      window.PixKulAPI.fetchSearchSuggestions(parsed.kind, parsed.query)
        .then((result) => { suggestions = result; renderSuggestions(); })
        .catch(() => { suggestions = []; renderSuggestions(); });
    }, 250);
    searchInput.addEventListener("input", runSuggest);
    // Enter (the keyboard's Search key) turns *...* into a chip.
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && absorbEventTokens(searchInput)) {
        e.preventDefault();
        renderBody();
        scheduleSearchPreview();
      }
    });
    bodyEl.querySelectorAll(".chip-x").forEach((x) => {
      x.addEventListener("click", () => {
        // event chips too.
        const arr = x.dataset.kind === "person" ? state.searchPersons
          : x.dataset.kind === "event" ? state.searchEvents : state.searchLocations;
        arr.splice(Number(x.dataset.idx), 1);
        renderBody();
        scheduleSearchPreview();
      });
    });
    bodyEl.querySelector("#memStartDate").addEventListener("change", (e) => { state.searchStartDate = e.target.value; scheduleSearchPreview(); });
    bodyEl.querySelector("#memEndDate").addEventListener("change", (e) => { state.searchEndDate = e.target.value; scheduleSearchPreview(); });
    bodyEl.querySelector("#memGenerateFromSearchBtn").addEventListener("click", handleGenerateFromSearch);

    // All memories delete buttons (both sections share this class)
    bodyEl.querySelectorAll(".memory-delete-btn").forEach((btn) => {
      btn.addEventListener("click", () => handleDelete(Number(btn.dataset.memoryId)));
    });
  }

  // ---- Public entry point ----

  async function render(container) {
    containerEl = container;
    checkEventSupport(); // once per app run; enables ✱ chips on a server that has event names
    if (!initialized) {
      container.innerHTML = `<div id="memoriesBody" class="gallery-scroll" style="flex:1;"></div>`;
      const bodyEl = container.querySelector("#memoriesBody");
      // Delegated once on the persistent body element (renderBody only
      // replaces its CHILDREN), so tile taps and grid scrolls keep
      // working across every rebuild without re-wiring thousands of tiles.
      bodyEl.addEventListener("click", (e) => {
        const tile = e.target.closest(".memory-pick-tile");
        if (!tile) return;
        const fileId = Number(tile.dataset.fileId);
        const yearCard = tile.closest("[data-year-date]");
        if (yearCard) handleYearTileTap(yearCard.dataset.yearDate, fileId, tile, yearCard);
        else if (tile.closest("#memSearchPreview")) handleSearchTileTap(fileId, tile);
      });
      // scroll doesn't bubble -- capture it to catch the search grid's own.
      bodyEl.addEventListener("scroll", (e) => {
        const grid = e.target;
        if (grid && grid.classList && grid.classList.contains("memory-pick-grid") && grid.closest("#memSearchPreview")) {
          maybeLoadMoreSearch(grid);
        }
      }, true);
      initialized = true;
      await loadAll();
      return;
    }
    // Returning to the screen: the cap may have been changed in
    // Configuration since this screen last loaded, so re-read it (cheap)
    // and only repaint if it actually differs.
    const previousMax = state.maxFiles;
    renderBody();
    window.PixKulAPI.fetchMaxFilesPerMemory().then((r) => {
      if (r && r.value >= 1 && r.value !== previousMax) { state.maxFiles = r.value; renderBody(); }
    }).catch(() => {});
  }

  window.MemoriesScreen = { render, setConfiguratorItems };
})();
