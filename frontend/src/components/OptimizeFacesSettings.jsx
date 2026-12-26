import { useEffect, useRef, useState } from "react";
import {
  fetchFeatureFlags, setFeatureFlag, fetchOptimizeStatus, startOptimize, optimizeAction, setOptimizeMinFaces,
} from "../api";

// how a dry run reads in one line.
function describePlan(p) {
  if (!p) return "";
  if (p.status === "blocked") return p.reason;
  if (p.action === "slim") return `${p.faces.toLocaleString()} faces of ${p.people.length} people, about ${p.mb} MB freed.`;
  const secs = p.estimated_seconds != null ? `, about ${Math.max(1, Math.round(p.estimated_seconds))} s` : "";
  return `${p.people.length} people, ${p.faces.toLocaleString()} faces${secs}.`;
}

export default function OptimizeFacesSettings() {
  const [flags, setFlags] = useState({});
  const [st, setSt] = useState(null);
  const [minFaces, setMinFaces] = useState("500");
  const [plan, setPlan] = useState(null);
  const [msg, setMsg] = useState(null);
  const timer = useRef(null);

  const refresh = () => fetchOptimizeStatus().then((s) => { setSt(s); return s; }).catch((e) => setMsg(e.message));
  useEffect(() => {
    fetchFeatureFlags().then(setFlags).catch(() => {});
    refresh().then((s) => s && setMinFaces(String(s.min_faces)));
    return () => clearInterval(timer.current);
  }, []);
  const status = st && st.job ? st.job.status : "idle";
  useEffect(() => {
    clearInterval(timer.current);
    if (status === "running" || status === "pausing") timer.current = setInterval(refresh, 2000);
  }, [status]);

  const on = (k) => !!(flags[k] && flags[k].enabled);
  const toggle = async (k, enabled) => {
    await setFeatureFlag(k, enabled);
    setFlags((prev) => ({ ...prev, [k]: { ...(prev[k] || {}), enabled } }));
    if (k === "optimize_faces" && !enabled && on("slim_extra_faces")) {
      await setFeatureFlag("slim_extra_faces", false); // only shown while Optimize faces is on
      setFlags((prev) => ({ ...prev, slim_extra_faces: { ...(prev.slim_extra_faces || {}), enabled: false } }));
    }
    setPlan(null);
  };
  const run = async (fn) => {
    setMsg(null);
    try {
      const r = await fn();
      if (r && r.status === "blocked") setMsg(r.reason);
      await refresh();
      return r;
    } catch (e) {
      setMsg(e.message);
      return null;
    }
  };
  const check = async (action) => setPlan(await run(() => startOptimize(action, { dryRun: true })));
  const go = async (action) => {
    if (action === "slim" && !window.confirm(
      "Slim the extra faces of optimized people?\n\nTheir face pictures are deleted and their face data removed to " +
      "free space. The faces stay in place (names, search, Map, Memories and counts do not change) and " +
      "\"Restore all slimmed faces\" brings them back. A database backup is made first.")) return;
    setPlan(null);
    await run(() => startOptimize(action, { dryRun: false }));
  };
  const saveMin = () => run(async () => {
    const r = await setOptimizeMinFaces(Number(minFaces));
    setMinFaces(String(r.min_faces));
    setPlan(null);
    return r;
  });

  const job = st ? st.job : null;
  const busy = status === "running" || status === "pausing";
  return (
    <div className="optimize-faces-settings" style={{ marginTop: "20px" }}>
      <h4 style={{ margin: "0 0 6px" }}>Optimize faces</h4>
      <label className="config-checkbox-option">
        <input type="checkbox" checked={on("optimize_faces")} onChange={(e) => toggle("optimize_faces", e.target.checked)} />
        Optimize faces for people with many faces
        <span className="config-hint" style={{ display: "block", marginLeft: "24px" }}>
          For named people with many faces, PixKul keeps a short summary (up to 8 looks and the 200 best faces), so
          matching new photos and opening their faces stay fast. Nothing is removed. New imports keep the summary up
          to date.
        </span>
      </label>
      {on("optimize_faces") && (
        <div style={{ marginLeft: "24px" }}>
          <div className="config-current-value" style={{ alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <span>Offer people with at least</span>
            <input type="number" min="1" style={{ width: "80px" }} value={minFaces} onChange={(e) => setMinFaces(e.target.value)} />
            <span>faces</span>
            <button onClick={saveMin}>Save</button>
          </div>
          <div className="config-current-value" style={{ alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <button disabled={busy} onClick={() => check("optimize")}>Check</button>
            <button disabled={busy || !plan || plan.action !== "optimize" || !plan.people || !plan.people.length}
              onClick={() => go("optimize")}>Optimize now</button>
            <button disabled={busy || !st || !st.optimized_people}
              onClick={() => window.confirm("Undo optimize for everyone? PixKul then works as before.") && run(() => optimizeAction("undo"))}>
              Undo optimize for everyone
            </button>
            {st && <span className="config-hint">{st.optimized_people} people optimized</span>}
          </div>
          <label className="config-checkbox-option">
            <input type="checkbox" checked={on("slim_extra_faces")} onChange={(e) => toggle("slim_extra_faces", e.target.checked)} />
            Free disk space: slim the extra faces of optimized people
            <span className="config-hint" style={{ display: "block", marginLeft: "24px" }}>
              Removes the face picture and face data of extra faces (never the 200 best, the primary face or a video's
              main face). The faces stay, so names, search, Map and Memories do not change. Runs only when you press
              Slim now; Restore brings them back by reading the photos again.
            </span>
          </label>
          {on("slim_extra_faces") && (
            <div className="config-current-value" style={{ alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <button disabled={busy} onClick={() => check("slim")}>Check</button>
              <button disabled={busy || !plan || plan.action !== "slim" || !plan.faces} onClick={() => go("slim")}>Slim now</button>
            </div>
          )}
        </div>
      )}
      {st && st.slimmed_faces > 0 && (
        <div className="config-current-value" style={{ alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span className="config-hint">{st.slimmed_faces.toLocaleString()} faces are slimmed.</span>
          <button disabled={busy} onClick={() => run(() => startOptimize("restore", { dryRun: false }))}>Restore all slimmed faces</button>
        </div>
      )}
      {plan && <p className="config-hint">{describePlan(plan)}</p>}
      {job && job.status !== "idle" && (
        <div className="config-current-value" style={{ alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span className="config-hint">
            {job.action}: {job.status}, {job.done} of {job.total} people, {job.faces.toLocaleString()} faces
            {job.failed ? `, ${job.failed} could not be restored (file missing?)` : ""}
            {job.error ? ` (${job.error})` : ""}
          </span>
          {busy && <button onClick={() => run(() => optimizeAction("pause"))}>Pause</button>}
          {status === "paused" && <button onClick={() => run(() => optimizeAction("resume"))}>Resume</button>}
          {(status === "paused" || status === "done") && <button onClick={() => run(() => optimizeAction("clear"))}>Clear</button>}
        </div>
      )}
      {msg && <p className="config-hint" style={{ color: "var(--danger, #c0392b)" }}>{msg}</p>}
    </div>
  );
}
