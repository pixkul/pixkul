import { useEffect, useRef, useState } from "react";
import { bulkPreview, bulkEdit, fetchSearchSuggestions } from "../api";
import PlaceSuggestions from "./PlaceSuggestions";

// dialog wording per edit kind.
const KIND_TEXT = {
  date: { title: "Set date", noun: "date", placeholder: "" },
  location: { title: "Set location", noun: "location", placeholder: "e.g. Goa, IN" },
  event: { title: "Set event name", noun: "event name", placeholder: "e.g. Holi 2019 (empty clears it)" },
};

export default function BulkEditBar({ count, buildSelection, onApplied, onClear, onDone }) {
  const [kind, setKind] = useState(null);
  return (
    <>
      <div className="bulk-edit-bar">
        <strong>{count == null ? "…" : count.toLocaleString()} selected</strong>
        <span className="bulk-edit-hint">Click, Shift+click, or drag across thumbnails. Esc leaves.</span>
        <button disabled={!count} onClick={() => setKind("date")}>📅 Set date</button>
        <button disabled={!count} onClick={() => setKind("location")}>📍 Set location</button>
        <button disabled={!count} onClick={() => setKind("event")}>✱ Set event</button>
        <button onClick={onClear}>Clear</button>
        <button className="bulk-edit-done" onClick={onDone}>Done</button>
      </div>
      {kind && (
        <BulkEditDialog
          kind={kind}
          buildSelection={buildSelection}
          onClose={() => setKind(null)}
          onApplied={(res) => { setKind(null); onApplied(res, kind); }}
        />
      )}
    </>
  );
}

function BulkEditDialog({ kind, buildSelection, onClose, onApplied }) {
  const [value, setValue] = useState("");
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [suggestions, setSuggestions] = useState([]);
  const timer = useRef(null);

  // Counts for the confirmation text, refreshed as the value changes.
  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      bulkPreview({ ...buildSelection(), kind, value })
        .then((r) => { setInfo(r); setError(null); })
        .catch((e) => setError(e.message));
    }, 250);
    return () => timer.current && clearTimeout(timer.current);
  }, [kind, value, buildSelection]);

  useEffect(() => {
    if (kind !== "location" || value.trim().length < 2) { setSuggestions([]); return; }
    fetchSearchSuggestions("location", value.trim()).then((s) => setSuggestions((s || []).slice(0, 8))).catch(() => setSuggestions([]));
  }, [kind, value]);

  const t = KIND_TEXT[kind];
  const canApply = !busy && info && info.count > 0 && (kind === "event" || value.trim() !== "");

  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await bulkEdit({ ...buildSelection(), kind, value });
      onApplied(res);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  return (
    <div className="bulk-edit-overlay" onClick={onClose}>
      <div className="bulk-edit-dialog" onClick={(e) => e.stopPropagation()}>
        <h3>{t.title}</h3>
        {kind === "date" ? (
          <input type="date" value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
        ) : (
          <input
            type="text"
            value={value}
            placeholder={t.placeholder}
            maxLength={kind === "event" ? 30 : 200}
            list={kind === "location" ? "bulk-location-suggestions" : undefined}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && canApply) apply(); if (e.key === "Escape") onClose(); }}
            autoFocus
          />
        )}
        {kind === "location" && (
          <datalist id="bulk-location-suggestions">
            {suggestions.map((s) => <option key={s} value={s} />)}
          </datalist>
        )}
        {/* Offline "Did you mean"; a pick only fills the box. */}
        {kind === "location" && <PlaceSuggestions value={value} onPick={setValue} />}
        <p className="bulk-edit-summary">
          {info == null ? "Counting…" : (
            <>
              <strong>{info.count.toLocaleString()}</strong> file{info.count === 1 ? "" : "s"} selected
              {info.differs != null && <>; <strong>{info.differs.toLocaleString()}</strong> of them have a different {t.noun} now</>}.
              {kind === "date" && " Each file keeps its own time of day."}
              {kind === "location" && " Exact duplicate copies of these files get the same location."}
              {" "}Only PixKul's records change; the original files are not touched. You can undo this.
            </>
          )}
        </p>
        {error && <p className="bulk-edit-error">{error}</p>}
        <div className="bulk-edit-actions">
          <button onClick={onClose}>Cancel</button>
          <button className="bulk-edit-apply" disabled={!canApply} onClick={apply}>
            {busy ? "Applying…" : `Apply to ${info ? info.count.toLocaleString() : "…"}`}
          </button>
        </div>
      </div>
    </div>
  );
}
