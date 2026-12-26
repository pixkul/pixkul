import { useState, useEffect, useRef, useMemo } from "react";
import { MapContainer, TileLayer, Tooltip, useMap, Marker, useMapEvents } from "react-leaflet";
import L from "leaflet"; // divIcon for badges and country bubbles (no image icons)
import "leaflet/dist/leaflet.css";
// Circles that split. The plugin extends the global L, which leaflet's own build sets, so it is imported after it.
import "leaflet.markercluster";
import "leaflet.markercluster/dist/MarkerCluster.css";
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

  Never uses Leaflet's default image icon: it is a well-known source
  of broken-icon bugs under bundlers like Vite unless specially
  configured. Pins and circles are CSS-drawn divIcons instead, so
  they can be clustered.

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

// How a place is positioned. Older servers send no placement: precise = GPS, else country centre.
const placementOf = (p) => p.placement || (p.precise ? "gps" : "country");
// Pin colours are in styles.css (.map-pin-gps / -city / -country).
const PLACEMENT_NOTE = {
  gps: "GPS position",
  city: "Typed place, shown at its city",
  country: "Typed place, only at the country centre: correct its name to place it",
};
// Pins closer than about 1 m are one group (same position = drawn on top of each other).
const groupKey = (p) => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;
function groupPins(pins) {
  const byKey = new Map();
  for (const p of pins || []) {
    const k = groupKey(p);
    if (!byKey.has(k)) byKey.set(k, { key: k, lat: p.lat, lon: p.lon, pins: [], photo_count: 0 });
    const g = byKey.get(k);
    g.pins.push(p);
    g.photo_count += p.photo_count;
  }
  const rank = { country: 2, city: 1, gps: 0 };
  return [...byKey.values()].map((g) => {
    g.pins.sort((a, b) => b.photo_count - a.photo_count);
    // A group needing attention shows it: country centre > city > GPS.
    g.placement = g.pins.map(placementOf).reduce((a, b) => (rank[b] > rank[a] ? b : a), "gps");
    g.country = g.pins[0].country;
    return g;
  });
}
const compact = (n) => (n >= 10000 ? `${Math.round(n / 1000)}K` : n.toLocaleString());

// The clustered layer. Tooltips are plain HTML (Leaflet's own), so text is escaped here.
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const RANK = { country: 2, city: 1, gps: 0 };
const worstOf = (placements) => placements.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), "gps");
// One pin per position (a group of places): size by photos, badge = number of places at that spot.
function pinIcon(g) {
  const merged = g.pins.length > 1;
  const d = merged ? Math.round(Math.min(40, Math.max(30, 12 + Math.sqrt(g.photo_count) * 4)))
    : Math.round(Math.min(32, 12 + Math.sqrt(g.photo_count) * 4));
  return L.divIcon({
    className: "map-pin-wrap",
    html: `<div class="map-pin map-pin-${g.placement}${merged ? " map-pin-merged" : ""}" style="width:${d}px;height:${d}px">${merged ? g.pins.length : ""}</div>`,
    iconSize: [d, d],
  });
}
// A circle of several groups: number = photos inside; colour = the place needing most attention inside.
function clusterIcon(cluster) {
  const gs = cluster.getAllChildMarkers().map((m) => m.options.group);
  const photos = gs.reduce((a, g) => a + g.photo_count, 0);
  const d = Math.round(Math.min(64, 32 + Math.log10(Math.max(1, photos)) * 12));
  return L.divIcon({
    className: "map-cluster-wrap",
    html: `<div class="map-cluster map-cluster-${worstOf(gs.map((g) => g.placement))}" style="width:${d}px;height:${d}px">${compact(photos)}</div>`,
    iconSize: [d, d],
  });
}
// A pin's tooltip: every place of the group with its count and placement note.
function groupTooltip(g) {
  const merged = g.pins.length > 1;
  const first = g.pins[0];
  const rows = g.pins.slice(0, 8).map((p) => `<div class="map-tooltip-place">${merged ? esc(p.location_text) : `<strong>${esc(p.location_text)}</strong>`}
    <div>${p.photo_count} photo(s)${p.last_seen ? ` · last taken ${esc(p.last_seen.slice(0, 10))}` : ""}</div>
    <div class="world-map-tooltip-approx map-note-${placementOf(p)}">${PLACEMENT_NOTE[placementOf(p)]}</div></div>`).join("");
  return `<div class="world-map-tooltip-inner">${first.sample_file_id ? `<img src="${thumbnailUrl(first.sample_file_id)}" alt="" />` : ""}<div>
    ${merged ? `<strong>${g.pins.length} places · ${g.photo_count.toLocaleString()} photo(s)</strong>` : ""}${rows}
    ${g.pins.length > 8 ? `<div>+ ${g.pins.length - 8} more</div>` : ""}</div></div>`;
}
function clusterTooltip(cluster) {
  const pins = cluster.getAllChildMarkers().flatMap((m) => m.options.group.pins).sort((a, b) => b.photo_count - a.photo_count);
  const photos = pins.reduce((a, p) => a + p.photo_count, 0);
  return `<div class="map-cluster-tip"><strong>${pins.length} places · ${photos.toLocaleString()} photo(s)</strong>
    ${pins.slice(0, 6).map((p) => `<div><span class="map-key map-key-${placementOf(p)}"></span>${esc(p.location_text)} · ${p.photo_count}</div>`).join("")}
    ${pins.length > 6 ? `<div>+ ${pins.length - 6} more</div>` : ""}<div class="map-cluster-tip-hint">Click to zoom in</div></div>`;
}

