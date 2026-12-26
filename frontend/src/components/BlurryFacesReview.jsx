import { useEffect, useState } from "react";
import { fetchFeatureFlags, fetchBlurryFaces, markFaceNotBlurry, deleteFace } from "../api";

const PAGE = 60; // one page of the review, as the API pages it

export default function BlurryFacesReview({ onChanged }) {
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [data, setData] = useState({ total: 0, items: [] });
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  const load = (p = page) =>
    fetchBlurryFaces(p, PAGE).then((d) => { setData(d); setError(null); }).catch((e) => setError(e.message));

  useEffect(() => {
    fetchFeatureFlags().then((f) => {
      const on = !!(f && f.face_quality && f.face_quality.enabled);
      setEnabled(on);
      if (on) load(1);
    }).catch(() => {});
  }, []);

  if (!enabled) return null;

  const act = async (faceId, fn) => {
    setBusy(faceId);
    try {
      await fn(faceId);
      await load(page);
      onChanged && onChanged();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };
  const pages = Math.max(1, Math.ceil(data.total / PAGE));
  const go = (p) => { setPage(p); load(p); };

  return (
    <div className="needs-tagging-section blurry-faces-section">
      <h3 className="needs-tagging-header needs-tagging-header-toggle" onClick={() => setOpen((o) => !o)}>
        {open ? "▾" : "▸"} Blurry faces ({data.total.toLocaleString()})
      </h3>
      {open && (
        <>
          <p className="needs-tagging-empty">
            These faces were too blurry to group. Mark one "Not blurry" to let it group normally, or delete it.
            Nothing here is deleted unless you press Delete.
          </p>
          {error && <p className="needs-tagging-empty">{error}</p>}
          {data.items.length === 0 ? (
            <p className="needs-tagging-empty">No blurry faces.</p>
          ) : (
            <div className="person-grid" style={{ display: "flex", flexWrap: "wrap", gap: "10px" }}>
              {data.items.map((f) => (
                <div key={f.face_id} className="person-card" style={{ width: "130px", textAlign: "center" }}>
                  <img src={`/api/faces/${f.face_id}/crop`} alt="" style={{ width: "110px", height: "110px", objectFit: "cover" }} />
                  <div className="config-hint">
                    {f.person_name || "Unnamed"} · {f.sharpness != null ? Math.round(f.sharpness) : "?"}
                  </div>
                  <button disabled={busy === f.face_id} onClick={() => act(f.face_id, markFaceNotBlurry)}>Not blurry</button>
                  <button disabled={busy === f.face_id} onClick={() => act(f.face_id, deleteFace)}>Delete</button>
                </div>
              ))}
            </div>
          )}
          {pages > 1 && (
            <div className="config-current-value" style={{ gap: "8px", alignItems: "center" }}>
              <button disabled={page <= 1} onClick={() => go(page - 1)}>‹ Previous</button>
              <span>Page {page} of {pages}</span>
              <button disabled={page >= pages} onClick={() => go(page + 1)}>Next ›</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
