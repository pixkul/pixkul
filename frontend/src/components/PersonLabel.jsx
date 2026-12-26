import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { FixedSizeList as List } from "react-window";
import {
  fetchPersons, savePerson, deletePerson, fetchRelationshipTypes,
  fetchPersonRelationships, fetchAllRelationships, addRelationship, deleteRelationship,
  fetchSearchSuggestions,
  fetchPersonClusters, setPersonsAnchor, setPersonCluster,
} from "../api";
import PersonFacesModal from "./PersonFacesModal";
import BlurryFacesReview from "./BlurryFacesReview";
import FamilyTreeView from "./FamilyTreeView";

const CARD_MIN_WIDTH = 220;
const CARD_GAP = 14;
const CARD_ROW_HEIGHT = 430;
const GRID_LIST_HEIGHT = 620;

// cluster ids from GET /api/persons/clusters, in display order, and
// the open/closed state of the page's sections (remembered per browser).
const CLUSTER_ORDER = ["me", "blood", "marriage", "former", "relative", "friend", "none"];
const CLUSTER_LABEL = {
  me: "Me", blood: "Family (blood)", marriage: "By marriage", former: "Former (ex)",
  relative: "Relatives", friend: "Friends", none: "Not linked",
};
const PERSON_SECTIONS_KEY = "pixkul.persons.sections";
function readPersonSections() {
  try {
    const v = JSON.parse(window.localStorage.getItem(PERSON_SECTIONS_KEY) || "null");
    if (v && typeof v === "object") return v;
  } catch (e) { /* storage unavailable -> defaults */ }
  return {};
}
function savePersonSections(v) {
  try { window.localStorage.setItem(PERSON_SECTIONS_KEY, JSON.stringify(v)); } catch (e) { /* not saved, still works */ }
}

// Defined at module level, deliberately -- NEVER recreated, no matter
// how often PersonLabel itself re-renders (e.g. on every keystroke
// while typing a name, which updates suggestion state). This matters
// specifically because react-window treats its "children" render-prop
// as a component TYPE to instantiate, not a value to diff the way
// normal JSX children are. Defining this row renderer fresh INSIDE
// PersonLabel's own render body instead would mean every keystroke
// recreates it as a brand-new component type, and react-window would
// respond by unmounting and remounting every visible row, including
// the very input being typed into, resetting it after every single
// character. Passing everything via the `data` prop (react-window's
// itemData) instead of closure is what lets this component's own
// identity stay completely stable while still receiving fresh data on
// every render.
function PersonGridRow({ index, style, data }) {
  const { items, columnsPerRow, renderPersonCard } = data;
  const rowItems = items.slice(index * columnsPerRow, index * columnsPerRow + columnsPerRow);
  return (
    <div style={{ ...style, display: "flex", gap: CARD_GAP, padding: "0 16px" }}>
      {rowItems.map((p) => (
        <div key={p.id} style={{ width: CARD_MIN_WIDTH, flexShrink: 0 }}>
          {renderPersonCard(p)}
        </div>
      ))}
    </div>
  );
}

