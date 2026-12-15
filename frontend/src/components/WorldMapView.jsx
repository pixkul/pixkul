import { useState, useEffect, useRef } from "react";
import { MapContainer, TileLayer, CircleMarker, Tooltip, useMap } from "react-leaflet";
import "leaflet/dist/leaflet.css";
import { fetchMapLocations, fetchSearchSuggestions, thumbnailUrl } from "../api";

/*
  Map tab: every distinct location photos were taken at, plotted on a
  REAL OpenStreetMap-tiled map via Leaflet -- real coastlines, borders,
  and place labels, not an abstract grid. This is a genuine, deliberate
  trade-off from the rest of the app: viewing this specific tab needs
  internet access (to fetch map tiles), unlike everything else in
  PixKul. Every other tab, and the map's own underlying photo/location
  data, stays exactly as local as ever -- only the tile IMAGERY itself
  is fetched externally, the same way Immich and PhotoPrism's own map
  views work.

  Uses CircleMarker (SVG-based) rather than Leaflet's default Marker --
  deliberately, since the default Marker's image-based icon is a
  well-known source of broken-icon bugs under bundlers like Vite unless
  specially configured. CircleMarker sidesteps that entirely and also
  matches the same precise/approximate visual distinction already used
  elsewhere in the app.

  Uses the exact same @/# token trigger pattern as SmartQueryPanel and
  SearchBar for consistency across all three search surfaces in the app.
  Clicking a pin calls onViewInGallery with that location's filter,
  jumping into Gallery pre-filtered to exactly those photos.
*/

// Leaflet calculates its internal tile grid from the container's size
// AT THE MOMENT it initializes, and never self-corrects afterward
// without an explicit nudge. On mobile specifically, the sidebar+map
// layout needs an extra CSS reflow pass (flex-direction switching to
// column, the sidebar going full-width) that desktop doesn't -- if
// Leaflet initializes before that settles, it renders broken/blank
// and stays that way: the map simply not showing up on phone, despite
// working fine on desktop where no extra reflow pass is needed. A
// short delay lets the browser finish laying out before asking
// Leaflet to recalculate, and a ResizeObserver on the map's own
// container catches any LATER resize too (orientation change, window
// resize) -- the same general pattern already used for Gallery's own
// container sizing elsewhere in this project.
function MapResizeHandler() {
  const map = useMap();
  useEffect(() => {
    const t = setTimeout(() => map.invalidateSize(), 100);
    const container = map.getContainer();
    const observer = new ResizeObserver(() => map.invalidateSize());
    observer.observe(container);
    return () => {
      clearTimeout(t);
      observer.disconnect();
    };
  }, [map]);
  return null;
}

