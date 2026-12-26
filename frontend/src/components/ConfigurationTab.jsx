import { useState, useEffect } from "react";
// "Undo last bulk edit" section.
import { fetchLastEdit, undoEdit } from "../api";
import VideoFacesSettings from "./VideoFacesSettings";
import FaceQualitySettings from "./FaceQualitySettings";
import OptimizeFacesSettings from "./OptimizeFacesSettings";
import {
  fetchRepositories, fetchRepositoryHealth, addRepository, activateRepository,
  deleteRepository, fetchInputDirectory, setInputDirectory, browseDirectory,
  startProcessing, fetchProcessingStatus,
  fetchDebugMode, setDebugMode, fetchDebugLogs, debugLogDownloadUrl, deleteDebugLog,
  fetchSlideshowDuration, setSlideshowDuration,
  fetchFeatureFlags, setFeatureFlag,
  fetchShowThumbnailTags, setShowThumbnailTags,
  fetchMaxFilesPerMemory, setMaxFilesPerMemory,
  fetchFaceDetectionSize, setFaceDetectionSize,
  startRescanZeroFaces, fetchRescanZeroFacesStatus,
  fetchErrorsSummary,
  fetchVersion,
} from "../api";

function FolderBrowser({ startPath, onSelect, onCancel }) {
  const [current, setCurrent] = useState(null);
  const [error, setError] = useState(null);

  const load = (path) => {
    browseDirectory(path)
      .then(setCurrent)
      .catch((e) => setError(e.message));
  };

  useEffect(() => { load(startPath || null); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="folder-browser-overlay" onClick={onCancel}>
      <div className="folder-browser" onClick={(e) => e.stopPropagation()}>
        <h3>Choose a folder</h3>
        {error && <p className="folder-browser-error">{error}</p>}
        {current && (
          <>
            <div className="folder-browser-path">{current.path || "Choose a starting location"}</div>
            <div className="folder-browser-list">
              {current.parent && (
                <div className="folder-browser-item folder-browser-up" onClick={() => load(current.parent)}>
                  .. (up one level)
                </div>
              )}
              {current.entries.map((entry) => (
                <div key={entry.path} className="folder-browser-item" onClick={() => load(entry.path)}>
                  📁 {entry.name}
                </div>
              ))}
              {current.entries.length === 0 && (
                <div className="folder-browser-empty">No subfolders here.</div>
              )}
            </div>
          </>
        )}
        <div className="folder-browser-actions">
          <button onClick={onCancel}>Cancel</button>
          <button
            className="folder-browser-select-btn"
            disabled={!current || !current.path}
            onClick={() => onSelect(current.path)}
          >
            Select This Folder
          </button>
        </div>
      </div>
    </div>
  );
}

function formatBytes(bytes) {
  if (bytes == null) return "unknown";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes < 1024 * 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  return `${(bytes / (1024 * 1024 * 1024 * 1024)).toFixed(2)} TB`;
}

// shows the last bulk edit and undoes it (only PixKul's records change).
function UndoLastBulkEdit() {
  const [batch, setBatch] = useState(null);
  const [msg, setMsg] = useState(null);
  const load = () => fetchLastEdit().then((d) => setBatch(d.batch)).catch(() => {});
  useEffect(() => { load(); }, []);
  const what = { date: "date", location: "location", event: "event name" };
  return (
    <div className="config-section">
      <h3>Undo last bulk edit</h3>
      {!batch ? (
        <p className="config-hint">No bulk edits yet. Select photos in the Gallery (☑ Select) to change many at once.</p>
      ) : (
        <div className="config-current-value">
          <span>
            {what[batch.kind] || batch.kind} set to "{batch.new_value ?? ""}" on {batch.file_count} file(s), {batch.created_at}
            {batch.undone_at ? " (undone)" : ""}
          </span>
          <button
            disabled={!!batch.undone_at}
            onClick={async () => {
              try { const r = await undoEdit(batch.id); setMsg(`Undone: ${r.count} file(s) restored.`); load(); }
              catch (e) { setMsg(e.message); }
            }}
          >
            Undo
          </button>
        </div>
      )}
      {msg && <p className="config-hint">{msg}</p>}
    </div>
  );
}

export default function ConfigurationTab() {
  const [repositories, setRepositories] = useState([]);
  const [unhealthy, setUnhealthy] = useState([]);
  const [inputDir, setInputDirState] = useState(null);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [browserTarget, setBrowserTarget] = useState(null); // "input" | "repository" | null
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [debugEnabled, setDebugEnabledState] = useState(false);
  const [debugLogs, setDebugLogs] = useState([]);
  const [confirmDeleteLog, setConfirmDeleteLog] = useState(null);
  const [slideshowDuration, setSlideshowDurationState] = useState(4);
  const [showThumbnailTags, setShowThumbnailTagsState] = useState(true);
  const [maxFilesPerMemory, setMaxFilesPerMemoryState] = useState(25);
  const [maxFilesPerMemoryInput, setMaxFilesPerMemoryInput] = useState("25");
  const [maxFilesPerMemorySaved, setMaxFilesPerMemorySaved] = useState(false);
  const [slideshowSaved, setSlideshowSaved] = useState(false);
  const [faceDetSize, setFaceDetSizeState] = useState(640);
  const [faceDetSizeChoices, setFaceDetSizeChoices] = useState([640, 800, 1024, 1280]);
  const [faceDetSizeSaved, setFaceDetSizeSaved] = useState(false);
  const [rescanStatus, setRescanStatus] = useState(null);
  const [errorsSummary, setErrorsSummary] = useState(null);
  const [featureFlags, setFeatureFlags] = useState({});
  // {version, status} from /api/version; null until it answers.
  const [versionInfo, setVersionInfo] = useState(null);

  const loadAll = () => {
    fetchFeatureFlags().then(setFeatureFlags).catch(() => {});
    fetchRepositories().then((d) => setRepositories(d.repositories)).catch((e) => setError(e.message));
    fetchRepositoryHealth().then((d) => setUnhealthy(d.unhealthy)).catch(() => {});
    fetchInputDirectory().then((d) => setInputDirState(d.path)).catch((e) => setError(e.message));
    fetchProcessingStatus().then(setStatus).catch(() => {});
    fetchDebugMode().then((d) => setDebugEnabledState(d.enabled)).catch(() => {});
    fetchDebugLogs().then((d) => setDebugLogs(d.logs)).catch(() => {});
    fetchSlideshowDuration().then((d) => setSlideshowDurationState(d.seconds)).catch(() => {});
    fetchShowThumbnailTags().then((d) => setShowThumbnailTagsState(d.enabled)).catch(() => {});
    fetchMaxFilesPerMemory().then((d) => {
      setMaxFilesPerMemoryState(d.value);
      setMaxFilesPerMemoryInput(String(d.value));
    }).catch(() => {});
    fetchFaceDetectionSize().then((d) => { setFaceDetSizeState(d.size); setFaceDetSizeChoices(d.choices); }).catch(() => {});
    fetchRescanZeroFacesStatus().then(setRescanStatus).catch(() => {});
    fetchErrorsSummary().then(setErrorsSummary).catch(() => {});
    // A failed request is shown as "missing" rather than hiding the line.
    fetchVersion().then(setVersionInfo).catch(() => setVersionInfo({ version: null, status: "missing" }));
  };

  useEffect(() => { loadAll(); }, []);

  const handleFolderSelected = async (path) => {
    setBrowserTarget(null);
    setError(null);
    try {
      if (browserTarget === "input") {
        await setInputDirectory(path);
        setInputDirState(path);
      } else if (browserTarget === "repository") {
        await addRepository(path);
        loadAll();
      }
    } catch (e) {
      setError(e.message);
    }
  };

  const handleActivate = async (id) => {
    try {
      await activateRepository(id);
      loadAll();
    } catch (e) {
      setError(e.message);
    }
  };

  const handleDeleteConfirmed = async (id, deleteFiles) => {
    setConfirmDeleteId(null);
    try {
      await deleteRepository(id, deleteFiles);
      loadAll();
    } catch (e) {
      setError(e.message);
    }
  };

  const handleStart = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await startProcessing(inputDir);
      if (result.status === "already_running") {
        setError("Processing is already running.");
      }
      loadAll();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleStartRescan = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await startRescanZeroFaces();
      if (result.status === "already_running") {
        setError("A zero-face rescan is already running.");
      }
      loadAll();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleShowThumbnailTagsToggle = async (e) => {
    const enabled = e.target.checked;
    setError(null);
    try {
      const result = await setShowThumbnailTags(enabled);
      setShowThumbnailTagsState(result.enabled);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleMaxFilesPerMemorySave = async () => {
    const parsed = parseInt(maxFilesPerMemoryInput, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      setError("Must be a whole number of at least 1.");
      return;
    }
    setError(null);
    try {
      const result = await setMaxFilesPerMemory(parsed);
      setMaxFilesPerMemoryState(result.value);
      setMaxFilesPerMemoryInput(String(result.value));
      setMaxFilesPerMemorySaved(true);
      setTimeout(() => setMaxFilesPerMemorySaved(false), 2000);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDebugToggle = async (e) => {
    const enabled = e.target.checked;
    setError(null);
    try {
      const result = await setDebugMode(enabled);
      setDebugEnabledState(result.enabled);
      if (result.enabled) fetchDebugLogs().then((d) => setDebugLogs(d.logs)).catch(() => {});
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDeleteLogConfirmed = async (filename) => {
    setConfirmDeleteLog(null);
    try {
      await deleteDebugLog(filename);
      fetchDebugLogs().then((d) => setDebugLogs(d.logs)).catch(() => {});
    } catch (e) {
      setError(e.message);
    }
  };

  const handleSlideshowDurationSave = async () => {
    setError(null);
    setSlideshowSaved(false);
    try {
      await setSlideshowDuration(Number(slideshowDuration));
      setSlideshowSaved(true);
      setTimeout(() => setSlideshowSaved(false), 2000);
    } catch (e) {
      setError(e.message);
    }
  };

  const handleFaceDetSizeSave = async () => {
    setError(null);
    setFaceDetSizeSaved(false);
    try {
      await setFaceDetectionSize(Number(faceDetSize));
      setFaceDetSizeSaved(true);
      setTimeout(() => setFaceDetSizeSaved(false), 2000);
    } catch (e) {
      setError(e.message);
    }
  };

  const hasRepository = repositories.length > 0;
  const activeRepo = repositories.find((r) => r.is_active);

  return (
    <div className="config-page">
      <h2>Configuration</h2>

      {error && (
        <div className="merge-notice" style={{ background: "#4d2a2a", borderLeftColor: "#f88" }}>
          <span>{error}</span>
          <button onClick={() => setError(null)}>✕</button>
        </div>
      )}

      {unhealthy.length > 0 && (
        <div className="config-unhealthy-warning">
          {unhealthy.map((r) => (
            <div key={r.id} className="config-unhealthy-row">
              <div>
                <strong>
                  {r.reason === "read-only"
                    ? "⚠ Repository exists but isn't writable:"
                    : "⚠ Repository location no longer found on disk:"}
                </strong>{" "}
                <span>{r.path}</span>
                {r.reason === "read-only" && (
                  <p className="config-hint">
                    The folder is there, but PixKul can't write to it -- often a
                    read-only mount (common with NTFS-formatted external drives on
                    macOS). Try remounting it read-write, or remove this repository
                    and choose a writable location instead.
                  </p>
                )}
              </div>
              {confirmDeleteId === r.id ? (
                <span className="config-confirm-row">
                  {r.reason === "read-only" ? (
                    <>This will delete this repository's photo/video records from
                    PixKul. The files on disk are untouched -- only removes them
                    from PixKul's index. Continue?</>
                  ) : (
                    <>This will permanently delete this repository's photo/video records from PixKul
                    (the files themselves are already gone or unreachable). Continue?</>
                  )}
                  <button onClick={() => handleDeleteConfirmed(r.id, true)}>Yes, remove it and its data</button>
                  <button onClick={() => setConfirmDeleteId(null)}>Cancel</button>
                </span>
              ) : (
                <button onClick={() => setConfirmDeleteId(r.id)}>Remove This Repository</button>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="config-section">
        <h3>1. Bulk Load (for an existing library already on this computer)</h3>
        <p className="config-hint">
          Point PixKul at a folder already on this computer's disk to bring in a large existing
          collection efficiently -- files are read directly, not uploaded. For adding a handful of
          new photos day-to-day, or uploading from a phone, use the Upload button in Gallery instead.
          Changing this takes effect the next time you start processing -- no restart needed.
        </p>
        <div className="config-current-value">
          {inputDir || "Not set"}
          <button onClick={() => setBrowserTarget("input")}>Change...</button>
        </div>
      </div>

      <div className="config-section">
        <h3>2. Repository (where organized photos/videos are stored)</h3>
        <p className="config-hint">
          A repository's location, once chosen, can't be changed -- but you can add another one at
          any time (e.g. once a drive fills up). Only one is "active" for new processing at a time.
          Switching the active repository requires restarting PixKul.
        </p>
        <div className="config-repo-list">
          {repositories.map((r) => (
            <div key={r.id} className={"config-repo-row" + (r.is_active ? " config-repo-active" : "")}>
              <div className="config-repo-row-top">
                <span className="config-repo-path">{r.label ? `${r.label} -- ` : ""}{r.path}</span>
                {r.is_active ? (
                  <span className="config-repo-active-badge">✓ Active</span>
                ) : (
                  <button onClick={() => handleActivate(r.id)}>Set Active (needs restart)</button>
                )}
              </div>
              {r.path_exists && r.disk_total_bytes != null && (
                <div className="config-repo-space">
                  <div className="config-repo-space-bar">
                    <div
                      className={"config-repo-space-fill" + (r.disk_used_percent >= 90 ? " config-repo-space-fill-critical" : r.disk_used_percent >= 75 ? " config-repo-space-fill-warning" : "")}
                      style={{ width: `${Math.min(100, r.disk_used_percent ?? 0)}%` }}
                    />
                  </div>
                  <span className="config-hint config-repo-space-text">
                    PixKul's data here: {formatBytes(r.repo_size_bytes)} — {formatBytes(r.disk_free_bytes)} free of {formatBytes(r.disk_total_bytes)} on this drive
                    {r.disk_used_percent >= 90 && " — getting full, worth planning a new repository"}
                  </span>
                </div>
              )}
            </div>
          ))}
        </div>
        <button className="config-add-repo-btn" onClick={() => setBrowserTarget("repository")}>
          + Add Another Repository
        </button>
      </div>

      <div className="config-section">
        <h3>3. Processing</h3>
        {status && (
          <div className="config-status-box">
            <div>Status: <strong>{status.status}</strong></div>
            {/* while faces are grouped (stage "clustering") the counts are faces, not files. */}
            {status.status === "running" && (
              <div>Stage: {status.stage} -- {status.count_this_stage} of {status.total_files} {status.stage === "clustering" ? "faces" : "files"}</div>
            )}
            {status.status === "error" && <div className="config-status-error">Error: {status.error}</div>}
            {status.status === "done" && <div>Finished at {status.finished_at}</div>}
          </div>
        )}
        {errorsSummary && errorsSummary.total_errors > 0 && (
          <div className="config-status-box">
            <div><strong>{errorsSummary.total_errors}</strong> file(s) currently sitting in an error state</div>
            <p className="config-hint" style={{ margin: "4px 0 8px" }}>
              A file only gets automatically retried when its path is found during
              a scan of the input directory currently configured above -- files left
              over from a source you're not scanning anymore stay stuck here
              indefinitely. The paths below show where they actually are, so you
              know where to point a scan if you want them picked up.
            </p>
            {errorsSummary.breakdown.map((group) => (
              <div key={group.error_message || "unknown"} className="config-error-group">
                <div className="config-error-group-header">
                  {group.count}× {group.error_message || "(no error message recorded)"}
                </div>
                <ul className="config-error-samples">
                  {group.sample_paths.map((p) => <li key={p}>{p}</li>)}
                  {group.count > group.sample_paths.length && (
                    <li className="config-error-more">
                      ...and {group.count - group.sample_paths.length} more like this
                    </li>
                  )}
                </ul>
              </div>
            ))}
          </div>
        )}
        <div className="config-processing-actions">
          <button onClick={handleStart} disabled={busy || !hasRepository || status?.status === "running"}>
            {status?.status === "running" ? "Processing..." : "OK -- Start Processing"}
          </button>
          <button onClick={loadAll}>↻ Refresh</button>
        </div>
        {!hasRepository && <p className="config-hint">Add a repository above before starting.</p>}
      </div>

      <div className="config-section">
        <h3>4. Slideshow</h3>
        <p className="config-hint">
          How long each photo stays on screen before advancing to the next one, by default.
          Videos always play their own full length regardless of this setting.
        </p>
        <div className="config-current-value">
          <span>
            <input
              type="number"
              min="1"
              max="60"
              value={slideshowDuration}
              onChange={(e) => setSlideshowDurationState(e.target.value)}
              className="config-slideshow-duration-input"
            />
            {" "}seconds per photo
          </span>
          <button onClick={handleSlideshowDurationSave}>{slideshowSaved ? "Saved ✓" : "Save"}</button>
        </div>
      </div>

      <div className="config-section">
        <h3>5. Gallery Display</h3>
        <p className="config-hint">
          Whether thumbnails in Gallery show their location and person tags
          directly on the thumbnail. With this on, a photo with many people
          tagged can show quite a few tag chips stacked on one thumbnail. With
          it off, thumbnails show no tags at all -- opening any photo still
          shows every tag either way, this only affects the small thumbnail
          view.
        </p>
        <div className="config-current-value">
          <label className="config-debug-toggle">
            <input
              type="checkbox"
              checked={showThumbnailTags}
              onChange={handleShowThumbnailTagsToggle}
            />
            Show tags on thumbnails in Gallery
          </label>
        </div>
      </div>

      <div className="config-section">
        <h3>6. Face Detection</h3>
        <p className="config-hint">
          Before PixKul looks for faces, it resizes each photo down to this
          size for the detector. A larger size catches smaller and more
          distant faces more reliably -- especially in dense group photos,
          where each face takes up a much smaller part of the frame -- but
          takes longer to process. This applies to every photo processed
          from here on, not just group shots, so it's worth choosing with
          your library's overall size in mind before a large bulk import.
          Already-processed photos aren't automatically re-scanned when you
          change this -- use "🔄 Re-scan Faces" in the photo viewer for a
          specific photo you think missed someone.
        </p>
        <div className="config-face-detection-options">
          {faceDetSizeChoices.map((choice) => (
            <label key={choice} className="config-radio-option">
              <input
                type="radio"
                name="face-det-size"
                checked={Number(faceDetSize) === choice}
                onChange={() => setFaceDetSizeState(choice)}
              />
              <span>
                <strong>{choice}×{choice}</strong>
                {choice === 640 && " -- Fastest. Good for everyday photos with 1-4 people. May miss smaller faces in large group photos. (Default)"}
                {choice === 800 && " -- A bit slower. Better small-face detection; a reasonable middle ground if you have occasional group photos."}
                {choice === 1024 && " -- Noticeably slower per photo. The most reliable choice for consistently detecting everyone in dense group shots."}
                {choice === 1280 && " -- Slowest. Maximum thoroughness, for libraries with frequent large-group photos."}
              </span>
            </label>
          ))}
        </div>
        <div className="config-current-value">
          <button onClick={handleFaceDetSizeSave}>{faceDetSizeSaved ? "Saved ✓" : "Save"}</button>
        </div>
        <label className="config-checkbox-option" style={{ marginTop: "16px" }}>
          <input
            type="checkbox"
            checked={featureFlags.high_detail_rescan?.enabled || false}
            onChange={async (e) => {
              const enabled = e.target.checked;
              await setFeatureFlag("high_detail_rescan", enabled);
              setFeatureFlags((prev) => ({
                ...prev,
                high_detail_rescan: { ...prev.high_detail_rescan, enabled },
              }));
            }}
          />
          Show the High-Detail Rescan option in the photo/video viewer
          <span className="config-hint" style={{ display: "block", marginLeft: "24px" }}>
            An advanced, per-photo override of the detection size above -- hidden by default to
            keep the viewer simple; turn this on if you want it available.
          </span>
        </label>
        {/* Frames per video and the library re-scan of video faces */}
        <VideoFacesSettings />
        {/* face quality and blur finder switches, thresholds and scoring runs */}
        <FaceQualitySettings />
        {/* optimize faces for people with many faces; free disk space */}
        <OptimizeFacesSettings />
      </div>

      <div className="config-section">
        <h3>7. Re-scan Files With No Faces Found</h3>
        <p className="config-hint">
          If a large import from an external or removable drive ran into
          read hiccups partway through, some photos or videos can end up
          recorded as having zero faces even though they clearly have
          people in them -- the file simply couldn't be read reliably at
          the moment it was processed. This finds every file currently
          showing zero faces and re-tries detection on all of them in one
          pass, using the exact same re-scan a single photo's own
          "🔄 Re-scan Faces" button already uses -- just applied in bulk.
          Anyone already correctly tagged stays untouched either way.
        </p>
        {rescanStatus && (
          <div className="config-status-box">
            <div>Status: <strong>{rescanStatus.status}</strong></div>
            {rescanStatus.status === "running" && (
              <div>{rescanStatus.processed} of {rescanStatus.total} files checked</div>
            )}
            {rescanStatus.status === "error" && <div className="config-status-error">Error: {rescanStatus.error}</div>}
            {rescanStatus.status === "done" && (
              <div>
                Finished at {rescanStatus.finished_at} -- found faces in{" "}
                {rescanStatus.files_with_new_faces} of {rescanStatus.total} previously-empty
                files ({rescanStatus.new_faces_found} face{rescanStatus.new_faces_found === 1 ? "" : "s"} total).
              </div>
            )}
          </div>
        )}
        <div className="config-processing-actions">
          <button onClick={handleStartRescan} disabled={busy || rescanStatus?.status === "running"}>
            {rescanStatus?.status === "running" ? "Re-scanning..." : "Re-scan All Zero-Face Files"}
          </button>
          <button onClick={loadAll}>↻ Refresh</button>
        </div>
      </div>

      <div className="config-section">
        <h3>8. Debug Mode</h3>
        <p className="config-hint">
          When on, every file PixKul touches at every processing stage
          (metadata, hashing, duplicates, organizing, thumbnails,
          locations, faces) gets its own line in a plain-text log file,
          in the order it happened -- useful when something needs
          troubleshooting. Off by default, since it adds a small amount
          of overhead not worth paying on a normal run. Takes effect
          immediately, no restart needed.
        </p>
        <label className="config-debug-toggle">
          <input type="checkbox" checked={debugEnabled} onChange={handleDebugToggle} />
          Enable debug logging
        </label>

        {debugEnabled && (
          <div className="config-debug-logs">
            {debugLogs.length === 0 ? (
              <p className="config-hint">No debug log files yet -- one is created the next time PixKul processes or accesses files with this on.</p>
            ) : (
              <div className="config-debug-log-list">
                {debugLogs.map((log) => (
                  <div key={log.filename} className="config-debug-log-row">
                    <span className="config-debug-log-name">{log.filename}</span>
                    <span className="config-debug-log-meta">{log.created_at} -- {formatBytes(log.size_bytes)}</span>
                    <span className="config-debug-log-actions">
                      <a href={debugLogDownloadUrl(log.filename)} download={log.filename}>Download</a>
                      {confirmDeleteLog === log.filename ? (
                        <span className="config-confirm-row">
                          Delete this log?
                          <button onClick={() => handleDeleteLogConfirmed(log.filename)}>Yes, delete</button>
                          <button onClick={() => setConfirmDeleteLog(null)}>Cancel</button>
                        </span>
                      ) : (
                        <button onClick={() => setConfirmDeleteLog(log.filename)}>Delete</button>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="config-section">
        <h3>9. Memories</h3>
        <p className="config-hint">
          The most photos/videos a single memory video can be built from, across On
          This Day, Create From Search, and the Memory Configurator. Exists to
          prevent an accidentally huge search (thousands of matches) from being
          sent straight into video generation and overloading the server. Lower
          this if generation ever feels slow on your hardware; raise it if 25
          feels too restrictive for your library.
        </p>
        <div className="config-current-value">
          <input
            type="number"
            min="1"
            value={maxFilesPerMemoryInput}
            onChange={(e) => setMaxFilesPerMemoryInput(e.target.value)}
            style={{ width: "80px" }}
          />
          <button onClick={handleMaxFilesPerMemorySave}>
            {maxFilesPerMemorySaved ? "Saved ✓" : "Save"}
          </button>
        </div>
      </div>

      {/* Shared switch for the Android app's automatic upload (feature flag android_auto_upload). */}
      <div className="config-section">
        <h3>10. Android app</h3>
        <p className="config-hint">
          When this is on, the PixKul Android app sends new photos and videos from the phone to this
          computer by itself while the app is open, one at a time, and only when it can reach this
          computer. The first time, the phone asks what to send. You can pause or cancel it in the
          app's Upload screen. The same switch is in the app's Configuration screen. Use it on your
          trusted home network: PixKul has no login.
        </p>
        <label className="config-checkbox-option">
          <input
            type="checkbox"
            checked={featureFlags.android_auto_upload?.enabled || false}
            onChange={async (e) => {
              const enabled = e.target.checked;
              await setFeatureFlag("android_auto_upload", enabled);
              setFeatureFlags((prev) => ({
                ...prev,
                android_auto_upload: { ...prev.android_auto_upload, enabled },
              }));
            }}
          />
          Automatic upload from the Android app (off by default)
        </label>
        {/* QR code so the phone app connects by scanning instead of typing the address (own line, with a hint). */}
        <p className="config-hint" style={{ marginTop: "14px" }}>
          Connect the phone by scanning: press Show QR code in the Gallery's WiFi banner, then Scan QR code in the
          PixKul app. A TV has no scanner: turn on Show IP address and type the address on the TV.
        </p>
        {/* "Show IP address" switch: the address beside the QR code and in the Gallery banner */}
        <label className="config-checkbox-option">
          <input
            type="checkbox"
            checked={featureFlags.show_ip_address?.enabled || false}
            onChange={async (e) => {
              const enabled = e.target.checked;
              await setFeatureFlag("show_ip_address", enabled);
              setFeatureFlags((prev) => ({ ...prev, show_ip_address: { ...prev.show_ip_address, enabled } }));
            }}
          />
          Show IP address (off by default)
        </label>
      </div>

      {/* Undo the most recent Gallery bulk edit (date, location or event). */}
      <UndoLastBulkEdit />

      {/* Read-only About line, last on the tab. */}
      {versionInfo && (
        <div className="config-section">
          <h3>About PixKul</h3>
          <div className="config-current-value">
            {versionInfo.status === "ok"
              ? `PixKul ${versionInfo.version}`
              : `Version: unknown (VERSION file ${versionInfo.status === "invalid" ? "invalid" : "missing"})`}
          </div>
        </div>
      )}

      {browserTarget && (
        <FolderBrowser
          startPath={browserTarget === "input" ? inputDir : (activeRepo && activeRepo.path)}
          onSelect={handleFolderSelected}
          onCancel={() => setBrowserTarget(null)}
        />
      )}
    </div>
  );
}
