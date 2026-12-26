// Configuration screen -- grouped iOS/Android-style settings list.
// Lives under the More grid, not the bottom nav -- rendered into a
// container more.js owns and hands to
// window.ConfigurationScreen.render(container).
//
// The routes and response shapes are in the "Configuration" section of api-pixkul.js.
//
// Repository paths and the Input Directory path are SERVER-side
// filesystem paths (the machine running PixKul), not paths on this
// phone -- typed as free text here rather than a directory browser
// (the backend has a GET /api/config/browse for that, not wired up
// here to keep this screen's scope contained). Meaningful at all only
// because this is a self-hosted server the user administers
// themselves.
//
// Debug log rows show filename/date/size and can be deleted, but
// there's no "view contents" here -- reading a log's text is easy
// enough over fetch, but downloading/sharing it off the phone would
// need Capacitor's Filesystem/Share plugins, which is out of scope
// for this JS-only screen.
//
// The real Configuration tab (per background_jobs.py's own comments)
// polls processing/rescan status via a manual Refresh button, not
// auto-polling or websockets -- matched here deliberately, not an
// oversight.

(function () {
  "use strict";

  const state = {
    tier: null,
    repositories: [],
    unhealthyById: {},
    inputDirectory: null,
    processingStatus: null,
    rescanStatus: null,
    slideshowSeconds: null,
    maxFilesPerMemory: null,
    showThumbnailTags: null,
    faceDetectionSize: null,
    faceDetectionChoices: [],
    videoFaces: null,   // { frames, choices, default, seconds_per_frame } or null (older computer)
    videoRescan: null,  // status of the library video re-scan, or null
    debugMode: null,
    debugLogs: [],
  };

  let containerEl = null;
  let initialized = false;

  // this app's version. A constant because @capacitor/app (the plugin
  // that could read versionName at runtime) is not a dependency here; it must
  // equal versionName in android/app/build.gradle.
  const APP_VERSION = "1.06"; // app released with desktop 1.06

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  function formatBytes(n) {
    if (n == null) return "";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    return (n / (1024 * 1024)).toFixed(1) + " MB";
  }

  function setStatus(msg) {
    const el = containerEl.querySelector("#configGlobalStatus");
    if (el) el.textContent = msg || "";
  }

  async function loadAll() {
    const [repoResult, healthResult, inputDirResult, processingStatus, rescanStatus,
      slideshowResult, tagsResult, faceSizeResult, debugModeResult, debugLogsResult, tierResult, maxFilesResult] = await Promise.all([
      window.PixKulAPI.fetchRepositories(),
      window.PixKulAPI.fetchRepositoryHealth(),
      window.PixKulAPI.fetchInputDirectory(),
      window.PixKulAPI.fetchProcessingStatus(),
      window.PixKulAPI.fetchRescanZeroFacesStatus(),
      window.PixKulAPI.fetchSlideshowDuration(),
      window.PixKulAPI.fetchShowThumbnailTags(),
      window.PixKulAPI.fetchFaceDetectionSize(),
      window.PixKulAPI.fetchDebugMode(),
      window.PixKulAPI.fetchDebugLogs(),
      // A failure here shouldn't break the rest of Configuration --
      // falls back to state.tier staying null, which renderAddRepoHost()
      // treats as "don't gate" (a transient tier-check failure should
      // never wrongly block a real Pro user from their own feature).
      window.PixKulAPI.fetchTier().catch(() => null),
      // Same isolation as the tier lookup above: an older server with no
      // such route shouldn't take the whole Configuration screen down.
      window.PixKulAPI.fetchMaxFilesPerMemory().catch(() => null),
    ]);
    // separate and isolated, so an older computer without these routes changes nothing else.
    [state.videoFaces, state.videoRescan] = await Promise.all([
      window.PixKulAPI.fetchVideoFaceFrames().catch(() => null),
      window.PixKulAPI.fetchVideoRescanStatus().catch(() => null),
    ]);
    state.repositories = repoResult.repositories || [];
    state.unhealthyById = {};
    (healthResult.unhealthy || []).forEach((r) => { state.unhealthyById[r.id] = r.reason; });
    state.inputDirectory = inputDirResult.path;
    state.processingStatus = processingStatus;
    state.rescanStatus = rescanStatus;
    state.slideshowSeconds = slideshowResult.seconds;
    state.showThumbnailTags = !!tagsResult.enabled;
    state.faceDetectionSize = faceSizeResult.size;
    state.faceDetectionChoices = faceSizeResult.choices || [];
    state.debugMode = !!debugModeResult.enabled;
    state.debugLogs = debugLogsResult.logs || [];
    state.tier = tierResult ? tierResult.tier : null;
    state.maxFilesPerMemory = maxFilesResult ? maxFilesResult.value : null;

    renderRepoList();
    renderAddRepoHost();
    renderInputDir();
    renderProcessingStatus();
    renderRescanStatus();
    containerEl.querySelector("#configShowTagsToggle").checked = state.showThumbnailTags;
    containerEl.querySelector("#configSlideshowInput").value = state.slideshowSeconds;
    containerEl.querySelector("#configMaxFilesInput").value = state.maxFilesPerMemory == null ? "" : state.maxFilesPerMemory;
    renderFaceSizeSelect();
    renderVideoFaces();
    containerEl.querySelector("#configDebugModeToggle").checked = state.debugMode;
    renderDebugLogs();
  }

  // ---- Repositories ----

  // Tier-aware messaging (matches what was just built on desktop) --
  // the actual gating already lives entirely server-side (adding a
  // second repository on Free already fails there); this is purely
  // about not letting a Free-tier user tap "Add repository" and hit a
  // server error with no explanation. Only gates a SECOND repository --
  // a Free-tier user with zero repositories yet still gets the normal
  // add form, since they need to be able to add their first one.
  function renderAddRepoHost() {
    const host = containerEl.querySelector("#configAddRepoHost");
    if (!host) return;
    if (state.tier === "free" && state.repositories.length > 0) {
      host.innerHTML = `
        <div class="config-row">
          <div class="config-row-label muted">Adding a second repository is a Pro feature. Your first repository stays fully available on Free.</div>
        </div>
      `;
      return;
    }
    host.innerHTML = `
      <div class="people-name-input-wrap" style="margin-bottom:6px;">
        <input id="configRepoPathInput" class="people-name-input" placeholder="Server path, e.g. /mnt/photos" autocomplete="off" data-tv-focusable tabindex="0" />
      </div>
      <div class="people-name-input-wrap" style="margin-bottom:6px;">
        <input id="configRepoLabelInput" class="people-name-input" placeholder="Label (optional)" autocomplete="off" data-tv-focusable tabindex="0" />
      </div>
      <button id="configAddRepoBtn" class="primary" data-tv-focusable tabindex="0">Add repository</button>
      <div id="configRepoStatus" class="status-text"></div>
    `;
    host.querySelector("#configAddRepoBtn").addEventListener("click", addRepo);
  }

  function renderRepoList() {
    const host = containerEl.querySelector("#configRepoList");
    if (state.repositories.length === 0) {
      host.innerHTML = '<div class="config-row"><div class="config-row-label muted">No repositories registered yet.</div></div>';
      return;
    }
    host.innerHTML = state.repositories.map((r) => {
      const reason = state.unhealthyById[r.id];
      return `
        <div class="config-row" data-repo-id="${r.id}">
          <div style="min-width:0; flex:1;">
            <div class="config-row-label">${escapeHtml(r.label || r.path)} ${r.is_active ? "&middot; <span style=\"color:#6fb3f0;\">active</span>" : ""}</div>
            <div class="config-row-sub" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(r.path)}</div>
            ${reason ? `<div class="config-row-sub" style="color:#e74c3c;">${reason === "missing" ? "Path no longer exists" : "Path is read-only"}</div>` : ""}
          </div>
          <div class="settings-row">
            ${r.is_active ? "" : `<button class="config-repo-activate-btn" data-repo-id="${r.id}">Activate</button>`}
            <button class="duplicate-delete-btn config-repo-delete-btn" data-repo-id="${r.id}">Delete</button>
          </div>
        </div>
      `;
    }).join("");
    host.querySelectorAll(".config-repo-activate-btn").forEach((btn) => {
      btn.addEventListener("click", () => activateRepo(Number(btn.dataset.repoId)));
    });
    host.querySelectorAll(".config-repo-delete-btn").forEach((btn) => {
      btn.addEventListener("click", () => deleteRepo(Number(btn.dataset.repoId)));
    });
  }

  async function activateRepo(repoId) {
    setStatus("Activating...");
    try {
      const result = await window.PixKulAPI.activateRepository(repoId);
      setStatus(result.note || "Activated.");
      const repoResult = await window.PixKulAPI.fetchRepositories();
      state.repositories = repoResult.repositories || [];
      renderRepoList();
    } catch (err) {
      setStatus(`Couldn't activate: ${err.message}`);
    }
  }

  async function deleteRepo(repoId) {
    const repo = state.repositories.find((r) => r.id === repoId);
    if (!repo) return;
    const alsoDeleteFiles = state.unhealthyById[repoId] === "missing" &&
      window.confirm(`"${repo.path}" no longer exists on disk. Also delete every photo/face/memory record that was under it? This can't be undone.`);
    if (!window.confirm(`Remove repository "${repo.label || repo.path}"?`)) return;
    setStatus("Deleting...");
    try {
      await window.PixKulAPI.deleteRepository(repoId, alsoDeleteFiles);
      state.repositories = state.repositories.filter((r) => r.id !== repoId);
      renderRepoList();
      renderAddRepoHost(); // dropping back to 0 repos un-gates the add form on Free
      setStatus("Repository removed.");
    } catch (err) {
      setStatus(`Couldn't delete: ${err.message}`);
    }
  }

  async function addRepo() {
    const pathInput = containerEl.querySelector("#configRepoPathInput");
    const labelInput = containerEl.querySelector("#configRepoLabelInput");
    const statusEl = containerEl.querySelector("#configRepoStatus");
    const path = pathInput.value.trim();
    if (!path) {
      statusEl.textContent = "Enter a server-side path first.";
      return;
    }
    statusEl.textContent = "Adding...";
    try {
      const result = await window.PixKulAPI.addRepository(path, labelInput.value.trim());
      if (result.status === "already_registered") {
        statusEl.textContent = "That path is already registered.";
      } else {
        statusEl.textContent = "Added.";
        pathInput.value = "";
        labelInput.value = "";
      }
      const repoResult = await window.PixKulAPI.fetchRepositories();
      state.repositories = repoResult.repositories || [];
      renderRepoList();
      renderAddRepoHost(); // now at 1 repo -- gates immediately on Free, no re-visit needed
    } catch (err) {
      statusEl.textContent = `Couldn't add: ${err.message}`;
    }
  }

  // ---- Input directory ----

  function renderInputDir() {
    containerEl.querySelector("#configInputDirValue").textContent = state.inputDirectory || "Not set";
  }

  async function saveInputDir() {
    const input = containerEl.querySelector("#configInputDirInput");
    const statusEl = containerEl.querySelector("#configInputDirStatus");
    const path = input.value.trim();
    if (!path) {
      statusEl.textContent = "Enter a path first.";
      return;
    }
    statusEl.textContent = "Saving...";
    try {
      const result = await window.PixKulAPI.setInputDirectory(path);
      state.inputDirectory = result.path;
      renderInputDir();
      input.value = "";
      statusEl.textContent = "Saved.";
    } catch (err) {
      statusEl.textContent = `Couldn't save: ${err.message}`;
    }
  }

  // ---- Processing ----

  function renderProcessingStatus() {
    const s = state.processingStatus;
    const el = containerEl.querySelector("#configProcessingStatusValue");
    if (!s) { el.textContent = ""; return; }
    if (s.status === "idle") el.textContent = "Idle";
    else if (s.status === "running") el.textContent = `Running: ${s.stage || ""} (${s.count_this_stage}/${s.total_files})`;
    else if (s.status === "done") el.textContent = "Done";
    else if (s.status === "error") el.textContent = `Error: ${s.error || "unknown"}`;
    else el.textContent = s.status;
  }

  async function refreshProcessingStatus() {
    try {
      state.processingStatus = await window.PixKulAPI.fetchProcessingStatus();
      renderProcessingStatus();
    } catch (err) {
      setStatus(`Couldn't refresh: ${err.message}`);
    }
  }

  async function startProcessing() {
    setStatus("Starting...");
    try {
      const result = await window.PixKulAPI.startProcessing();
      setStatus(result.status === "already_running" ? "Already running." : "Started.");
      await refreshProcessingStatus();
    } catch (err) {
      setStatus(`Couldn't start: ${err.message}`);
    }
  }

  function renderRescanStatus() {
    const s = state.rescanStatus;
    const el = containerEl.querySelector("#configRescanStatusValue");
    if (!s) { el.textContent = ""; return; }
    el.textContent = s.status || "";
  }

  async function startRescan() {
    setStatus("Starting rescan...");
    try {
      const result = await window.PixKulAPI.rescanZeroFaces();
      setStatus(result.status === "already_running" ? "A rescan is already running." : "Rescan started.");
      state.rescanStatus = await window.PixKulAPI.fetchRescanZeroFacesStatus();
      renderRescanStatus();
    } catch (err) {
      setStatus(`Couldn't start rescan: ${err.message}`);
    }
  }

  function closeErrorsOverlay() {
    const existing = document.getElementById("configErrorsOverlay");
    if (existing) existing.remove();
  }

  async function openErrorsSummary() {
    closeErrorsOverlay();
    const overlay = document.createElement("div");
    overlay.id = "configErrorsOverlay";
    overlay.className = "people-edit-overlay";
    overlay.innerHTML = `
      <div class="people-edit-card">
        <div class="people-edit-header">
          <div style="flex:1;"><strong>Processing errors</strong></div>
          <button class="icon-btn config-errors-close" title="Close">✕</button>
        </div>
        <div class="people-edit-body">
          <div id="configErrorsBody" class="center-screen"><p>Loading...</p></div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector(".config-errors-close").addEventListener("click", closeErrorsOverlay);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeErrorsOverlay(); });

    const bodyEl = overlay.querySelector("#configErrorsBody");
    try {
      const summary = await window.PixKulAPI.fetchErrorsSummary();
      if (summary.total_errors === 0) {
        bodyEl.innerHTML = '<div class="center-screen"><p>No files are currently in an error state.</p></div>';
        return;
      }
      bodyEl.className = "";
      bodyEl.innerHTML = `<p class="muted">${summary.total_errors} file(s) in error, grouped by message:</p>` +
        summary.breakdown.map((g) => `
          <div class="config-row" style="flex-direction:column; align-items:flex-start;">
            <div class="config-row-label">${escapeHtml(g.error_message || "(no message)")} &middot; ${g.count}</div>
            ${g.sample_paths.map((p) => `<div class="config-row-sub" style="word-break:break-all;">${escapeHtml(p)}</div>`).join("")}
          </div>
        `).join("");
    } catch (err) {
      bodyEl.innerHTML = `<div class="center-screen"><p>Couldn't load: ${escapeHtml(err.message)}</p></div>`;
    }
  }

  // ---- Display ----

  function renderFaceSizeSelect() {
    const select = containerEl.querySelector("#configFaceSizeSelect");
    select.innerHTML = state.faceDetectionChoices.map((c) =>
      `<option value="${c}" ${c === state.faceDetectionSize ? "selected" : ""}>${c}px</option>`
    ).join("");
  }

  // trade-off of each "Video faces" choice (same words as the computer's Configuration page).
  const VIDEO_FACES_TRADE_OFFS = {
    8: "Fastest, as before. Misses more angles, so you tag more by hand.",
    30: "Faster than the default. May miss people seen only briefly.",
    60: "Recommended. Under a minute: one frame a second (at least 8). Longer: 60 frames spread over the video.",
    120: "Most thorough: more angles and brief appearances, but about twice as slow as the default.",
  };

  function renderVideoFaces() {
    const row = containerEl.querySelector("#configVideoFacesRow");
    const rescanRow = containerEl.querySelector("#configVideoRescanRow");
    if (!row) return;
    const vf = state.videoFaces;
    row.style.display = vf ? "" : "none";
    if (vf) {
      const select = containerEl.querySelector("#configVideoFacesSelect");
      select.innerHTML = (vf.choices || []).map((c) =>
        `<option value="${c}" ${c === vf.frames ? "selected" : ""}>${c} frames${c === vf.default ? " (default)" : ""}</option>`
      ).join("");
      const spf = vf.seconds_per_frame;
      const timing = spf ? ` About ${Math.max(1, Math.round(vf.frames * spf))} s for a long video on your computer.` : "";
      containerEl.querySelector("#configVideoFacesSub").textContent =
        (VIDEO_FACES_TRADE_OFFS[vf.frames] || "") + timing + " Applies to videos scanned from now on.";
    }
    const r = state.videoRescan;
    const active = r && r.status && r.status !== "idle";
    rescanRow.style.display = active ? "" : "none";
    if (active) {
      const words = { running: "running", paused: "paused", done: "finished", stopped: "stopped", error: "error" };
      const what = r.dry_run ? "Check (dry run)" : "Re-scan";
      const st = r.stats || {};
      containerEl.querySelector("#configVideoRescanSub").textContent =
        `${what} ${words[r.status] || r.status}: ${r.processed} of ${r.total} video(s). ` +
        `Faces to tag: ${st.to_tag_before ?? "-"} before, ${st.to_tag_after ?? "-"} after. ` +
        `Started and controlled on the computer's Configuration page.`;
    }
  }

  // ---- Debug ----

  function renderDebugLogs() {
    const host = containerEl.querySelector("#configDebugLogsList");
    if (state.debugLogs.length === 0) {
      host.innerHTML = '<div class="config-row"><div class="config-row-label muted">No debug logs yet.</div></div>';
      return;
    }
    host.innerHTML = state.debugLogs.map((log) => `
      <div class="config-row" data-filename="${escapeHtml(log.filename)}">
        <div style="min-width:0; flex:1;">
          <div class="config-row-label" style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(log.filename)}</div>
          <div class="config-row-sub">${escapeHtml(log.created_at)} &middot; ${formatBytes(log.size_bytes)}</div>
        </div>
        <button class="duplicate-delete-btn config-debug-log-delete-btn" data-filename="${escapeHtml(log.filename)}">Delete</button>
      </div>
    `).join("");
    host.querySelectorAll(".config-debug-log-delete-btn").forEach((btn) => {
      btn.addEventListener("click", () => deleteDebugLog(btn.dataset.filename));
    });
  }

  async function deleteDebugLog(filename) {
    if (!window.confirm(`Delete log "${filename}"?`)) return;
    try {
      await window.PixKulAPI.deleteDebugLog(filename);
      state.debugLogs = state.debugLogs.filter((l) => l.filename !== filename);
      renderDebugLogs();
    } catch (err) {
      setStatus(`Couldn't delete log: ${err.message}`);
    }
  }

  // ---- About PixKul ----

  // text for the Server line, from fetchServerVersion()'s result.
  // Shows only the version, never a path or other server details.
  function serverVersionText(result) {
    if (result && result.status === "ok" && result.version) return `Server: PixKul ${result.version}`;
    if (result && result.status === "not-reported") return "Server: version not reported";
    if (result && result.status === "unreachable") return "Server: not connected";
    return "Server: version unknown";
  }

  // loads the Server line on its own, not inside loadAll()'s
  // Promise.all, so a down server still gets an explicit "not connected"
  // here even though the rest of the screen cannot load.
  async function loadAbout() {
    const el = containerEl.querySelector("#configServerVersion");
    if (!el) return;
    const result = await window.PixKulAPI.fetchServerVersion();
    el.textContent = serverVersionText(result);
  }

  // ---- Public entry point ----

  async function render(container) {
    containerEl = container;
    if (!initialized) {
      container.innerHTML = `
        <div class="gallery-scroll">
          <div class="config-group">
            <div class="config-group-title">Repositories</div>
            <div id="configRepoList" class="config-list"></div>
            <div id="configAddRepoHost" style="padding:10px 14px;"></div>
          </div>

          <div class="config-group">
            <div class="config-group-title">Input directory</div>
            <div class="config-list">
              <div class="config-row">
                <div>
                  <div class="config-row-label">Current path</div>
                  <div id="configInputDirValue" class="config-row-sub"></div>
                </div>
              </div>
            </div>
            <div style="padding:10px 14px;">
              <div class="people-name-input-wrap" style="margin-bottom:6px;">
                <input id="configInputDirInput" class="people-name-input" placeholder="New input directory path" autocomplete="off" />
              </div>
              <button id="configSaveInputDirBtn" class="primary">Save</button>
              <div id="configInputDirStatus" class="status-text"></div>
            </div>
          </div>

          <div class="config-group">
            <div class="config-group-title">Processing</div>
            <div class="config-list">
              <div class="config-row">
                <div>
                  <div class="config-row-label">Status</div>
                  <div id="configProcessingStatusValue" class="config-row-sub"></div>
                </div>
                <button id="configRefreshProcessingBtn">Refresh</button>
              </div>
              <div class="config-row">
                <div class="config-row-label">Start processing</div>
                <button id="configStartProcessingBtn" class="primary">Start</button>
              </div>
              <div class="config-row">
                <div class="config-row-label">Errors</div>
                <button id="configViewErrorsBtn">View</button>
              </div>
              <div class="config-row">
                <div>
                  <div class="config-row-label">Rescan zero-face photos</div>
                  <div id="configRescanStatusValue" class="config-row-sub"></div>
                </div>
                <button id="configRescanBtn">Rescan</button>
              </div>
            </div>
          </div>

          <div class="config-group">
            <div class="config-group-title">Display</div>
            <div class="config-list">
              <div class="config-row">
                <div class="config-row-label">Show thumbnail tags</div>
                <label class="toggle-switch">
                  <input type="checkbox" id="configShowTagsToggle" />
                  <span class="toggle-track"></span><span class="toggle-thumb"></span>
                </label>
              </div>
              <div class="config-row">
                <div class="config-row-label">Slideshow duration (sec)</div>
                <input id="configSlideshowInput" type="number" min="1" class="people-name-input" style="width:64px; text-align:center; padding:6px;" />
              </div>
              <div class="config-row">
                <div class="config-row-label">Face detection size</div>
                <select id="configFaceSizeSelect" class="people-select" style="max-width:120px; flex:none;"></select>
              </div>
              <!-- frames read per video (shared with the computer) and the library re-scan progress -->
              <div class="config-row" id="configVideoFacesRow" style="display:none;">
                <div>
                  <div class="config-row-label">Video faces</div>
                  <div id="configVideoFacesSub" class="config-row-sub"></div>
                </div>
                <select id="configVideoFacesSelect" class="people-select" style="max-width:140px; flex:none;"></select>
              </div>
              <div class="config-row" id="configVideoRescanRow" style="display:none;">
                <div>
                  <div class="config-row-label">Re-scan faces in videos</div>
                  <div id="configVideoRescanSub" class="config-row-sub"></div>
                </div>
              </div>
            </div>
          </div>

          <div class="config-group">
            <div class="config-group-title">Memories</div>
            <div class="config-list">
              <div class="config-row">
                <div>
                  <div class="config-row-label">Max files per memory</div>
                  <div class="config-row-sub">The most photos/videos one memory video can be built from -- caps On This Day, Create From Search and the Configurator alike. Stops a huge selection from overloading the server. Lower it if generation is slow; raise it if it feels too tight.</div>
                </div>
                <input id="configMaxFilesInput" type="number" min="1" class="people-name-input" style="width:64px; text-align:center; padding:6px; flex:none;" />
              </div>
            </div>
          </div>

          <!-- shared Automatic upload switch (also on the computer's Configuration page). -->
          <div class="config-group">
            <div class="config-group-title">Automatic upload</div>
            <div class="config-list">
              <div class="config-row">
                <div>
                  <div class="config-row-label">Send new photos automatically</div>
                  <div id="configAutoUploadSub" class="config-row-sub">While the app is open, new photos and videos go to your PixKul computer by themselves, one at a time, when it can be reached. Shared with the computer's Configuration page. Off by default.</div>
                </div>
                <label class="toggle-switch">
                  <input type="checkbox" id="configAutoUploadToggle" />
                  <span class="toggle-track"></span><span class="toggle-thumb"></span>
                </label>
              </div>
              <div class="config-row" id="configChargingRow">
                <div>
                  <div class="config-row-label">Only while charging</div>
                  <div class="config-row-sub">This phone only.</div>
                </div>
                <label class="toggle-switch">
                  <input type="checkbox" id="configChargingToggle" />
                  <span class="toggle-track"></span><span class="toggle-thumb"></span>
                </label>
              </div>
            </div>
          </div>

          <div class="config-group">
            <div class="config-group-title">Debug</div>
            <div class="config-list">
              <div class="config-row">
                <div class="config-row-label">Debug mode</div>
                <label class="toggle-switch">
                  <input type="checkbox" id="configDebugModeToggle" />
                  <span class="toggle-track"></span><span class="toggle-thumb"></span>
                </label>
              </div>
            </div>
            <div id="configDebugLogsList" class="config-list" style="margin-top:8px;"></div>
          </div>

          <!-- read-only About group, last on the screen. Version only. -->
          <div class="config-group">
            <div class="config-group-title">About PixKul</div>
            <div class="config-list">
              <div class="config-row">
                <div class="config-row-label">App: PixKul ${APP_VERSION}</div>
              </div>
              <div class="config-row">
                <div id="configServerVersion" class="config-row-label">Server: checking...</div>
              </div>
            </div>
          </div>

          <div id="configGlobalStatus" class="status-text"></div>
        </div>
      `;

      containerEl.querySelector("#configSaveInputDirBtn").addEventListener("click", saveInputDir);
      containerEl.querySelector("#configRefreshProcessingBtn").addEventListener("click", refreshProcessingStatus);
      containerEl.querySelector("#configStartProcessingBtn").addEventListener("click", startProcessing);
      containerEl.querySelector("#configViewErrorsBtn").addEventListener("click", openErrorsSummary);
      containerEl.querySelector("#configRescanBtn").addEventListener("click", startRescan);

      containerEl.querySelector("#configShowTagsToggle").addEventListener("change", async (e) => {
        try {
          await window.PixKulAPI.setShowThumbnailTags(e.target.checked);
          state.showThumbnailTags = e.target.checked;
          setStatus("Saved.");
        } catch (err) {
          e.target.checked = !e.target.checked;
          setStatus(`Couldn't save: ${err.message}`);
        }
      });
      containerEl.querySelector("#configSlideshowInput").addEventListener("change", async (e) => {
        const seconds = parseInt(e.target.value, 10);
        if (!seconds || seconds < 1) return;
        try {
          await window.PixKulAPI.setSlideshowDuration(seconds);
          state.slideshowSeconds = seconds;
          setStatus("Saved.");
        } catch (err) {
          setStatus(`Couldn't save: ${err.message}`);
        }
      });
      containerEl.querySelector("#configMaxFilesInput").addEventListener("change", async (e) => {
        const value = Number(e.target.value);
        if (!Number.isInteger(value) || value < 1) {
          // Put the last good value back rather than leave a rejected
          // number sitting in the box looking like it was saved.
          e.target.value = state.maxFilesPerMemory == null ? "" : state.maxFilesPerMemory;
          setStatus("Max files per memory must be a whole number of at least 1.");
          return;
        }
        try {
          const result = await window.PixKulAPI.setMaxFilesPerMemory(value);
          state.maxFilesPerMemory = result.value;
          e.target.value = result.value;
          setStatus("Saved.");
        } catch (err) {
          e.target.value = state.maxFilesPerMemory == null ? "" : state.maxFilesPerMemory;
          setStatus(`Couldn't save: ${err.message}`);
        }
      });
      containerEl.querySelector("#configFaceSizeSelect").addEventListener("change", async (e) => {
        const size = Number(e.target.value);
        try {
          await window.PixKulAPI.setFaceDetectionSize(size);
          state.faceDetectionSize = size;
          setStatus("Saved. Takes effect on the next scan.");
        } catch (err) {
          setStatus(`Couldn't save: ${err.message}`);
        }
      });
      // the shared Video faces setting.
      containerEl.querySelector("#configVideoFacesSelect").addEventListener("change", async (e) => {
        const frames = Number(e.target.value);
        try {
          await window.PixKulAPI.setVideoFaceFrames(frames);
          state.videoFaces = { ...state.videoFaces, frames };
          renderVideoFaces();
          setStatus("Saved. Takes effect on the next video scan.");
        } catch (err) {
          renderVideoFaces();
          setStatus(`Couldn't save: ${err.message}`);
        }
      });
      containerEl.querySelector("#configDebugModeToggle").addEventListener("change", async (e) => {
        try {
          await window.PixKulAPI.setDebugMode(e.target.checked);
          state.debugMode = e.target.checked;
          setStatus("Saved.");
        } catch (err) {
          e.target.checked = !e.target.checked;
          setStatus(`Couldn't save: ${err.message}`);
        }
      });

      // Automatic upload switch (shared flag on the computer) and the phone-only charging option.
      containerEl.querySelector("#configAutoUploadToggle").addEventListener("change", async (e) => {
        const want = e.target.checked;
        try {
          const now = await window.PixKulUploadJob.writeAutoFlag(want);
          e.target.checked = !!now;
          setStatus(now ? "Automatic upload is on." : "Automatic upload is off.");
          if (now && window.pixkulAutoUploadCheck) window.pixkulAutoUploadCheck();
        } catch (err) {
          e.target.checked = !want;
          setStatus(`Couldn't save: ${err.message}`);
        }
      });
      containerEl.querySelector("#configChargingToggle").addEventListener("change", (e) => {
        window.PixKulUploadJob.setChargingOnly(e.target.checked);
        setStatus("Saved on this phone.");
      });

      initialized = true;
      renderAutoUpload();
      // started before loadAll() and not awaited, so a failing
      // loadAll() cannot keep the About PixKul Server line from updating.
      loadAbout();
      await loadAll();
      return;
    }
    // Returning to an already-initialized screen: re-render from
    // whatever's already in memory, matching People/Gallery's pattern
    // of only re-fetching on first entry.
    renderRepoList();
    renderInputDir();
    renderProcessingStatus();
    renderRescanStatus();
    renderFaceSizeSelect();
    renderVideoFaces();
    renderDebugLogs();
    renderAutoUpload(); // the switch may have changed on the computer meanwhile
  }

  // shows the shared switch as the computer has it now, and the charging option if supported.
  async function renderAutoUpload() {
    if (!containerEl) return;
    const toggle = containerEl.querySelector("#configAutoUploadToggle");
    const sub = containerEl.querySelector("#configAutoUploadSub");
    const chargingRow = containerEl.querySelector("#configChargingRow");
    const job = window.PixKulUploadJob;
    if (!toggle || !job) return;
    chargingRow.classList.toggle("hidden", !job.chargingSupported());
    containerEl.querySelector("#configChargingToggle").checked = job.getChargingOnly();
    const on = await job.readAutoFlag();
    if (on === null) {
      toggle.disabled = true;
      toggle.checked = false;
      sub.textContent = "Not available: the PixKul computer can't be reached, or it needs a newer PixKul version.";
      return;
    }
    toggle.disabled = false;
    toggle.checked = on;
    sub.textContent = "While the app is open, new photos and videos go to your PixKul computer by themselves, one at a time, when it can be reached. Shared with the computer's Configuration page. Off by default.";
  }

  window.ConfigurationScreen = { render };
})();
