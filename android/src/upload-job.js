(function () {
  "use strict";

  const PhotoAccess = window.Capacitor && window.Capacitor.Plugins
    ? window.Capacitor.Plugins.PhotoAccess
    : null;

  // storage keys (all on the phone). The on/off switch itself is NOT here: it is the computer's
  // feature flag android_auto_upload, shared with the desktop Configuration page.
  const KEY_SENT_OLD = "pixkul_uploaded_uris";          // older versions: JSON array of full content URIs
  const KEY_SENT = "pixkul_sent_v2";                     // compact list, see compactKey()
  const KEY_FIRST_DONE = "pixkul_auto_upload_first_done"; // "1" once the first-run question was answered
  const KEY_SINCE_MS = "pixkul_auto_upload_since_ms";    // automatic upload sends items newer than this
  const KEY_CHARGING_ONLY = "pixkul_auto_upload_charging_only"; // "1" = automatic upload waits for a charger

  const FLAG = "android_auto_upload";
  const REACH_CACHE_MS = 30000;   // a successful /api/version check is trusted this long
  const RETRY_MS = 30000;         // while waiting (computer or charger), try again this often
  const FLAG_RECHECK_MS = 30000;  // an automatic job re-reads the shared switch this often
  const SAVE_DELAY_MS = 3000;     // the "already sent" list is saved at most this often

  // ---- compact "already sent" list ---------------------------------
  // A MediaStore URI looks like content://media/external/images/media/12345. Storing "i12345"
  // (or "v12345" for videos) instead of the full URI keeps 100,000 entries under about 1 MB of
  // localStorage, where the old JSON array of full URIs needed several MB and was rewritten in
  // full after every single file.
  function compactKey(uri) {
    const m = /^content:\/\/media\/external\/(images|video)\/media\/(\d+)$/.exec(uri || "");
    if (m) return (m[1] === "images" ? "i" : "v") + m[2];
    return "u" + uri; // anything else is kept whole, still unambiguous
  }

  const sent = new Set();
  (function loadSent() {
    const v2 = localStorage.getItem(KEY_SENT);
    if (v2) {
      v2.split(",").forEach((k) => { if (k) sent.add(k); });
      return;
    }
    // one-time conversion from the older list. The old key is removed only after the
    // new one was written successfully.
    try {
      const old = JSON.parse(localStorage.getItem(KEY_SENT_OLD) || "[]");
      old.forEach((uri) => sent.add(compactKey(uri)));
      if (old.length) {
        localStorage.setItem(KEY_SENT, [...sent].join(","));
        localStorage.removeItem(KEY_SENT_OLD);
      }
    } catch (err) { /* unreadable old list: start empty, the computer still skips duplicates */ }
  })();

  let saveTimer = null;
  function saveSentNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    try {
      localStorage.setItem(KEY_SENT, [...sent].join(","));
    } catch (err) {
      console.warn("PixKul: could not save the sent list", err);
    }
  }
  function saveSentSoon() {
    if (!saveTimer) saveTimer = setTimeout(saveSentNow, SAVE_DELAY_MS);
  }
  // Android may freeze or close the app after it goes to the background; save first.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") saveSentNow();
  });

  function isSent(uri) { return sent.has(compactKey(uri)); }
  function markSent(uri) { sent.add(compactKey(uri)); saveSentSoon(); }

  // ---- job state ------------------------------------------------------
  // state: idle | running | paused | waiting-computer | waiting-charger | done
  const job = {
    state: "idle",
    kind: null,          // "manual" | "new" | "again" | "auto"
    queue: [],
    index: 0,
    counts: { uploaded: 0, already_in_library: 0, restored_from_bin: 0, failed: 0 },
    failures: [],
    message: "",
  };
  let loopRunning = false;
  let wakeTimer = null;
  let wakeResolve = null;
  let lastReachOkAt = 0;
  let lastFlagCheckAt = 0;
  const listeners = new Set();
  const sentListeners = new Set();

  function notify() { listeners.forEach((fn) => { try { fn(snapshot()); } catch (e) { /* UI only */ } }); }
  function snapshot() {
    return {
      state: job.state, kind: job.kind, total: job.queue.length, done: job.index,
      current: job.queue[job.index] ? job.queue[job.index].displayName : "",
      counts: { ...job.counts }, failures: job.failures.slice(), message: job.message,
    };
  }

  function serverUrl() {
    return (localStorage.getItem("pixkul_server_url") || "").replace(/\/+$/, "");
  }

  async function fetchWithTimeout(url, opts, ms) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
      return await fetch(url, { ...(opts || {}), signal: ctrl.signal });
    } finally {
      clearTimeout(t);
    }
  }

  async function computerReachable(force) {
    if (!force && Date.now() - lastReachOkAt < REACH_CACHE_MS) return true;
    const base = serverUrl();
    if (!base) return false;
    try {
      const r = await fetchWithTimeout(base + "/api/version", {}, 5000);
      if (r.ok) { lastReachOkAt = Date.now(); return true; }
    } catch (err) { /* unreachable */ }
    lastReachOkAt = 0;
    return false;
  }

  // the shared on/off switch, read fresh from the computer (not the session cache).
  async function readAutoFlag() {
    const base = serverUrl();
    if (!base) return null;
    try {
      const r = await fetchWithTimeout(base + "/api/config/feature-flags", {}, 5000);
      if (!r.ok) return null;
      const flags = await r.json();
      if (!flags || !(FLAG in flags)) return null; // older computer
      return !!flags[FLAG].enabled;
    } catch (err) {
      return null;
    }
  }

  async function writeAutoFlag(enabled) {
    const r = await fetchWithTimeout(serverUrl() + "/api/config/feature-flags/" + FLAG, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !!enabled }),
    }, 8000);
    if (!r.ok) throw new Error("HTTP " + r.status);
    return (await r.json()).enabled;
  }

  // "Only while charging" needs the Battery Status API in the WebView; without it the option
  // is not offered (no native code is added for it).
  function chargingSupported() { return typeof navigator.getBattery === "function"; }
  function chargingOnly() { return chargingSupported() && localStorage.getItem(KEY_CHARGING_ONLY) === "1"; }
  async function isCharging() {
    try { return !!(await navigator.getBattery()).charging; } catch (err) { return true; }
  }

  function sleepUntilWoken(ms) {
    return new Promise((resolve) => {
      wakeResolve = resolve;
      wakeTimer = setTimeout(() => { wakeResolve = null; resolve(); }, ms);
    });
  }
  function wake() {
    clearTimeout(wakeTimer);
    if (wakeResolve) { const r = wakeResolve; wakeResolve = null; r(); }
  }

  // ---- the loop: one file at a time -----------------------------------
  // retries for one file after a connection-level error while the computer is reachable.
  const MAX_NET_RETRIES = 2;
  function waitUntilVisible() {
    return new Promise((resolve) => {
      const done = () => { document.removeEventListener("visibilitychange", check); setTimeout(resolve, 1500); };
      const check = () => { if (document.visibilityState !== "hidden") done(); };
      if (document.visibilityState !== "hidden") { setTimeout(resolve, 1500); return; }
      document.addEventListener("visibilitychange", check);
    });
  }

  async function runLoop() {
    if (loopRunning) return;
    loopRunning = true;
    try {
      while (job.index < job.queue.length) {
        if (job.state === "paused" || job.state === "idle" || job.state === "done") return;

        // An automatic job stops when the shared switch is turned off (here or on the computer).
        if (job.kind === "auto" && Date.now() - lastFlagCheckAt > FLAG_RECHECK_MS) {
          lastFlagCheckAt = Date.now();
          const on = await readAutoFlag();
          if (on === false) { finish("Automatic upload was switched off."); return; }
        }
        if (job.kind === "auto" && chargingOnly() && !(await isCharging())) {
          job.state = "waiting-charger";
          job.message = "Waiting for a charger (Only while charging is on).";
          notify();
          await sleepUntilWoken(RETRY_MS);
          if (job.state === "waiting-charger") job.state = "running";
          continue;
        }
        if (!(await computerReachable(false))) {
          job.state = "waiting-computer";
          job.message = "Waiting for your PixKul computer. It continues by itself when it can be reached.";
          notify();
          await sleepUntilWoken(RETRY_MS);
          if (job.state === "waiting-computer") { job.state = "running"; job.message = ""; }
          lastReachOkAt = 0;
          continue;
        }
        if (job.state !== "running") { job.state = "running"; job.message = ""; }
        notify();

        const item = job.queue[job.index];
        let outcome = "failed";
        try {
          const result = await PhotoAccess.uploadMedia({
            uri: item.uri, serverUrl: serverUrl(),
            displayName: item.displayName, mimeType: item.mimeType,
          });
          if (result.httpStatus >= 200 && result.httpStatus < 300) {
            outcome = "uploaded";
            try {
              const body = JSON.parse(result.responseBody || "{}");
              const st = body.results && body.results[0] && body.results[0].status;
              if (st in job.counts) outcome = st;
            } catch (e) { /* not JSON: keep "uploaded" */ }
            markSent(item.uri);
            sentListeners.forEach((fn) => { try { fn(item.uri); } catch (e) { /* UI only */ } });
            if (job.state === "done" || job.state === "idle") return; // cancelled while this file was sent
          } else {
            job.failures.push(`${item.displayName}: server returned HTTP ${result.httpStatus}`);
          }
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          // A network failure: check the computer before deciding. Unreachable -> wait and retry the
          // same file; reachable -> the file itself failed, record it and go on.
          if (!/Could not open/.test(msg) && !(await computerReachable(true))) {
            continue;
          }
          // a connection cut while the app was sent to the background (Android aborts the socket,
          //   "Software caused connection abort") is not the file's fault: retry the same file, up to
          //   MAX_NET_RETRIES times, after the app is visible again. Safe: the computer skips duplicates.
          if (!/Could not open/.test(msg) && (item.netRetries || 0) < MAX_NET_RETRIES) {
            item.netRetries = (item.netRetries || 0) + 1;
            await waitUntilVisible();
            continue;
          }
          job.failures.push(`${item.displayName}: ${msg}`);
        }
        if (job.state === "done" || job.state === "idle") return; // cancelled meanwhile
        job.counts[outcome === "failed" ? "failed" : outcome]++;
        job.index++;
        notify();
      }
      if (job.state === "running") finish(null);
    } finally {
      loopRunning = false;
    }
  }

  function summaryText() {
    const c = job.counts, parts = [];
    if (c.uploaded) parts.push(`${c.uploaded} uploaded`);
    if (c.already_in_library) parts.push(`${c.already_in_library} already in your library (not added again)`);
    if (c.restored_from_bin) parts.push(`${c.restored_from_bin} restored from the Bin`);
    if (c.failed) parts.push(`${c.failed} failed`);
    return parts.join(", ") || "Nothing was sent";
  }

  function finish(reason) {
    saveSentNow();
    job.state = "done";
    job.message = (reason ? reason + " " : "") + summaryText() + "."
      + (job.failures.length ? " Failed: " + job.failures.slice(0, 5).join("; ") + (job.failures.length > 5 ? "; ..." : "") : "");
    notify();
  }

  function start(kind, items) {
    if (!PhotoAccess) return false;
    if (job.state === "running" || job.state === "paused" || job.state === "waiting-computer" || job.state === "waiting-charger") {
      // already busy -- add what isn't queued yet instead of starting a second job.
      const queued = new Set(job.queue.slice(job.index).map((m) => m.uri));
      items.forEach((m) => { if (!queued.has(m.uri)) job.queue.push(m); });
      notify();
      return true;
    }
    job.kind = kind;
    job.queue = items.slice();
    job.index = 0;
    job.counts = { uploaded: 0, already_in_library: 0, restored_from_bin: 0, failed: 0 };
    job.failures = [];
    job.message = items.length ? "" : "Nothing new to send. Up to date.";
    job.state = items.length ? "running" : "done";
    lastFlagCheckAt = Date.now();
    notify();
    if (items.length) runLoop();
    return true;
  }

  function pause() {
    if (job.state === "idle" || job.state === "done") return;
    job.state = "paused";
    job.message = "Paused. The file being sent finishes first.";
    saveSentNow();
    wake();
    notify();
  }

  function resume() {
    if (job.state !== "paused") return;
    job.state = "running";
    job.message = "";
    notify();
    runLoop();
  }

  function cancel() {
    if (job.state === "idle" || job.state === "done") return;
    job.queue = job.queue.slice(0, job.index);
    job.state = "idle";
    wake();
    finish("Cancelled.");
  }

  function isBusy() {
    return ["running", "paused", "waiting-computer", "waiting-charger"].includes(job.state);
  }

  // ---- automatic upload --------------------------------------------
  function sortDate(m) { return Math.max(m.sortDateMs || 0, m.dateAddedMs || 0); }

  async function listAll() {
    const result = await PhotoAccess.listMedia({});
    return (result.items || []).slice().sort((a, b) => (b.sortDateMs || b.dateAddedMs || 0) - (a.sortDateMs || a.dateAddedMs || 0));
  }

  function isTv() { return document.body.classList.contains("tv-mode"); }

  // Called when the app opens or comes back, and when the switch is turned on. askFirst(itemsNotSent)
  // is the UI's one-time question; it resolves to {choice: "all"|"from"|"not-now", fromMs}.
  let autoCheckRunning = false;
  async function maybeAutoStart(askFirst) {
    if (autoCheckRunning || isBusy() || !PhotoAccess || isTv() || !serverUrl()) return "skipped";
    autoCheckRunning = true;
    try {
      const on = await readAutoFlag();
      if (on !== true) return "off";
      const { granted } = await PhotoAccess.checkMediaPermission();
      if (!granted) {
        job.message = "Automatic upload is on, but PixKul may not read your photos yet. Open Upload to allow it.";
        job.state = "done";
        notify();
        return "no-permission";
      }
      const all = await listAll();
      const notSent = all.filter((m) => !isSent(m.uri));
      if (localStorage.getItem(KEY_FIRST_DONE) !== "1") {
        if (!notSent.length) {
          localStorage.setItem(KEY_FIRST_DONE, "1");
          localStorage.setItem(KEY_SINCE_MS, "0");
        } else {
          const answer = await askFirst(notSent);
          if (!answer) return "asked-later";
          localStorage.setItem(KEY_FIRST_DONE, "1");
          if (answer.choice === "not-now") {
            localStorage.setItem(KEY_SINCE_MS, String(Date.now()));
            return "not-now";
          }
          localStorage.setItem(KEY_SINCE_MS, answer.choice === "from" ? String(answer.fromMs || 0) : "0");
        }
      }
      const since = Number(localStorage.getItem(KEY_SINCE_MS) || "0");
      const items = notSent.filter((m) => sortDate(m) >= since);
      if (!items.length) {
        job.state = "done";
        job.message = "Automatic upload: up to date.";
        notify();
        return "up-to-date";
      }
      start("auto", items);
      return "started";
    } catch (err) {
      console.warn("PixKul: automatic upload check failed", err);
      return "error";
    } finally {
      autoCheckRunning = false;
    }
  }

  function resetFirstRun() {
    localStorage.removeItem(KEY_FIRST_DONE);
    localStorage.removeItem(KEY_SINCE_MS);
  }

  window.PixKulUploadJob = {
    isSent, markSent, saveSentNow,
    start, pause, resume, cancel, isBusy, snapshot,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    onSent(fn) { sentListeners.add(fn); return () => sentListeners.delete(fn); },
    listAll, maybeAutoStart, readAutoFlag, writeAutoFlag, resetFirstRun,
    chargingSupported,
    getChargingOnly: () => localStorage.getItem(KEY_CHARGING_ONLY) === "1",
    setChargingOnly: (on) => { localStorage.setItem(KEY_CHARGING_ONLY, on ? "1" : "0"); wake(); },
    retryNow: () => { lastReachOkAt = 0; wake(); },
  };
})();
