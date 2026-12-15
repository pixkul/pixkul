import { useState, useEffect, useRef, useCallback } from "react"; // refs and callbacks for paging
import {
  fetchDuplicates, fetchDuplicateCount, confirmDuplicate, rejectDuplicate, thumbnailUrl,
  previewPurge, purgeDuplicates,
  // bulk exact-duplicate Bin job
  startExactPreview, startExactBin, fetchExactBinStatus, cancelExactBin,
} from "../api";
import Lightbox from "./Lightbox";

// pairs per page, and how many already-loaded positions each page
// request re-reads. Cards confirmed/rejected while a request is in flight
// shift the server's list; re-reading a few positions (de-duplicated by id)
// means nothing is skipped as long as fewer than OVERLAP leave mid-request.
const PAGE_SIZE = 50;
const OVERLAP = 10;

export default function DuplicateReview() {
  const [items, setItems] = useState([]);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busyIds, setBusyIds] = useState({});
  const [purgeInfo, setPurgeInfo] = useState(null);
  const [purging, setPurging] = useState(false);
  const [lightboxTarget, setLightboxTarget] = useState(null); // { fileId, side: "dup"|"keep" } or null

  // paging state. total = pending pairs on the server (from
  // /duplicates/count, decreased locally on each Confirm/Reject);
  // loadedRef = pairs received so far; removedRef = cards removed since;
  // doneRef = the server has no more pages.
  const [total, setTotal] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadedRef = useRef(0);
  const removedRef = useRef(0);
  const doneRef = useRef(false);
  const inFlightRef = useRef(false);
  const tokenRef = useRef(0);
  const scrollRootRef = useRef(null);
  const sentinelRef = useRef(null);

  const nextOffset = () => Math.max(0, loadedRef.current - removedRef.current - OVERLAP);

  const loadMore = useCallback(async () => {
    if (inFlightRef.current || doneRef.current) return;
    inFlightRef.current = true;
    setLoadingMore(true);
    const myToken = tokenRef.current;
    const offset = nextOffset();
    const limit = PAGE_SIZE + (offset > 0 ? OVERLAP : 0);
    try {
      const page = await fetchDuplicates("pending", { limit, offset });
      if (myToken !== tokenRef.current) return;
      if (page.length < limit) doneRef.current = true;
      setItems((prev) => {
        const seen = new Set(prev.map((i) => i.id));
        const fresh = page.filter((i) => !seen.has(i.id));
        loadedRef.current = offset + page.length + removedRef.current;
        return fresh.length ? [...prev, ...fresh] : prev;
      });
    } catch (e) {
      if (myToken === tokenRef.current) setError(e.message);
    } finally {
      if (myToken === tokenRef.current) {
        inFlightRef.current = false;
        setLoadingMore(false);
        setLoading(false);
      }
    }
  }, []);

  // (re)start from page 1: new token, counters reset, total from the server.
  const load = () => {
    tokenRef.current += 1;
    loadedRef.current = 0;
    removedRef.current = 0;
    doneRef.current = false;
    inFlightRef.current = false;
    setItems([]);
    setError(null);
    setLoading(true);
    // total pending for the heading; first page of pairs.
    fetchDuplicateCount().then((d) => setTotal(d.pending)).catch(() => {});
    loadMore();
  };

  const loadPurgeInfo = () => { previewPurge().then(setPurgeInfo).catch(() => {}); };

  // after a run of Confirm clicks, refresh the purge preview once,
  // 1 s after the last one (it stats every confirmed file on disk).
  const purgeTimerRef = useRef(null);
  const loadPurgeInfoSoon = () => {
    if (purgeTimerRef.current) clearTimeout(purgeTimerRef.current);
    purgeTimerRef.current = setTimeout(loadPurgeInfo, 1000);
  };
  useEffect(() => () => purgeTimerRef.current && clearTimeout(purgeTimerRef.current), []);

  useEffect(() => { load(); loadPurgeInfo(); }, []);

  // bulk "move all exact (SHA-256) duplicates to the Bin". exact =
  // the server job's last status {status, mode, stats, error}, or a local
  // {status: "blocked" | "failed", message}; null = panel closed.
  const [exact, setExact] = useState(null);
  const exactTimerRef = useRef(null);
  const exactAliveRef = useRef(true);
  useEffect(() => () => { exactAliveRef.current = false; clearTimeout(exactTimerRef.current); }, []);

  // poll once a second while the job runs. After a real run ends the
  // list, the total and the purge banner are stale, so reload them.
  const pollExact = useCallback(async () => {
    clearTimeout(exactTimerRef.current);
    let st;
    try {
      st = await fetchExactBinStatus();
    } catch (e) {
      if (exactAliveRef.current) setExact({ status: "failed", message: e.message });
      return;
    }
    if (!exactAliveRef.current) return;
    setExact(st);
    if (st.status === "running") { exactTimerRef.current = setTimeout(pollExact, 1000); return; }
    if (st.mode === "bin") { load(); loadPurgeInfo(); }
  }, []);

  // a job still running from an earlier visit to the tab: show it.
  useEffect(() => {
    fetchExactBinStatus().then((st) => { if (st.status === "running") { setExact(st); pollExact(); } }).catch(() => {});
  }, [pollExact]);

  const startExact = async (dryRun) => {
    let r;
    try {
      r = await (dryRun ? startExactPreview() : startExactBin());
    } catch (e) {
      setExact({ status: "failed", message: e.message });
      return;
    }
    if (r.status === "blocked") {
      setExact({ status: "blocked", message: "Processing is running. Try again when it has finished." });
      return;
    }
    // "started" or "already_running": either way, follow the job that runs now.
    setExact({ status: "running", mode: dryRun ? "preview" : "bin", stats: null });
    pollExact();
  };

  // The one confirmation step, offered only after a finished preview.
  const handleExactConfirm = () => {
    const st = exact && exact.stats;
    if (!st || !st.moved) return;
    if (!window.confirm(
      `Move ${st.moved} exact duplicate ${st.moved === 1 ? "copy" : "copies"} (${formatSize(st.bytes)}) to the Bin?\n\n` +
      "The original of each stays in your library. Near-duplicates are not included.\n" +
      "You can restore files from the Bin for 30 days."
    )) return;
    startExact(false);
  };

  // every loaded card was confirmed/rejected but the server has
  // more: fetch the next page instead of showing "nothing to review".
  useEffect(() => {
    if (!loading && items.length === 0 && !doneRef.current) loadMore();
  }, [items.length, loading, loadMore]);

  // load the next page when the end of the list comes within about
  // two screens (the sentinel after the last card becomes visible).
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) loadMore(); },
      { root: scrollRootRef.current, rootMargin: "1500px 0px" }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [loadMore, loading, items.length]);

  const setBusy = (id, val) => setBusyIds((s) => ({ ...s, [id]: val }));

  // the card leaves at once; the request follows. If it fails, the
  // list is reloaded so the card comes back and the error shows.
  const removeCard = (id) => {
    removedRef.current += 1;
    setItems((prev) => prev.filter((i) => i.id !== id));
    setTotal((t) => (t == null ? t : Math.max(0, t - 1)));
  };

  const handleConfirm = async (id) => {
    setBusy(id, true);
    removeCard(id);
    const r = await confirmDuplicate(id).catch((e) => ({ ok: false, statusText: e.message }));
    if (!r.ok) { setError(`Confirm failed: ${r.statusText || r.status}`); load(); return; }
    loadPurgeInfoSoon();
  };

  // same immediate removal as Confirm.
  const handleReject = async (id) => {
    setBusy(id, true);
    removeCard(id);
    const r = await rejectDuplicate(id).catch((e) => ({ ok: false, statusText: e.message }));
    if (!r.ok) { setError(`Restore failed: ${r.statusText || r.status}`); load(); }
  };

  // Builds a Lightbox-compatible item from this row's own already-loaded
  // data -- no extra fetch needed, since fetchDuplicates() already pulled
  // everything Lightbox actually reads (file_type, make/model, GPS,
  // location_text, filename, true_datetime).
  const buildLightboxItem = (pairItem, side) => {
    if (side === "dup") {
      return {
        id: pairItem.id, file_type: pairItem.file_type, filename: pairItem.filename,
        true_datetime: pairItem.true_datetime, make: pairItem.make, model: pairItem.model,
        location_text: pairItem.location_text, persons: [],
      };
    }
    return {
      id: pairItem.duplicate_of, file_type: pairItem.keep_file_type, filename: pairItem.keep_filename,
      true_datetime: pairItem.keep_true_datetime, make: pairItem.keep_make, model: pairItem.keep_model,
      location_text: pairItem.keep_location_text, persons: [],
    };
  };

  const openLightboxFor = (pairItem, side) => setLightboxTarget({ pairId: pairItem.id, side });

  // A true close -- backdrop click or the Close button -- returns
  // directly to this tab. Deliberately NOT the same as "next": closing
  // means "I'm done for now", not "show me another one".
  const handleLightboxClose = () => setLightboxTarget(null);

  // Explicit navigation (the Prev/Next buttons already in Lightbox)
  // moves within the same "only pending" queue as before: confirm/
  // reject already remove an item from `items`, so the next/prev
  // pending pair is simply the next/prev one still in this same array.
  const handleLightboxStep = (direction) => {
    if (!lightboxTarget) return;
    const idx = items.findIndex((i) => i.id === lightboxTarget.pairId);
    if (idx < 0) return;
    // near the end of what is loaded, fetch the next page so "next" keeps going.
    if (direction > 0 && idx >= items.length - 3) loadMore();
    const next = items[idx + direction];
    if (!next) return; // already at the start/end of the pending list
    setLightboxTarget({ pairId: next.id, side: lightboxTarget.side });
    document.getElementById(`duplicate-pair-${next.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const currentPairItem = lightboxTarget ? items.find((i) => i.id === lightboxTarget.pairId) : null;
  const lightboxItem = currentPairItem ? buildLightboxItem(currentPairItem, lightboxTarget.side) : null;

  const handlePurge = async () => {
    if (!purgeInfo || purgeInfo.purged === 0) return;
    const mb = (purgeInfo.freed_bytes / (1024 * 1024)).toFixed(1);
    // The purge moves files to the Bin (soft delete); the dialog says so.
    if (!window.confirm(
      `Move ${purgeInfo.purged} confirmed duplicate file(s) (~${mb} MB) to the Bin?\n\nYou can restore them from the Bin for 30 days.`
    )) return;

    setPurging(true);
    try {
      const result = await purgeDuplicates();
      // wording matches what happens (Bin).
      window.alert(`Moved ${result.purged} file(s) to the Bin (${(result.freed_bytes / (1024*1024)).toFixed(1)} MB).`);
      loadPurgeInfo();
    } catch (e) {
      window.alert("Purge failed: " + e.message);
    } finally {
      setPurging(false);
    }
  };

  if (loading) return <div style={{ padding: 40, textAlign: "center", color: "#888" }}>Loading duplicates...</div>;
  if (error) return <div style={{ padding: 20, color: "#f88" }}>Failed to load duplicates: {error}</div>;

  return (
    <div className="duplicate-review-page" ref={scrollRootRef /* root for the sentinel observer */}>
      {/* the server's pending total, not just the pairs loaded so far. */}
      <h2>Review Suspected Duplicates ({total ?? items.length})</h2>
      <p className="duplicate-intro">
        Compare each pair and its reason below. Confirm keeps it hidden; Restore adds it back to the Gallery.
      </p>

      {/* bulk exact-duplicate action (button, preview, progress, result). */}
      {renderExactPanel(exact, { startExact, handleExactConfirm, close: () => setExact(null), cancel: () => cancelExactBin().catch(() => {}) })}

      {purgeInfo && purgeInfo.purged > 0 && (
        <div className="purge-banner">
          <span>🗑 {purgeInfo.purged} confirmed duplicate(s) still on disk, using ~{(purgeInfo.freed_bytes / (1024 * 1024)).toFixed(1)} MB.</span>
          {/* label matches what happens (Bin). */}
          <button disabled={purging} onClick={handlePurge}>{purging ? "Moving..." : "Move to Bin Now"}</button>
        </div>
      )}

      {items.length === 0 ? (
        <div style={{ padding: 40, textAlign: "center", color: "#888" }}>
          {/* only "nothing left" once the server has no more pages. */}
          {doneRef.current ? <h3>No suspected duplicates awaiting review.</h3> : "Loading more..."}
        </div>
      ) : (
        <div className="duplicate-list">
          {items.map((item) => (
            <div key={item.id} id={`duplicate-pair-${item.id}`} className="duplicate-pair-card">
              <div className="duplicate-pair-images">
                <div className="duplicate-pair-side">
                  <img
                    src={thumbnailUrl(item.id)}
                    loading="lazy" decoding="async" /* only cards near the screen load images */
                    alt="Suspected duplicate"
                    style={{ cursor: "pointer" }}
                    onClick={() => openLightboxFor(item, "dup")}
                  />
                  <div className="duplicate-pair-label">Suspected Duplicate</div>
                  <div className="duplicate-pair-meta">{item.filename}</div>
                  <div className="duplicate-pair-meta">{item.true_datetime}</div>
                  <div className="duplicate-pair-meta duplicate-pair-metadata">
                    {item.make || item.model ? `📷 ${[item.make, item.model].filter(Boolean).join(" ")}` : "📷 No camera info"}
                  </div>
                  <div className="duplicate-pair-meta duplicate-pair-metadata">
                    {item.gps_lat && item.gps_lon
                      ? `📍 ${item.location_text || `${item.gps_lat.toFixed(4)}, ${item.gps_lon.toFixed(4)}`}`
                      : "📍 No GPS"}
                  </div>
                  {item.width && item.height && (
                    <div className="duplicate-pair-meta duplicate-pair-metadata">🖼 {item.width}×{item.height}</div>
                  )}
                </div>
                <div className="duplicate-pair-vs">vs</div>
                <div className="duplicate-pair-side">
                  <img
                    src={thumbnailUrl(item.duplicate_of)}
                    loading="lazy" decoding="async" /* as above */
                    alt="Original kept file"
                    style={{ cursor: "pointer" }}
                    onClick={() => openLightboxFor(item, "keep")}
                  />
                  <div className="duplicate-pair-label">Kept As Original</div>
                  <div className="duplicate-pair-meta">{item.keep_filename}</div>
                  <div className="duplicate-pair-meta">{item.keep_true_datetime}</div>
                  <div className="duplicate-pair-meta duplicate-pair-metadata">
                    {item.keep_make || item.keep_model ? `📷 ${[item.keep_make, item.keep_model].filter(Boolean).join(" ")}` : "📷 No camera info"}
                  </div>
                  <div className="duplicate-pair-meta duplicate-pair-metadata">
                    {item.keep_gps_lat && item.keep_gps_lon
                      ? `📍 ${item.keep_location_text || `${item.keep_gps_lat.toFixed(4)}, ${item.keep_gps_lon.toFixed(4)}`}`
                      : "📍 No GPS"}
                  </div>
                  {item.keep_width && item.keep_height && (
                    <div className="duplicate-pair-meta duplicate-pair-metadata">🖼 {item.keep_width}×{item.keep_height}</div>
                  )}
                </div>
              </div>
              <div className="duplicate-reason"><strong>Reason flagged:</strong> {item.duplicate_reason}</div>
              <div className="duplicate-actions">
                <button className="btn-confirm" disabled={busyIds[item.id]} onClick={() => handleConfirm(item.id)}>✓ Yes, this IS a duplicate</button>
                <button className="btn-reject" disabled={busyIds[item.id]} onClick={() => handleReject(item.id)}>✕ No, restore to Gallery</button>
              </div>
            </div>
          ))}
          {/* reaching this loads the next page. */}
          <div ref={sentinelRef} className="duplicate-list-sentinel" style={{ height: 1 }} />
          {loadingMore && <div style={{ padding: 16, textAlign: "center", color: "#888" }}>Loading more...</div>}
        </div>
      )}
      {lightboxItem && (
        <Lightbox
          item={lightboxItem}
          onClose={handleLightboxClose}
          onPrev={() => handleLightboxStep(-1)}
          onNext={() => handleLightboxStep(1)}
        />
      )}
    </div>
  );
}

// bytes as MB below 1 GB, else GB.
function formatSize(bytes) {
  const b = bytes || 0;
  return b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(2)} GB` : `${(b / 1024 ** 2).toFixed(1)} MB`;
}

/*
 * the exact-duplicates panel. exact = job status (see DuplicateReview)
 * or null; actions = { startExact, handleExactConfirm, close, cancel }.
 * Closed -> one button; running -> progress bar and Cancel; finished preview
 * -> counts, skip reasons, near-duplicates note, sample, "Move N to Bin";
 * finished real run -> what was moved, skipped and failed.
 */
function renderExactPanel(exact, actions) {
  if (!exact) {
    return (
      <div className="exact-dup-actions" style={{ marginBottom: 16 }}>
        <button onClick={() => actions.startExact(true)}>Move all exact duplicates to Bin…</button>
      </div>
    );
  }
  const st = exact.stats;
  const closeBtn = <button className="exact-dup-plain" onClick={actions.close}>Close</button>;
  if (exact.status === "blocked" || exact.status === "failed" || exact.status === "error") {
    return (
      <div className="exact-dup-panel">
        <p>{exact.message || `The job failed: ${exact.error || "unknown error"}`}</p>
        <div className="exact-dup-actions">{closeBtn}</div>
      </div>
    );
  }
  const isPreview = exact.mode === "preview";
  if (exact.status === "running") {
    const pct = st && st.total ? Math.round((100 * st.done) / st.total) : 0;
    return (
      <div className="exact-dup-panel">
        <p>{isPreview ? "Checking exact duplicates (nothing is changed)…" : "Moving exact duplicates to the Bin…"}</p>
        <div className="exact-dup-progress"><div className="exact-dup-progress-fill" style={{ width: `${pct}%` }} /></div>
        <p>
          {st ? `${st.done} of ${st.total} checked · ${st.moved} ${isPreview ? "can be moved" : "moved"} · ${st.skipped} skipped` : "Starting…"}
        </p>
        <div className="exact-dup-actions"><button className="exact-dup-plain" onClick={actions.cancel}>Cancel</button></div>
      </div>
    );
  }
  if (!st) return <div className="exact-dup-panel"><p>No result.</p><div className="exact-dup-actions">{closeBtn}</div></div>;
  const reasons = Object.entries(st.skip_reasons || {});
  const reasonList = reasons.length > 0 && (
    <ul>{reasons.map(([k, n]) => <li key={k}>{n} skipped: {(st.skip_labels && st.skip_labels[k]) || k}</li>)}</ul>
  );
  const stopped = exact.status === "cancelled";
  if (isPreview) {
    return (
      <div className="exact-dup-panel">
        {stopped && <p>Preview stopped before the end; the numbers cover only what was checked.</p>}
        <p>
          {st.moved > 0
            ? <><strong>{st.moved}</strong> exact duplicate {st.moved === 1 ? "copy" : "copies"} ({formatSize(st.bytes)}) can be moved to the Bin. The original of each stays in your library.</>
            : "No exact duplicates can be moved."}
        </p>
        {reasonList}
        <p>{st.near_duplicates_excluded} near-duplicate pair(s) are not included; they stay here for review.</p>
        {st.sample && st.sample.length > 0 && (
          <ul>{st.sample.slice(0, 5).map((x) => <li key={x.id}>{x.filename} (same bytes as {x.keep_filename})</li>)}</ul>
        )}
        <div className="exact-dup-actions">
          <button className="exact-dup-go" disabled={!st.moved || stopped} onClick={actions.handleExactConfirm}>Move {st.moved} to Bin</button>
          {closeBtn}
        </div>
      </div>
    );
  }
  return (
    <div className="exact-dup-panel">
      <p>Moved <strong>{st.moved}</strong> exact duplicate {st.moved === 1 ? "copy" : "copies"} ({formatSize(st.bytes)}) to the Bin.
        {st.failed > 0 && ` ${st.failed} could not be moved (see the server console).`}</p>
      {reasonList}
      {stopped && <p>Stopped early. Run it again to move the rest.</p>}
      <div className="exact-dup-actions">{closeBtn}</div>
    </div>
  );
}
