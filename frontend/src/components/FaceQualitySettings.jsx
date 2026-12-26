import { useEffect, useRef, useState } from "react";
import {
  fetchFeatureFlags, setFeatureFlag, fetchBlurThresholds, saveBlurThresholds,
  fetchQualityJob, startQualityJob, pauseQualityJob, fetchDeblurModel, downloadDeblurModel,
} from "../api";

// the four switches (feature flags), all off by default.
const SWITCHES = [
  ["face_quality", "Face quality",
    "Scores every new face (sharpness, size, head turn). The sharpest face of a person in a video is the one shown, " +
    "person cards show the best face, and the Persons tab gets a Blurry faces review."],
  ["sharp_video_frames", "Sharp video frames",
    "When reading a video, uses the sharpest of the next few frames at each sample point. Face detection time is " +
    "the same; a little more of the video is decoded."],
  ["blurry_faces_ungrouped", "Keep blurry faces out of grouping",
    "Blurry faces are not matched to people and do not start new groups. Nothing is deleted: they wait in the " +
    "Blurry faces review. Needs Face quality."],
  ["blur_finder", "Blur finder",
    "Adds Sharpen to the photo viewer: you " +
    "check the sharpened version with a slider and keep it as a version of the photo. The original is never changed."],
  ["ai_deblur", "AI deblur",
    "Adds AI deblur next to Light / Medium / Strong in the photo viewer: a local AI model removes motion blur " +
    "(about a minute per photo). Runs only on this computer; the model (92 MB) is downloaded once. Needs Blur finder."],
];

// The one-time model download for AI deblur.
function DeblurModelRow() {
  const [m, setM] = useState(null);
  const [err, setErr] = useState(null);
  const timer = useRef(null);
  const load = () => fetchDeblurModel().then(setM).catch((e) => setErr(e.message));
  useEffect(() => { load(); return () => clearInterval(timer.current); }, []);
  useEffect(() => {
    clearInterval(timer.current);
    if (m && m.downloading) timer.current = setInterval(load, 1000);
  }, [m && m.downloading]);
  const start = async () => { setErr(null); try { setM(await downloadDeblurModel()); } catch (e) { setErr(e.message); } };
  if (!m) return null;
  return (
    <div className="config-current-value deblur-model-row" style={{ alignItems: "center", gap: "10px", flexWrap: "wrap", marginLeft: "24px" }}>
      {m.present ? <span className="config-hint">✓ AI deblur model ready</span>
        : m.downloading ? <span className="config-hint">Downloading the model… {Math.floor((m.received / m.total) * 100)}%</span>
        : <button onClick={start}>Download the AI deblur model ({m.size_mb} MB)</button>}
      {!m.present && !m.downloading && m.error && (
        <span className="config-hint" style={{ color: "var(--danger, #c0392b)", display: "block" }}>
          Download failed: {m.error}. You can also download it yourself from {m.url} and save it as {m.path}.
        </span>
      )}
      {err && <span className="config-hint" style={{ color: "var(--danger, #c0392b)" }}>{err}</span>}
    </div>
  );
}

function JobRow({ kind, label, enabled }) {
  const [job, setJob] = useState(null);
  const [err, setErr] = useState(null);
  const timer = useRef(null);
  const load = () => fetchQualityJob(kind).then(setJob).catch((e) => setErr(e.message));
  useEffect(() => { load(); return () => clearInterval(timer.current); }, []);
  useEffect(() => {
    clearInterval(timer.current);
    if (job && (job.status === "running" || job.status === "pausing")) timer.current = setInterval(load, 2000);
  }, [job && job.status]);
  const act = async (fn) => { setErr(null); try { setJob(await fn(kind)); } catch (e) { setErr(e.message); } };
  const running = job && (job.status === "running" || job.status === "pausing");
  return (
    <div className="config-current-value" style={{ alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
      <button disabled={!enabled || running} onClick={() => act(startQualityJob)}>
        {job && job.status === "paused" ? `Resume: ${label}` : label}
      </button>
      {running && <button onClick={() => act(pauseQualityJob)}>Pause</button>}
      {job && job.status !== "idle" && (
        <span className="config-hint">
          {job.status}: {job.processed.toLocaleString()} of {job.total.toLocaleString()}
          {`, ${job.flagged.toLocaleString()} blurry`}
          {job.error ? ` (${job.error})` : ""}
        </span>
      )}
      {err && <span className="config-hint" style={{ color: "var(--danger, #c0392b)" }}>{err}</span>}
    </div>
  );
}

export default function FaceQualitySettings() {
  const [flags, setFlags] = useState({});
  const [thr, setThr] = useState(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    fetchFeatureFlags().then(setFlags).catch(() => {});
    fetchBlurThresholds().then(setThr).catch(() => {});
  }, []);

  const on = (k) => !!(flags[k] && flags[k].enabled);
  const toggle = async (k, enabled) => {
    await setFeatureFlag(k, enabled);
    setFlags((prev) => ({ ...prev, [k]: { ...(prev[k] || {}), enabled } }));
    if (k === "face_quality" && !enabled && on("blurry_faces_ungrouped")) {
      await setFeatureFlag("blurry_faces_ungrouped", false);  // needs Face quality
      setFlags((prev) => ({ ...prev, blurry_faces_ungrouped: { ...(prev.blurry_faces_ungrouped || {}), enabled: false } }));
    }
    if (k === "blur_finder" && !enabled && on("ai_deblur")) { // AI deblur needs Blur finder
      await setFeatureFlag("ai_deblur", false);
      setFlags((prev) => ({ ...prev, ai_deblur: { ...(prev.ai_deblur || {}), enabled: false } }));
    }
  };
  const saveThr = async () => {
    try {
      const r = await saveBlurThresholds({ face: Number(thr.face) });
      setThr((t) => ({ ...t, ...r }));
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) { alert(e.message); }
  };

  return (
    <div className="face-quality-settings" style={{ marginTop: "20px" }}>
      <h4 style={{ margin: "0 0 6px" }}>Face quality and blur finder</h4>
      <p className="config-hint">Each switch is off until you turn it on. With all of them off, PixKul works as before.</p>
      {SWITCHES.map(([k, label, hint]) => (
        <div key={k}>
          <label className="config-checkbox-option">
            <input
              type="checkbox"
              checked={on(k)}
              disabled={(k === "blurry_faces_ungrouped" && !on("face_quality")) || (k === "ai_deblur" && !on("blur_finder"))}
              onChange={(e) => toggle(k, e.target.checked)}
            />
            {label}
            <span className="config-hint" style={{ display: "block", marginLeft: "24px" }}>{hint}</span>
          </label>
          {k === "ai_deblur" && on("ai_deblur") && <DeblurModelRow />}
        </div>
      ))}
      {thr && on("face_quality") && (
        <div className="config-current-value" style={{ alignItems: "center", gap: "8px", flexWrap: "wrap", marginTop: "8px" }}>
          <span>Faces are blurry when sharpness is under</span>
          <input type="number" min="1" max="9999" style={{ width: "70px" }} value={thr.face}
            onChange={(e) => setThr({ ...thr, face: e.target.value })} />
          <button onClick={saveThr}>{saved ? "Saved ✓" : "Save"}</button>
          <span className="config-hint">(default {thr.face_default}; higher = more faces marked blurry)</span>
        </div>
      )}
      {on("face_quality") && <JobRow kind="faces" label="Score existing faces" enabled />}
    </div>
  );
}
