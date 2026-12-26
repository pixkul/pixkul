import { useState, useEffect } from "react";
import { thumbnailUrl, regenerateFaces, setTrueDate, saveLocation, saveEventText, fetchFeatureFlags,
  originalMediaUrl } from "../api";
import PlaceSuggestions from "./PlaceSuggestions";
import LayerViewer from "./LayerViewer";
import PhotoFacesPanel from "./PhotoFacesPanel";
import VideoRescanPanel from "./VideoRescanPanel";
import { useBackButtonClose } from "../hooks/useBackButtonClose";
import { usePlayableVideo } from "../hooks/usePlayableVideo";

const UNKNOWN_MAKE_VALUES = new Set(["unknown", "unknown-make", "android(unknown-make)"]);
const UNKNOWN_MODEL_VALUES = new Set(["unknown", "unknown-model"]);

function formatMakeModel(make, model) {
  const makeClean = (make || "").trim();
  const modelClean = (model || "").trim();
  const makeIsUnknown = !makeClean || UNKNOWN_MAKE_VALUES.has(makeClean.toLowerCase());
  const modelIsUnknown = !modelClean || UNKNOWN_MODEL_VALUES.has(modelClean.toLowerCase());
  if (makeIsUnknown && modelIsUnknown) return null;
  if (makeIsUnknown) return modelClean;
  if (modelIsUnknown) return makeClean;
  return `${makeClean} ${modelClean}`;
}

