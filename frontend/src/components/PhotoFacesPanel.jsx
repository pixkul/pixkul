import { useState, useEffect, useRef } from "react";
import { fetchFileFaces, reassignFace, deleteFace, fetchSearchSuggestions } from "../api";

export default function PhotoFacesPanel({ fileId, onClose, onFacesChanged, onViewPerson }) {
  const [faces, setFaces] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const trackRef = useRef(null);

  // Only ONE face's edit box is ever open at a time, on demand --
  // same reasoning as PersonFacesModal's "This isn't [Name]": avoids
  // rendering a search box per face when a photo can have many.
  const [editingFaceId, setEditingFaceId] = useState(null);
  const [editText, setEditText] = useState("");
  const [suggestions, setSuggestions] = useState([]);
  const debounceRef = useRef(null);

  const load = () => {
    setLoading(true);
    fetchFileFaces(fileId)
      .then((d) => setFaces(d.faces))
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileId]);

  const notifyParent = (updatedFaces) => {
    if (!onFacesChanged) return;
    // De-duplicated {id, name} pairs, dropping any still-unnamed
    // faces -- this becomes the photo's new person-tag list, the
    // exact same shape Gallery/Lightbox already expect.
    const seen = new Map();
    for (const f of updatedFaces) {
      if (f.person_id && f.person_name) seen.set(f.person_id, { id: f.person_id, name: f.person_name });
    }
    onFacesChanged([...seen.values()]);
  };

  const openEdit = (faceId, currentName) => {
    setEditingFaceId(faceId);
    setEditText(currentName || "");
    setSuggestions([]);
  };

  const closeEdit = () => {
    setEditingFaceId(null);
    setEditText("");
    setSuggestions([]);
  };

  const handleEditTextChange = (value) => {
    setEditText(value);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!value.trim()) {
      setSuggestions([]);
      return;
    }
    debounceRef.current = setTimeout(() => {
      fetchSearchSuggestions("person", value).then(setSuggestions).catch(() => {});
    }, 200);
  };

  const handleConfirmName = async (faceId, nameOverride) => {
    const name = (nameOverride || editText).trim();
    if (!name) return;
    setBusy(true);
    setError(null);
    try {
      await reassignFace(faceId, name);
      closeEdit();
      const fresh = await fetchFileFaces(fileId);
      setFaces(fresh.faces);
      notifyParent(fresh.faces);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (faceId) => {
    if (!window.confirm("Delete this face from this photo? The photo itself stays in your gallery.")) return;
    setBusy(true);
    setError(null);
    try {
      await deleteFace(faceId);
      const fresh = await fetchFileFaces(fileId);
      setFaces(fresh.faces);
      notifyParent(fresh.faces);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const scrollTrack = (direction) => {
    if (trackRef.current) {
      trackRef.current.scrollBy({ left: direction * 260, behavior: "smooth" });
    }
  };

  const editingFace = faces.find((f) => f.id === editingFaceId);

  return (
    <div className="filmstrip-section">
      <div className="filmstrip-label-row">
        <span className="filmstrip-label">
          {loading ? "Loading faces..." : error ? error :
            faces.length === 0 ? "No faces detected in this photo." :
            `${faces.length} face${faces.length === 1 ? "" : "s"} detected — tap any to name, correct, or remove`}
        </span>
        <button className="filmstrip-close" onClick={onClose}>Hide faces ✕</button>
      </div>

      {faces.length > 0 && (
        <div className="filmstrip-row">
          <button className="filmstrip-nav" onClick={() => scrollTrack(-1)} aria-label="Scroll left">‹</button>
          <div className="filmstrip-track" ref={trackRef}>
            {faces.map((f) => (
              <div
                key={f.id}
                className={"filmstrip-frame" + (editingFaceId === f.id ? " selected" : "")}
                onClick={() => (editingFaceId === f.id ? closeEdit() : openEdit(f.id, f.person_name))}
              >
                <img src={`/api/faces/${f.id}/crop`} alt="" className="face-thumb" />
                <div className={"fs-name" + (f.person_name ? "" : " unnamed")}>
                  {f.person_name || "Unnamed"}
                </div>
                {f.hidden_angles > 0 && <div className="fs-angles">+{f.hidden_angles} angles</div>}
                {/* marked blurry by the face quality score */}
                {f.blur_state === 1 && <div className="fs-angles" title="Marked blurry">Blurry</div>}
              </div>
            ))}
          </div>
          <button className="filmstrip-nav" onClick={() => scrollTrack(1)} aria-label="Scroll right">›</button>
        </div>
      )}

      {editingFace && (
        <div className="fs-edit-panel">
          <img src={`/api/faces/${editingFace.id}/crop`} alt="" className="face-thumb-sm" />
          <div className="fs-edit-input-wrap">
            <input
              type="text"
              autoFocus
              placeholder="Who is this?"
              value={editText}
              onChange={(e) => handleEditTextChange(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") handleConfirmName(editingFace.id); }}
            />
            {suggestions.length > 0 && (
              <div className="suggestion-dropdown">
                {suggestions.map((name) => (
                  <div
                    key={name}
                    className="suggestion-item"
                    onMouseDown={(e) => { e.preventDefault(); handleConfirmName(editingFace.id, name); }}
                  >
                    {name}
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="fs-actions">
            <button className="fs-save" disabled={busy || !editText.trim()} onClick={() => handleConfirmName(editingFace.id)}>Save</button>
            {editingFace.person_id && (
              <button
                className="fs-tree"
                title={`Go to ${editingFace.person_name}'s page in Persons to set up relationships`}
                onClick={() => onViewPerson && onViewPerson(editingFace.person_id)}
              >
                🌳
              </button>
            )}
            <button className="fs-cancel" onClick={closeEdit}>Cancel</button>
            <button className="fs-delete" disabled={busy} onClick={() => handleDelete(editingFace.id)}>Delete</button>
          </div>
        </div>
      )}
    </div>
  );
}