export default function PersonLabel({ onViewInGallery, focusPersonId = null, focusVersion = 0 }) {
  const [persons, setPersons] = useState([]);
  const [personsLoaded, setPersonsLoaded] = useState(false); // false until the first list arrives
  const [editing, setEditing] = useState({});
  const [error, setError] = useState(null);
  const [relTypes, setRelTypes] = useState([]);
  const [relationships, setRelationships] = useState({});
  const [relForm, setRelForm] = useState({});
  // Per-card "who to relate to" search -- replaces a native <select>
  // that used to render one <option> per OTHER tagged person INSIDE
  // EVERY card (an N-per-card, N-cards blowup: N*(N-1) DOM nodes for
  // this one dropdown alone). This was the dominant cause of excessive
  // memory use in large libraries -- hundreds of tagged people meant
  // tens of thousands of <option> elements, and it would only get
  // worse, quadratically, as the library grows. Uses the same
  // on-demand, server-side search-suggestion pattern already
  // established elsewhere in this app (SearchBar, Smart Query, the
  // Map tab) instead: nothing is rendered until the user actually
  // types.
  const [relatedSearch, setRelatedSearch] = useState({});
  const relatedSearchDebounceRefs = useRef({});
  // Predictive search while typing a name to tag someone -- the same
  // person often reappears across a new batch of photos, and without
  // this, retyping their name with even a tiny mismatch (an extra
  // space, different capitalization) creates a duplicate person
  // instead of triggering the app's existing merge-on-matching-name
  // behavior. Suggests existing TAGGED people as you type; picking
  // one sets the exact name so the merge fires correctly. Typing
  // something with no match is untouched -- it's simply accepted as
  // a brand new name, exactly as before.
  const [nameSuggestions, setNameSuggestions] = useState({});
  const nameSuggestDebounceRefs = useRef({});
  const nameInputRefs = useRef({});
  const [mergeNotice, setMergeNotice] = useState(null);
  const [drilldownPerson, setDrilldownPerson] = useState(null);
  const [treePersonId, setTreePersonId] = useState(null);
  // Needs Tagging is collapsible too (open by default);
  // both choices and each cluster block's state are remembered in localStorage.
  const [sectionPref, setSectionPref] = useState(readPersonSections);
  const showNeedsTagging = sectionPref.needs !== false;
  const showTagged = sectionPref.tagged !== false;
  const toggleSectionPref = (key, defaultOpen = true) => {
    setSectionPref((prev) => {
      const isOpen = prev[key] === undefined ? defaultOpen : prev[key] !== false;
      const next = { ...prev, [key]: !isOpen };
      savePersonSections(next);
      return next;
    });
  };
  const setShowTagged = () => toggleSectionPref("tagged");
  // clusters from the "Me" anchor; clusterFilter = chip ("all" or a cluster id).
  const [clusterData, setClusterData] = useState({ anchor_id: null, persons: {} });
  const [clusterFilter, setClusterFilter] = useState("all");
  const loadClusters = () => fetchPersonClusters().then(setClusterData).catch(() => {});

  // Same callback-ref-based ResizeObserver approach Gallery.jsx already
  // uses, and for the same reason: a plain useRef + one-time effect
  // would silently stop updating if the observed node ever unmounted
  // and remounted. Attached to the outermost page container specifically
  // because it (unlike the grid divs themselves, which only exist when
  // there's at least one result) is always present.
  const [gridWidth, setGridWidth] = useState(900);
  const resizeObserverRef = useRef(null);
  const setPageContainerRef = useCallback((el) => {
    if (resizeObserverRef.current) {
      resizeObserverRef.current.disconnect();
      resizeObserverRef.current = null;
    }
    if (!el) return;
    const measure = () => setGridWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(() => measure());
    observer.observe(el);
    resizeObserverRef.current = observer;
  }, []);
  // Search across relationship tags -- @-token autocomplete, same
  // pattern as Gallery's search bar. Matches by NAME ONLY (the
  // related person's name), never by relationship type -- e.g.
  // @Priya @Rahul @Ashok shows everyone who has ANY relationship
  // (of any type) connecting to any one of those three names.
  const [nameTokens, setNameTokens] = useState([]);
  const [searchText, setSearchText] = useState("");
  const [searchSuggestions, setSearchSuggestions] = useState([]);
  const searchInputRef = useRef(null);
  const searchDebounceRef = useRef(null);

  useEffect(() => {
    if (!searchText.startsWith("@") || searchText.length < 1) {
      setSearchSuggestions([]);
      return;
    }
    const query = searchText.slice(1);
    // Same fix as SearchBar.jsx's parseActive -- a few internal
    // spaces are a normal, expected part of typing a real name, not a
    // sign the user has moved on to something else.
    const spaceCount = (query.match(/ /g) || []).length;
    if (spaceCount > 4) {
      setSearchSuggestions([]);
      return;
    }
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    searchDebounceRef.current = setTimeout(() => {
      fetchSearchSuggestions("person", query)
        .then(setSearchSuggestions)
        .catch(() => setSearchSuggestions([]));
    }, 200);
    return () => searchDebounceRef.current && clearTimeout(searchDebounceRef.current);
  }, [searchText]);

  const addNameToken = (name) => {
    setNameTokens((prev) => (prev.includes(name) ? prev : [...prev, name]));
    setSearchText("");
    setSearchSuggestions([]);
    searchInputRef.current?.focus();
  };

  const removeNameToken = (idx) => {
    setNameTokens((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSearchKeyDown = (e) => {
    if (e.key === "Enter" && searchSuggestions.length > 0) {
      e.preventDefault();
      addNameToken(searchSuggestions[0]);
    } else if (e.key === "Backspace" && searchText === "" && nameTokens.length > 0) {
      removeNameToken(nameTokens.length - 1);
    }
  };

  const clearNameSearch = () => {
    setNameTokens([]);
    setSearchText("");
    setSearchSuggestions([]);
  };

  // personsLoaded flips once the first request settles (success or error).
  const load = () => fetchPersons().then(setPersons).catch((e) => setError(e.message)).finally(() => setPersonsLoaded(true));

  useEffect(() => {
    load();
    fetchRelationshipTypes().then(setRelTypes).catch(() => {});
  }, []);

  useEffect(() => {
    if (persons.length === 0) return;
    // One batch request instead of one-per-person -- with hundreds of
    // people, the old version fired hundreds of simultaneous requests
    // for what's fundamentally one small table.
    fetchAllRelationships().then(setRelationships).catch(() => {});
    loadClusters(); // names and relationships drive the clusters
  }, [persons]);

  // Navigating here from a Lightbox person-tag click (or anywhere else
  // that calls focusPersonId): rather than scrolling a virtualized list
  // to a specific card (which needs react-window's own imperative API
  // to even find a DOM node that may not be mounted at all), just
  // populate the existing @-token name search with this person's name.
  // The filtered list then naturally narrows to just them, wherever
  // they'd otherwise be in a list of thousands -- no scrolling or
  // highlighting logic needed at all, since a filtered-to-one-person
  // list makes them the only thing to look at either way.
  useEffect(() => {
    if (!focusPersonId || focusVersion === 0) return;
    if (persons.length === 0) return; // not loaded yet -- will re-run once it is
    const target = persons.find((p) => p.id === focusPersonId);
    if (!target || !target.name) return;
    setNameTokens([target.name]);
    setShowTagged(true);
  }, [focusVersion, persons.length]);

  const handleSave = async (id) => {
    if (editing[id] === undefined) return;
    try {
      const data = await savePerson(id, editing[id]);
      if (data.merged) {
        setMergeNotice(
          `"${data.target_name}" already existed — merged into a single person with ` +
          `${data.face_count} face(s) combined. Use "View Faces" below to choose the primary photo.`
        );
      }
      setNameSuggestions((s) => ({ ...s, [id]: [] }));
      load();
    } catch (e) {
      setError(e.message);
    }
  };

  const handleDelete = async (id) => {
    await deletePerson(id);
    load();
  };

  const handleAddRelationship = async (personId) => {
    const form = relForm[personId];
    if (!form || !form.relatedId || !form.type) return;
    // 409 = the pair already has the other kind of marriage tag
    // (current vs former); ask, then resend with replaceCurrent.
    let res = await addRelationship(personId, form.relatedId, form.type);
    if (res && res.status === 409) {
      let msg = "These two people already have the other kind of marriage tag. Replace it?";
      try { msg = (await res.json()).detail || msg; } catch (e) { /* keep the default text */ }
      if (!window.confirm(msg)) return;
      res = await addRelationship(personId, form.relatedId, form.type, true);
    }
    const rels = await fetchPersonRelationships(personId);
    setRelationships((s) => ({ ...s, [personId]: rels }));
    loadClusters(); // a new relationship can move people between clusters
    setRelForm((s) => ({ ...s, [personId]: { relatedId: "", type: "" } }));
    setRelatedSearch((s) => ({ ...s, [personId]: { text: "", suggestions: [] } }));
  };

  const handleDeleteRelationship = async (personId, relId) => {
    await deleteRelationship(relId);
    const rels = await fetchPersonRelationships(personId);
    setRelationships((s) => ({ ...s, [personId]: rels }));
    loadClusters();
  };

  const handleRelatedSearchChange = (personId, value) => {
    setRelatedSearch((s) => ({ ...s, [personId]: { text: value, suggestions: s[personId]?.suggestions || [] } }));
    // Clear any prior selection for this card the moment the text is
    // edited again, so a stale ID can't silently be submitted if the
    // user changes their mind after picking someone.
    setRelForm((s) => ({ ...s, [personId]: { ...s[personId], relatedId: "" } }));

    if (relatedSearchDebounceRefs.current[personId]) {
      clearTimeout(relatedSearchDebounceRefs.current[personId]);
    }
    if (!value.trim()) {
      setRelatedSearch((s) => ({ ...s, [personId]: { text: value, suggestions: [] } }));
      return;
    }
    relatedSearchDebounceRefs.current[personId] = setTimeout(() => {
      fetchSearchSuggestions("person", value)
        .then((results) => {
          // Same exclusions the old dropdown applied: never suggest
          // this card's own person, and never an unnamed cluster --
          // you can't tag a relationship "of" someone who isn't
          // themselves named yet.
          const filtered = results.filter((name) => {
            const match = persons.find((op) => op.name === name);
            return match && match.id !== personId && !match.needs_tagging;
          });
          setRelatedSearch((s) => ({ ...s, [personId]: { text: value, suggestions: filtered } }));
        })
        .catch(() => {});
    }, 200);
  };

  const selectRelatedPerson = (personId, name) => {
    const match = persons.find((op) => op.name === name && !op.needs_tagging && op.id !== personId);
    if (!match) return;
    setRelForm((s) => ({ ...s, [personId]: { ...s[personId], relatedId: match.id } }));
    setRelatedSearch((s) => ({ ...s, [personId]: { text: name, suggestions: [] } }));
  };

  const handleNameInputChange = (personId, value) => {
    setEditing((s) => ({ ...s, [personId]: value }));

    if (nameSuggestDebounceRefs.current[personId]) {
      clearTimeout(nameSuggestDebounceRefs.current[personId]);
    }
    if (!value.trim()) {
      setNameSuggestions((s) => ({ ...s, [personId]: [] }));
      return;
    }
    nameSuggestDebounceRefs.current[personId] = setTimeout(() => {
      fetchSearchSuggestions("person", value)
        .then((results) => {
          // Only ever suggest existing TAGGED people -- suggesting an
          // unnamed "Person N" cluster wouldn't make sense here, the
          // whole point is finding someone to merge into by name.
          const filtered = results.filter((name) => {
            const match = persons.find((op) => op.name === name);
            return match && !match.needs_tagging;
          });
          setNameSuggestions((s) => ({ ...s, [personId]: filtered }));
        })
        .catch(() => {});
    }, 200);
  };

  // Closes a card's "Existing people" list and cancels a pending
  // lookup, so the list cannot cover the Save button or reopen by itself.
  // What was typed is kept: Save/Enter then save exactly that (a new name
  // that is similar to an existing one).
  const closeNameSuggestions = (personId) => {
    if (nameSuggestDebounceRefs.current[personId]) {
      clearTimeout(nameSuggestDebounceRefs.current[personId]);
      nameSuggestDebounceRefs.current[personId] = null;
    }
    setNameSuggestions((s) => ({ ...s, [personId]: [] }));
  };

  // Escape closes the list; Enter saves the typed name.
  const handleNameKeyDown = (personId, e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeNameSuggestions(personId);
    } else if (e.key === "Enter") {
      e.preventDefault();
      closeNameSuggestions(personId);
      handleSave(personId);
    }
  };

  const selectExistingName = (personId, name) => {
    setEditing((s) => ({ ...s, [personId]: name }));
    setNameSuggestions((s) => ({ ...s, [personId]: [] }));
    // Uncontrolled input -- updating React state alone doesn't change
    // what's actually displayed, since defaultValue only applies on
    // first mount. Set it directly via the DOM ref instead.
    if (nameInputRefs.current[personId]) {
      nameInputRefs.current[personId].value = name;
    }
  };

  if (error) {
    return <div style={{ padding: 20, color: "#f88" }}>Failed to load persons: {error}</div>;
  }

  // Before the first list arrives, say so, rather than showing
  // "No people detected yet." for a library that is still loading.
  if (!personsLoaded) {
    return (
      <div style={{ padding: 40, textAlign: "center", color: "#888" }}>
        <h3>Loading people…</h3>
      </div>
    );
  }

  if (persons.length === 0) {
    return (
      <div style={{ padding: 40, textAlign: "center", color: "#888" }}>
        <h3>No people detected yet.</h3>
        <p>Face detection runs automatically as part of the pipeline.</p>
      </div>
    );
  }

  // needs_tagging comes from the backend: true for persons still
  // carrying the auto-generated "Person <id>" name from clustering.
  // Sorted by face_count descending -- the clusters with the most
  // photos are usually the most worth naming first.
  const needsTagging = persons
    .filter((p) => p.needs_tagging)
    .sort((a, b) => b.face_count - a.face_count);
  const tagged = persons.filter((p) => !p.needs_tagging);

  const searchTerms = nameTokens.map((t) => t.toLowerCase());

  const ownNameMatches = (p) => searchTerms.includes((p.name || "").toLowerCase());

  const matchesSearch = (p) => {
    if (searchTerms.length === 0) return true;
    const rels = relationships[p.id] || [];
    const relatedMatches = searchTerms.some((term) =>
      rels.some((r) => (r.related_name || "").toLowerCase() === term)
    );
    return ownNameMatches(p) || relatedMatches;
  };

  // Exact matches on the person's own name first, relationship-only
  // matches after -- specifically so that navigating here via the
  // tree icon (which searches by exact name) always puts the target
  // person at or near the top, rather than somewhere in a long,
  // filtered scroll. A stable sort, so relative order within each
  // group (own-name matches among themselves, relationship matches
  // among themselves) is otherwise unchanged.
  const sortByMatchPriority = (arr) => {
    if (searchTerms.length === 0) return arr;
    return [...arr].sort((a, b) => (ownNameMatches(a) ? 0 : 1) - (ownNameMatches(b) ? 0 : 1));
  };

  const needsTaggingFiltered = sortByMatchPriority(needsTagging.filter(matchesSearch));
  const taggedFiltered = sortByMatchPriority(tagged.filter(matchesSearch));

  // cluster info for a tagged person, when a "Me" is chosen.
  const clusterOf = (p) => (clusterData.anchor_id != null && !p.needs_tagging
    ? clusterData.persons[String(p.id)] : null);

  const handleAnchorChange = async (value) => {
    await setPersonsAnchor(value === "" ? null : value);
    setClusterFilter("all");
    loadClusters();
  };

  const handleClusterOverride = async (personId, value) => {
    await setPersonCluster(personId, value === "auto" ? null : value);
    loadClusters();
  };

  // cluster line on a card: path label, pin / "also" badges, and the
  // Cluster menu ("Automatic (<auto>)" clears the override). Not for "Me".
  const renderClusterInfo = (p, ci) => {
    if (!ci || ci.cluster === "me") return ci ? <div className="person-cluster-line"><span className="cluster-badge cluster-me">Me</span></div> : null;
    return (
      <div className="person-cluster-line">
        {ci.label && <div className="person-cluster-path">{ci.label}</div>}
        <div>
          {ci.override && <span className="cluster-badge cluster-pin" title="Cluster set by you">📌 set by you</span>}
          {ci.also.map((c) => (
            <span key={c} className={`cluster-badge cluster-${c}`}>also {CLUSTER_LABEL[c]}</span>
          ))}
        </div>
        <select
          className="person-cluster-select"
          value={ci.override || "auto"}
          onChange={(e) => handleClusterOverride(p.id, e.target.value)}
        >
          <option value="auto">Cluster: Automatic ({CLUSTER_LABEL[ci.auto_cluster]})</option>
          {CLUSTER_ORDER.filter((c) => c !== "me").map((c) => (
            <option key={c} value={c}>Cluster: {CLUSTER_LABEL[c]}</option>
          ))}
        </select>
      </div>
    );
  };

  const renderPersonCard = (p) => p.__ghostIn ? (
    // faded copy of a person whose home is another cluster
    // (e.g. a friend who is also a brother-in-law).
    <div key={`ghost-${p.id}`} className="person-card person-card-ghost">
      {p.sample_face_id && (
        <img src={`/api/faces/${p.sample_face_id}/crop`} alt="" className="face-crop" />
      )}
      <div className="person-ghost-name">{p.name}</div>
      <div className="person-cluster-path">also here; listed under {CLUSTER_LABEL[p.__ghostIn]}</div>
    </div>
  ) : (
    <div
      key={p.id}
      id={`person-card-${p.id}`}
      className="person-card"
    >
      {p.sample_face_id && (
        <img src={`/api/faces/${p.sample_face_id}/crop`} alt="" className="face-crop" />
      )}
      <div className="name-input-wrap">
        <input
          ref={(el) => (nameInputRefs.current[p.id] = el)}
          defaultValue={p.name}
          placeholder="Enter a name..."
          onChange={(e) => handleNameInputChange(p.id, e.target.value)}
          // Esc / Enter (see handleNameKeyDown); leaving the field closes
          // the list (picking a name uses onMouseDown + preventDefault, so the
          // field keeps focus while a suggestion is clicked).
          onKeyDown={(e) => handleNameKeyDown(p.id, e)}
          onBlur={() => closeNameSuggestions(p.id)}
        />
        {(nameSuggestions[p.id] || []).length > 0 && (
          <div className="suggestion-dropdown">
            {/* The hint says a typed name can be kept. */}
            <div className="suggestion-hint">Existing people — click one to use it, or press Enter / Save to keep what you typed</div>
            {nameSuggestions[p.id].map((name) => (
              <div
                key={name}
                className="suggestion-item"
                onMouseDown={(e) => { e.preventDefault(); selectExistingName(p.id, name); }}
              >
                {name}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="person-face-count">{p.face_count} photo(s)/video(s)</div>
      {/* cluster line (only with a "Me" chosen) */}
      {renderClusterInfo(p, clusterOf(p))}

      <div className="person-actions">
        <button onClick={() => handleSave(p.id)}>Save</button>
        <button onClick={() => setDrilldownPerson(p)}>View Faces</button>
        <button onClick={() => setTreePersonId(p.id)}>🌳 Tree</button>
        <button
          className="view-in-gallery-btn"
          title={p.name ? `View ${p.name}'s photos in Gallery` : "Name this person first"}
          disabled={!p.name}
          onClick={() => onViewInGallery && onViewInGallery(p.name)}
        >
          🖼️
        </button>
        <button onClick={() => handleDelete(p.id)}>Delete</button>
      </div>

      <div className="relationship-section">
        <div className="relationship-list">
          {(relationships[p.id] || []).map((r) => (
            <div key={r.id} className="relationship-chip">
              <span className="rel-type">{r.relationship_type}</span> of{" "}
              <span className="rel-name">{r.related_name}</span>
              <button onClick={() => handleDeleteRelationship(p.id, r.id)}>✕</button>
            </div>
          ))}
          {(relationships[p.id] || []).length === 0 && (
            <div className="relationship-empty">No relationships tagged</div>
          )}
        </div>
        <div className="relationship-add">
          <select
            value={relForm[p.id]?.type || ""}
            onChange={(e) => setRelForm((s) => ({ ...s, [p.id]: { ...s[p.id], type: e.target.value } }))}
          >
            <option value="">Relationship...</option>
            {relTypes.map((t) => (<option key={t} value={t}>{t}</option>))}
          </select>
          <div className="related-person-search-wrap">
            <input
              type="text"
              className="related-person-search-input"
              placeholder="of person..."
              value={relatedSearch[p.id]?.text || ""}
              onChange={(e) => handleRelatedSearchChange(p.id, e.target.value)}
            />
            {(relatedSearch[p.id]?.suggestions || []).length > 0 && (
              <div className="suggestion-dropdown">
                {relatedSearch[p.id].suggestions.map((name) => (
                  <div
                    key={name}
                    className="suggestion-item"
                    onMouseDown={(e) => { e.preventDefault(); selectRelatedPerson(p.id, name); }}
                  >
                    {name}
                  </div>
                ))}
              </div>
            )}
          </div>
          <button onClick={() => handleAddRelationship(p.id)}>Add</button>
        </div>
      </div>
    </div>
  );

  // Chunks a flat list of persons into fixed-size rows for react-window
  // -- the exact same shape Gallery.jsx already uses for its own grid,
  // just without year-header rows, since none apply here. Built
  // specifically because /api/persons has no pagination at all: with
  // an 8,000-face library, "Needs Tagging" can genuinely mean
  // thousands of unnamed clusters, and rendering every single card's
  // DOM (plus firing a face-crop image request for each) all at once,
  // unconditionally, is what causes tagging to feel slow on a large
  // library. This doesn't fix slow storage on its own, but it means
  // only the roughly one screenful of cards actually visible at any
  // moment exist in the DOM or trigger an image request, instead of
  // every single one, all at once, on every page load.
  const columnsPerRow = Math.max(1, Math.floor(gridWidth / (CARD_MIN_WIDTH + CARD_GAP)));

  // fitHeight shrinks a short cluster block to its rows instead of
  // always taking GRID_LIST_HEIGHT.
  const renderVirtualizedGrid = (items, fitHeight = false) => {
    const rowCount = Math.ceil(items.length / columnsPerRow);
    return (
      <List
        className="person-grid-scroll"
        height={fitHeight ? Math.min(GRID_LIST_HEIGHT, rowCount * CARD_ROW_HEIGHT) : GRID_LIST_HEIGHT}
        width={gridWidth}
        itemCount={rowCount}
        itemSize={CARD_ROW_HEIGHT}
        overscanCount={3}
        itemData={{ items, columnsPerRow, renderPersonCard }}
      >
        {PersonGridRow}
      </List>
    );
  };

  // home members per cluster, plus faded copies ("also") of people
  // whose home is another cluster.
  const clusterMembers = {};
  const clusterGhosts = {};
  CLUSTER_ORDER.forEach((c) => { clusterMembers[c] = []; clusterGhosts[c] = []; });
  if (clusterData.anchor_id != null) {
    taggedFiltered.forEach((p) => {
      const ci = clusterData.persons[String(p.id)];
      if (!ci) return;
      (clusterMembers[ci.cluster] || clusterMembers.none).push(p);
      ci.also.forEach((c) => clusterGhosts[c] && clusterGhosts[c].push({ ...p, __ghostIn: ci.cluster }));
    });
  }

  const renderClusterToolbar = () => {
    const anchorChoices = [...tagged].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    return (
      <div className="cluster-toolbar">
        <label className="cluster-anchor">
          Me:{" "}
          <select value={clusterData.anchor_id ?? ""} onChange={(e) => handleAnchorChange(e.target.value)}>
            <option value="">Choose who you are…</option>
            {anchorChoices.map((p) => (<option key={p.id} value={p.id}>{p.name}</option>))}
          </select>
        </label>
        {clusterData.anchor_id == null ? (
          <span className="cluster-hint">Choose yourself to see Family, By marriage, Former, Relatives and Friends.</span>
        ) : (
          <div className="cluster-chips">
            <button className={"cluster-chip" + (clusterFilter === "all" ? " active" : "")} onClick={() => setClusterFilter("all")}>
              All {taggedFiltered.length}
            </button>
            {CLUSTER_ORDER.filter((c) => c !== "me").map((c) => (
              <button key={c} className={"cluster-chip" + (clusterFilter === c ? " active" : "")} onClick={() => setClusterFilter(c)}>
                {CLUSTER_LABEL[c]} {clusterMembers[c].length}{clusterGhosts[c].length ? ` (+${clusterGhosts[c].length})` : ""}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderClusterBlocks = () => (
    <div className="cluster-blocks">
      {CLUSTER_ORDER.filter((c) => clusterFilter === "all" || c === clusterFilter || (c === "me" && clusterFilter === "blood")).map((c) => {
        const items = [...clusterMembers[c], ...clusterGhosts[c]];
        if (items.length === 0) return null;
        const key = `cluster.${c}`;
        const open = sectionPref[key] !== false;
        return (
          <div key={c} className={`cluster-block cluster-block-${c}`}>
            <h4 className="cluster-block-header" onClick={() => toggleSectionPref(key)}>
              {open ? "▾" : "▸"} <span className={`cluster-dot cluster-${c}`} /> {CLUSTER_LABEL[c]} ({clusterMembers[c].length})
            </h4>
            {open && <div className="person-grid-virtualized">{renderVirtualizedGrid(items, true)}</div>}
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="person-label-page" ref={setPageContainerRef}>
      <h2>Detected People</h2>

      {mergeNotice && (
        <div className="merge-notice">
          <span>{mergeNotice}</span>
          <button onClick={() => setMergeNotice(null)}>✕</button>
        </div>
      )}

      <div className="tag-search-section">
        <div className="token-input-wrap person-search-token-wrap">
          {nameTokens.map((name, i) => (
            <span key={i} className="search-token token-person">
              @{name}
              <button onClick={() => removeNameToken(i)}>✕</button>
            </span>
          ))}
          <input
            ref={searchInputRef}
            className="token-input"
            placeholder={nameTokens.length === 0 ? "Type @ then a name to search by (e.g. @Priya)..." : ""}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {searchSuggestions.length > 0 && (
            <div className="suggestion-dropdown">
              <div className="suggestion-hint">People</div>
              {searchSuggestions.map((s) => (
                <div
                  key={s}
                  className="suggestion-item"
                  onMouseDown={(e) => { e.preventDefault(); addNameToken(s); }}
                >
                  <span className="suggestion-prefix">@</span>
                  {s}
                </div>
              ))}
            </div>
          )}
        </div>
        {nameTokens.length > 0 && (
          <button className="tag-search-clear" onClick={clearNameSearch}>
            Clear ✕
          </button>
        )}
        <p className="tag-search-hint">
          Shows anyone with a tagged relationship to ANY of the selected names.
        </p>
      </div>

      <div className="needs-tagging-section">
        {/* collapsible like Tagged People; open by default, remembered */}
        <h3 className="needs-tagging-header needs-tagging-header-toggle" onClick={() => toggleSectionPref("needs")}>
          {showNeedsTagging ? "▾" : "▸"} 🆕 Needs Tagging ({needsTaggingFiltered.length}{nameTokens.length > 0 ? ` of ${needsTagging.length}` : ""})
        </h3>
        {!showNeedsTagging ? null : needsTagging.length === 0 ? (
          <p className="needs-tagging-empty">
            Nothing to tag right now -- new clusters from your next batch will show up here.
          </p>
        ) : needsTaggingFiltered.length === 0 ? (
          <p className="needs-tagging-empty">No matches for the selected name(s) in this section.</p>
        ) : (
          <div className="person-grid-virtualized">
            {renderVirtualizedGrid(needsTaggingFiltered)}
          </div>
        )}
      </div>

      {/* Blurry faces review (only while the Face quality switch is on) */}
      <BlurryFacesReview onChanged={load} />

      <div className="tagged-section">
        <h3
          className="tagged-header"
          onClick={() => setShowTagged((s) => !s)}
        >
          {showTagged ? "▾" : "▸"} Tagged People ({taggedFiltered.length}{nameTokens.length > 0 ? ` of ${tagged.length}` : ""})
        </h3>
        {/* "Me" picker (list of tagged people) and cluster chips */}
        {showTagged && renderClusterToolbar()}
        {showTagged && (
          taggedFiltered.length === 0 && nameTokens.length > 0 ? (
            <p className="needs-tagging-empty">No matches for the selected name(s) in this section.</p>
          ) : clusterData.anchor_id != null ? (
            renderClusterBlocks()
          ) : (
            <div className="person-grid-virtualized">
              {renderVirtualizedGrid(taggedFiltered)}
            </div>
          )
        )}
      </div>

      {drilldownPerson && (
        <PersonFacesModal person={drilldownPerson} onClose={() => setDrilldownPerson(null)} onChanged={load} />
      )}

      {treePersonId !== null && (
        <FamilyTreeView personId={treePersonId} onClose={() => setTreePersonId(null)} />
      )}
    </div>
  );
}