// The place groups in one cluster layer; shown when zoomed in (country bubbles take over at zoom <= 3).
function PlaceClusters({ groups, visible, onOpen }) {
  const map = useMap();
  const layerRef = useRef(null);
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  if (!layerRef.current) {
    layerRef.current = L.markerClusterGroup({
      maxClusterRadius: 60,
      showCoverageOnHover: false,
      spiderfyOnMaxZoom: true,
      zoomToBoundsOnClick: true, // click = zoom to its places, so the circle splits
      iconCreateFunction: clusterIcon,
    });
    layerRef.current.on("clustermouseover", (e) => {
      e.layer.bindTooltip(clusterTooltip(e.layer), { direction: "top", offset: [0, -12] }).openTooltip();
    });
    layerRef.current.on("clustermouseout", (e) => e.layer.closeTooltip());
  }
  useEffect(() => {
    const layer = layerRef.current;
    layer.clearLayers();
    layer.addLayers(groups.map((g) => {
      const m = L.marker([g.lat, g.lon], { icon: pinIcon(g), group: g });
      m.bindTooltip(groupTooltip(g), { direction: "top", offset: [0, -10] });
      // The Gallery keeps the map's @person search (and its AND/OR); a group opens all of its places.
      m.on("click", () => openRef.current(g.pins.map((p) => p.location_text)));
      return m;
    }));
  }, [groups]);
  useEffect(() => {
    const layer = layerRef.current;
    if (visible) map.addLayer(layer); else map.removeLayer(layer);
    return () => { map.removeLayer(layer); };
  }, [map, visible]);
  return null;
}

// Reports the map's zoom so the view can switch between country bubbles and places.
function ZoomWatcher({ onZoom }) {
  const map = useMapEvents({ zoomend: () => onZoom(map.getZoom()) });
  useEffect(() => { onZoom(map.getZoom()); }, [map, onZoom]);
  return null;
}

