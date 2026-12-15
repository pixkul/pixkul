import { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { fetchPersonLocationTimeline, fetchPersonsAtLocation, fetchSearchSuggestions } from "../api";

/*
  Smart Query panel, shown under Gallery via the "Smart Query" toggle.
  Two modes:
    1) Person(s) -> chronological list of locations visited
    2) Location(s) (+ optional date range) -> persons present there

  Uses REAL @/# token inputs -- multiple tokens accumulate before
  running the query, exactly like Gallery's own main search bar
  (SearchBar.jsx), reusing the same CSS classes for genuine visual
  consistency rather than just similar-looking markup. An earlier
  version only let the @/# symbols appear as cosmetic prefixes inside
  the autocomplete dropdown, with no way to select more than one
  person/location and no accumulation step -- selecting a suggestion
  executed the query immediately for that one value alone.

  Clicking "View in Gallery" on any result jumps back into the normal
  Gallery photo grid, pre-filtered to exactly that person/location/date
  combination, via the onViewInGallery callback passed down from Gallery.
*/
export default function SmartQueryPanel({ onViewInGallery }) {
  const [mode, setMode] = useState("person-to-locations"); // or "location-to-persons"

  // Person -> Locations state
  const [personTokens, setPersonTokens] = useState([]);
  const [personText, setPersonText] = useState("");
  const [personSuggestions, setPersonSuggestions] = useState([]);
  const [personLogic, setPersonLogic] = useState("and");
  const [personResult, setPersonResult] = useState(null);
  const personInputRef = useRef(null);
  const personWrapRef = useRef(null);
  const [personDropdownRect, setPersonDropdownRect] = useState(null);
  const personDebounceRef = useRef(null);

  // Location -> Persons state
  const [locationTokens, setLocationTokens] = useState([]);
  const [locationText, setLocationText] = useState("");
  const [locationSuggestions, setLocationSuggestions] = useState([]);
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [locationResult, setLocationResult] = useState(null);
  const locationInputRef = useRef(null);
  const locationWrapRef = useRef(null);
  const [locationDropdownRect, setLocationDropdownRect] = useState(null);
  const locationDebounceRef = useRef(null);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  // Same fix as SearchBar.jsx's parseActive -- a few internal spaces
  // are a normal, expected part of typing a real name or multi-word
  // place, not a sign the user has moved on to something else. Kept
  // consistent here since this is the same token pattern used across
  // all three search surfaces in the app (see SearchBar.jsx for the
  // full reasoning).
  const parsePersonTrigger = (value) => {
    const idx = value.lastIndexOf("@");
    if (idx === -1) return null;
    const fragment = value.slice(idx + 1);
    const spaceCount = (fragment.match(/ /g) || []).length;
    if (spaceCount > 4) return null;
    return { fragment, prefixIndex: idx };
  };

  const parseLocationTrigger = (value) => {
    const idx = value.lastIndexOf("#");
    if (idx === -1) return null;
    const fragment = value.slice(idx + 1);
    const spaceCount = (fragment.match(/ /g) || []).length;
    if (spaceCount > 4) return null;
    return { fragment, prefixIndex: idx };
  };

  useEffect(() => {
    const parsed = parsePersonTrigger(personText);
    if (!parsed) {
      setPersonSuggestions([]);
      return;
    }
    if (personDebounceRef.current) clearTimeout(personDebounceRef.current);
    personDebounceRef.current = setTimeout(() => {
      fetchSearchSuggestions("person", parsed.fragment).then(setPersonSuggestions).catch(() => {});
    }, 200);
    return () => personDebounceRef.current && clearTimeout(personDebounceRef.current);
  }, [personText]);

  useEffect(() => {
    const parsed = parseLocationTrigger(locationText);
    if (!parsed) {
      setLocationSuggestions([]);
      return;
    }
    if (locationDebounceRef.current) clearTimeout(locationDebounceRef.current);
    locationDebounceRef.current = setTimeout(() => {
      fetchSearchSuggestions("location", parsed.fragment).then(setLocationSuggestions).catch(() => {});
    }, 200);
    return () => locationDebounceRef.current && clearTimeout(locationDebounceRef.current);
  }, [locationText]);

  // Suggestion dropdowns are rendered through a portal (see below) so
  // .smart-query-panel's own overflow-y: auto can't clip them --
  // the dropdown's own max-height is generous, but any CSS overflow
  // on an ancestor clips absolutely-positioned descendants too,
  // regardless of their own sizing. A portal escapes that entirely.
  // Position is computed from the real input wrapper's screen location,
  // recalculated whenever suggestions change and on scroll/resize so it
  // stays correctly placed if the panel is scrolled while open.
  useEffect(() => {
    if (personSuggestions.length === 0) { setPersonDropdownRect(null); return; }
    const update = () => {
      const r = personWrapRef.current?.getBoundingClientRect();
      if (r) setPersonDropdownRect({ top: r.bottom, left: r.left, width: r.width });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [personSuggestions]);

  useEffect(() => {
    if (locationSuggestions.length === 0) { setLocationDropdownRect(null); return; }
    const update = () => {
      const r = locationWrapRef.current?.getBoundingClientRect();
      if (r) setLocationDropdownRect({ top: r.bottom, left: r.left, width: r.width });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [locationSuggestions]);

  const addPersonToken = (name) => {
    setPersonTokens((prev) => (prev.includes(name) ? prev : [...prev, name]));
    const parsed = parsePersonTrigger(personText);
    setPersonText(parsed ? personText.slice(0, parsed.prefixIndex) : "");
    setPersonSuggestions([]);
    personInputRef.current?.focus();
  };
  const removePersonToken = (idx) => {
    setPersonTokens((prev) => prev.filter((_, i) => i !== idx));
  };
  const addLocationToken = (loc) => {
    setLocationTokens((prev) => (prev.includes(loc) ? prev : [...prev, loc]));
    const parsed = parseLocationTrigger(locationText);
    setLocationText(parsed ? locationText.slice(0, parsed.prefixIndex) : "");
    setLocationSuggestions([]);
    locationInputRef.current?.focus();
  };
  const removeLocationToken = (idx) => {
    setLocationTokens((prev) => prev.filter((_, i) => i !== idx));
  };

  const runPersonQuery = async () => {
    if (personTokens.length === 0) return;
    setLoading(true);
    setError(null);
    try {
      setPersonResult(await fetchPersonLocationTimeline(personTokens, personLogic));
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  const runLocationQuery = async () => {
    if (locationTokens.length === 0) return;
    setLoading(true);
    setError(null);
    try {
      setLocationResult(await fetchPersonsAtLocation(locationTokens, startDate, endDate));
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  const togglePersonLogic = () => {
    const next = personLogic === "and" ? "or" : "and";
    setPersonLogic(next);
    if (personTokens.length > 0 && personResult) {
      fetchPersonLocationTimeline(personTokens, next).then(setPersonResult).catch((e) => setError(e.message));
    }
  };

  const personKeyDown = (e) => {
    if (e.key === "Enter") {
      if (personSuggestions.length > 0) {
        e.preventDefault();
        addPersonToken(personSuggestions[0]);
      } else {
        runPersonQuery();
      }
    } else if (e.key === "Backspace" && personText === "" && personTokens.length > 0) {
      removePersonToken(personTokens.length - 1);
    }
  };
  const locationKeyDown = (e) => {
    if (e.key === "Enter") {
      if (locationSuggestions.length > 0) {
        e.preventDefault();
        addLocationToken(locationSuggestions[0]);
      } else {
        runLocationQuery();
      }
    } else if (e.key === "Backspace" && locationText === "" && locationTokens.length > 0) {
      removeLocationToken(locationTokens.length - 1);
    }
  };

  const renderVisitsTable = (visits, filterPersons, filterPersonLogic) => (
    <table className="smart-query-table">
      <thead>
        <tr><th>Location</th><th>First seen</th><th>Last seen</th><th>Photos</th><th></th></tr>
      </thead>
      <tbody>
        {visits.map((v, i) => (
          <tr key={i}>
            <td>{v.location_text}</td>
            <td>{v.start_date?.slice(0, 10)}</td>
            <td>{v.end_date?.slice(0, 10)}</td>
            <td>{v.photo_count}</td>
            <td>
              <button
                className="smart-query-view-btn"
                onClick={() => onViewInGallery({
                  persons: filterPersons,
                  person_logic: filterPersonLogic,
                  locations: [v.location_text],
                  start_date: v.start_date?.slice(0, 10),
                  end_date: v.end_date?.slice(0, 10),
                })}
              >
                View in Gallery
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  const renderPersonGrid = (persons, filterLocations) => (
    <div className="smart-query-person-grid">
      {persons.map((p) => (
        <div key={p.person_id} className="smart-query-person-card">
          {p.sample_face_id && <img src={`/api/faces/${p.sample_face_id}/crop`} alt="" />}
          <div className="smart-query-person-name">{p.name}</div>
          <div className="smart-query-person-dates">
            {p.first_seen?.slice(0, 10)} – {p.last_seen?.slice(0, 10)} ({p.photo_count} photo(s))
          </div>
          <button
            className="smart-query-view-btn"
            onClick={() => onViewInGallery({
              persons: [p.name],
              locations: filterLocations,
              start_date: startDate || "",
              end_date: endDate || "",
            })}
          >
            View in Gallery
          </button>
        </div>
      ))}
    </div>
  );

  return (
    <div className="smart-query-panel">
      <div className="smart-query-modes">
        <button
          className={mode === "person-to-locations" ? "active" : ""}
          onClick={() => setMode("person-to-locations")}
        >
          Person → Locations visited
        </button>
        <button
          className={mode === "location-to-persons" ? "active" : ""}
          onClick={() => setMode("location-to-persons")}
        >
          Location → Persons present
        </button>
      </div>

      {mode === "person-to-locations" && (
        <div className="smart-query-mode-body">
          <div className="smart-query-input-row">
            <div className="token-input-wrap" ref={personWrapRef}>
              {personTokens.map((name, i) => (
                <span key={i} className="search-token token-person">
                  @{name}
                  <button onClick={() => removePersonToken(i)}>✕</button>
                </span>
              ))}
              <input
                ref={personInputRef}
                className="token-input"
                placeholder={personTokens.length === 0 ? "Type @ then a name (e.g. @Priya)..." : ""}
                value={personText}
                onChange={(e) => setPersonText(e.target.value)}
                onKeyDown={personKeyDown}
              />
              {personSuggestions.length > 0 && personDropdownRect && createPortal(
                <div
                  className="suggestion-dropdown"
                  style={{
                    position: "fixed", top: personDropdownRect.top, left: personDropdownRect.left,
                    width: personDropdownRect.width, marginTop: 0,
                  }}
                >
                  <div className="suggestion-hint">People</div>
                  {personSuggestions.map((s) => (
                    <div key={s} className="suggestion-item"
                         onMouseDown={(e) => { e.preventDefault(); addPersonToken(s); }}>
                      <span className="suggestion-prefix">@</span>{s}
                    </div>
                  ))}
                </div>,
                document.body
              )}
            </div>
            {personTokens.length > 1 && (
              <button
                className="person-logic-toggle"
                title="Toggle whether multiple @people must ALL co-appear together (AND) or ANY of them independently (OR)"
                onClick={togglePersonLogic}
              >
                People: {personLogic.toUpperCase()}
              </button>
            )}
            <button className="search-btn" disabled={personTokens.length === 0} onClick={runPersonQuery}>
              Run Query
            </button>
          </div>

          {personResult && (
            <div className="smart-query-results">
              {personResult.groups ? (
                <>
                  <h4>
                    {personResult.persons.join(" or ")} — locations visited (grouped by person,
                    since "or" can otherwise make it unclear whose visit a location belongs to)
                  </h4>
                  {personResult.groups.every((g) => g.visits.length === 0) ? (
                    <p className="smart-query-empty">No geotagged photos found for any of these people.</p>
                  ) : (
                    personResult.groups.map((g) => (
                      <div key={g.person} className="smart-query-group">
                        <h5 className="smart-query-group-header">@{g.person}</h5>
                        {g.visits.length === 0 ? (
                          <p className="smart-query-empty">No geotagged photos found for this person.</p>
                        ) : (
                          renderVisitsTable(g.visits, [g.person], "and")
                        )}
                      </div>
                    ))
                  )}
                </>
              ) : (
                <>
                  <h4>
                    {personResult.persons.length > 1
                      ? `${personResult.persons.join(" + ")} together — locations visited, chronologically`
                      : `${personResult.persons[0]} — locations visited, chronologically`}
                  </h4>
                  {personResult.visits.length === 0 ? (
                    <p className="smart-query-empty">No geotagged photos found for this combination.</p>
                  ) : (
                    renderVisitsTable(personResult.visits, personResult.persons, personResult.person_logic)
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {mode === "location-to-persons" && (
        <div className="smart-query-mode-body">
          <div className="smart-query-input-row">
            <div className="token-input-wrap" ref={locationWrapRef}>
              {locationTokens.map((loc, i) => (
                <span key={i} className="search-token token-location">
                  #{loc}
                  <button onClick={() => removeLocationToken(i)}>✕</button>
                </span>
              ))}
              <input
                ref={locationInputRef}
                className="token-input"
                placeholder={locationTokens.length === 0 ? "Type # then a location (e.g. #Paris)..." : ""}
                value={locationText}
                onChange={(e) => setLocationText(e.target.value)}
                onKeyDown={locationKeyDown}
              />
              {locationSuggestions.length > 0 && locationDropdownRect && createPortal(
                <div
                  className="suggestion-dropdown"
                  style={{
                    position: "fixed", top: locationDropdownRect.top, left: locationDropdownRect.left,
                    width: locationDropdownRect.width, marginTop: 0,
                  }}
                >
                  <div className="suggestion-hint">Locations</div>
                  {locationSuggestions.map((s) => (
                    <div key={s} className="suggestion-item"
                         onMouseDown={(e) => { e.preventDefault(); addLocationToken(s); }}>
                      <span className="suggestion-prefix">#</span>{s}
                    </div>
                  ))}
                </div>,
                document.body
              )}
            </div>
            <button className="search-btn" disabled={locationTokens.length === 0} onClick={runLocationQuery}>
              Run Query
            </button>
          </div>

          <div className="smart-query-date-row">
            <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} title="Start date" />
            <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} title="End date" />
            <button disabled={locationTokens.length === 0} onClick={runLocationQuery}>Apply date range</button>
          </div>

          {locationResult && (
            <div className="smart-query-results">
              {locationResult.groups ? (
                <>
                  <h4>
                    Any of: {locationResult.locations.join(", ")} — persons present (grouped by
                    location, since "or" can otherwise make it unclear which location a person
                    was actually seen at)
                    {(locationResult.start_date || locationResult.end_date) && (
                      <> ({locationResult.start_date || "…"} to {locationResult.end_date || "…"})</>
                    )}
                  </h4>
                  {locationResult.groups.every((g) => g.persons.length === 0) ? (
                    <p className="smart-query-empty">
                      No tagged people found for any of these locations{startDate || endDate ? " in that date range" : ""}.
                    </p>
                  ) : (
                    locationResult.groups.map((g) => (
                      <div key={g.location} className="smart-query-group">
                        <h5 className="smart-query-group-header">#{g.location}</h5>
                        {g.persons.length === 0 ? (
                          <p className="smart-query-empty">No tagged people found here{startDate || endDate ? " in that date range" : ""}.</p>
                        ) : (
                          renderPersonGrid(g.persons, [g.location])
                        )}
                      </div>
                    ))
                  )}
                </>
              ) : (
                <>
                  <h4>
                    {locationResult.locations[0]} — persons present
                    {(locationResult.start_date || locationResult.end_date) && (
                      <> ({locationResult.start_date || "…"} to {locationResult.end_date || "…"})</>
                    )}
                  </h4>
                  {locationResult.persons.length === 0 ? (
                    <p className="smart-query-empty">
                      No tagged people found for this location{startDate || endDate ? " in that date range" : ""}.
                    </p>
                  ) : (
                    renderPersonGrid(locationResult.persons, locationResult.locations)
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {loading && <div className="loading">Loading...</div>}
      {error && <div style={{ color: "#f88" }}>Error: {error}</div>}
    </div>
  );
}
