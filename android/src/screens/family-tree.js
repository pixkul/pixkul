// Family Tree screen -- tap-to-recenter radial layout: search for a
// starting person, then tap any circle to make THAT person the new
// center, with their own relatives rearranging around them. Lives
// under the More grid, not the bottom nav -- rendered into a
// container more.js owns and hands to
// window.FamilyTreeScreen.render(container).
//
// Every PixKulAPI.* call this screen uses was already verified against
// the real backend source while building the People screen earlier
// this project (fetchPersons, fetchFamilyTree) -- see api-pixkul.js's
// Persons/Family tree sections.
//
// Deliberately shows only the centered person's DIRECT relatives
// (immediate parents/children/siblings/spouse), not the full
// multi-generation subtree the API can return -- reaching a
// grandparent, say, means tapping a parent to recenter on THEM, which
// is the whole point of "tap to recenter" rather than a static
// scrollable tree. The circle color-coding (amber=parents,
// teal=siblings, blue=self/spouse, green=children) and the two
// Relatives/Friends count badges on the centered circle are the
// agreed design spec in CLAUDE.md -- "not lineage" there means the
// badges are for the "relative"/"friend" relationship-tag counts
// specifically, not the backend's separate in-law/hidden-lineage
// concept (also present in the API response but out of scope for
// this screen on purpose).

