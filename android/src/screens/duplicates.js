// Duplicates screen -- one-at-a-time swipe-card review queue (swipe or
// tap Keep/Delete; tap the card itself to expand into a full
// side-by-side comparison with the flagged reason), plus a Purge
// action that permanently deletes every already-confirmed duplicate's
// file from disk. Lives under the More grid, not the bottom nav --
// rendered into a container more.js owns and hands to
// window.DuplicatesScreen.render(container).
//
// The routes and response shapes are in the "Duplicates" section of api-pixkul.js.
//
// GPS/camera/resolution comparison (metaLines()) + tap-to-view
// full-size (openFullPhotoViewer(), Gallery's shared viewer), matching desktop's own
// DuplicateReview.jsx. GET /api/duplicates?status=pending returns
// make/model/gps_lat/gps_lon/location_text/width/height/file_type for
// both sides of each pair. Tapping a thumbnail is deliberately a
// SEPARATE action from tapping the rest of the card (which still
// expands into the side-by-side compare overlay) or swiping/the
// Keep/Delete buttons (which decide) -- closing the full-size view
// returns to the exact same card/overlay, never advancing.

(function () {
  "use strict";

  const state = {
    items: [],
    total: null,
    loading: false,
    done: false, // the server has no more pages
    decided: 0, // pairs decided so far (see loadMore's in-flight check)
    loadingMore: false,
  };

  // pairs are loaded PAGE_SIZE at a time (desktop
  // limit/offset) instead of the whole pending list in one response
  // (8,744 pairs / 7.5 MB on a real library). The next page is fetched
  // when REFILL_AT or fewer are left. Decisions always remove the FRONT
  // pair, so the pairs still loaded are exactly the server's first ones
  // and the next page starts at offset = pairs still loaded.
  const PAGE_SIZE = 50;
  const REFILL_AT = 10;
  // a page request re-reads OVERLAP positions before the end of
  // what is loaded (de-duplicated by id), so a pair decided while the
  // request is in flight (which shifts the server's list) is never skipped.
  const OVERLAP = 5;

  let containerEl = null;
  let initialized = false;

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  function formatDate(dateStr) {
    if (!dateStr) return "";
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function formatBytes(n) {
    if (n == null) return "";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  // GPS/camera/resolution comparison, matching desktop's DuplicateReview.jsx
  // side-by-side metadata rows -- same three questions ("does this copy
  // have GPS? Camera info? What resolution?"), just stacked under each
  // thumbnail instead of laid out in two literal columns. `prefix` picks
  // between the flagged side's own fields and the "keep_"-prefixed kept
  // side's fields, both of which GET /api/duplicates?status=pending now
  // returns for every pair.
  function metaLines(item, prefix) {
    const make = item[`${prefix}make`];
    const model = item[`${prefix}model`];
    const gpsLat = item[`${prefix}gps_lat`];
    const gpsLon = item[`${prefix}gps_lon`];
    const locationText = item[`${prefix}location_text`];
    const width = item[`${prefix}width`];
    const height = item[`${prefix}height`];
    const cameraLine = (make || model)
      ? `📷 ${escapeHtml([make, model].filter(Boolean).join(" "))}`
      : "📷 No camera info";
    const gpsLine = (gpsLat != null && gpsLon != null)
      ? `📍 ${escapeHtml(locationText || `${gpsLat.toFixed(4)}, ${gpsLon.toFixed(4)}`)}`
      : "📍 No GPS";
    const resLine = (width && height) ? `<div class="duplicate-meta-line">🖼 ${width}×${height}</div>` : "";
    return `
      <div class="duplicate-meta-line">${cameraLine}</div>
      <div class="duplicate-meta-line">${gpsLine}</div>
      ${resLine}
    `;
  }

  // ---- Full-size tap-to-view. opens the one shared viewer (Gallery's
  // lightbox, window.GalleryScreen.openViewer) instead of this screen's own
  // picture-only overlay, so faces, tags, date/place/event, Re-scan, Open
  // Original and Delete are the same as in Gallery. Like desktop's
  // DuplicateReview.jsx (its Lightbox with Prev/Next across pairs): the list
  // is the same side ("Flagged" or "Being kept") of every loaded pair, and
  // closing returns to the same card/overlay -- it never advances; only
  // Keep/Delete on the card decide a pair.
  function pairSideItem(pair, side) {
    // persons is left undefined on purpose: the viewer fills the tags in from the file's faces.
    return side === "keep"
      // keep_file_type is missing from older servers; a duplicate is the same kind of file as what it copies.
      ? { id: pair.duplicate_of, file_type: pair.keep_file_type || pair.file_type, true_datetime: pair.keep_true_datetime,
          location_text: pair.keep_location_text, pairId: pair.id, side }
      : { id: pair.id, file_type: pair.file_type, true_datetime: pair.true_datetime,
          location_text: pair.location_text, pairId: pair.id, side };
  }

  function openFullPhotoViewer(pairId, side) {
    if (!window.GalleryScreen || !window.GalleryScreen.openViewer) return;
    const index = state.items.findIndex((p) => p.id === pairId);
    if (index === -1) return;
    const items = state.items.map((p) => pairSideItem(p, side));
    const fromCompare = !!document.getElementById("duplicatesCompareOverlay");
    window.GalleryScreen.openViewer({
      items,
      index,
      total: () => state.items.length,
      label: (item) => (item.side === "keep" ? "Being kept" : "Flagged"),
      // A file of a pair was moved to the Bin from the viewer: the pair no longer
      // makes sense as shown, so close and reload the queue from the server.
      onRemoved: () => {
        closeCompareOverlay();
        loadAll();
        return "close";
      },
      onNavigateAway: () => { closeCompareOverlay(); },
      returnTo: () => {
        if (window.switchToScreen) window.switchToScreen("more");
        const pair = state.items.find((p) => p.id === pairId);
        if (!pair) return;
        if (fromCompare) openCompareOverlay(pair);
        openFullPhotoViewer(pairId, side);
      },
    });
  }

  // next page; de-duplicated by id. An older server
  // ignores limit and returns everything -- then there is nothing more.
  async function loadMore() {
    if (state.loadingMore || state.done) return;
    state.loadingMore = true;
    try {
      // retried (at most 5 times) when OVERLAP or more pairs were
      // decided while a request was in flight, since that may have shifted
      // the list past the overlap; then nothing is skipped.
      for (let attempt = 0; attempt < 5; attempt++) {
        const offset = Math.max(0, state.items.length - OVERLAP);
        const limit = PAGE_SIZE + (state.items.length - offset);
        const decidedBefore = state.decided;
        const page = await window.PixKulAPI.fetchDuplicates("pending", { limit, offset });
        if (state.decided - decidedBefore >= OVERLAP) continue;
        const seen = new Set(state.items.map((i) => i.id));
        page.forEach((i) => { if (!seen.has(i.id)) state.items.push(i); });
        if (page.length !== limit) state.done = true; // fewer: end of list; more: server ignored paging
        if (page.length > limit) state.total = state.items.length;
        break;
      }
    } finally {
      state.loadingMore = false;
    }
  }

  async function loadAll() {
    state.loading = true;
    const listHost = containerEl.querySelector("#duplicatesStack");
    listHost.innerHTML = '<div class="center-screen"><p>Loading...</p></div>';
    try {
      // first page plus the server's total, not the whole list.
      state.items = [];
      state.done = false;
      const [count] = await Promise.all([
        window.PixKulAPI.fetchDuplicateCount().catch(() => null),
        loadMore(),
      ]);
      state.total = count && typeof count.pending === "number" ? count.pending : state.items.length;
      if (state.done && state.total < state.items.length) state.total = state.items.length;
    } catch (err) {
      listHost.innerHTML = `<div class="center-screen"><p>Couldn't load duplicates: ${escapeHtml(err.message)}</p></div>`;
      state.loading = false;
      return;
    }
    state.loading = false;
    renderCount();
    renderStack();
  }

  function renderCount() {
    containerEl.querySelector("#duplicatesCount").textContent =
      state.total === 0 ? "No duplicates pending" : `${state.total} pending review`;
  }

  function renderStack() {
    const host = containerEl.querySelector("#duplicatesStack");
    if (state.items.length === 0) {
      host.innerHTML = '<div class="center-screen"><p>No duplicates pending review.</p></div>';
      return;
    }
    const item = state.items[0];
    host.innerHTML = `
      <div class="duplicate-card" data-file-id="${item.id}">
        <div class="duplicate-card-compare">
          <div class="duplicate-card-compare-col">
            <!-- pair id + side for the shared viewer -->
            <img class="duplicate-tap-view" data-pair-id="${item.id}" data-side="dup" alt="" src="${escapeHtml(window.PixKulAPI.thumbnailUrl(item.id))}" />
            <div class="muted">Flagged &middot; ${formatDate(item.true_datetime)}</div>
            ${metaLines(item, "")}
          </div>
          <div class="duplicate-card-compare-col">
            <!-- pair id + side for the shared viewer -->
            <img class="duplicate-tap-view" data-pair-id="${item.id}" data-side="keep" alt="" src="${escapeHtml(window.PixKulAPI.thumbnailUrl(item.duplicate_of))}" />
            <div class="muted">Being kept &middot; ${formatDate(item.keep_true_datetime)}</div>
            ${metaLines(item, "keep_")}
          </div>
        </div>
        <div class="duplicate-card-info">
          <div class="duplicate-card-reason">${escapeHtml(item.duplicate_reason || "Possible duplicate")}</div>
        </div>
        <div class="settings-row duplicate-card-actions">
          <button class="duplicate-keep-btn" data-action="keep">Not a duplicate</button>
          <button class="duplicate-delete-btn" data-action="delete">Confirm duplicate</button>
        </div>
      </div>
    `;
    const card = host.querySelector(".duplicate-card");
    card.querySelector('[data-action="keep"]').addEventListener("click", (e) => {
      e.stopPropagation();
      resolveCurrent("keep");
    });
    card.querySelector('[data-action="delete"]').addEventListener("click", (e) => {
      e.stopPropagation();
      resolveCurrent("delete");
    });
    // Tapping a thumbnail directly opens it full-size (look closely
    // first) -- distinct from tapping elsewhere on the card, which
    // still expands into the side-by-side compare overlay, and
    // distinct from swiping/the Keep/Delete buttons, which decide.
    card.querySelectorAll(".duplicate-tap-view").forEach((img) => {
      img.addEventListener("click", (e) => {
        e.stopPropagation();
        openFullPhotoViewer(Number(img.dataset.pairId), img.dataset.side); // shared viewer
      });
    });
    card.addEventListener("click", () => openCompareOverlay(item));

    let touchStartX = null;
    card.addEventListener("touchstart", (e) => { touchStartX = e.touches[0].clientX; }, { passive: true });
    card.addEventListener("touchend", (e) => {
      if (touchStartX === null) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      if (Math.abs(dx) > 60) resolveCurrent(dx > 0 ? "keep" : "delete");
      touchStartX = null;
    }, { passive: true });
  }

  async function resolveCurrent(action) {
    const item = state.items[0];
    if (!item) return;
    closeCompareOverlay();
    try {
      if (action === "keep") await window.PixKulAPI.rejectDuplicate(item.id);
      else await window.PixKulAPI.confirmDuplicate(item.id);
      state.items.shift();
      state.decided += 1;
      // the server total goes down by one; refill before the queue runs dry.
      state.total = Math.max(0, (state.total == null ? state.items.length + 1 : state.total) - 1);
      if (state.items.length <= REFILL_AT && !state.done) {
        if (state.items.length === 0) await loadMore();
        else loadMore().then(() => renderCount());
      }
      renderCount();
      renderStack();
    } catch (err) {
      containerEl.querySelector("#duplicatesStatus").textContent = `Couldn't update: ${err.message}`;
    }
  }

  function closeCompareOverlay() {
    const existing = document.getElementById("duplicatesCompareOverlay");
    if (existing) existing.remove();
  }

  function openCompareOverlay(item) {
    closeCompareOverlay();
    const overlay = document.createElement("div");
    overlay.id = "duplicatesCompareOverlay";
    overlay.className = "people-edit-overlay";
    overlay.innerHTML = `
      <div class="people-edit-card">
        <div class="people-edit-header">
          <div style="flex:1; min-width:0;">
            <div style="font-size:15px; font-weight:600;">Compare duplicate</div>
            <div class="muted" style="font-size:12px; color:#999;">${escapeHtml(item.duplicate_reason || "Possible duplicate")}</div>
          </div>
          <button class="icon-btn duplicates-compare-close" title="Close">✕</button>
        </div>
        <div class="people-edit-body">
          <div class="duplicates-compare-grid">
            <div class="duplicates-compare-col">
              <div class="muted">Flagged</div>
              <!-- pair id + side for the shared viewer -->
              <img class="duplicate-tap-view" data-pair-id="${item.id}" data-side="dup" alt="" src="${escapeHtml(window.PixKulAPI.thumbnailUrl(item.id))}" />
              <div class="muted">${formatDate(item.true_datetime)}</div>
              ${metaLines(item, "")}
            </div>
            <div class="duplicates-compare-col">
              <div class="muted">Being kept</div>
              <!-- pair id + side for the shared viewer -->
              <img class="duplicate-tap-view" data-pair-id="${item.id}" data-side="keep" alt="" src="${escapeHtml(window.PixKulAPI.thumbnailUrl(item.duplicate_of))}" />
              <div class="muted">${formatDate(item.keep_true_datetime)}</div>
              ${metaLines(item, "keep_")}
            </div>
          </div>
          <div class="settings-row" style="margin-top:16px;">
            <button class="duplicate-keep-btn" data-action="keep">Not a duplicate</button>
            <button class="duplicate-delete-btn" data-action="delete">Confirm duplicate</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector(".duplicates-compare-close").addEventListener("click", closeCompareOverlay);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeCompareOverlay(); });
    overlay.querySelector('[data-action="keep"]').addEventListener("click", () => resolveCurrent("keep"));
    overlay.querySelector('[data-action="delete"]').addEventListener("click", () => resolveCurrent("delete"));
    overlay.querySelectorAll(".duplicate-tap-view").forEach((img) => {
      img.addEventListener("click", (e) => {
        e.stopPropagation();
        openFullPhotoViewer(Number(img.dataset.pairId), img.dataset.side); // shared viewer
      });
    });
  }

  function closePurgeOverlay() {
    const existing = document.getElementById("duplicatesPurgeOverlay");
    if (existing) existing.remove();
  }

  async function openPurgePreview() {
    closePurgeOverlay();
    const overlay = document.createElement("div");
    overlay.id = "duplicatesPurgeOverlay";
    overlay.className = "people-edit-overlay";
    overlay.innerHTML = `
      <div class="people-edit-card">
        <div class="people-edit-header">
          <div style="flex:1;"><strong>Purge confirmed duplicates</strong></div>
          <button class="icon-btn duplicates-purge-close" title="Close">✕</button>
        </div>
        <div class="people-edit-body">
          <div id="duplicatesPurgeBody" class="center-screen"><p>Checking what would be deleted...</p></div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector(".duplicates-purge-close").addEventListener("click", closePurgeOverlay);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closePurgeOverlay(); });

    const bodyEl = overlay.querySelector("#duplicatesPurgeBody");
    try {
      const preview = await window.PixKulAPI.fetchDuplicatesPurgePreview();
      if (preview.purged === 0) {
        bodyEl.innerHTML = '<div class="center-screen"><p>Nothing is confirmed for deletion right now.</p></div>';
        return;
      }
      bodyEl.className = "";
      bodyEl.innerHTML = `
        <p>This will <strong>move ${preview.purged} file${preview.purged === 1 ? "" : "s"} to the Bin</strong>
           (${formatBytes(preview.freed_bytes)}). It can be restored from the Bin until it's
           automatically purged after 30 days.</p>
        <div class="settings-row">
          <button id="duplicatesPurgeConfirmBtn" class="duplicate-delete-btn">Move to Bin</button>
        </div>
        <div id="duplicatesPurgeStatus" class="status-text"></div>
      `;
      bodyEl.querySelector("#duplicatesPurgeConfirmBtn").addEventListener("click", async (e) => {
        const btn = e.target;
        btn.disabled = true;
        const statusEl = bodyEl.querySelector("#duplicatesPurgeStatus");
        statusEl.textContent = "Moving to Bin...";
        try {
          const result = await window.PixKulAPI.purgeConfirmedDuplicates();
          statusEl.textContent = `Moved ${result.purged} file(s) to the Bin, freed ${formatBytes(result.freed_bytes)}` +
            (result.failed > 0 ? `. ${result.failed} failed.` : ".");
          btn.remove();
        } catch (err) {
          statusEl.textContent = `Couldn't purge: ${err.message}`;
          btn.disabled = false;
        }
      });
    } catch (err) {
      bodyEl.innerHTML = `<div class="center-screen"><p>Couldn't check: ${escapeHtml(err.message)}</p></div>`;
    }
  }

  // ---- Public entry point ----

  async function render(container) {
    containerEl = container;
    if (!initialized) {
      container.innerHTML = `
        <div class="toolbar-row">
          <span id="duplicatesCount" class="status-text"></span>
          <button id="duplicatesPurgeBtn">Purge confirmed</button>
        </div>
        <div id="duplicatesStatus" class="status-text"></div>
        <div id="duplicatesStack" class="duplicates-stack"></div>
      `;
      containerEl.querySelector("#duplicatesPurgeBtn").addEventListener("click", openPurgePreview);
      initialized = true;
      await loadAll();
      return;
    }
    renderCount();
    renderStack();
  }

  window.DuplicatesScreen = { render };
})();