// Runs "zoom to these points" requests from the bubbles and the By country list.
function MapCommander({ command }) {
  const map = useMap();
  useEffect(() => {
    if (!command || !command.points || !command.points.length) return;
    map.closePopup();
    // Zoom at least to 4, so the places (not the country bubbles) show.
    const b = L.latLngBounds(command.points);
    const z = command.points.length === 1 ? 7 : Math.max(4, Math.min(8, map.getBoundsZoom(b, false, L.point(40, 40))));
    map.setView(b.getCenter(), z);
  }, [command, map]);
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
  // Map zoom (bubbles at <= 3) and zoom requests from bubbles / the By country list.
  const [zoom, setZoom] = useState(2);
  const [zoomCommand, setZoomCommand] = useState(null);
  const groups = useMemo(() => groupPins(result ? result.pins : []), [result]);
  const totalPhotos = useMemo(() => groups.reduce((a, g) => a + g.photo_count, 0), [groups]);

  // Every number opens exactly its places, with the @persons and AND/OR that made this map.
  const openPlaces = (locations) => onViewInGallery({
    locations, persons: result?.persons || personTokens, person_logic: result?.person_logic || personLogic,
  });
  const zoomToCountry = (code) => setZoomCommand({
    points: groups.filter((g) => g.country === code).map((g) => [g.lat, g.lon]),
  });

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
              {/* Totals and the colour key; the numbers follow the map's search. */}
              {totalPhotos.toLocaleString()} photo(s) in {result.pins.length} place(s)
              {(result.countries || []).length > 0 && <> in {result.countries.length} countr{result.countries.length === 1 ? "y" : "ies"}</>}
              {result.unplaced_count > 0 && (
                <> — {result.unplaced_count} location(s) couldn't be placed (no GPS data and no
                recognizable country in the location text)</>
              )}
              . <span className="map-key map-key-gps" /> GPS <span className="map-key map-key-city" /> typed, at its
              city <span className="map-key map-key-country" /> typed, country centre only (correct its name).
              Zoomed out, each country is one bubble: click it to zoom in. Nearby places are one circle with the
              number of photos: click it and it splits until each place shows. Click a pin or a number in the list to view those
              photos in Gallery. Map tiles are loaded from OpenStreetMap and require an internet connection —
              everything else in PixKul, including all photo and location data, stays fully local.
            </p>
          )}

          {/* By country list; follows the map's search; numbers open the photos. */}
          {result && (result.countries || []).length > 0 && (
            <div className="map-country-list">
              <div className="map-country-list-head">By country</div>
              {result.countries.map((c) => (
                <div key={c.code || "unknown"} className="map-country-row">
                  <button className="map-country-name" title="Zoom to this country" onClick={() => zoomToCountry(c.code)}>
                    {c.name}
                  </button>
                  <span className="map-country-places">{c.location_count} place{c.location_count === 1 ? "" : "s"}</span>
                  <button className="map-count-link" title="Show these photos in Gallery" onClick={() => openPlaces(c.locations)}>
                    {c.photo_count.toLocaleString()}
                  </button>
                </div>
              ))}
            </div>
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
                <ZoomWatcher onZoom={setZoom} />
                <MapCommander command={zoomCommand} />
                {/* Zoomed out -> one bubble per country with its photo total. */}
                {zoom <= 3 && (result.countries || []).map((c) => {
                  const size = Math.round(Math.min(56, 26 + Math.log10(Math.max(1, c.photo_count)) * 7));
                  return (
                    <Marker
                      key={`c-${c.code || "unknown"}`}
                      position={[c.lat, c.lon]}
                      icon={L.divIcon({
                        className: "map-country-bubble-wrap",
                        html: `<div class="map-country-bubble" style="width:${size}px;height:${size}px">${compact(c.photo_count)}</div>`,
                        iconSize: [size, size],
                      })}
                      eventHandlers={{ click: () => zoomToCountry(c.code) }} // straight into the country
                    >
                      <Tooltip>{c.name}: {c.photo_count.toLocaleString()} photo(s) in {c.location_count} place(s) · click to zoom in</Tooltip>
                    </Marker>
                  );
                })}
                {/* Zoomed in -> circles that split (one marker per group of places on one spot). */}
                <PlaceClusters groups={groups} visible={zoom > 3} onOpen={openPlaces} />
              </MapContainer>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
