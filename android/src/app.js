// PixKul -- app shell and router.
//
// NOTE: written and reviewed carefully, but not run in any browser,
// emulator, or device -- there is no way to execute this in the
// environment it was authored in. Basic JS syntax has been checked
// with `node --check`, which catches parse errors but nothing about
// runtime behavior, DOM correctness, or the Capacitor plugin bridge
// actually working end to end.

(function () {
  "use strict";

  // Must match api-pixkul.js's own key exactly -- both read/write the
  // same localStorage entry, deliberately not sharing a single object
  // reference across script files, so each stays independently usable.
  const STORAGE_KEY_SERVER_URL = "pixkul_server_url";

  // Individually-tracked "already uploaded" file identities, replacing
  // an earlier date-cutoff approach ("select everything added since
  // timestamp X") that had a real gap: uploading only SOME of a
  // batch still moved the cutoff forward for ALL of it, so whatever
  // was skipped shared the same before/after timestamp as what
  // actually uploaded and silently vanished from "what's new" next
  // time -- there was no way to distinguish "uploaded" from "just
  // happened to be older than the new cutoff". Tracking each file's
  // own MediaStore identity individually has no such gap: a skipped
  // file's identity is simply never added, so it keeps showing up
  // (now visibly marked as not-yet-uploaded) until it actually is.
  // the list itself now lives in upload-job.js (compact key pixkul_sent_v2, converted once from
  // pixkul_uploaded_uris); this file only asks it.
  const UploadJob = window.PixKulUploadJob;

  const PhotoAccess = window.Capacitor && window.Capacitor.Plugins
    ? window.Capacitor.Plugins.PhotoAccess
    : null;

  const els = {
    screenTitle: document.getElementById("screenTitle"),
    navBackBtn: document.getElementById("navBackBtn"),
    settingsBtn: document.getElementById("settingsBtn"),
    settingsPanel: document.getElementById("settingsPanel"),
    serverUrlInput: document.getElementById("serverUrlInput"),
    testConnectionBtn: document.getElementById("testConnectionBtn"),
    saveSettingsBtn: document.getElementById("saveSettingsBtn"),
    settingsStatus: document.getElementById("settingsStatus"),
    noServerScreen: document.getElementById("noServerScreen"),
    goToSettingsBtn: document.getElementById("goToSettingsBtn"),
    scanQrBtn: document.getElementById("scanQrBtn"),
    noServerScanQrBtn: document.getElementById("noServerScanQrBtn"),
    screenHost: document.getElementById("screenHost"),
    permissionScreen: document.getElementById("permissionScreen"),
    grantPermissionBtn: document.getElementById("grantPermissionBtn"),
    uploadMainScreen: document.getElementById("uploadMainScreen"),
    selectAllCheckbox: document.getElementById("selectAllCheckbox"),
    selectNewBtn: document.getElementById("selectNewBtn"),
    refreshBtn: document.getElementById("refreshBtn"),
    mediaCount: document.getElementById("mediaCount"),
    mediaList: document.getElementById("mediaList"),
    uploadBtn: document.getElementById("uploadBtn"),
    uploadProgress: document.getElementById("uploadProgress"),
    uploadProgressText: document.getElementById("uploadProgressText"),
    uploadProgressFill: document.getElementById("uploadProgressFill"),
    // shared upload job controls
    sendNewBtn: document.getElementById("sendNewBtn"),
    sendAgainBtn: document.getElementById("sendAgainBtn"),
    uploadPauseBtn: document.getElementById("uploadPauseBtn"),
    uploadCancelBtn: document.getElementById("uploadCancelBtn"),
    uploadAutoState: document.getElementById("uploadAutoState"),
    uploadStatusLine: document.getElementById("uploadStatusLine"),
  };

  function getServerUrl() {
    return localStorage.getItem(STORAGE_KEY_SERVER_URL) || "";
  }

  function setServerUrl(url) {
    localStorage.setItem(STORAGE_KEY_SERVER_URL, url);
  }

  // The identifier tracked here is the item's `uri` as returned by
  // PhotoAccess.listMedia() -- a content:// URI built from MediaStore's
  // own numeric _ID (see PhotoAccessPlugin.java's listMedia:
  // ContentUris.withAppendedId(collectionUri, id)). Verified stable
  // across app restarts on-device before relying on it here: the same
  // photo's URI was identical before and after a full app relaunch,
  // and the "already uploaded" marker below correctly persisted across
  // that restart for exactly that reason.
  // same identity (the content:// URI), stored by upload-job.js.
  const uploadedUris = { has: (uri) => UploadJob.isSent(uri) };

  // ==================================================================
  // Upload screen logic -- unchanged from the app's original, already
  // working feature, just retargeted at uploadMainScreen (was
  // mainScreen) now that it shares the shell with other screens.
  // ==================================================================

  let mediaItems = []; // [{uri, displayName, dateAddedMs, size, mimeType, kind, selected}]

  function showOnlyInUpload(screenEl) {
    [els.permissionScreen, els.uploadMainScreen].forEach((el) => {
      el.classList.toggle("hidden", el !== screenEl);
    });
  }

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  function updateUploadButton() {
    const count = mediaItems.filter((m) => m.selected).length;
    els.uploadBtn.textContent = `Upload Selected (${count})`;
    els.uploadBtn.disabled = count === 0;
  }

  let thumbObserver = null;
  function getThumbObserver() {
    if (thumbObserver) return thumbObserver;
    thumbObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const img = entry.target;
        thumbObserver.unobserve(img);
        loadThumbnailInto(img);
      }
    }, { rootMargin: "200px" });
    return thumbObserver;
  }

  async function loadThumbnailInto(img) {
    if (!PhotoAccess || img.dataset.loaded === "1") return;
    img.dataset.loaded = "1";
    try {
      const result = await PhotoAccess.getThumbnail({ uri: img.dataset.uri, kind: img.dataset.kind });
      if (result && result.dataUrl) {
        img.src = result.dataUrl;
        img.classList.add("media-thumb-loaded");
      }
    } catch (err) {
      // One failed thumbnail shouldn't interrupt browsing the rest.
    }
  }

  // Dense thumbnail-only grid (replaced the original full-text-per-row
  // list after real usability feedback from testing: selecting many
  // files scattered through a long list was tedious). cellEls mirrors
  // mediaItems by index for O(1) lookup during a drag, instead of
  // re-querying the DOM on every touchmove tick.
  let cellEls = [];

  function updateCellVisual(index) {
    const cell = cellEls[index];
    if (!cell) return;
    cell.classList.toggle("selected", !!mediaItems[index].selected);
  }

  function setSelected(index, selected) {
    if (mediaItems[index].selected === selected) return;
    mediaItems[index].selected = selected;
    updateCellVisual(index);
  }

  function toggleSelected(index) {
    setSelected(index, !mediaItems[index].selected);
  }

  // uri -> grid cell, so a file sent by the job gets its "✓ Uploaded" badge without a re-render.
  let cellByUri = new Map();
  function markCellSent(uri) {
    const cell = cellByUri.get(uri);
    if (!cell || cell.classList.contains("already-uploaded")) return;
    cell.classList.add("already-uploaded");
    const b = document.createElement("span");
    b.className = "upload-already-uploaded-badge";
    b.textContent = "✓ Uploaded";
    cell.appendChild(b);
  }

  function renderMediaList() {
    cellByUri = new Map();
    els.mediaCount.textContent = `${mediaItems.length} item${mediaItems.length === 1 ? "" : "s"} on this device`;
    els.mediaList.innerHTML = "";
    cellEls = [];
    const observer = getThumbObserver();
    mediaItems.forEach((item, index) => {
      const alreadyUploaded = uploadedUris.has(item.uri);
      const cell = document.createElement("div");
      cell.className = "upload-thumb-cell"
        + (item.selected ? " selected" : "")
        + (alreadyUploaded ? " already-uploaded" : "");
      cell.dataset.index = String(index);

      const thumb = document.createElement("img");
      thumb.alt = "";
      thumb.dataset.uri = item.uri;
      thumb.dataset.kind = item.kind;
      observer.observe(thumb);
      cell.appendChild(thumb);

      if (item.kind === "video") {
        const badge = document.createElement("span");
        badge.className = "gallery-video-badge";
        badge.textContent = "▶";
        cell.appendChild(badge);
      }

      if (alreadyUploaded) {
        // Marked, not hidden -- the user can still tap to select and
        // re-upload it if they genuinely want to (e.g. it changed on
        // the server, or they're not sure it actually made it).
        const uploadedBadge = document.createElement("span");
        uploadedBadge.className = "upload-already-uploaded-badge";
        uploadedBadge.textContent = "✓ Uploaded";
        cell.appendChild(uploadedBadge);
      }

      const check = document.createElement("span");
      check.className = "upload-thumb-check";
      check.textContent = "✓";
      cell.appendChild(check);

      cellEls.push(cell);
      cellByUri.set(item.uri, cell);
      els.mediaList.appendChild(cell);
    });
    wireGridDragSelect();
    updateUploadButton();
  }

  // Touch-drag-to-select: a plain tap toggles one cell, same as
  // before. Entering drag-select mode requires a LONG-PRESS first --
  // NOT just movement past a small threshold, which an earlier version
  // of this used and which broke normal scrolling entirely (any real
  // scroll swipe covers well more than a few pixels almost
  // immediately, so it was being hijacked into a selection every time
  // -- caught on-device testing). A long-press timer that movement
  // cancels is the same disambiguation Android's own multi-select
  // gesture uses system-wide: a quick swipe cancels the timer before
  // it ever fires, so scrolling is never intercepted at all; only a
  // deliberate press-and-hold commits to selection, and only THEN does
  // subsequent movement (still the same touch) paint additional cells,
  // additive-only -- it never deselects something already picked.
  // Wired once on the grid container itself (persists across
  // renderMediaList() rebuilds of its children) via a dataset flag
  // guard, not per-render.
  const LONG_PRESS_MS = 450;
  const MOVE_CANCEL_PX = 10;

  function wireGridDragSelect() {
    if (els.mediaList.dataset.dragWired) return;
    els.mediaList.dataset.dragWired = "1";
    let drag = null; // { active, cancelled, startX, startY, startIndex, timer }

    els.mediaList.addEventListener("touchstart", (e) => {
      const cell = e.target.closest(".upload-thumb-cell");
      if (!cell) return;
      const t = e.touches[0];
      const index = Number(cell.dataset.index);
      drag = { active: false, cancelled: false, startX: t.clientX, startY: t.clientY, startIndex: index, timer: null };
      drag.timer = setTimeout(() => {
        if (!drag || drag.cancelled) return;
        drag.active = true;
        setSelected(drag.startIndex, true);
      }, LONG_PRESS_MS);
    }, { passive: true });

    els.mediaList.addEventListener("touchmove", (e) => {
      if (!drag) return;
      const t = e.touches[0];
      if (!drag.active) {
        const dx = t.clientX - drag.startX, dy = t.clientY - drag.startY;
        if (Math.hypot(dx, dy) >= MOVE_CANCEL_PX) {
          // Real scroll intent -- cancel the pending long-press and
          // let the browser scroll normally. Don't touch this touch
          // sequence again.
          clearTimeout(drag.timer);
          drag.cancelled = true;
        }
        return;
      }
      // Long-press already fired -- this is a committed drag-select,
      // so take over from native scroll for the rest of this gesture.
      e.preventDefault();
      const el = document.elementFromPoint(t.clientX, t.clientY);
      const cell = el && el.closest(".upload-thumb-cell");
      if (cell) setSelected(Number(cell.dataset.index), true);
    }, { passive: false });

    els.mediaList.addEventListener("touchend", () => {
      if (!drag) return;
      clearTimeout(drag.timer);
      if (!drag.active && !drag.cancelled) toggleSelected(drag.startIndex);
      drag = null;
      updateSelectAllCheckboxState();
      updateUploadButton();
    });

    els.mediaList.addEventListener("touchcancel", () => {
      if (drag) clearTimeout(drag.timer);
      drag = null;
    });
  }

  function escapeHtml(s) {
    const div = document.createElement("div");
    div.textContent = s;
    return div.innerHTML;
  }

  function updateSelectAllCheckboxState() {
    const allSelected = mediaItems.length > 0 && mediaItems.every((m) => m.selected);
    els.selectAllCheckbox.checked = allSelected;
  }

  async function loadMediaList() {
    if (!PhotoAccess) {
      els.mediaCount.textContent = "Native plugin not available -- this only works in the built app, not a plain browser.";
      return;
    }
    els.mediaCount.textContent = "Loading...";
    try {
      const result = await PhotoAccess.listMedia({});
      // the plugin returns all images, then all videos; sort the
      // combined list newest first so videos appear among the photos by date
      // instead of below every photo (where they looked missing). The key is
      // the capture date (sortDateMs: DATE_TAKEN, else date added, else date
      // modified); dateAddedMs only if the plugin predates sortDateMs.
      const sortKey = (m) => m.sortDateMs || m.dateAddedMs || 0;
      mediaItems = (result.items || [])
        .map((item) => ({ ...item, selected: false }))
        .sort((a, b) => sortKey(b) - sortKey(a));
      renderMediaList();
    } catch (err) {
      els.mediaCount.textContent = "Failed to load media: " + (err && err.message ? err.message : String(err));
    }
  }

  async function renderUploadScreen() {
    if (!PhotoAccess) {
      showOnlyInUpload(els.uploadMainScreen);
      els.mediaCount.textContent = "Native plugin not available in this context.";
      return;
    }
    const { granted } = await PhotoAccess.checkMediaPermission();
    if (!granted) {
      showOnlyInUpload(els.permissionScreen);
      return;
    }
    showOnlyInUpload(els.uploadMainScreen);
    renderAutoState();
    await loadMediaList();
  }

  els.grantPermissionBtn.addEventListener("click", async () => {
    if (!PhotoAccess) return;
    const { granted } = await PhotoAccess.requestMediaPermission();
    if (granted) {
      showOnlyInUpload(els.uploadMainScreen);
      await loadMediaList();
    } else {
      els.permissionScreen.querySelector("p").textContent =
        "Permission was not granted. PixKul can't list or upload photos without it -- you can grant it from your phone's Settings > Apps > PixKul > Permissions.";
    }
  });

  els.selectAllCheckbox.addEventListener("change", () => {
    const checked = els.selectAllCheckbox.checked;
    mediaItems.forEach((m) => { m.selected = checked; });
    renderMediaList();
    updateSelectAllCheckboxState();
  });

  els.selectNewBtn.addEventListener("click", async () => {
    // "New" now genuinely means "not already confirmed uploaded" --
    // checked per-file against uploadedUris, not derived from a
    // timestamp cutoff that couldn't tell a skipped file apart from
    // an uploaded one.
    await loadMediaList();
    mediaItems.forEach((m) => { m.selected = !uploadedUris.has(m.uri); });
    renderMediaList();
    updateSelectAllCheckboxState();
  });

  els.refreshBtn.addEventListener("click", () => loadMediaList());

  // Upload Selected hands the chosen files to the shared upload job (one file at a time, with
  // Pause/Resume/Cancel); the job keeps going while other screens are open.
  els.uploadBtn.addEventListener("click", () => {
    const toUpload = mediaItems.filter((m) => m.selected);
    if (toUpload.length === 0 || !PhotoAccess) return;
    UploadJob.start("manual", toUpload);
    mediaItems.forEach((m) => { m.selected = false; });
    renderMediaList();
    updateSelectAllCheckboxState();
  });

  // Send new = every file on the phone not sent yet; Send again = every file (the computer
  // answers "already in your library" for files it has, and restores files that are in its Bin).
  els.sendNewBtn.addEventListener("click", async () => {
    if (!PhotoAccess) return;
    await loadMediaList();
    UploadJob.start("new", mediaItems.filter((m) => !UploadJob.isSent(m.uri)));
  });
  els.sendAgainBtn.addEventListener("click", async () => {
    if (!PhotoAccess) return;
    await loadMediaList();
    if (!mediaItems.length) return;
    const ok = window.confirm(`Send all ${mediaItems.length} photos and videos again? Files already on your computer are not added twice. Files in the computer's Bin are restored from the Bin.`);
    if (ok) UploadJob.start("again", mediaItems.slice());
  });
  els.uploadPauseBtn.addEventListener("click", () => {
    const st = UploadJob.snapshot().state;
    if (st === "paused") UploadJob.resume(); else UploadJob.pause();
  });
  els.uploadCancelBtn.addEventListener("click", () => UploadJob.cancel());
  els.uploadStatusLine.addEventListener("click", () => switchToScreen("upload"));

  // one renderer for the job's state, on the Upload screen and in the status line elsewhere.
  let progressHideTimer = null;
  function renderJobUi(snap) {
    const busy = ["running", "paused", "waiting-computer", "waiting-charger"].includes(snap.state);
    const label = snap.kind === "auto" ? "Automatic upload" : "Sending";
    let line;
    if (snap.state === "running") line = `${label}: ${Math.min(snap.done + 1, snap.total)} of ${snap.total}${snap.current ? ": " + snap.current : ""}`;
    else if (snap.state === "paused") line = `Paused at ${snap.done} of ${snap.total}. ${snap.message || ""}`;
    else if (snap.state === "waiting-computer" || snap.state === "waiting-charger") line = `${snap.done} of ${snap.total} sent. ${snap.message}`;
    else line = snap.message || "";

    if (busy || (snap.state === "done" && line)) {
      clearTimeout(progressHideTimer);
      els.uploadProgress.classList.remove("hidden");
      els.uploadProgressText.textContent = snap.state === "done" ? `✓ ${line}` : line;
      els.uploadProgressFill.style.width = snap.total ? `${Math.round((snap.done / snap.total) * 100)}%` : "100%";
      els.uploadPauseBtn.textContent = snap.state === "paused" ? "Resume" : "Pause";
      els.uploadPauseBtn.classList.toggle("hidden", !busy);
      els.uploadCancelBtn.classList.toggle("hidden", !busy);
      if (snap.state === "done") progressHideTimer = setTimeout(() => els.uploadProgress.classList.add("hidden"), 15000);
    } else {
      els.uploadProgress.classList.add("hidden");
    }
    const showLine = busy && currentScreen !== "upload" && !document.body.classList.contains("tv-mode");
    els.uploadStatusLine.classList.toggle("hidden", !showLine);
    if (showLine) els.uploadStatusLine.textContent = "⬆ " + line;
  }
  UploadJob.onChange(renderJobUi);
  UploadJob.onSent(markCellSent);

  // the one-time question, the first time automatic upload finds files to send.
  function askFirstUpload(notSent) {
    return new Promise((resolve) => {
      const n = notSent.length;
      document.getElementById("autoUploadPromptText").textContent =
        `${n} photo${n === 1 ? "" : "s"} and video${n === 1 ? "" : "s"} on this phone have not been sent to your PixKul computer yet. What should automatic upload send? From now on, new photos are sent by themselves while the app is open.`;
      document.getElementById("autoUploadAllBtn").textContent = `Send all ${n}`;
      const overlay = document.getElementById("autoUploadPrompt");
      const dateInput = document.getElementById("autoUploadFromDate");
      const done = (answer) => { overlay.classList.add("hidden"); resolve(answer); };
      document.getElementById("autoUploadAllBtn").onclick = () => done({ choice: "all" });
      document.getElementById("autoUploadNotNowBtn").onclick = () => done({ choice: "not-now" });
      document.getElementById("autoUploadFromBtn").onclick = () => {
        if (!dateInput.value) { dateInput.focus(); return; }
        done({ choice: "from", fromMs: new Date(dateInput.value + "T00:00:00").getTime() });
      };
      overlay.classList.remove("hidden");
    });
  }

  // checked when the app opens, when it comes back to the front (at most once a minute), and
  // when the switch is turned on in Configuration (window.pixkulAutoUploadCheck).
  let lastAutoCheckAt = 0;
  async function autoUploadCheck(force) {
    if (!force && Date.now() - lastAutoCheckAt < 60000) return;
    lastAutoCheckAt = Date.now();
    const result = await UploadJob.maybeAutoStart(askFirstUpload);
    renderAutoState();
    return result;
  }
  window.pixkulAutoUploadCheck = () => autoUploadCheck(true);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") autoUploadCheck(false);
  });
  setTimeout(() => autoUploadCheck(true), 2500); // after TV-mode detection has had time to run

  // one line on the Upload screen saying whether automatic upload is on.
  async function renderAutoState() {
    const on = await UploadJob.readAutoFlag();
    els.uploadAutoState.textContent = on === null ? ""
      : on ? "Automatic upload is on (More > Configuration, or the computer's Configuration page)."
           : "Automatic upload is off. Switch it on in More > Configuration.";
  }

  // ==================================================================
  // Settings panel -- shared across every screen
  // ==================================================================

  els.settingsBtn.addEventListener("click", () => {
    els.serverUrlInput.value = getServerUrl();
    els.settingsStatus.textContent = "";
    els.settingsPanel.classList.remove("hidden");
  });

  els.goToSettingsBtn.addEventListener("click", () => {
    els.serverUrlInput.value = getServerUrl();
    els.settingsPanel.classList.remove("hidden");
  });

  // Settings is a proper full-screen modal overlay (like every other
  // overlay in this app) rather than an in-flow panel -- it used to
  // sit between the topbar and #screenHost in normal document flow,
  // but #screenHost is position:fixed with a hardcoded top offset
  // that never accounted for the panel's own height, so opening it
  // visually collided with whatever tab was open underneath instead
  // of cleanly covering it. Close via the ✕ button or tapping the
  // dimmed backdrop, same as every other overlay's pattern.
  document.getElementById("settingsCloseBtn").addEventListener("click", () => {
    els.settingsPanel.classList.add("hidden");
  });
  els.settingsPanel.addEventListener("click", (e) => {
    if (e.target === els.settingsPanel) els.settingsPanel.classList.add("hidden");
  });

  els.testConnectionBtn.addEventListener("click", async () => {
    const url = els.serverUrlInput.value.trim();
    if (!url) {
      els.settingsStatus.textContent = "Enter a server address first.";
      return;
    }
    els.settingsStatus.textContent = "Testing...";
    try {
      const r = await fetch(url.replace(/\/$/, "") + "/api/network-info", { method: "GET" });
      if (r.ok) {
        els.settingsStatus.textContent = "✓ Connected successfully.";
      } else {
        els.settingsStatus.textContent = `Server responded but with an error (HTTP ${r.status}).`;
      }
    } catch (err) {
      els.settingsStatus.textContent = "✕ Could not reach that address. Check the IP/port and that both devices are on the same WiFi.";
    }
  });

  // ==================================================================
  // connect by scanning the QR code on the PixKul computer
  // ==================================================================
  const QrScan = window.Capacitor && window.Capacitor.Plugins ? window.Capacitor.Plugins.QrScan : null;

  // Local network only: a QR (or link) pointing anywhere else is refused.
  function isLocalAddress(host) {
    const h = (host || "").toLowerCase();
    if (h.endsWith(".local")) return true;
    const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return false;
    const [a, b] = [Number(m[1]), Number(m[2])];
    if ([m[1], m[2], m[3], m[4]].some((x) => Number(x) > 255)) return false;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }

  // Returns {url, alt} or {error}. Only pixkul://connect?url=...&alt=...&v=1 is accepted.
  function parsePixkulQr(text) {
    const t = (text || "").trim();
    if (!/^pixkul:\/\/connect\?/i.test(t)) return { error: "That is not a PixKul QR code." };
    const params = new URLSearchParams(t.slice(t.indexOf("?") + 1));
    const check = (raw) => {
      if (!raw) return null;
      let u;
      try { u = new URL(raw); } catch (e) { return null; }
      if (u.protocol !== "http:" || !isLocalAddress(u.hostname) || u.username || u.password) return null;
      return `${u.protocol}//${u.host}`;
    };
    const url = check(params.get("url"));
    const alt = check(params.get("alt"));
    if (!url && !alt) return { error: "This QR code does not point to a computer on your home network, so it was not used." };
    return { url: url || alt, alt: url ? alt : null };
  }

  async function testServer(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const r = await fetch(url + "/api/network-info", { method: "GET", signal: ctrl.signal });
      return r.ok;
    } catch (e) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function connectFromQr(text) {
    els.settingsPanel.classList.remove("hidden");
    const parsed = parsePixkulQr(text);
    if (parsed.error) {
      els.settingsStatus.textContent = "✕ " + parsed.error;
      return false;
    }
    els.serverUrlInput.value = parsed.url;
    els.settingsStatus.textContent = "Testing " + parsed.url + " ...";
    let good = (await testServer(parsed.url)) ? parsed.url : null;
    if (!good && parsed.alt) {
      els.settingsStatus.textContent = "Testing " + parsed.alt + " ...";
      if (await testServer(parsed.alt)) good = parsed.alt;
    }
    if (!good) {
      els.settingsStatus.textContent = "✕ Could not reach the computer in the QR code. Check that the phone is on the same WiFi. Nothing was saved.";
      return false;
    }
    els.serverUrlInput.value = good;
    setServerUrl(good);
    els.settingsStatus.textContent = "✓ Connected to " + good + " and saved.";
    setTimeout(() => els.settingsPanel.classList.add("hidden"), 1200);
    await renderCurrentScreen();
    return true;
  }

  async function scanQr() {
    els.settingsPanel.classList.remove("hidden");
    // TV uses manual entry only (the buttons are hidden there by styles.css; this guards any other caller).
    if (document.body.classList.contains("tv-mode")) {
      els.settingsStatus.textContent = "On a TV, type the address shown on the computer.";
      return;
    }
    if (!QrScan) {
      els.settingsStatus.textContent = "Scanning is not available here. Type the address shown on the computer instead.";
      return;
    }
    try {
      const r = await QrScan.scan();
      if (r.noCamera) {
        els.settingsStatus.textContent = "This device has no camera. Type the address shown on the computer instead.";
      } else if (r.permissionDenied) {
        els.settingsStatus.textContent = "Camera permission was not given, so the QR code cannot be read. You can type the address instead.";
      } else if (r.cancelled) {
        els.settingsStatus.textContent = "";
      } else {
        await connectFromQr(r.text);
      }
    } catch (e) {
      els.settingsStatus.textContent = "✕ Scanning failed: " + (e && e.message ? e.message : e);
    }
  }

  els.scanQrBtn.addEventListener("click", () => { els.settingsStatus.textContent = ""; scanQr(); });
  els.noServerScanQrBtn.addEventListener("click", () => { els.serverUrlInput.value = getServerUrl(); els.settingsStatus.textContent = ""; scanQr(); });
  if (QrScan) {
    // A pixkul://connect link from the phone's camera app: while the app is open, and the one that started it.
    QrScan.addListener("pixkulLink", (ev) => { if (ev && ev.link) QrScan.takePendingLink().then(() => connectFromQr(ev.link)); });
    QrScan.takePendingLink().then((r) => { if (r && r.link) connectFromQr(r.link); }).catch(() => {});
  }
  window.PixKulQr = { parsePixkulQr, isLocalAddress }; // for checks in WebView DevTools / tests

  els.saveSettingsBtn.addEventListener("click", async () => {
    const url = els.serverUrlInput.value.trim();
    if (!url) {
      els.settingsStatus.textContent = "Enter a server address first.";
      return;
    }
    setServerUrl(url);
    els.settingsPanel.classList.add("hidden");
    await renderCurrentScreen();
  });

  // ==================================================================
  // Screen router
  // ==================================================================

  const SCREEN_TITLES = { gallery: "Gallery", people: "People", upload: "Upload", places: "Places", more: "More", familytree: "Family Tree", memories: "Memories" };
  let currentScreen = "gallery";

  async function renderCurrentScreen() {
    if (!getServerUrl()) {
      els.screenHost.classList.add("hidden");
      els.noServerScreen.classList.remove("hidden");
      return;
    }
    els.noServerScreen.classList.add("hidden");
    els.screenHost.classList.remove("hidden");

    if (currentScreen === "upload") {
      await renderUploadScreen();
      return;
    }
    if (currentScreen === "gallery" && window.GalleryScreen) {
      await window.GalleryScreen.render(document.getElementById("screen-gallery"));
      return;
    }
    if (currentScreen === "people" && window.PeopleScreen) {
      await window.PeopleScreen.render(document.getElementById("screen-people"));
      return;
    }
    if (currentScreen === "places" && window.PlacesScreen) {
      await window.PlacesScreen.render(document.getElementById("screen-places"));
      return;
    }
    if (currentScreen === "more" && window.MoreScreen) {
      await window.MoreScreen.render(document.getElementById("screen-more"));
      return;
    }
    // TV-only destinations (see index.html's #tvNav) -- both rendered
    // directly into their own top-level container instead of through
    // More's own touch-oriented tile grid (Duplicates/Configuration
    // remain out of scope for the TV variant entirely). Family Tree no
    // longer has its own #tvNav tab (replaced by Memories -- most TV
    // users browse Gallery and play a Memory, not build a family tree)
    // but still needs this route: it stays reachable via a photo's own
    // 🌳 person-tag tap. Both *Screen.render() calls are the exact same
    // functions More.js already calls for the phone -- they only care
    // about the container they're handed, not which screen owns it.
    if (currentScreen === "familytree" && window.FamilyTreeScreen) {
      await window.FamilyTreeScreen.render(document.getElementById("screen-familytree"));
      return;
    }
    if (currentScreen === "memories" && window.MemoriesScreen) {
      await window.MemoriesScreen.render(document.getElementById("screen-memories"));
      return;
    }
    // Fallback -- a plain placeholder rather than a blank screen, so
    // tapping a tab that isn't wired up yet still gives an honest,
    // visible answer.
    const container = document.getElementById(`screen-${currentScreen}`);
    if (container) {
      container.innerHTML = '<div class="center-screen"><p>This screen is being built next.</p></div>';
    }
  }

  function switchToScreen(name) {
    currentScreen = name;
    document.querySelectorAll(".screen").forEach((el) => {
      el.classList.toggle("hidden", el.id !== `screen-${name}`);
    });
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.screen === name);
    });
    els.screenTitle.textContent = SCREEN_TITLES[name] || "";
    renderJobUi(UploadJob.snapshot()); // status line only off the Upload screen
    renderCurrentScreen();
  }

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchToScreen(btn.dataset.screen));
  });

  // Cross-screen navigation hook: Family Tree lives under the More
  // grid, not its own bottom-nav tab, so People's "view in Family
  // Tree" button (and anything else that wants to drill into it) goes
  // through the router here rather than importing More/FamilyTree's
  // internals directly.
  window.navigateToFamilyTree = function (personId) {
    switchToScreen("more");
    if (window.MoreScreen && window.MoreScreen.openFamilyTreeFor) {
      window.MoreScreen.openFamilyTreeFor(personId);
    }
  };

  // Tapping a person's name tag on a photo (Gallery's grid tag, or the
  // lightbox's person-tag row / faces filmstrip) jumps to People with
  // that person's own edit card already open, per the user's explicit
  // spec for this -- a deliberate mobile-specific choice, not a port
  // of the desktop web app's own equivalent behavior (which instead
  // just populates its search box with that person's name; checked
  // directly in PersonLabel.jsx before building this, not guessed).
  window.navigateToPerson = function (personId) {
    switchToScreen("people");
    if (window.PeopleScreen && window.PeopleScreen.openPersonEdit) {
      window.PeopleScreen.openPersonEdit(personId);
    }
  };

  // ==================================================================
  // Cross-screen navigation history -- a plain stack of "how to get
  // back to where I was" closures, pushed right before each jump in
  // the Gallery -> People -> Family Tree drilldown chain (a photo's
  // face tag -> that person's card -> their family tree). The back
  // button in the topbar (hidden whenever the stack is empty) pops and
  // runs the most recent one, so repeated taps walk back through the
  // exact chain the user took, ending at the specific starting photo
  // -- not just "back to the Gallery tab" in general.
  // ==================================================================

  const navReturnStack = [];

  function updateNavBackVisibility() {
    els.navBackBtn.classList.toggle("hidden", navReturnStack.length === 0);
  }

  window.pushNavReturn = function (restoreFn) {
    navReturnStack.push(restoreFn);
    updateNavBackVisibility();
  };

  els.navBackBtn.addEventListener("click", () => {
    const restoreFn = navReturnStack.pop();
    updateNavBackVisibility();
    if (restoreFn) restoreFn();
  });

  // ==================================================================
  // "Open original" -- shared by every viewer that shows the
  // button (Gallery's lightbox, the Map's photo viewer). Opens the
  // saved server's /api/media/{id} in the phone's own browser/viewer
  // through an explicit Android Intent (PhotoAccess.openExternal),
  // instead of relying on the WebView handing a window.location change
  // to the system browser (the older route, still the fallback
  // when the plugin is missing, e.g. src/ served in a desktop browser).
  // ==================================================================

  let openOriginalAvailable = null; // cached Promise<boolean>
  window.canOpenOriginal = function () {
    if (!window.PixKulAPI || !window.PixKulAPI.getServerUrl()) return Promise.resolve(false); // not cached: URL may be set later
    if (!openOriginalAvailable) {
      openOriginalAvailable = (async () => {
        if (!PhotoAccess || !PhotoAccess.canOpenExternal) return true; // no plugin: old navigation route
        try {
          const r = await PhotoAccess.canOpenExternal({ url: window.PixKulAPI.mediaUrl(0) });
          return !!(r && r.available);
        } catch (err) {
          return false;
        }
      })();
    }
    return openOriginalAvailable;
  };

  // returns a cancel function. A video whose playback copy is
  // still being made (/api/media answers 202 "preparing") is
  // opened only once it is ready, with onNote() telling the user why it
  // waits; the caller cancels on close/navigation so a browser never
  // pops up after the user has left that photo.
  window.openOriginalMedia = function (fileId, isVideo, onNote) {
    const note = onNote || (() => {});
    // always the original file, even when an enhanced version is shown.
    const url = window.PixKulAPI.originalMediaUrl(fileId);
    const launch = async () => {
      note("");
      if (PhotoAccess && PhotoAccess.openExternal) {
        try {
          await PhotoAccess.openExternal({ url });
        } catch (err) {
          note(`Couldn't open the original: ${err.message}`);
        }
        return;
      }
      window.location.href = url;
    };
    if (!isVideo) {
      launch();
      return () => {};
    }
    let opened = false;
    return window.PixKulAPI.whenPlayable(fileId, (st) => {
      if (st === "preparing") note("Preparing this video... it opens when ready.");
      else if (st === "failed") note("This video can't be prepared for playback.");
      else if (!opened) { opened = true; launch(); }
    });
  };

  // Exposed so other screens' own "go back to X" closures can switch
  // tabs without each one re-implementing the router.
  window.switchToScreen = switchToScreen;

  // Gallery's own multi-select mode ("Send N to Memories") hands its
  // selected items off to the Memory Configurator this way -- Memories
  // lives under the More grid, same routing pattern as Family Tree/
  // People above.
  window.navigateToMemoriesConfigurator = function (items) {
    switchToScreen("more");
    if (window.MoreScreen && window.MoreScreen.openMemoriesWithSelection) {
      window.MoreScreen.openMemoriesWithSelection(items);
    }
  };

  // ---- Bottom nav height, measured not guessed ----
  //
  // #screenHost's own CSS used to size its bottom edge against a
  // hardcoded pixel guess for .bottom-nav's rendered height. Close, but
  // not exact on every device -- the shortfall meant #screenHost's box
  // quietly extended a few pixels UNDER the real nav bar. Reported
  // directly: Gallery's year-jump panel, scrolled all the way to its
  // last entry, put a real button in exactly that sliver -- the nav
  // bar (painted on top, being a later position:fixed sibling in the
  // DOM) visually and functionally covered it, so the last year was
  // visible but tapping it hit the nav's "More" button underneath
  // instead. Fixed by measuring the nav bar's actual rendered height
  // directly via getBoundingClientRect() and feeding it to #screenHost
  // as a CSS custom property, rather than trying to guess a different
  // hardcoded number that would only be exactly as fragile on some
  // other device/font-scale setting.
  function updateBottomNavHeight() {
    // TV mode swaps out .bottom-nav for #tvNav entirely (see tv-nav.js
    // + styles.css's .tv-mode rules) rather than restyling the same
    // element -- measuring whichever one is ACTUALLY visible matters
    // here, not just "the bottom nav" by name: a hidden element's own
    // getBoundingClientRect().height is always 0, and #screenHost's
    // own bottom offset reads this same custom property, so measuring
    // the wrong (hidden) nav would leave #screenHost extending all the
    // way under whichever real nav bar is actually showing.
    const nav = document.body.classList.contains("tv-mode")
      ? document.getElementById("tvNav")
      : document.querySelector(".bottom-nav");
    if (!nav) return;
    document.documentElement.style.setProperty("--bottom-nav-height", `${nav.getBoundingClientRect().height}px`);
  }
  updateBottomNavHeight();
  window.addEventListener("resize", updateBottomNavHeight);
  // TV-mode detection (tv-nav.js) finishes asynchronously, after this
  // script's own initial updateBottomNavHeight() call already measured
  // whatever nav bar was visible at that point (always .bottom-nav,
  // since .tv-mode isn't applied to <body> yet) -- re-measure once
  // detection actually resolves, in case the answer was "yes" and the
  // nav bar just swapped out from under that first measurement.
  window.addEventListener("tvModeDetected", updateBottomNavHeight);

  // ---- Hardware/remote Back button ----
  //
  // Real bug found live on the Android TV emulator while testing D-pad
  // navigation (see CLAUDE.md's TV section): pressing the remote's Back
  // button while Gallery's lightbox was open didn't close the lightbox
  // -- it exited the whole app straight to the TV's home launcher. Root
  // cause: this app never overrode Android's default back behavior
  // anywhere (checked directly -- no onBackPressed in MainActivity.java,
  // no backbutton/back-button handling in any screen's JS), and this
  // app's screens are a single-page app that never pushes real browser
  // history entries for an overlay opening -- so the WebView's own
  // "go back in history" has nothing to go back to, and Android's
  // default (finish the Activity) wins immediately. On a phone this is
  // a minor, easy-to-miss gap since users close overlays by tapping
  // their own X button; on a TV, the remote's Back button is the
  // primary, expected way to dismiss any overlay, since there's no
  // touch/tap at all.
  //
  // MainActivity.java's onBackPressed() now evaluates
  // window.handleHardwareBack() before doing anything else, and only
  // falls through to the normal exit-the-app behavior if this returns
  // false. Every overlay this function knows about is one of this
  // app's existing full-screen `position:fixed` overlays, each already
  // created/removed via a plain `element.remove()` by its own screen
  // module (see CLAUDE.md's cross-screen navigation note on this
  // pattern) -- closing one here means finding its real close button
  // and clicking it, not reimplementing that screen's own close logic
  // (which may also reset other state, like the lightbox's own
  // currentIndex) a second time here.
  window.handleHardwareBack = function () {
    // A video in fullscreen (the lightbox's, via its native controls) is
    // the topmost thing on screen, so Back leaves fullscreen FIRST and
    // consumes the press. Without this, Back fell straight through to
    // closing the lightbox underneath, which removes the <video> from
    // the DOM and drags fullscreen down with it -- one press closing two
    // levels at once. (Verified on a real device: fullscreenElement was
    // VIDEO, one Back later both fullscreen and the lightbox were gone.)
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      return true;
    }
    const closeSelectors = [
      "#voiceOverlay .voice-overlay-close",
      // Slideshow's own close target differs by state (only one of
      // these three exists in the DOM at once -- see
      // renderSlideshowBody() in gallery.js): the loading/error state's
      // plain ✕, the actively-playing state's "✕ Exit" control, and the
      // finished screen's own "Close" button.
      "#gallerySlideshowOverlay .slideshow-close-btn",
      "#gallerySlideshowOverlay .slideshow-exit-btn",
      "#gallerySlideshowOverlay #slideshowCloseBtn2",
      "#galleryLightbox .lightbox-location-edit-close",
      "#galleryLightbox .lightbox-date-edit-close",
      "#galleryLightbox .lightbox-close",
      // the Map's pin sheet. Closing it never touches the map, so
      // zoom, centre and the @/# search stay as they were. the Map's
      // photos open in #galleryLightbox (above), so Back closes the viewer
      // first, then the sheet; the old #placesPhotoViewer entry is gone.
      "#placesLocationSheet .places-sheet-close",
      "#smartQueryOverlay #smartQueryCloseBtn",
      "#binOverlay #binCloseBtn",
      "#familyTreeBadgeOverlay .family-tree-badge-close",
    ];
    for (const sel of closeSelectors) {
      const btn = document.querySelector(sel);
      if (btn) {
        btn.click();
        return true;
      }
    }
    if (els.settingsPanel && !els.settingsPanel.classList.contains("hidden")) {
      document.getElementById("settingsCloseBtn").click();
      return true;
    }
    // The global cross-screen nav-return stack (see Architecture in
    // CLAUDE.md) -- its own topbar button is only ever shown when
    // there's a real hop to walk back through, so reusing that same
    // visibility check and clicking its real button (rather than
    // reaching into navReturnStack directly) keeps this in sync with
    // whatever that button's own click handler already does.
    if (els.navBackBtn && !els.navBackBtn.classList.contains("hidden")) {
      els.navBackBtn.click();
      return true;
    }
    return false;
  };

  // ---- Startup ----
  switchToScreen("gallery");
})();
