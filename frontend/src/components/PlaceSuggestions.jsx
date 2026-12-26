import { useEffect, useRef, useState } from "react";
import { suggestPlaces } from "../api";

// Chips under a location box; onPick only fills the box (saving stays with the box's own Save).
export default function PlaceSuggestions({ value, onPick }) {
  const [items, setItems] = useState([]);
  const reqId = useRef(0);
  const picked = useRef(null);

  useEffect(() => {
    const q = (value || "").trim();
    // A value the user just picked needs no new suggestions.
    if (q.length < 3 || q === picked.current) { setItems([]); return undefined; }
    const id = ++reqId.current;
    const t = setTimeout(() => {
      suggestPlaces(q, 3).then((s) => { if (id === reqId.current) setItems(s); });
    }, 300);
    return () => clearTimeout(t);
  }, [value]);

  if (!items.length) return null;
  return (
    <div className="place-suggestions" role="group" aria-label="Did you mean">
      <span className="place-suggestions-label">Did you mean</span>
      {items.map((s) => (
        <button
          key={s.text}
          type="button"
          className="place-suggestion-chip"
          title="Put this spelling in the box (nothing is saved until you save)"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => { picked.current = s.text; setItems([]); onPick(s.text); }}
        >
          {s.text}
        </button>
      ))}
    </div>
  );
}