// onLocationChanged lets the parent update its item after a location save.
// onEventChanged, when given (Gallery only), shows the event-name tag and
// makes it editable. onLayersChanged tells the parent a photo's versions changed.
export default function Lightbox({ item, onClose, onPrev, onNext, onDelete, onViewPerson, onFacesChanged, onDateChanged, onLocationChanged, onEventChanged, onLayersChanged }) {
  const playable = usePlayableVideo(item); // src only once the video can play
  const [regenerating, setRegenerating] = useState(false);
  const [regenerateMessage, setRegenerateMessage] = useState(null);
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [highDetailSize, setHighDetailSize] = useState("");
  const [showFaces, setShowFaces] = useState(false);
  const closeFaces = useBackButtonClose(showFaces, () => setShowFaces(false));
  const [showRescanOptions, setShowRescanOptions] = useState(false);
  const [highDetailRescanEnabled, setHighDetailRescanEnabled] = useState(false);
  const [blurFinderEnabled, setBlurFinderEnabled] = useState(false);
  const [editingDate, setEditingDate] = useState(false);
  const [dateInputValue, setDateInputValue] = useState("");
  const [dateSaveBusy, setDateSaveBusy] = useState(false);
  const [dateSaveError, setDateSaveError] = useState(null);
  const [editingLocation, setEditingLocation] = useState(false);
  const [locationInputValue, setLocationInputValue] = useState("");
  const [locationSaveBusy, setLocationSaveBusy] = useState(false);
  const [locationSaveError, setLocationSaveError] = useState(null);

  // Lightbox doesn't remount on prev/next (only the inner media element
  // does, via its own key) -- reset any leftover result message from a
  // previous photo so it doesn't linger on a different one.
  useEffect(() => {
    fetchFeatureFlags().then((flags) => {
      setHighDetailRescanEnabled(flags?.high_detail_rescan?.enabled ?? false);
      setBlurFinderEnabled(flags?.blur_finder?.enabled ?? false);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    setRegenerateMessage(null);
    setIncludeDeleted(false);
    setHighDetailSize("");
    setShowFaces(false);
    setShowRescanOptions(false);
    setEditingDate(false);
    setDateSaveError(null);
  }, [item?.id]);

  if (!item || !item.id || !item.file_type) {
    return null;
  }

  const makeModelLabel = formatMakeModel(item.make, item.model);

  const startEditingDate = () => {
    // true_datetime is stored as "YYYY-MM-DD HH:MM:SS" -- <input
    // type="date"> needs just the first 10 characters.
    setDateInputValue((item.true_datetime || "").slice(0, 10));
    setDateSaveError(null);
    setEditingDate(true);
  };

  const handleSaveDate = async () => {
    if (!dateInputValue) return;
    setDateSaveBusy(true);
    setDateSaveError(null);
    try {
      const result = await setTrueDate(item.id, dateInputValue);
      setEditingDate(false);
      onDateChanged?.(item.id, result.true_datetime);
    } catch (e) {
      setDateSaveError(e.message);
    } finally {
      setDateSaveBusy(false);
    }
  };

  // event-name editor state (same pattern as the location editor).
  const EVENT_TEXT_MAX = 30;
  const [editingEvent, setEditingEvent] = useState(false);
  const [eventInputValue, setEventInputValue] = useState("");
  const [eventSaveBusy, setEventSaveBusy] = useState(false);
  const [eventSaveError, setEventSaveError] = useState(null);
  // moving to another file closes an open event editor.
  useEffect(() => { setEditingEvent(false); setEventSaveError(null); }, [item?.id]);

  const startEditingEvent = () => {
    setEventInputValue(item.event_text || "");
    setEventSaveError(null);
    setEditingEvent(true);
  };

  const handleSaveEvent = async () => {
    const text = eventInputValue.trim().slice(0, EVENT_TEXT_MAX);
    setEventSaveBusy(true);
    setEventSaveError(null);
    try {
      const r = await saveEventText(item.id, text);
      if (!r.ok) throw new Error(`save failed: ${r.status}`);
      setEditingEvent(false);
      onEventChanged?.(item.id, text || null);
    } catch (e) {
      setEventSaveError(e.message);
    } finally {
      setEventSaveBusy(false);
    }
  };

  const startEditingLocation = () => {
    setLocationInputValue(item.location_text || "");
    setLocationSaveError(null);
    setEditingLocation(true);
  };

  const handleSaveLocation = async () => {
    if (!locationInputValue.trim()) return;
    setLocationSaveBusy(true);
    setLocationSaveError(null);
    try {
      const r = await saveLocation(item.id, locationInputValue.trim());
      if (!r.ok) throw new Error(`save failed: ${r.status}`);
      setEditingLocation(false);
      onLocationChanged?.(item.id, locationInputValue.trim());
    } catch (e) {
      setLocationSaveError(e.message);
    } finally {
      setLocationSaveBusy(false);
    }
  };

  const handleRegenerate = async () => {
    setRegenerating(true);
    setRegenerateMessage(null);
    try {
      const result = await regenerateFaces(item.id, includeDeleted, highDetailSize ? Number(highDetailSize) : null);
      const detailNote = highDetailSize ? ` (at ${highDetailSize}×${highDetailSize} detail)` : "";
      if (result.new_faces_added > 0) {
        setRegenerateMessage(
          includeDeleted
            ? `Found ${result.new_faces_added} face(s)${detailNote}, including previously deleted ones -- ready for fresh tagging. Existing tags untouched.`
            : `Found ${result.new_faces_added} new face(s)${detailNote} -- existing tags untouched.`
        );
      } else {
        setRegenerateMessage(`No new faces found${detailNote} -- everything already tagged was left as-is.`);
      }
    } catch (e) {
      setRegenerateMessage(`Couldn't re-scan: ${e.message}`);
    } finally {
      setRegenerating(false);
      setShowRescanOptions(false);
    }
  };

  return (
    <div className="lightbox-overlay" onClick={onClose}>
      <div className="lightbox-content" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-media-area">
          {/* VOB/AVI/MKV/... play from a playback copy made on first play */}
          {item.file_type === "video" ? (
            playable.src ? (
              <video key={item.id} src={playable.src} controls autoPlay poster={thumbnailUrl(item.id)} style={{ maxHeight: "80vh", maxWidth: "90vw" }} />
            ) : (
              <div className="video-preparing" style={{ backgroundImage: `url(${thumbnailUrl(item.id)})` }}>
                <span>{playable.state === "failed"
                  ? "This video could not be converted for playback."
                  : playable.state === "preparing"
                    ? "Preparing video for playback… (first time only)"
                    : "Loading…"}</span>
              </div>
            )
          ) : (
            // versions, Sharpen / Enhance again and Keep / Discard live in the picture area.
            <LayerViewer key={item.id} item={item} blurFinderEnabled={blurFinderEnabled} onLayersChanged={onLayersChanged} />
          )}
        </div>

        {showFaces && (
          <PhotoFacesPanel
            fileId={item.id}
            onClose={closeFaces}
            onFacesChanged={(tags) => onFacesChanged && onFacesChanged(item.id, tags)}
            onViewPerson={onViewPerson}
          />
        )}

        <div className="lightbox-meta">
          <div className="lightbox-filename-row">
            {item.filename && <span className="lightbox-filename" title={item.filename}>{item.filename}</span>}
            <a
              href={originalMediaUrl(item.id) /* always the original file */}
              target="_blank"
              rel="noopener noreferrer"
              className="lightbox-open-original"
              title="Open the original file in a new browser tab, at full resolution"
            >
              ↗ Open Original
            </a>
          </div>
          <div className="lightbox-date-row">
            <span>{item.true_datetime || "Unknown date"}</span>
            {!editingDate && (
              <button
                className="lightbox-date-edit-btn"
                title="Change this photo's date -- for old scans where the original file has no reliable date. Doesn't touch the original file itself."
                onClick={startEditingDate}
              >
                ✎
              </button>
            )}
          </div>
          {editingDate && (
            <div className="lightbox-date-edit-panel">
              <input
                type="date"
                value={dateInputValue}
                onChange={(e) => setDateInputValue(e.target.value)}
              />
              <button
                className="lightbox-date-save"
                disabled={dateSaveBusy || !dateInputValue}
                onClick={handleSaveDate}
              >
                {dateSaveBusy ? "Saving..." : "Save"}
              </button>
              <button className="lightbox-date-cancel" onClick={() => setEditingDate(false)}>Cancel</button>
              {dateSaveError && <div className="lightbox-date-error">{dateSaveError}</div>}
            </div>
          )}
          <div className="lightbox-location-row">
            <span>{item.location_text || "No location"}</span>
            {!editingLocation && (
              <button
                className="lightbox-date-edit-btn"
                title="Set or correct this photo's location. Doesn't touch the original file itself."
                onClick={startEditingLocation}
              >
                ✎
              </button>
            )}
            {/* event-name tag icon (Gallery Lightbox only). */}
            {onEventChanged && !editingEvent && (
              <button
                className="lightbox-date-edit-btn lightbox-event-btn"
                title="Tag the event for this photo or video (e.g. John's marriage). Doesn't touch the original file."
                aria-label="Set event name"
                onClick={startEditingEvent}
              >
                🏷
              </button>
            )}
          </div>
          {/* the current event name, when set. */}
          {onEventChanged && item.event_text && !editingEvent && (
            <div className="lightbox-event-row">🏷 {item.event_text}</div>
          )}
          {onEventChanged && editingEvent && (
            <div className="lightbox-date-edit-panel">
              <input
                type="text"
                className="lightbox-event-input"
                placeholder="Event, e.g. John's marriage"
                maxLength={EVENT_TEXT_MAX}
                size={20}
                autoFocus
                value={eventInputValue}
                onChange={(e) => setEventInputValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleSaveEvent();
                  if (e.key === "Escape") { e.stopPropagation(); setEditingEvent(false); }
                }}
              />
              <button className="lightbox-date-save" disabled={eventSaveBusy} onClick={handleSaveEvent}>
                {eventSaveBusy ? "Saving..." : eventInputValue.trim() ? "Save" : "Clear"}
              </button>
              <button className="lightbox-date-cancel" onClick={() => setEditingEvent(false)}>Cancel</button>
              {eventSaveError && <div className="lightbox-date-error">{eventSaveError}</div>}
            </div>
          )}
          {editingLocation && (
            <div className="lightbox-date-edit-panel">
              <input
                type="text"
                placeholder="e.g. Goa, India"
                value={locationInputValue}
                onChange={(e) => setLocationInputValue(e.target.value)}
              />
              <button
                className="lightbox-date-save"
                disabled={locationSaveBusy || !locationInputValue.trim()}
                onClick={handleSaveLocation}
              >
                {locationSaveBusy ? "Saving..." : "Save"}
              </button>
              <button className="lightbox-date-cancel" onClick={() => setEditingLocation(false)}>Cancel</button>
              {locationSaveError && <div className="lightbox-date-error">{locationSaveError}</div>}
              {/* Offline "Did you mean"; a pick only fills the box. */}
              <PlaceSuggestions value={locationInputValue} onPick={setLocationInputValue} />
            </div>
          )}
          {makeModelLabel && <div className="lightbox-makemodel">{makeModelLabel}</div>}
          {(item.persons || []).length > 0 && (
            <div className="lightbox-person-tags">
              {item.persons.map((p) => (
                <button
                  key={p.id}
                  className="lightbox-person-tag"
                  title={`View ${p.name}'s relationships`}
                  onClick={() => onViewPerson && onViewPerson(p.id)}
                >
                  {p.name}
                </button>
              ))}
            </div>
          )}
          {/* Sharpen moved into <LayerViewer> (candidate, Keep / Discard) */}
          {regenerateMessage && <div className="lightbox-regenerate-message">{regenerateMessage}</div>}
          {showRescanOptions && (
            <div className="lightbox-rescan-options">
              {/* One "Re-scan faces" block; a video gets Check / Continue instead of Start Rescan */}
              <div className="lightbox-video-rescan-title">Re-scan faces</div>
              <label className="lightbox-include-deleted-toggle">
                <input
                  type="checkbox"
                  checked={includeDeleted}
                  onChange={(e) => setIncludeDeleted(e.target.checked)}
                />
                Also bring back faces I previously deleted from this {item.file_type === "video" ? "video" : "photo"}
              </label>
              {item.file_type !== "video" && highDetailRescanEnabled && (
                <label className="lightbox-high-detail-toggle">
                  High-Detail Rescan:{" "}
                  <select value={highDetailSize} onChange={(e) => setHighDetailSize(e.target.value)}>
                    <option value="">Use default detection size</option>
                    <option value="1600">1600×1600 -- High detail</option>
                    <option value="2400">2400×2400 -- Very high detail</option>
                    <option value="4096">4096×4096 -- Maximum ("4K", slow -- for photos with many small/distant faces)</option>
                  </select>
                </label>
              )}
              {/* Start Rescan for photos only; a video uses Check / Continue below */}
              {item.file_type !== "video" && <button
                className="lightbox-rescan-start"
                onClick={handleRegenerate}
                disabled={regenerating}
                title={
                  (highDetailSize
                    ? `Re-scans at ${highDetailSize}×${highDetailSize} for this photo only, without changing the site-wide default. `
                    : "Look for faces the original scan missed, without touching anyone already tagged. ") +
                  (includeDeleted
                    ? "Also clears this photo's deletion history, so anything you deleted before comes back for fresh tagging."
                    : "")
                }
              >
                {regenerating ? "Scanning..." : "Start Rescan"}
              </button>}
              {/* Group the same person in this video (videos only) */}
              {item.file_type === "video" && <VideoRescanPanel fileId={item.id} includeDeleted={includeDeleted} />}
            </div>
          )}
        </div>

        <div className="lightbox-controls">
          <button onClick={onPrev}>‹ Prev</button>
          {/* Only parents that can delete pass onDelete; the button is hidden without it. */}
          {typeof onDelete === "function" && <button onClick={() => onDelete(item.id)}>🗑 Delete</button>}
          <button onClick={() => setShowFaces(true)} title="See and label every face detected in this photo, right here">
            👥 Show Faces
          </button>
          <button
            onClick={() => setShowRescanOptions((v) => !v)}
            title="Look for faces the original scan missed, with options to bring back previously deleted faces or scan at higher detail"
          >
            🔄 Re-scan Faces
          </button>
          <button onClick={onNext}>Next ›</button>
          <button onClick={onClose}>Close ✕</button>
        </div>
      </div>
    </div>
  );
}