(function () {
  "use strict";

  const ROW_GAP_Y = 150;
  const SIDE_GAP_X = 130;

  const state = {
    personsList: [],
    centerId: null,
    tree: null, // raw {nodes, edges} for the current center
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

  function nodeById(id) {
    return (state.tree && state.tree.nodes.find((n) => n.id === id)) || null;
  }

  // ---- Search ----

  // @person token search, matching Gallery's own SearchBar-style parsing
  // exactly (parseActiveToken() in gallery.js) rather than the plain
  // substring match this screen used before: an active token starts at
  // the LAST "@" in the field and runs to the next space, tolerating up
  // to 4 internal spaces so typing a real multi-word name doesn't
  // abandon the token the moment a space is pressed. Previously this
  // screen matched on ANY typed text with no "@" needed at all -- this
  // was a real, deliberate change (not just a TV-only restyle) so
  // Family Tree's search reads and behaves the same way as every other
  // @-token search in this app (Gallery, Places, Smart Query).
  function parseActiveToken(value) {
    const idx = value.lastIndexOf("@");
    if (idx === -1) return { query: "", prefixIndex: null };
    const fragment = value.slice(idx + 1);
    const spaceCount = (fragment.match(/ /g) || []).length;
    if (spaceCount > 4) return { query: "", prefixIndex: null };
    return { query: fragment, prefixIndex: idx };
  }

  function wireSearchInput() {
    const input = containerEl.querySelector("#familyTreeSearchInput");
    const suggestHost = containerEl.querySelector("#familyTreeSearchSuggestions");
    const runSearch = debounce(() => {
      const { query } = parseActiveToken(input.value);
      const q = query.trim().toLowerCase();
      if (!q) {
        suggestHost.classList.add("hidden");
        suggestHost.innerHTML = "";
        return;
      }
      const matches = state.personsList
        .filter((p) => !p.needs_tagging && (p.name || "").toLowerCase().includes(q))
        .slice(0, 8);
      if (matches.length === 0) {
        suggestHost.classList.add("hidden");
        suggestHost.innerHTML = "";
        return;
      }
      suggestHost.innerHTML = matches.map((p) =>
        `<div class="people-suggestion-item" data-person-id="${p.id}" data-tv-focusable tabindex="0">@${escapeHtml(p.name)}</div>`
      ).join("");
      suggestHost.classList.remove("hidden");
      suggestHost.querySelectorAll(".people-suggestion-item").forEach((item) => {
        item.addEventListener("click", () => {
          suggestHost.classList.add("hidden");
          suggestHost.innerHTML = "";
          // selectPerson() itself sets the input's value to the newly
          // centered person's own plain name (see below) -- Family
          // Tree shows one active person at a time rather than
          // accumulating removable @-chips the way Gallery's filter
          // row does, so there's nothing to "consume the token into"
          // beyond that.
          selectPerson(Number(item.dataset.personId));
        });
      });
    }, 250);
    input.addEventListener("input", runSearch);
  }

  // ---- Load + recenter ----

  async function selectPerson(personId) {
    state.centerId = personId;
    const statusEl = containerEl.querySelector("#familyTreeStatus");
    const canvasWrap = containerEl.querySelector("#familyTreeCanvasWrap");
    const searchInput = containerEl.querySelector("#familyTreeSearchInput");
    const match = state.personsList.find((p) => p.id === personId);
    if (searchInput && match) searchInput.value = match.name;
    statusEl.textContent = "Loading...";
    canvasWrap.innerHTML = "";
    try {
      state.tree = await window.PixKulAPI.fetchFamilyTree(personId);
      statusEl.textContent = "";
      renderCanvas();
    } catch (err) {
      statusEl.textContent = `Couldn't load family tree: ${err.message}`;
    }
  }

  // ---- Layout + render ----

  function avatarHtml(id, extraClass) {
    const n = nodeById(id);
    const name = n ? n.name : "?";
    const initial = escapeHtml((name || "?").trim().charAt(0).toUpperCase());
    return `
      <div class="family-tree-node ${extraClass}" data-person-id="${id}" data-tv-focusable tabindex="0">
        <div class="people-avatar-circle">
          <img alt="" src="${escapeHtml(window.PixKulAPI.faceCropUrl(n && n.sample_face_id))}" />
          <span class="people-avatar-initial hidden">${initial}</span>
        </div>
        <div class="family-tree-node-name">${escapeHtml(name)}</div>
      </div>
    `;
  }

  function wireAvatarErrorFallback(host) {
    host.querySelectorAll(".people-avatar-circle img").forEach((img) => {
      img.addEventListener("error", () => {
        img.classList.add("hidden");
        img.parentElement.classList.add("people-avatar-placeholder");
        const initial = img.parentElement.querySelector(".people-avatar-initial");
        if (initial) initial.classList.remove("hidden");
      }, { once: true });
    });
  }

  function renderCanvas() {
    const canvasWrap = containerEl.querySelector("#familyTreeCanvasWrap");
    const centerId = state.centerId;
    const centerNode = nodeById(centerId);
    if (!centerNode) {
      canvasWrap.innerHTML = '<div class="center-screen"><p>This person could not be found.</p></div>';
      return;
    }
    const edges = state.tree.edges || [];

    const parentIds = edges.filter((e) => e.edge_type === "parent-child" && e.to_id === centerId).map((e) => e.from_id);
    const childIds = edges.filter((e) => e.edge_type === "parent-child" && e.from_id === centerId).map((e) => e.to_id);
    const siblingIds = edges.filter((e) => e.edge_type === "sibling" && (e.from_id === centerId || e.to_id === centerId))
      .map((e) => (e.from_id === centerId ? e.to_id : e.from_id));
    const spouseIds = edges.filter((e) => e.edge_type === "spouse" && (e.from_id === centerId || e.to_id === centerId))
      .map((e) => (e.from_id === centerId ? e.to_id : e.from_id));
    // former partners (desktop "ex-spouse" edges) and a child's other
    // parent with no partner tag ("co-parent"); placed below (see partnerIds.forEach).
    const partnerIds = edges.filter((e) => (e.edge_type === "ex-spouse" || e.edge_type === "co-parent")
      && (e.from_id === centerId || e.to_id === centerId))
      .map((e) => (e.from_id === centerId ? e.to_id : e.from_id))
      .filter((id) => !spouseIds.includes(id));

    const maxHalf = Math.max(
      siblingIds.length + 1, partnerIds.length + 1, spouseIds.length + 1,
      Math.ceil(parentIds.length / 2) + 1, Math.ceil(childIds.length / 2) + 1
    );
    const width = Math.max(360, maxHalf * SIDE_GAP_X * 2 + 160);
    const height = ROW_GAP_Y * 2 + 220;
    const cx = width / 2;
    const cy = ROW_GAP_Y + 110;

    const pos = {}; // id -> {x, y, role}
    pos[centerId] = { x: cx, y: cy, role: "self" };
    parentIds.forEach((id, i) => {
      pos[id] = { x: cx + (i - (parentIds.length - 1) / 2) * SIDE_GAP_X, y: cy - ROW_GAP_Y, role: "parent" };
    });
    childIds.forEach((id, i) => {
      pos[id] = { x: cx + (i - (childIds.length - 1) / 2) * SIDE_GAP_X, y: cy + ROW_GAP_Y, role: "child" };
    });
    siblingIds.forEach((id, i) => {
      pos[id] = { x: cx - SIDE_GAP_X * (i + 1), y: cy, role: "sibling" };
    });
    spouseIds.forEach((id, i) => {
      pos[id] = { x: cx + SIDE_GAP_X * (i + 1), y: cy, role: "spouse" };
    });
    // a former partner / co-parent sits LEFT of the centre, half a row lower
    // (between the centre and the children row), so its dashed line never runs
    // through the current spouse or the siblings' row, and it sits near the
    // children it shares (their parent-child lines are drawn too).
    partnerIds.forEach((id, i) => {
      if (!pos[id]) pos[id] = { x: cx - SIDE_GAP_X * (i + 1), y: cy + ROW_GAP_Y * 0.5, role: "spouse" };
    });

    const displayedIds = new Set(Object.keys(pos).map(Number));

    // Connector lines + marriage rings between any two DISPLAYED
    // nodes that have a direct edge -- covers self<->parent,
    // self<->child, self<->sibling, self<->spouse, and also a
    // spouse/sibling tag between two parents (or two children) if
    // the backend's fuller multi-gen response happens to include one.
    const lines = [];
    const rings = [];
    const exMarks = [];
    const seenPairs = new Set();
    for (const e of edges) {
      if (!displayedIds.has(e.from_id) || !displayedIds.has(e.to_id)) continue;
      const key = [e.from_id, e.to_id].sort().join("-") + ":" + e.edge_type;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      const a = pos[e.from_id], b = pos[e.to_id];
      lines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, type: e.edge_type });
      if (e.edge_type === "spouse") {
        rings.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
      } else if (e.edge_type === "ex-spouse") {
        exMarks.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }); // "//" instead of a ring
      }
    }

    // former partner = grey dashed (with "//" below), co-parent = grey, no ring.
    const svgLines = lines.map((l) => {
      const style = l.type === "ex-spouse" ? 'stroke="#8a8f98" stroke-dasharray="6 4"'
        : l.type === "co-parent" ? 'stroke="#8a8f98"' : 'stroke="#444"';
      return `<line x1="${l.x1}" y1="${l.y1}" x2="${l.x2}" y2="${l.y2}" ${style} stroke-width="2" />`;
    }).join("");

    const nodesHtml = Object.entries(pos).map(([idStr, p]) => {
      const id = Number(idStr);
      const roleClass = `family-tree-role-${p.role}`;
      const selfClass = p.role === "self" ? "family-tree-node-self" : "";
      const html = avatarHtml(id, `${roleClass} ${selfClass}`);
      return html.replace(
        'class="family-tree-node',
        `style="left:${p.x}px; top:${p.y}px;" class="family-tree-node`
      );
    }).join("");

    // Marriage marker -- matches the desktop web app's own
    // FamilyTreeView.jsx exactly (a single 💍 ring-emoji glyph at the
    // spouse connector's midpoint), not the two-overlapping-hollow-
    // circles CSS approximation an earlier design note called for
    // before the real desktop reference was actually checked here.
    const ringsHtml = rings.map((r) =>
      `<div class="marriage-ring-icon" style="left:${r.x}px; top:${r.y}px;">💍</div>`
    ).join("") + exMarks.map((r) =>
      `<div class="marriage-ex-mark" style="left:${r.x}px; top:${r.y}px;">//</div>`
    ).join("");

    // Two separate icon badges docked directly to the centered
    // circle's own edge (top-left/top-right corners), not a floating
    // text-pill row above it -- each is its own small circular button
    // overlapping the photo, matching how a notification-count badge
    // normally docks to an avatar.
    const badgesHtml = `
      <button class="family-tree-badge family-tree-badge-relatives" data-badge="relatives"
              style="left:${cx - 24}px; top:${cy - 24}px;" title="Relatives" data-tv-focusable tabindex="0">
        👥<span class="family-tree-badge-count">${centerNode.relative_count || 0}</span>
      </button>
      <button class="family-tree-badge family-tree-badge-friends" data-badge="friends"
              style="left:${cx + 24}px; top:${cy - 24}px;" title="Friends" data-tv-focusable tabindex="0">
        🤝<span class="family-tree-badge-count">${centerNode.friend_count || 0}</span>
      </button>
    `;

    canvasWrap.innerHTML = `
      <div class="family-tree-canvas" style="width:${width}px; height:${height}px;">
        <svg class="family-tree-svg-layer" width="${width}" height="${height}">${svgLines}</svg>
        ${ringsHtml}
        ${badgesHtml}
        ${nodesHtml}
      </div>
    `;

    wireAvatarErrorFallback(canvasWrap);
    canvasWrap.querySelectorAll(".family-tree-node").forEach((el) => {
      el.addEventListener("click", () => {
        const id = Number(el.dataset.personId);
        if (id !== centerId) selectPerson(id);
      });
    });
    canvasWrap.querySelectorAll(".family-tree-badge").forEach((btn) => {
      btn.addEventListener("click", () => openBadgeList(btn.dataset.badge === "friends" ? centerNode.friends : centerNode.relatives, btn.dataset.badge));
    });

    // Center the view on the self circle rather than the top-left corner.
    canvasWrap.scrollLeft = Math.max(0, cx - canvasWrap.clientWidth / 2);
    canvasWrap.scrollTop = Math.max(0, cy - canvasWrap.clientHeight / 2);
  }

  function closeBadgeList() {
    const existing = document.getElementById("familyTreeBadgeOverlay");
    if (existing) existing.remove();
  }

  function openBadgeList(list, kind) {
    closeBadgeList();
    const overlay = document.createElement("div");
    overlay.id = "familyTreeBadgeOverlay";
    overlay.className = "people-edit-overlay";
    overlay.innerHTML = `
      <div class="people-edit-card">
        <div class="people-edit-header">
          <div style="flex:1;"><strong>${kind === "friends" ? "Friends" : "Relatives"}</strong></div>
          <button class="icon-btn family-tree-badge-close" title="Close">✕</button>
        </div>
        <div class="people-edit-body">
          ${(list || []).length === 0
            ? '<p class="muted">None tagged yet.</p>'
            : `<div class="people-relationship-list">${(list || []).map((p) => `
                <button class="people-relationship-row family-tree-badge-item" data-person-id="${p.id}"
                        data-has-tree="${p.has_own_tree ? "1" : "0"}"
                        style="width:100%; text-align:left; display:flex; align-items:center; gap:10px;" ${p.has_own_tree ? "" : "disabled"}>
                  <div class="people-avatar-circle" style="width:36px; height:36px; flex-shrink:0;">
                    ${p.sample_face_id ? `<img alt="" src="${escapeHtml(window.PixKulAPI.faceCropUrl(p.sample_face_id))}" onerror="this.remove()" />` : ""}
                  </div>
                  <span style="flex:1;">${escapeHtml(p.name)}</span>
                  ${p.has_own_tree ? "" : '<span class="muted" style="font-size:11px;">No tree data yet</span>'}
                </button>
              `).join("")}</div>`}
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector(".family-tree-badge-close").addEventListener("click", closeBadgeList);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeBadgeList(); });
    overlay.querySelectorAll(".family-tree-badge-item").forEach((btn) => {
      // Per BUILD_INSTRUCTIONS.md's badge interaction spec: a person
      // with no tagged family tree of their own must not error or
      // silently do nothing when tapped -- disabling the tap
      // affordance and labeling why (rather than attempting a
      // recenter that would just show an empty tree) is the explicit
      // spec, not a guess. Real, has_own_tree:true rows still recenter.
      if (btn.dataset.hasTree === "1") {
        btn.addEventListener("click", () => {
          closeBadgeList();
          selectPerson(Number(btn.dataset.personId));
        });
      }
    });
  }

  // ---- Public entry point ----

  async function render(container) {
    containerEl = container;
    if (!initialized) {
      container.innerHTML = `
        <div class="gallery-toolbar-row" style="position:relative;">
          <input id="familyTreeSearchInput" class="gallery-search-input" placeholder="@person to view their tree" autocomplete="off" data-tv-focusable tabindex="0" />
          <div id="familyTreeSearchSuggestions" class="people-suggestions hidden"></div>
        </div>
        <div id="familyTreeStatus" class="status-text"></div>
        <div id="familyTreeCanvasWrap" class="family-tree-canvas-wrap">
          <div class="center-screen"><p>Search for a person above to view their family tree.</p></div>
        </div>
      `;
      wireSearchInput();
      initialized = true;
      try {
        const persons = await window.PixKulAPI.fetchPersons();
        state.personsList = persons;
      } catch (err) {
        containerEl.querySelector("#familyTreeStatus").textContent = `Couldn't load people: ${err.message}`;
      }
      return;
    }
    // Returning to an already-initialized screen: nothing to
    // re-fetch -- the last-viewed tree (if any) is still on screen.
  }

  window.FamilyTreeScreen = { render, selectPerson };
})();
