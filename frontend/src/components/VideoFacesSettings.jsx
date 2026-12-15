import { useEffect, useState, useCallback } from "react";
import { fetchVideoFaceFrames, setVideoFaceFrames, videoRescanStart, videoRescanStatus, videoRescanAction } from "../api";

// The trade-off shown next to each choice (same words on Android).
const TRADE_OFFS = {
  8: "Fastest, the same as before. Misses more angles and short appearances, so you tag more by hand.",
  30: "Faster than the default. May miss people who appear only briefly.",
  60: "Recommended. Videos under a minute: one frame every second (at least 8). Longer videos: 60 frames spread over the whole video.",
  120: "Most thorough: finds brief appearances and more angles, but scanning takes about twice as long as the default.",
};

function formatSeconds(s) {
  if (s == null) return "";
  if (s < 90) return `${Math.round(s)} seconds`;
  return `${Math.round(s / 60)} minutes`;
}

export default function VideoFacesSettings() {
  const [setting, setSetting] = useState(null);
  const [chosen, setChosen] = useState(60);
  const [saved, setSaved] = useState(false);
  const [job, setJob] = useState(null);
  const [scope, setScope] = useState("untagged");
  const [message, setMessage] = useState(null);

  const loadSetting = useCallback(() => {
    fetchVideoFaceFrames().then((s) => { setSetting(s); setChosen(s.frames); }).catch(() => {});
  }, []);
  const loadJob = useCallback(() => {
    videoRescanStatus().then(setJob).catch(() => {});
  }, []);

  useEffect(() => { loadSetting(); loadJob(); }, [loadSetting, loadJob]);
  useEffect(() => {
    if (job?.status !== "running") return undefined;
    const t = setInterval(loadJob, 2000);
    return () => clearInterval(t);
  }, [job?.status, loadJob]);

  const save = async () => {
    try {
      await setVideoFaceFrames(Number(chosen));
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      loadSetting();
    } catch (e) {
      setMessage(`Could not save: ${e.message}`);
    }
  };

  const start = async (dryRun) => {
    setMessage(null);
    if (!dryRun && !window.confirm(
      "Re-scan faces in videos now?\n\nPixKul first makes a backup copy of the library database, then groups the same " +
      "person in each video. Names and family-tree links are never changed or removed. You can undo the re-scan afterwards.")) return;
    try {
      const r = await videoRescanStart({ scope, dryRun });
      if (r.status === "blocked") setMessage("Not started: photos are being processed right now. Try again when processing has finished.");
      else if (r.status === "backup_failed") setMessage(`Not started: the backup copy could not be made (${r.error}). Nothing was changed.`);
      else if (r.status === "already_active") setMessage("A re-scan is already running or paused.");
      loadJob();
    } catch (e) {
      setMessage(`Could not start: ${e.message}`);
    }
  };

  const action = async (name) => {
    setMessage(null);
    if (name === "undo" && !window.confirm("Undo the last re-scan? Faces you tagged or changed since are left as they are.")) return;
    try {
      const r = await videoRescanAction(name);
      if (name === "undo" && r.status === "undone") {
        setMessage(`Undone: ${r.restored} face(s) put back${r.removed ? `, ${r.removed} added face(s) removed` : ""}${r.skipped ? `; ${r.skipped} left as they are because they changed since` : ""}.`);
      } else if (name === "undo" && r.status === "blocked") {
        setMessage("Finish or stop the paused re-scan first.");
      }
      loadJob();
    } catch (e) {
      setMessage(`${name} failed: ${e.message}`);
    }
  };

  const spf = setting?.seconds_per_frame;
  const running = job?.status === "running";
  const paused = job?.status === "paused";
  const dryRunDone = job && job.status === "done" && job.dry_run && job.scope === scope;
  const st = job?.stats;

  return (
    <div className="config-video-faces">
      <h4>Video faces</h4>
      <p className="config-hint">
        How many frames of each video PixKul looks at for faces. More frames find more people and more angles of each
        person; the same person in one video is then shown once (the other angles are kept out of sight and follow
        that face when you name it). Applies to videos scanned from now on and to "Re-scan faces in this video" in the
        viewer; videos already scanned are not re-scanned when you change it.
      </p>
      <div className="config-face-detection-options">
        {(setting?.choices || [8, 30, 60, 120]).map((n) => (
          <label key={n} className="config-radio-option">
            <input type="radio" name="video-face-frames" checked={Number(chosen) === n} onChange={() => setChosen(n)} />
            <span>
              <strong>{n} frames</strong>{n === setting?.default ? " (default)" : ""} -- {TRADE_OFFS[n]}
              {spf ? <em className="config-hint"> About {formatSeconds(n * spf)} for a long video on this computer.</em> : null}
            </span>
          </label>
        ))}
      </div>
      <p className="config-hint">
        {spf
          ? `Measured on this computer: about ${spf.toFixed(2)} seconds per frame.`
          : "The time per video shows here once PixKul has scanned its first video."}
      </p>
      <div className="config-current-value">
        <button onClick={save}>{saved ? "Saved ✓" : "Save"}</button>
      </div>

      <h4>Re-scan faces in videos</h4>
      <p className="config-hint">
        Groups the faces PixKul already found in your videos, so the same person in one video needs tagging only once.
        It uses the faces already stored (nothing is read from the videos again). If one face of a group already has a
        name, the others get that name; if a group holds two different names it is left exactly as it is and listed
        for you to check. Names and family-tree links are never changed or removed. Check first with a dry run
        (nothing is changed); the real run makes a backup copy of the database before it starts and can be undone.
      </p>
      <div className="config-current-value">
        <label>
          Videos:{" "}
          <select value={scope} onChange={(e) => setScope(e.target.value)} disabled={running || paused}>
            <option value="untagged">Only videos that still have faces to tag (recommended)</option>
            <option value="all">All videos</option>
          </select>
        </label>
      </div>
      <div className="config-processing-actions">
        <button onClick={() => start(true)} disabled={running || paused}>Check first (dry run)</button>
        <button onClick={() => start(false)} disabled={running || paused || !dryRunDone}
          title={dryRunDone ? "" : "Run the check (dry run) for these videos first"}>
          Re-scan now
        </button>
        {running && <button onClick={() => action("pause")}>Pause</button>}
        {paused && <button onClick={() => action("resume")}>Resume</button>}
        {paused && <button onClick={() => action("stop")}>Stop here</button>}
        {job?.last_run && !running && !paused && <button onClick={() => action("undo")}>Undo last re-scan</button>}
        <button onClick={loadJob}>↻ Refresh</button>
      </div>
      {message && <div className="config-status-box">{message}</div>}
      {job && job.status !== "idle" && (
        <div className="config-status-box">
          <div>
            {job.dry_run ? "Check (dry run, nothing changed)" : "Re-scan"}: <strong>{job.status}</strong>
            {" -- "}{job.processed} of {job.total} video(s)
          </div>
          {paused && <div>Paused. Videos already done stay done; Resume carries on with the rest.</div>}
          {job.status === "error" && <div className="config-status-error">Error: {job.error}</div>}
          {st && (
            <ul>
              <li>Faces still to tag in these videos: {st.to_tag_before} before, {st.to_tag_after} after</li>
              <li>People grouped (one face shown per person per video): {st.groups}</li>
              <li>Faces that {job.dry_run ? "would get" : "got"} a name from the same person in that video: {st.faces_named}</li>
              <li>Faces {job.dry_run ? "that would be" : ""} kept out of sight as extra angles: {st.faces_hidden}</li>
              <li>Faces {job.dry_run ? "that would be" : ""} kept out of sight because that person is already shown in the video: {st.same_person_hidden || 0}</li>
              <li>Groups left unchanged because they hold two different names: {st.conflicts}</li>
            </ul>
          )}
          {job.conflicts?.length > 0 && (
            <details>
              <summary>Groups left unchanged (please check these videos)</summary>
              <ul>
                {job.conflicts.map((c, i) => (
                  <li key={i}>Video #{c.file_id}: {c.names.join(" and ")} ({c.face_ids.length} faces)</li>
                ))}
              </ul>
            </details>
          )}
          {job.backup && <div className="config-hint">Backup made before the re-scan: {job.backup}</div>}
          {!running && !paused && (
            <button onClick={() => action("clear")}>Dismiss</button>
          )}
        </div>
      )}
    </div>
  );
}
