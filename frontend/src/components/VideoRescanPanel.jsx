import { useState, useEffect, useRef } from "react";
import { rescanOneVideo, videoRescanAction } from "../api";

// Check (dry run) -> Re-scan this video -> Undo, for one video.
export default function VideoRescanPanel({ fileId, includeDeleted = false }) {
  const [redetect, setRedetect] = useState(false);
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  // Bring the panel (and later its result line) into view; it opens below the video.
  const panelRef = useRef(null);
  useEffect(() => { panelRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, [check, result, error]);

  // A different video (Prev/Next) starts clean.
  useEffect(() => { setCheck(null); setResult(null); setError(null); setRedetect(false); }, [fileId]);
  // Bringing back deleted faces means reading the video again; a changed box needs a new Check.
  const readAgain = redetect || includeDeleted;
  useEffect(() => { setCheck(null); }, [includeDeleted]);

  const run = async (dryRun) => {
    setBusy(true); setError(null);
    try {
      const r = await rescanOneVideo(fileId, { dryRun, redetect: readAgain, includeDeleted });
      if (r.status === "blocked") setError("The library re-scan in Configuration is running or paused; try again after it.");
      else if (dryRun) { setCheck(r); setResult(null); }
      else { setResult(r); setCheck(null); }
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const undo = async () => {
    setBusy(true);
    try {
      const r = await videoRescanAction("undo");
      setResult(null);
      setError(r.status === "undone" ? `Undone: ${r.restored} face(s) put back${r.removed ? `, ${r.removed} removed` : ""}.` : "Nothing to undo.");
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const s = check?.stats;
  return (
    <div className="lightbox-video-rescan" ref={panelRef}>
      <label className="lightbox-include-deleted-toggle">
        <input type="checkbox" checked={readAgain} disabled={includeDeleted}
          onChange={(e) => { setRedetect(e.target.checked); setCheck(null); }} />
        Read the video again (slower, finds more angles)
      </label>
      <div className="lightbox-video-rescan-hint">
        Check shows what would change; Continue does it. The same person is shown once; names are never changed.
      </div>
      <div>
        <button className="lightbox-rescan-start" disabled={busy} onClick={() => run(true)}>
          {busy && !check ? "Checking..." : "Check"}
        </button>{" "}
        <button className="lightbox-rescan-start" disabled={busy || !check} onClick={() => run(false)}
          title={check ? "" : "Check first"}>
          {busy && check ? "Working..." : "Continue"}
        </button>
      </div>
      {check && !check.redetect && s && (
        <div className="lightbox-regenerate-message">
          Faces to tag in this video: {s.to_tag_before} now, {s.to_tag_after} after.{" "}
          {s.faces_named > 0 && `${s.faces_named} face(s) would get the name already given to that person. `}
          {s.same_person_hidden > 0 && `${s.same_person_hidden} face(s) of the same person would be hidden (already tagged the same). `}
          {s.conflicts > 0 && `${s.conflicts} group(s) hold two different names and would be left as they are.`}
        </div>
      )}
      {check && check.redetect && (
        <div className="lightbox-regenerate-message">
          Will read {check.frames} frame(s){check.estimated_seconds ? `, about ${Math.max(1, Math.round(check.estimated_seconds))} seconds on this computer` : ""}.
        </div>
      )}
      {result && (
        <div className="lightbox-regenerate-message">
          Done. Faces to tag in this video: {result.to_tag_before} before, {result.to_tag_after} now
          {result.new_faces ? ` (${result.new_faces} new face(s) found)` : ""}.
          {result.conflicts?.length > 0 && ` ${result.conflicts.length} group(s) with two names were left as they are.`}{" "}
          {result.changed_faces > 0 && <button className="lightbox-date-cancel" disabled={busy} onClick={undo}>Undo</button>}
        </div>
      )}
      {error && <div className="lightbox-date-error">{error}</div>}
    </div>
  );
}