export default function WorldMapView({ onViewInGallery }) {
  const [personTokens, setPersonTokens] = useState([]);
  const [locationTokens, setLocationTokens] = useState([]);
  const [personLogic, setPersonLogic] = useState("and");
  const [text, setText] = useState("");
  const [suggestions, setSuggestions] = useState([]);
  const [activeKind, setActiveKind] = useState(null);

  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const inputRef = useRef(null);
  const debounceRef = useRef(null);

  // Identical logic to SearchBar.jsx's parseActive -- finds whichever
  // of @ or # occurs LAST in the text and treats everything after it
  // as the active fragment.
  const parseActive = (value) => {
    const atIdx = value.lastIndexOf("@");
    const hashIdx = value.lastIndexOf("#");
    const idx = Math.max(atIdx, hashIdx);
    if (idx === -1) return { kind: null, query: "", prefixIndex: null };
    const fragment = value.slice(idx + 1);
    // Same fix as SearchBar.jsx's parseActive -- a few internal spaces
    // are a normal, expected part of typing a real name ("John
    // Smith") or multi-word place ("New York City"), not a sign the
    // user has moved on to something else. See SearchBar.jsx for the
    // full reasoning; kept consistent here since this is the same
    // token pattern used across all three search surfaces in the app.
    const spaceCount = (fragment.match(/ /g) || []).length;
    if (spaceCount > 4) return { kind: null, query: "", prefixIndex: null };
    const kind = value[idx] === "@" ? "person" : "location";
    return { kind, query: fragment, prefixIndex: idx };
  };

  useEffect(() => {
    const { kind, query } = parseActive(text);
    setActiveKind(kind);
    if (!kind) { setSuggestions([]); return; }
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      fetchSearchSuggestions(kind, query).then(setSuggestions).catch(() => setSuggestions([]));
    }, 200);
    return () => debounceRef.current && clearTimeout(debounceRef.current);
  }, [text]);

  const addToken = (value) => {
    const { kind, prefixIndex } = parseActive(text);
    if (kind === "person") {
      setPersonTokens((prev) => (prev.includes(value) ? prev : [...prev, value]));
    } else if (kind === "location") {
      setLocationTokens((prev) => (prev.includes(value) ? prev : [...prev, value]));
    }
    setText(prefixIndex !== null ? text.slice(0, prefixIndex) : "");
    setSuggestions([]);
    inputRef.current?.focus();
  };
  const removePersonToken = (idx) => setPersonTokens((prev) => prev.filter((_, i) => i !== idx));
  const removeLocationToken = (idx) => setLocationTokens((prev) => prev.filter((_, i) => i !== idx));

  const runQuery = async () => {
    setLoading(true);
    setError(null);
    try {
      setResult(await fetchMapLocations(personTokens, personLogic, locationTokens));
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { runQuery(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleKeyDown = (e) => {
    if (e.key === "Enter") {
      if (suggestions.length > 0) { e.preventDefault(); addToken(suggestions[0]); }
      else runQuery();
    } else if (e.key === "Backspace" && text === "") {
      if (locationTokens.length > 0) removeLocationToken(locationTokens.length - 1);
      else if (personTokens.length > 0) removePersonToken(personTokens.length - 1);
    }
  };

  return (
    <div className="world-map-page">
      <div className="world-map-layout">
        <div className="world-map-sidebar">
          <div className="world-map-search-row">
            <div className="token-input-wrap">
              {personTokens.map((name, i) => (
                <span key={i} className="search-token token-person">
                  @{name}<button onClick={() => removePersonToken(i)}>✕</button>
                </span>
              ))}
              {locationTokens.map((loc, i) => (
                <span key={i} className="search-token token-location">
                  #{loc}<button onClick={() => removeLocationToken(i)}>✕</button>
                </span>
              ))}
              <input
                ref={inputRef}
                className="token-input"
                placeholder={personTokens.length === 0 && locationTokens.length === 0
                  ? "Type @ for a person or # for a location..." : ""}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={handleKeyDown}
              />
              {suggestions.length > 0 && (
                <div className="suggestion-dropdown">
                  <div className="suggestion-hint">{activeKind === "person" ? "People" : "Locations"}</div>
                  {suggestions.map((s) => (
                    <div key={s} className="suggestion-item" onMouseDown={(e) => { e.preventDefault(); addToken(s); }}>
                      <span className="suggestion-prefix">{activeKind === "person" ? "@" : "#"}</span>{s}
                    </div>
                  ))}
                </div>
              )}
            </div>
            {personTokens.length > 1 && (
              <button className="person-logic-toggle" onClick={() => setPersonLogic((l) => (l === "and" ? "or" : "and"))}>
                People: {personLogic.toUpperCase()}
              </button>
            )}
            <button className="search-btn" onClick={runQuery} disabled={loading}>
              {loading ? "Loading..." : "Update Map"}
            </button>
          </div>

          {error && <div style={{ color: "#f88" }}>Error: {error}</div>}

          {result && (
            <p className="world-map-footnote">
              {result.pins.length} distinct location(s) shown
              {result.unplaced_count > 0 && (
                <> — {result.unplaced_count} location(s) couldn't be placed (no GPS data and no
                recognizable country in the location text)</>
              )}
              . Click any pin to view those photos in Gallery. Map tiles are loaded from
              OpenStreetMap and require an internet connection — everything else in PixKul,
              including all photo and location data, stays fully local.
            </p>
          )}
        </div>

        <div className="world-map-main">
          {result && (
            <div className="world-map-leaflet-wrap">
              <MapContainer center={[20, 0]} zoom={2} minZoom={2} worldCopyJump={true} className="world-map-leaflet">
                <MapResizeHandler />
                <TileLayer
                  url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
                  attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
                />
                {result.pins.map((p, i) => (
                  <CircleMarker
                    key={i}
                    center={[p.lat, p.lon]}
                    radius={Math.min(16, 6 + Math.sqrt(p.photo_count) * 2)}
                    pathOptions={p.precise
                      ? { color: "#fff", weight: 1.5, fillColor: "#4da3ff", fillOpacity: 0.85 }
                      : { color: "#fff", weight: 1.5, fillColor: "#f0ad4e", fillOpacity: 0.6, dashArray: "2 2" }}
                    // Opening a pin keeps the map's @person search and its AND/OR, so the Gallery shows the
                    // photos the pin counts. #location tokens only select pins; the pin itself is the place.
                    eventHandlers={{ click: () => onViewInGallery({
                      locations: [p.location_text], persons: personTokens, person_logic: personLogic,
                    }) }}
                  >
                    <Tooltip>
                      <div className="world-map-tooltip-inner">
                        {p.sample_file_id && <img src={thumbnailUrl(p.sample_file_id)} alt="" />}
                        <div>
                          <strong>{p.location_text}</strong>
                          <div>{p.photo_count} photo(s)</div>
                          {p.last_seen && <div>Last taken: {p.last_seen.slice(0, 10)}</div>}
                          {!p.precise && (
                            <div className="world-map-tooltip-approx">
                              Approximate (country-level) — no exact GPS data
                            </div>
                          )}
                        </div>
                      </div>
                    </Tooltip>
                  </CircleMarker>
                ))}
              </MapContainer>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
