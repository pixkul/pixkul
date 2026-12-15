// People screen -- segmented Needs Tagging / Tagged avatar grid, with
// an @-search bar and a tap-to-expand edit card (rename + merge,
// relationships). Exposes window.PeopleScreen.render(container),
// called by the router in app.js whenever the People tab becomes
// active.
//
// The routes and response shapes are in the "Persons" section of api-pixkul.js.

(function () {
  "use strict";

  const state = {
    allPersons: [], // raw from fetchPersons(), unfiltered
    needsTagging: [], // allPersons split by needs_tagging; sorted by face_count like desktop (ties: server order)
    tagged: [],
    relationshipsByPerson: {}, // { [personId string]: [{id, relationship_type, related_person_id, related_name}] }
    relationshipTypes: [],
    segment: "needsTagging",
    searchQuery: "",
    visibleCount: 60,
    editingPersonId: null,
    loading: false,
    // clusters from GET /api/persons/clusters ({anchor_id, persons:{id:{cluster, auto_cluster,
    // override, also, label}}}); null on a older server (then nothing changes).
    clusters: null,
    clusterFilter: "all",
  };

  // same ids, order and names as desktop PersonLabel.jsx.
  const CLUSTER_ORDER = ["me", "blood", "marriage", "former", "relative", "friend", "none"];
  const CLUSTER_LABEL = {
    me: "Me", blood: "Family (blood)", marriage: "By marriage", former: "Former (ex)",
    relative: "Relatives", friend: "Friends", none: "Not linked",
  };

  let containerEl = null;
  let initialized = false;

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  function debounce(fn, ms) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  async function loadAll() {
    state.loading = true;
    const [persons, relationships, relationshipTypes] = await Promise.all([
      window.PixKulAPI.fetchPersons(),
      window.PixKulAPI.fetchAllRelationships(),
      window.PixKulAPI.fetchRelationshipTypes(),
    ]);
    state.allPersons = persons;
    state.relationshipsByPerson = relationships;
    state.relationshipTypes = relationshipTypes;
    // same order as desktop's Needs Tagging (PersonLabel.jsx): face_count, most first. Array.sort is
    // stable, so equal counts keep the server's name order -- desktop's exact tie-break. Do not add a name
    // tie-break here: SQLite's ORDER BY name ("Person 10" before "Person 2") is what desktop shows.
    state.needsTagging = persons.filter((p) => p.needs_tagging)
      .sort((a, b) => (b.face_count || 0) - (a.face_count || 0));
    state.tagged = persons.filter((p) => !p.needs_tagging);
    await loadClusters();
    state.loading = false;
  }
  async function loadClusters() {
    state.clusters = await window.PixKulAPI.fetchPersonClusters().catch(() => null);
  }
  function clusterOf(person) {
    const c = state.clusters;
    if (!c || c.anchor_id == null || person.needs_tagging) return null;
    return c.persons[String(person.id)] || null;
  }
  function clustersActive() {
    return state.segment === "tagged" && state.clusters && state.clusters.anchor_id != null;
  }

  // ---- Search: exact self-name matches first, then substring
  // self-name matches, then "relationship-only" matches (the query
  // doesn't match this person's own name at all, only the name of
  // someone they have a relationship with). The real backend's own
  // /api/search/suggestions has no such ranking -- it's a plain SQL
  // LIKE ordered alphabetically -- so this ranking is a client-side
  // approximation of the desktop app's behavior, not a verified port
  // of real server logic. See CLAUDE.md for this noted as a deviation.
  function getVisibleList() {
    const segArray = state.segment === "needsTagging" ? state.needsTagging : state.tagged;
    const q = state.searchQuery.replace(/^@/, "").trim().toLowerCase();
    if (!q) return segArray;
    const tiered = [];
    for (const p of segArray) {
      const nameLower = (p.name || "").toLowerCase();
      let tier = null;
      if (nameLower === q) tier = 0;
      else if (nameLower.includes(q)) tier = 1;
      else {
        const rels = state.relationshipsByPerson[String(p.id)] || [];
        if (rels.some((r) => (r.related_name || "").toLowerCase().includes(q))) tier = 2;
      }
      if (tier !== null) tiered.push({ p, tier });
    }
    tiered.sort((a, b) => a.tier - b.tier || a.p.name.localeCompare(b.p.name));
    return tiered.map((t) => t.p);
  }

  function renderSegmentedControl() {
    const host = containerEl.querySelector("#peopleSegmentHost");
    host.innerHTML = `
      <button class="people-segment-btn ${state.segment === "needsTagging" ? "active" : ""}" data-segment="needsTagging">
        Needs tagging (${state.needsTagging.length})
      </button>
      <button class="people-segment-btn ${state.segment === "tagged" ? "active" : ""}" data-segment="tagged">
        Tagged (${state.tagged.length})
      </button>
    `;
    host.querySelectorAll(".people-segment-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.segment === btn.dataset.segment) return;
        state.segment = btn.dataset.segment;
        state.visibleCount = 60;
        renderSegmentedControl();
        resetAndRenderGrid();
      });
    });
  }

  function avatarCellHtml(person) {
    // Everyone gets their real face crop, tagged or not -- a Needs
    // Tagging screen that hides the face you're supposed to be naming
    // isn't useful. The dashed-ring placeholder is reserved for the
    // actual failure case (crop genuinely can't load), wired up in
    // wireAvatarCellEvents below, not applied preemptively by
    // needs_tagging.
    const initial = escapeHtml((person.name || "?").trim().charAt(0).toUpperCase());
    const avatarInner = `<div class="people-avatar-circle">
           <img loading="lazy" alt="" data-person-id="${person.id}"
                src="${escapeHtml(window.PixKulAPI.faceCropUrl(person.sample_face_id))}" />
           <span class="people-avatar-initial hidden">${initial}</span>
         </div>`;
    return `
      <button class="people-avatar-cell" data-person-id="${person.id}">
        ${avatarInner}
        <span class="people-avatar-name">${person.needs_tagging ? "" : escapeHtml(person.name)}</span>
      </button>
    `;
  }

  function wireAvatarCellEvents(gridHost) {
    gridHost.querySelectorAll(".people-avatar-cell").forEach((cell) => {
      if (cell.dataset.wired) return;
      cell.dataset.wired = "1";
      cell.addEventListener("click", () => openEditCard(Number(cell.dataset.personId)));
    });
    // Real face crops -- fall back to an initial-letter circle instead
    // of a broken-image icon, same reasoning as gallery.js's thumbnail
    // error handling.
    gridHost.querySelectorAll(".people-avatar-circle img").forEach((img) => {
      if (img.dataset.wired) return;
      img.dataset.wired = "1";
      img.addEventListener("error", () => {
        img.classList.add("hidden");
        img.parentElement.classList.add("people-avatar-placeholder");
        const initial = img.parentElement.querySelector(".people-avatar-initial");
        if (initial) initial.classList.remove("hidden");
      }, { once: true });
    });
  }

  function resetAndRenderGrid() {
    renderClusterToolbar();
    const gridHost = containerEl.querySelector("#peopleGridHost");
    gridHost.innerHTML = "";
    gridHost.scrollTop = 0;
    if (clustersActive()) { renderClusterGrid(gridHost); return; }
    appendGridBatch();
  }

  // ---- "Me" picker, cluster chips, grouped grid (desktop PersonLabel.jsx) ----
  function renderClusterToolbar() {
    const host = containerEl.querySelector("#peopleClusterHost");
    if (!host) return;
    if (state.segment !== "tagged" || !state.clusters) { host.innerHTML = ""; return; }
    const anchor = state.clusters.anchor_id;
    const choices = [...state.tagged].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    let chips = "";
    if (anchor != null) {
      const counts = {}; const ghosts = {};
      CLUSTER_ORDER.forEach((c) => { counts[c] = 0; ghosts[c] = 0; });
      state.tagged.forEach((p) => {
        const ci = clusterOf(p); if (!ci) return;
        counts[ci.cluster] = (counts[ci.cluster] || 0) + 1;
        (ci.also || []).forEach((c) => { ghosts[c] = (ghosts[c] || 0) + 1; });
      });
      chips = `<button class="people-cluster-chip ${state.clusterFilter === "all" ? "active" : ""}" data-cluster="all">All ${state.tagged.length}</button>`
        + CLUSTER_ORDER.filter((c) => c !== "me").map((c) => `<button class="people-cluster-chip ${state.clusterFilter === c ? "active" : ""}" data-cluster="${c}">${CLUSTER_LABEL[c]} ${counts[c]}${ghosts[c] ? ` (+${ghosts[c]})` : ""}</button>`).join("");
    }
    host.innerHTML = `
      <div class="people-cluster-toolbar">
        <label>Me: <select id="peopleAnchorSelect">
          <option value="">Choose who you are…</option>
          ${choices.map((p) => `<option value="${p.id}" ${p.id === anchor ? "selected" : ""}>${escapeHtml(p.name)}</option>`).join("")}
        </select></label>
        ${chips}
      </div>`;
    host.querySelector("#peopleAnchorSelect").addEventListener("change", async (e) => {
      const v = e.target.value;
      await window.PixKulAPI.setPersonsAnchor(v === "" ? null : Number(v)).catch(() => {});
      state.clusterFilter = "all";
      await loadClusters();
      resetAndRenderGrid();
    });
    host.querySelectorAll(".people-cluster-chip").forEach((btn) => {
      btn.addEventListener("click", () => { state.clusterFilter = btn.dataset.cluster; resetAndRenderGrid(); });
    });
  }

  function renderClusterGrid(gridHost) {
    const list = getVisibleList();
    const members = {}; const ghostsBy = {};
    CLUSTER_ORDER.forEach((c) => { members[c] = []; ghostsBy[c] = []; });
    list.forEach((p) => {
      const ci = clusterOf(p); if (!ci) return;
      (members[ci.cluster] || members.none).push(p);
      (ci.also || []).forEach((c) => ghostsBy[c] && ghostsBy[c].push(p));
    });
    const shown = CLUSTER_ORDER.filter((c) => state.clusterFilter === "all" || c === state.clusterFilter
      || (c === "me" && state.clusterFilter === "blood"));
    let html = "";
    shown.forEach((c) => {
      if (members[c].length + ghostsBy[c].length === 0) return;
      html += `<div class="people-cluster-heading"><span class="people-cluster-dot cluster-${c}"></span>${CLUSTER_LABEL[c]} (${members[c].length})</div>`
        + `<div class="people-avatar-grid">${members[c].map(avatarCellHtml).join("")}`
        + ghostsBy[c].map((p) => avatarCellHtml(p).replace('class="people-avatar-cell"', 'class="people-avatar-cell people-avatar-ghost"')).join("")
        + `</div>`;
    });
    gridHost.innerHTML = html || `<div class="center-screen"><p>No one matches that search.</p></div>`;
    wireAvatarCellEvents(gridHost);
  }

  function appendGridBatch() {
    if (clustersActive()) return; // the grouped grid renders everyone at once
    const gridHost = containerEl.querySelector("#peopleGridHost");
    const list = getVisibleList();
    // Real bug, reported directly ("faces keep repeating while
    // scrolling"): this used to read gridHost.children.length as "how
    // many avatar cells are already rendered" -- but #peopleGridHost
    // itself only ever holds ONE child, the .people-avatar-grid wrapper
    // div created below; the actual avatar cells live INSIDE that
    // wrapper, one level deeper. So this was always 0 (before the
    // wrapper exists) or 1 (after it does) -- never the real count.
    // Every batch past the first re-sliced list.slice(1, 61) instead of
    // advancing by 60 each time, re-rendering (and re-appending, as
    // brand-new duplicate DOM nodes on top of the originals) almost the
    // same 60 people over and over, forever stuck one item further than
    // the last time, which is exactly what "keeps repeating" looks like
    // -- not a one-time duplicate, but the same near-identical window
    // reappearing on every single scroll-triggered batch.
    let grid = gridHost.querySelector(".people-avatar-grid");
    const alreadyRendered = grid ? grid.children.length : 0;
    if (alreadyRendered === 0 && list.length === 0) {
      gridHost.innerHTML = `<div class="center-screen"><p>No one matches that search.</p></div>`;
      return;
    }
    const nextSlice = list.slice(alreadyRendered, alreadyRendered + 60);
    if (nextSlice.length === 0) return;
    const wrap = document.createElement("div");
    wrap.innerHTML = nextSlice.map(avatarCellHtml).join("");
    if (!grid) {
      grid = document.createElement("div");
      grid.className = "people-avatar-grid";
      gridHost.appendChild(grid);
    }
    while (wrap.firstChild) grid.appendChild(wrap.firstChild);
    wireAvatarCellEvents(grid);
  }

  // path from Me, badges and the Cluster menu in a tagged person's card.
  function clusterCardHtml(person) {
    const ci = clusterOf(person);
    if (!ci) return "";
    if (ci.cluster === "me") return `<div class="people-edit-divider">Cluster</div><div><span class="people-cluster-badge">Me</span></div>`;
    const opts = [`<option value="auto" ${ci.override ? "" : "selected"}>Automatic (${CLUSTER_LABEL[ci.auto_cluster]})</option>`]
      .concat(CLUSTER_ORDER.filter((c) => c !== "me").map((c) => `<option value="${c}" ${ci.override === c ? "selected" : ""}>${CLUSTER_LABEL[c]}</option>`));
    return `
      <div class="people-edit-divider">Cluster</div>
      ${ci.label ? `<div class="status-text">${escapeHtml(ci.label)}</div>` : ""}
      <div>
        ${ci.override ? '<span class="people-cluster-badge">📌 set by you</span>' : ""}
        ${(ci.also || []).map((c) => `<span class="people-cluster-badge">also ${CLUSTER_LABEL[c]}</span>`).join("")}
      </div>
      <select id="peopleClusterSelect" class="people-select" style="width:100%; margin-top:6px;">${opts.join("")}</select>`;
  }

  // ---- Edit card ----

  function findPersonById(id) {
    return state.allPersons.find((p) => p.id === id);
  }

  function closeEditCard() {
    const existing = document.getElementById("peopleEditCard");
    if (existing) existing.remove();
    state.editingPersonId = null;
  }

  function openEditCard(personId) {
    const person = findPersonById(personId);
    if (!person) return;
    state.editingPersonId = personId;
    closeEditCard();

    const card = document.createElement("div");
    card.id = "peopleEditCard";
    card.className = "people-edit-overlay";
    const rels = state.relationshipsByPerson[String(personId)] || [];
    const namedOthers = state.allPersons.filter((p) => !p.needs_tagging && p.id !== personId);

    const initial = escapeHtml((person.name || "?").trim().charAt(0).toUpperCase());
    card.innerHTML = `
      <div class="people-edit-card">
        <div class="people-edit-header">
          <div class="people-avatar-circle people-edit-avatar">
            <img alt="" src="${escapeHtml(window.PixKulAPI.faceCropUrl(person.sample_face_id))}" />
            <span class="people-avatar-initial hidden">${initial}</span>
          </div>
          <button class="icon-btn people-tree-btn" title="View in Family Tree">🌳</button>
          <button class="icon-btn people-edit-close" title="Close">✕</button>
        </div>

        <div class="people-edit-body">
          <label class="people-edit-label" for="peopleNameInput">Name</label>
          <div class="people-name-input-wrap">
            <input id="peopleNameInput" class="people-name-input" type="text"
                   placeholder="Enter a name" value="${escapeHtml(person.needs_tagging ? "" : person.name)}" autocomplete="off" />
            <div id="peopleNameSuggestions" class="people-suggestions hidden"></div>
          </div>
          <div class="settings-row">
            <button id="peopleSaveBtn" class="primary">Save</button>
            <!-- Delete only for a needs-tagging person (desktop's Delete, no confirmation) -->
            ${person.needs_tagging ? '<button id="peopleDeleteBtn" class="duplicate-delete-btn">Delete</button>' : ""}
          </div>
          <div id="peopleEditStatus" class="status-text"></div>

          ${clusterCardHtml(person)}
          <div class="people-edit-divider">Relationships</div>
          <div id="peopleRelationshipList" class="people-relationship-list">
            ${rels.length === 0 ? '<div class="people-relationship-empty">No relationships added yet.</div>' : rels.map((r) => `
              <div class="people-relationship-row" data-relationship-id="${r.id}">
                <span>${escapeHtml(capitalize(r.relationship_type))}: ${escapeHtml(r.related_name)}</span>
                <button class="chip-x people-relationship-remove" data-relationship-id="${r.id}" title="Remove">✕</button>
              </div>
            `).join("")}
          </div>

          <div class="people-add-relationship-row">
            <select id="peopleRelatedPersonSelect" class="people-select">
              <option value="">Add relationship to...</option>
              ${namedOthers.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}
            </select>
            <select id="peopleRelationshipTypeSelect" class="people-select">
              ${state.relationshipTypes.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(capitalize(t))}</option>`).join("")}
            </select>
            <button id="peopleAddRelationshipBtn">Add</button>
          </div>
        </div>
      </div>
    `;
    // Appended to document.body, not containerEl -- #screenHost (an
    // ancestor of containerEl) has overflow:hidden, and this WebView
    // clips position:fixed descendants to an overflow:hidden ancestor
    // instead of the true viewport (a real, verified Chromium/WebView
    // behavior, not spec-compliant but consistent). Confirmed via
    // Chrome DevTools remote debugging + an on-device screenshot: the
    // card was being cut off right where the bottom nav bar begins,
    // matching #screenHost's own reserved top/bottom bounds exactly.
    // gallery.js's lightbox already avoids this the same way.
    document.body.appendChild(card);

    // Cluster override menu (Automatic = no override).
    const clusterSelect = card.querySelector("#peopleClusterSelect");
    if (clusterSelect) {
      clusterSelect.addEventListener("change", async () => {
        const v = clusterSelect.value;
        try {
          await window.PixKulAPI.setPersonCluster(person.id, v === "auto" ? null : v);
          await loadClusters();
          resetAndRenderGrid();
          openEditCard(person.id);
        } catch (err) {
          const st = card.querySelector("#peopleEditStatus");
          if (st) st.textContent = `Couldn't set cluster: ${err.message}`;
        }
      });
    }
    card.querySelector(".people-edit-close").addEventListener("click", closeEditCard);
    card.addEventListener("click", (e) => { if (e.target === card) closeEditCard(); });
    card.querySelector(".people-tree-btn").addEventListener("click", () => {
      closeEditCard();
      // Push a way back to THIS person's card before leaving, so the
      // topbar's back button walks the chain back one step at a time
      // (Family Tree -> this person's card -> wherever the user
      // reached this card from, e.g. a photo's face tag in Gallery,
      // via that step's own already-pushed return) instead of just
      // dropping the user back on the People tab in general.
      if (window.pushNavReturn) {
        window.pushNavReturn(() => {
          window.switchToScreen("people");
          openPersonEdit(person.id);
        });
      }
      // Cross-screen navigation: Family Tree lives under the More
      // grid, not the bottom nav, so this hands off to app.js's
      // router rather than importing that screen directly.
      if (window.navigateToFamilyTree) window.navigateToFamilyTree(person.id);
    });

    const headerImg = card.querySelector(".people-edit-avatar img");
    headerImg.addEventListener("error", () => {
      headerImg.classList.add("hidden");
      headerImg.parentElement.classList.add("people-avatar-placeholder");
      const initialEl = headerImg.parentElement.querySelector(".people-avatar-initial");
      if (initialEl) initialEl.classList.remove("hidden");
    }, { once: true });

    wireNameInput(card, person);
    card.querySelector("#peopleSaveBtn").addEventListener("click", () => savePersonName(person));
    // Needs tagging only; no "are you sure", like desktop.
    const deleteBtn = card.querySelector("#peopleDeleteBtn");
    if (deleteBtn) deleteBtn.addEventListener("click", () => deletePersonFromCard(person));
    card.querySelector("#peopleAddRelationshipBtn").addEventListener("click", () => addRelationshipFromCard(person));
    card.querySelectorAll(".people-relationship-remove").forEach((btn) => {
      btn.addEventListener("click", () => removeRelationship(person, Number(btn.dataset.relationshipId)));
    });
  }

  function capitalize(s) {
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  }

  function wireNameInput(card, person) {
    const input = card.querySelector("#peopleNameInput");
    const suggestionsHost = card.querySelector("#peopleNameSuggestions");
    // the suggestion list sits over the Save button; it must be easy
    // to close without picking a name, so a new similar name (e.g. "Suman"
    // next to an existing "Sumana") can be saved as typed.
    let suggestToken = 0;
    function closeSuggestions() {
      suggestToken++; // a lookup still in flight must not reopen the list
      suggestionsHost.classList.add("hidden");
      suggestionsHost.innerHTML = "";
    }
    const runSuggest = debounce(async () => {
      const myToken = ++suggestToken;
      const q = input.value.trim();
      if (!q) {
        suggestionsHost.classList.add("hidden");
        suggestionsHost.innerHTML = "";
        return;
      }
      let names;
      try {
        names = await window.PixKulAPI.fetchSearchSuggestions("person", q);
      } catch (err) {
        return;
      }
      if (myToken !== suggestToken) return; // closed or superseded meanwhile
      // Don't suggest merging a person into themselves.
      names = names.filter((n) => n.toLowerCase() !== (person.name || "").toLowerCase());
      if (names.length === 0) {
        suggestionsHost.classList.add("hidden");
        suggestionsHost.innerHTML = "";
        return;
      }
      // a hint row says a typed name can be kept.
      suggestionsHost.innerHTML = `<div class="people-suggestion-hint">Existing people -- tap one to use it, or tap outside / Save to keep what you typed</div>` +
        names.map((n) => `<div class="people-suggestion-item">${escapeHtml(n)}</div>`).join("");
      suggestionsHost.classList.remove("hidden");
      suggestionsHost.querySelectorAll(".people-suggestion-item").forEach((item) => {
        // keep focus in the field while a name is picked, so the blur
        // handler below does not close the list before the tap lands.
        item.addEventListener("mousedown", (e) => e.preventDefault());
        item.addEventListener("click", () => {
          input.value = item.textContent;
          suggestionsHost.classList.add("hidden");
          suggestionsHost.innerHTML = "";
        });
      });
    }, 300);
    input.addEventListener("input", runSuggest);
    // leaving the field (tapping elsewhere) or Escape closes the list;
    // Enter (the keyboard's Done/Go key) saves the typed name.
    input.addEventListener("blur", closeSuggestions);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); closeSuggestions(); }
      else if (e.key === "Enter") { e.preventDefault(); closeSuggestions(); savePersonName(person); }
    });
  }

  async function savePersonName(person) {
    const card = document.getElementById("peopleEditCard");
    if (!card) return;
    const input = card.querySelector("#peopleNameInput");
    const statusEl = card.querySelector("#peopleEditStatus");
    const name = input.value.trim();
    if (!name) {
      statusEl.textContent = "Enter a name first.";
      return;
    }
    statusEl.textContent = "Saving...";
    try {
      const result = await window.PixKulAPI.savePerson(person.id, name);
      // Re-fetch from the server rather than trusting the response
      // optimistically -- a merge changes which id even exists, and
      // this is the only way to confirm the change actually
      // round-tripped rather than just looking right locally.
      await loadAll();
      renderSegmentedControl();
      resetAndRenderGrid();
      if (result.merged) {
        statusEl.textContent = `Merged into "${result.target_name}" (${result.face_count} photos total).`;
        setTimeout(closeEditCard, 1200);
      } else {
        statusEl.textContent = "Saved.";
        setTimeout(closeEditCard, 600);
      }
    } catch (err) {
      statusEl.textContent = `Couldn't save: ${err.message}`;
    }
  }

  // desktop PersonLabel.jsx handleDelete -- DELETE /api/persons/{id}
  // (the server deletes and tombstones every face of the person, so they are
  // not grouped into a new "Person N" again; the photos stay), then reload.
  async function deletePersonFromCard(person) {
    const card = document.getElementById("peopleEditCard");
    const statusEl = card && card.querySelector("#peopleEditStatus");
    const btn = card && card.querySelector("#peopleDeleteBtn");
    if (btn) btn.disabled = true;
    if (statusEl) statusEl.textContent = "Deleting...";
    try {
      await window.PixKulAPI.deletePerson(person.id);
      closeEditCard();
      await loadAll();
      renderSegmentedControl();
      resetAndRenderGrid();
    } catch (err) {
      if (statusEl) statusEl.textContent = `Couldn't delete: ${err.message}`;
      if (btn) btn.disabled = false;
    }
  }

  async function addRelationshipFromCard(person) {
    const card = document.getElementById("peopleEditCard");
    if (!card) return;
    const relatedSelect = card.querySelector("#peopleRelatedPersonSelect");
    const typeSelect = card.querySelector("#peopleRelationshipTypeSelect");
    const statusEl = card.querySelector("#peopleEditStatus");
    const relatedId = Number(relatedSelect.value);
    if (!relatedId) {
      statusEl.textContent = "Choose a person to relate to first.";
      return;
    }
    statusEl.textContent = "Adding...";
    try {
      // 409 = these two already have the other kind of marriage tag
      // (current vs former); ask, then replace it.
      let res = await window.PixKulAPI.addRelationshipChecked(person.id, relatedId, typeSelect.value, false);
      if (res.status === 409) {
        const msg = (res.data && res.data.detail) || "These two already have the other kind of marriage tag. Replace it?";
        if (!window.confirm(msg)) { statusEl.textContent = "Not changed."; return; }
        res = await window.PixKulAPI.addRelationshipChecked(person.id, relatedId, typeSelect.value, true);
      }
      if (!res.ok) throw new Error((res.data && res.data.detail) || `HTTP ${res.status}`);
      await loadAll();
      statusEl.textContent = "Relationship added.";
      openEditCard(person.id); // rebuild the card with the refreshed relationship list
    } catch (err) {
      statusEl.textContent = `Couldn't add relationship: ${err.message}`;
    }
  }

  async function removeRelationship(person, relationshipId) {
    const card = document.getElementById("peopleEditCard");
    const statusEl = card && card.querySelector("#peopleEditStatus");
    try {
      await window.PixKulAPI.deleteRelationship(relationshipId);
      await loadAll();
      if (statusEl) statusEl.textContent = "Relationship removed.";
      openEditCard(person.id);
    } catch (err) {
      if (statusEl) statusEl.textContent = `Couldn't remove relationship: ${err.message}`;
    }
  }

  // ---- Public entry point ----

  async function render(container) {
    containerEl = container;
    if (!initialized) {
      container.innerHTML = `
        <div class="gallery-toolbar-row">
          <input id="peopleSearchInput" class="gallery-search-input" placeholder="@ Search people" />
        </div>
        <div id="peopleSegmentHost" class="people-segment-row"></div>
        <div id="peopleClusterHost"></div>
        <div id="peopleGridHost" class="gallery-scroll people-grid-host">
          <div class="center-screen"><p>Loading people...</p></div>
        </div>
      `;
      const searchInput = container.querySelector("#peopleSearchInput");
      const debouncedSearch = debounce(() => {
        state.searchQuery = searchInput.value;
        state.visibleCount = 60;
        resetAndRenderGrid();
      }, 400);
      searchInput.addEventListener("input", debouncedSearch);

      const gridHost = container.querySelector("#peopleGridHost");
      gridHost.addEventListener("scroll", () => {
        if (gridHost.scrollTop + gridHost.clientHeight > gridHost.scrollHeight - 400) {
          appendGridBatch();
        }
      });

      initialized = true;
      await loadAll();
      renderSegmentedControl();
      resetAndRenderGrid();
      return;
    }
    // Returning to an already-initialized screen: cheap re-render from
    // whatever's already in memory, no re-fetch (matches Gallery's
    // pattern of only reloading on first entry / explicit action).
    renderSegmentedControl();
  }

  // Cross-screen navigation entry point: app.js's window.navigateToPerson
  // calls this after switching to the People tab. If People has never
  // been visited yet since the app started, render() hasn't populated
  // state.allPersons yet -- load it directly rather than assume it's
  // already there (it also builds this screen's DOM synchronously
  // before its own await, so #peopleGridHost etc. already exist by
  // the time switchToScreen("people") returns control to the caller).
  async function openPersonEdit(personId) {
    if (state.allPersons.length === 0) {
      await loadAll();
      renderSegmentedControl();
      resetAndRenderGrid();
    }
    openEditCard(personId);
  }

  // Cross-screen cache invalidation: this screen only re-fetches on its
  // own first visit each session (see render() below), which is fine
  // for edits made through its own UI (they call loadAll() themselves
  // after saving) but not for a relationship added from somewhere
  // else entirely -- Gallery's voice assistant adds relationships
  // directly via the API without ever going through this screen, so
  // its cache needs an explicit nudge or a later visit here would show
  // stale data. Safe to call even if People hasn't been visited yet
  // since the app started (initialized stays false either way, so the next
  // real visit's own loadAll() picks up the change regardless).
  async function refreshData() {
    if (!initialized) return;
    await loadAll();
    renderSegmentedControl();
    resetAndRenderGrid();
  }

  window.PeopleScreen = { render, openPersonEdit, refreshData };
})();
