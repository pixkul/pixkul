import { useState, useEffect, useRef } from "react";
import { fetchPersonFaces, setPrimaryFace, clearFace, deleteFace, reassignFace, fetchSearchSuggestions } from "../api";

const PAGE_SIZE = 60;

export default function PersonFacesModal({ person, onClose, onChanged }) {
  const [faces, setFaces] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [primaryFaceId, setPrimaryFaceId] = useState(person.sample_face_id);
  // Renders/fetches faces in batches instead of all at once -- someone
  // appearing in a large share of a big library can easily have hundreds
  // of faces, which previously meant hundreds of simultaneous image
  // requests the moment this modal opened.
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  // "This isn't [Name]" -- only ONE face's search box is ever open at a
  // time (reassignOpenFor holds that one face_id), with suggestions
  // fetched on demand, the same on-demand pattern used for tagging
  // elsewhere -- never pre-rendered per face, which matters here given
  // a person can have hundreds of faces loaded in this same modal.
  const [reassignOpenFor, setReassignOpenFor] = useState(null);
  const [reassignText, setReassignText] = useState("");
  const [reassignSuggestions, setReassignSuggestions] = useState([]);
  const reassignDebounceRef = useRef(null);

  const load = () =>
    fetchPersonFaces(person.id)
      .then((data) => {
        setFaces(data);
        if (data.length > 0 && data[0].representative_face_id) {
          setPrimaryFaceId(data[0].representative_face_id);
        }
      })
      .catch((e) => setError(e.message));

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
    load();
  }, [person.id]);

  const handleSetPrimary = async (faceId) => {
    setBusy(true);
    await setPrimaryFace(person.id, faceId);
    setPrimaryFaceId(faceId);
    setBusy(false);
    onChanged();
  };

  const handleClear = async (faceId) => {
    if (!window.confirm(
      "Clear (unassign) this face from " + person.name + "?\n\n" +
      "The photo stays in the gallery — it just loses this person's tag on this one photo."
    )) return;
    setBusy(true);
    await clearFace(faceId);
    setBusy(false);
    onChanged();
    load();
  };

  const handleDelete = async (faceId) => {
    if (!window.confirm(
      "Delete this face detection permanently?\n\n" +
      "The photo stays in the gallery — it just loses this person's tag on this one photo."
    )) return;
    setBusy(true);
    await deleteFace(faceId);
    setBusy(false);
    onChanged();
    load();
  };

  const openReassign = (faceId) => {
    setReassignOpenFor(faceId);
    setReassignText("");
    setReassignSuggestions([]);
  };

  const closeReassign = () => {
    setReassignOpenFor(null);
    setReassignText("");
    setReassignSuggestions([]);
  };

  const handleReassignTextChange = (value) => {
    setReassignText(value);
    if (reassignDebounceRef.current) clearTimeout(reassignDebounceRef.current);
    if (!value.trim()) {
      setReassignSuggestions([]);
      return;
    }
    reassignDebounceRef.current = setTimeout(() => {
      fetchSearchSuggestions("person", value)
        .then((results) => setReassignSuggestions(results.filter((name) => name !== person.name)))
        .catch(() => {});
    }, 200);
  };

  const handleReassignConfirm = async (faceId, targetName) => {
    const name = (targetName || reassignText).trim();
    if (!name) return;
    setBusy(true);
    setError(null);
    try {
      await reassignFace(faceId, name);
      closeReassign();
      onChanged();
      load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const visibleFaces = faces.slice(0, visibleCount);
  const remaining = faces.length - visibleFaces.length;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={(e) => e.stopPropagation()}>
        <h3>All faces for {person.name} ({faces.length})</h3>
        <p className="modal-subtitle">
          Set any face as the primary thumbnail. Clearing or deleting a face only removes
          this person's tag from that one photo — the photo itself always stays in the gallery.
        </p>
        {error && <p style={{ color: "#f88" }}>{error}</p>}

        <div className="face-drilldown-grid">
          {visibleFaces.map((f) => (
            <div key={f.face_id} className={`face-drilldown-item ${f.face_id === primaryFaceId ? "is-primary" : ""}`}>
              <img src={`/api/faces/${f.face_id}/crop`} alt="" loading="lazy" />
              <div className="face-drilldown-meta">{f.true_datetime || "unknown date"}</div>
              <div className="face-drilldown-meta">{f.file_type}</div>

              {f.face_id === primaryFaceId ? (
                <div className="primary-badge">★ Primary</div>
              ) : (
                <button className="fd-primary" disabled={busy} onClick={() => handleSetPrimary(f.face_id)}>Set Primary</button>
              )}

              <div className="face-drilldown-actions">
                <button className="fd-clear" disabled={busy} onClick={() => handleClear(f.face_id)}>Clear</button>
                <button className="fd-delete" disabled={busy} onClick={() => handleDelete(f.face_id)}>Delete</button>
              </div>
              <button
                className="fd-reassign-toggle"
                disabled={busy}
                onClick={() => (reassignOpenFor === f.face_id ? closeReassign() : openReassign(f.face_id))}
              >
                This isn't {person.name}
              </button>
              {reassignOpenFor === f.face_id && (
                <div className="fd-reassign-box">
                  <input
                    type="text"
                    autoFocus
                    placeholder="Who is it? (existing or new name)"
                    value={reassignText}
                    onChange={(e) => handleReassignTextChange(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") handleReassignConfirm(f.face_id); }}
                  />
                  {reassignSuggestions.length > 0 && (
                    <div className="suggestion-dropdown">
                      {reassignSuggestions.map((name) => (
                        <div
                          key={name}
                          className="suggestion-item"
                          onMouseDown={(e) => { e.preventDefault(); handleReassignConfirm(f.face_id, name); }}
                        >
                          {name}
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="fd-reassign-box-actions">
                    <button disabled={busy || !reassignText.trim()} onClick={() => handleReassignConfirm(f.face_id)}>
                      Move to this person
                    </button>
                    <button onClick={closeReassign}>Cancel</button>
                  </div>
                </div>
              )}
            </div>
          ))}
          {faces.length === 0 && !error && <p>No faces remaining for this person.</p>}
        </div>

        {remaining > 0 && (
          <button
            className="modal-close-btn"
            style={{ marginRight: 10 }}
            onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
          >
            Load {Math.min(remaining, PAGE_SIZE)} more ({remaining} remaining)
          </button>
        )}

        <button className="modal-close-btn" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
