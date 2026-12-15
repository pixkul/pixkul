import { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { fetchSearchSuggestions } from "../api";

/*
  Smart search bar. @person / #location tokens with autocomplete.
  Person matching (AND/OR) is explicitly toggleable via a button:
    AND (default) -> photo must contain ALL selected people together
    OR            -> photo must contain ANY of the selected people
  Location matching always stays OR.

  Accepts an optional `initialFilters` prop so tokens can be pre-seeded
  when Gallery is opened with an externally-triggered filter (e.g. the
  "view in gallery" icon on a Persons tab card, or a Smart Query "View
  in Gallery" button). Gallery remounts this component via a changing
  `key` whenever that happens, so initialFilters only needs to apply
  once, on mount.
*/
// *event* tokens (Gallery only). A token starts with "*", ends with
// a "*" that is followed by a space or the end of the text, and may contain
// more "*" (any text) and spaces: "*marriage*", "*john*marriage*",
// "*john s marriage*". The chip keeps the text between the outer stars.
const EVENT_TOKEN_RE = /(^|\s)\*([^\s*][^]*?)\*(?=\s|$)/g;
const EVENT_MAX_TOKENS = 5;
const EVENT_MAX_LEN = 30;

// pulls complete *...* tokens out of the free text. Returns the
// patterns found and the text without them.
function extractEventTokens(value) {
  const found = [];
  const rest = value.replace(EVENT_TOKEN_RE, (m, lead, inner) => {
    const core = inner.replace(/^\*+|\*+$/g, "").trim().slice(0, EVENT_MAX_LEN);
    if (core.replace(/\*/g, "").trim()) found.push(core);
    return lead;
  });
  return { found, rest: rest.replace(/\s{2,}/g, " ").replace(/^\s+/, "") };
}

export default function SearchBar({ onSearch, initialFilters, allowEventSearch = false }) {
  const [tokens, setTokens] = useState(() => {
    if (!initialFilters) return [];
    const p = (initialFilters.persons || []).map((v) => ({ type: "person", value: v }));
    const l = (initialFilters.locations || []).map((v) => ({ type: "location", value: v }));
    // event chips come back too when the Gallery remounts the bar.
    const e = allowEventSearch ? (initialFilters.events || []).map((v) => ({ type: "event", value: v })) : [];
    return [...p, ...l, ...e];
  });
  const [text, setText] = useState(initialFilters?.q || "");
  const [suggestions, setSuggestions] = useState([]);
  const [activeKind, setActiveKind] = useState(null);
  const [startDate, setStartDate] = useState(initialFilters?.start_date || "");
  const [endDate, setEndDate] = useState(initialFilters?.end_date || "");
  const [personLogic, setPersonLogic] = useState(initialFilters?.person_logic || "and");
  const [fileType, setFileType] = useState(initialFilters?.file_type || "");
  // Collapsible on narrow screens -- the full row (token input, AND/OR
  // toggle, two date fields, Search, Clear) was taking up roughly half
  // a phone screen by default even after fixing an earlier overlap bug
  // in the same area. Defaults expanded on wider screens and collapsed
  // on narrow ones (checked once at mount, matching how Gallery already
  // does its own one-time width-based sizing elsewhere) -- but this is
  // ALSO force-overridden back to always-expanded on wider screens via
  // a plain CSS rule outside the mobile breakpoint (see styles.css),
  // so desktop's behavior is guaranteed unchanged regardless of this
  // state, not just "expected to default correctly".
  const [filtersExpanded, setFiltersExpanded] = useState(() => window.innerWidth > 768);
  const inputRef = useRef(null);
  const wrapRef = useRef(null);
  const [dropdownRect, setDropdownRect] = useState(null);
  const debounceRef = useRef(null);

  const parseActive = (value) => {
    const atIdx = value.lastIndexOf("@");
    const hashIdx = value.lastIndexOf("#");
    const idx = Math.max(atIdx, hashIdx);
    if (idx === -1) return { kind: null, query: "", prefixIndex: null };
    const fragment = value.slice(idx + 1);
    // A few internal spaces are a normal, expected part of typing a
    // real name ("John Smith", plus whatever trailing space comes
    // after it) or a multi-word place ("New York City") -- cutting
    // off on the FIRST space, as this used to, broke exactly that
    // common case the moment the space bar was pressed. This is
    // generous enough to comfortably cover real names/places
    // (including a trailing space after a complete one) while still
    // giving up once the user has clearly moved on to an unrelated
    // sentence.
    const spaceCount = (fragment.match(/ /g) || []).length;
    if (spaceCount > 4) return { kind: null, query: "", prefixIndex: null };
    const kind = value[idx] === "@" ? "person" : "location";
    return { kind, query: fragment, prefixIndex: idx };
  };

  useEffect(() => {
    const { kind, query } = parseActive(text);
    setActiveKind(kind);
    if (!kind) {
      setSuggestions([]);
      return;
    }
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      fetchSearchSuggestions(kind, query)
        .then(setSuggestions)
        .catch(() => setSuggestions([]));
    }, 200);
    return () => debounceRef.current && clearTimeout(debounceRef.current);
  }, [text]);

  // Suggestion dropdown rendered via portal (see below) so an ancestor's
  // overflow-y: auto can't clip it -- the same class of issue that
  // SmartQueryPanel.jsx guards against for the same reason: SearchBar
  // is shared across Gallery, Memories' "Create From Search", and
  // anywhere else it's used, and Memories' own page wrapper
  // (.memories-page) has its own overflow-y: auto that would clip this
  // dropdown the same way SmartQueryPanel's ancestor did.
  useEffect(() => {
    if (!activeKind || suggestions.length === 0) { setDropdownRect(null); return; }
    const update = () => {
      const r = wrapRef.current?.getBoundingClientRect();
      if (r) setDropdownRect({ top: r.bottom, left: r.left, width: r.width });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [activeKind, suggestions]);

  const addToken = (kind, value) => {
    setTokens((prev) => {
      if (prev.some((t) => t.type === kind && t.value === value)) return prev;
      return [...prev, { type: kind, value }];
    });
    const { prefixIndex } = parseActive(text);
    if (prefixIndex != null) {
      setText(text.slice(0, prefixIndex));
    } else {
      setText("");
    }
    setSuggestions([]);
    setActiveKind(null);
    inputRef.current?.focus();
  };

  const removeToken = (idx) => {
    setTokens((prev) => prev.filter((_, i) => i !== idx));
  };

  // turns complete *...* tokens in the text into event chips (at most
  // EVENT_MAX_TOKENS in all). Returns the tokens and text to search with now,
  // since state updates only apply on the next render.
  const absorbEventTokens = (value, currentTokens) => {
    if (!allowEventSearch) return { tokens: currentTokens, text: value };
    const { found, rest } = extractEventTokens(value);
    if (found.length === 0) return { tokens: currentTokens, text: value };
    const next = [...currentTokens];
    for (const f of found) {
      const already = next.some((t) => t.type === "event" && t.value.toLowerCase() === f.toLowerCase());
      if (!already && next.filter((t) => t.type === "event").length < EVENT_MAX_TOKENS) next.push({ type: "event", value: f });
    }
    setTokens(next);
    setText(rest);
    return { tokens: next, text: rest };
  };

  const buildFilters = (useTokens = tokens, useText = text) => {
    const persons = useTokens.filter((t) => t.type === "person").map((t) => t.value);
    const locations = useTokens.filter((t) => t.type === "location").map((t) => t.value);
    const f = {
      persons, locations, q: useText.trim(),
      start_date: startDate, end_date: endDate,
      person_logic: personLogic, file_type: fileType,
    };
    // only the Gallery's bar sends event patterns.
    if (allowEventSearch) f.events = useTokens.filter((t) => t.type === "event").map((t) => t.value);
    return f;
  };

  const submit = () => {
    // a *...* still in the text becomes a chip before searching.
    const now = absorbEventTokens(text, tokens);
    onSearch(buildFilters(now.tokens, now.text));
    setSuggestions([]);
    setActiveKind(null);
  };

  const clearAll = () => {
    setTokens([]);
    setText("");
    setStartDate("");
    setEndDate("");
    setSuggestions([]);
    setActiveKind(null);
    setPersonLogic("and");
    setFileType("");
    // events cleared too (Gallery only).
    onSearch({ persons: [], locations: [], q: "", start_date: "", end_date: "", person_logic: "and", file_type: "", ...(allowEventSearch ? { events: [] } : {}) });
  };

  const togglePersonLogic = () => {
    const next = personLogic === "and" ? "or" : "and";
    setPersonLogic(next);
    const personTokens = tokens.filter((t) => t.type === "person");
    if (personTokens.length > 0) {
      onSearch({ ...buildFilters(), person_logic: next });
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === "Enter") {
      if (activeKind && suggestions.length > 0) {
        e.preventDefault();
        addToken(activeKind, suggestions[0]);
      } else {
        submit();
      }
    } else if (e.key === "Backspace" && text === "" && tokens.length > 0) {
      removeToken(tokens.length - 1);
    }
  };

  const personTokens = tokens.filter((t) => t.type === "person");
  const locationTokens = tokens.filter((t) => t.type === "location");
  const activeFilterCount = tokens.length + (startDate ? 1 : 0) + (endDate ? 1 : 0) + (fileType ? 1 : 0);

  return (
    <div className="smart-search">
      <button
        type="button"
        className="search-filters-toggle"
        onClick={() => setFiltersExpanded((v) => !v)}
      >
        <span className="search-filters-toggle-label">🔍 Search &amp; Filters</span>
        {activeFilterCount > 0 && <span className="tab-count-badge">{activeFilterCount}</span>}
        <span className="search-filters-toggle-chevron">{filtersExpanded ? "▾" : "▸"}</span>
      </button>

      <div className={"smart-search-row" + (filtersExpanded ? "" : " collapsed")}>
        <div className="token-input-wrap" ref={wrapRef}>
          {tokens.map((t, i) => (
            <span key={i} className={`search-token token-${t.type}`}>
              {/* event chips show ✱ */}
              {t.type === "person" ? "@" : t.type === "event" ? "✱" : "#"}{t.value}
              <button onClick={() => removeToken(i)}>✕</button>
            </span>
          ))}
          <input
            ref={inputRef}
            className="token-input"
            placeholder={tokens.length === 0
              ? (allowEventSearch ? "Type @ for people, # for places, *event* or free text..." : "Type @ for people, # for places, or free text...")
              : ""}
            value={text}
            onChange={(e) => {
              // a *...* token followed by a space becomes a chip at once.
              const v = e.target.value;
              if (allowEventSearch && /\*\s$/.test(v)) absorbEventTokens(v, tokens);
              else setText(v);
            }}
            onKeyDown={handleKeyDown}
          />
          {activeKind && suggestions.length > 0 && dropdownRect && createPortal(
            <div
              className="suggestion-dropdown"
              style={{
                position: "fixed", top: dropdownRect.top, left: dropdownRect.left,
                width: dropdownRect.width, marginTop: 0,
              }}
            >
              <div className="suggestion-hint">
                {activeKind === "person" ? "People" : "Locations"}
              </div>
              {suggestions.map((s) => (
                <div
                  key={s}
                  className="suggestion-item"
                  onMouseDown={(e) => { e.preventDefault(); addToken(activeKind, s); }}
                >
                  <span className="suggestion-prefix">
                    {activeKind === "person" ? "@" : "#"}
                  </span>
                  {s}
                </div>
              ))}
            </div>,
            document.body
          )}
        </div>

        {personTokens.length > 1 && (
          <button
            className="person-logic-toggle"
            title="Toggle whether multiple @people must ALL appear together (AND) or ANY of them (OR)"
            onClick={togglePersonLogic}
          >
            People: {personLogic.toUpperCase()}
          </button>
        )}

        <select
          className="file-type-select"
          value={fileType}
          onChange={(e) => setFileType(e.target.value)}
          title="Filter by file type"
        >
          <option value="">All</option>
          <option value="photo">Photos only</option>
          <option value="video">Videos only</option>
        </select>

        <input type="date" className="date-input" value={startDate} onChange={(e) => setStartDate(e.target.value)} title="Start date" />
        <input type="date" className="date-input" value={endDate} onChange={(e) => setEndDate(e.target.value)} title="End date" />
        <button className="search-btn" onClick={submit}>Search</button>
        <button className="clear-btn" onClick={clearAll}>Clear</button>
      </div>

      {tokens.length > 0 && (
        <div className="search-logic-hint">
          Showing photos with{" "}
          {personTokens.length > 0 && (
            <>{personLogic === "and" ? "ALL of" : "ANY of"}: {personTokens.map((t) => t.value).join(", ")}</>
          )}
          {personTokens.length > 0 && locationTokens.length > 0 && " — and — "}
          {locationTokens.length > 0 && (
            <>in ANY of: {locationTokens.map((t) => t.value).join(", ")}</>
          )}
        </div>
      )}
    </div>
  );
}
