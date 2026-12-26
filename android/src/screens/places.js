// Places screen -- the map (clustered pins, tap for a bottom sheet of
// that location's photos). There is no "Missing / Pending review"
// work queue here: Gallery's "No location" filter + Select -> Set location
// covers it (as on desktop, which has no Locations tab). Exposes
// window.PlacesScreen.render(container), called by the router in
// app.js whenever the Places tab becomes active.
//
// The routes and response shapes are in the "Locations" section of api-pixkul.js.
//

(function () {
  "use strict";


  const state = {
    map: {
      loaded: false, leafletMap: null, clusterGroup: null,
      persons: [], locations: [], personLogic: "and",
      // countriesLayer holds the country bubbles; clusterGroup clusters the place groups;
      // result = the last map answer (its persons / person_logic go with every number that opens photos).
      countriesLayer: null, result: null, groups: [],
    },
  };

  let containerEl = null;
  let initialized = false;

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
      { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
    ));
  }

  // Same @/# token parsing as Gallery's search box and the desktop web
  // app's SearchBar.jsx: the LAST @ or # in the text (whichever comes
  // later) starts an active token, up to the next space. Only give up
  // once there are more than 4 spaces after the prefix -- generous
  // enough to cover a real multi-word name/place (including a trailing
  // space after a complete one) -- rather than on the first space,
  // which broke that common case the moment the space bar was pressed.
  function parseActiveToken(value) {
    const atIdx = value.lastIndexOf("@");
    const hashIdx = value.lastIndexOf("#");
    const idx = Math.max(atIdx, hashIdx);
    if (idx === -1) return { kind: null, query: "", prefixIndex: null };
    const fragment = value.slice(idx + 1);
    const spaceCount = (fragment.match(/ /g) || []).length;
    if (spaceCount > 4) return { kind: null, query: "", prefixIndex: null };
    const kind = value[idx] === "@" ? "person" : "location";
    return { kind, query: fragment, prefixIndex: idx };
  }

  function debounce(fn, ms) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  function formatDate(dateStr) {
    if (!dateStr) return "";
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  // Places is the map only (the Missing / Pending review views were removed;
  // files without a location are found with the Gallery's "No location" filter).

  // ==================================================================
  // Map view
  // ==================================================================

  // colour by placement; a group of several places gets a badge with their number.
  const placementOf = (p) => p.placement || (p.precise ? "gps" : "country");
  const PLACEMENT_NOTE = {
    gps: "GPS position",
    city: "Typed place, shown at its city",
    country: "Typed place, only at the country centre: correct its name to place it",
  };
  function makePinIcon(placement, places) {
    const cls = { gps: "places-pin-precise", city: "places-pin-city", country: "places-pin-approx" }[placement];
    return window.L.divIcon({
      className: "",
      html: `<div class="places-pin-dot ${cls}${places > 1 ? " places-pin-group" : ""}">${places > 1 ? places : ""}</div>`,
      iconSize: places > 1 ? [24, 24] : [16, 16],
    });
  }

  // a circle of several place groups: number = photos inside, colour = the place needing most attention.
  const RANK = { gps: 0, city: 1, country: 2 };
  function clusterIcon(cluster) {
    const gs = cluster.getAllChildMarkers().map((m) => m.options.group);
    const photos = gs.reduce((a, g) => a + g.photo_count, 0);
    const worst = gs.map((g) => g.placement).reduce((a, b) => (RANK[b] > RANK[a] ? b : a), "gps");
    const d = Math.round(Math.min(60, 32 + Math.log10(Math.max(1, photos)) * 12));
    return window.L.divIcon({
      className: "",
      html: `<div class="places-cluster places-cluster-${worst}" style="width:${d}px;height:${d}px">${compact(photos)}</div>`,
      iconSize: [d, d],
    });
  }

  // pins at the same position (to about 1 m) are one group.
  function groupPins(pins) {
    const byKey = new Map();
    const rank = { country: 2, city: 1, gps: 0 };
    for (const p of pins || []) {
      const k = `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;
      if (!byKey.has(k)) byKey.set(k, { lat: p.lat, lon: p.lon, pins: [], photo_count: 0, placement: "gps", country: p.country });
      const g = byKey.get(k);
      g.pins.push(p);
      g.photo_count += p.photo_count;
      if (rank[placementOf(p)] > rank[g.placement]) g.placement = placementOf(p);
    }
    return [...byKey.values()].map((g) => { g.pins.sort((a, b) => b.photo_count - a.photo_count); return g; });
  }

  // a "pin" for the sheet from several places (a group, a country): opens all of them.
  function sheetPinFor(title, pins) {
    const lastSeen = pins.map((p) => p.last_seen || "").sort().pop() || null;
    return {
      location_text: title,
      locations: pins.map((p) => p.location_text),
      photo_count: pins.reduce((a, p) => a + p.photo_count, 0),
      last_seen: lastSeen,
      precise: pins.every((p) => placementOf(p) === "gps"),
      places: pins.length > 1 ? pins : null,
    };
  }

  function openPlaces(title, locationTexts) {
    const set = new Set(locationTexts);
    const pins = ((state.map.result && state.map.result.pins) || []).filter((p) => set.has(p.location_text));
    openLocationSheet(sheetPinFor(title, pins));
  }

  function zoomToCountry(code) {
    const pts = state.map.groups.filter((g) => g.country === code).map((g) => [g.lat, g.lon]);
    if (!pts.length) return;
    const m = state.map.leafletMap;
    m.closePopup();
    // Close the list so the map gets the room; zoom at least to 4 so the places (not the bubbles) show.
    containerEl.querySelector("#placesCountryList").classList.add("hidden");
    containerEl.querySelector("#placesCountryToggle").textContent = "By country ▾";
    m.invalidateSize();
    const b = window.L.latLngBounds(pts);
    const z = pts.length === 1 ? 7 : Math.max(4, Math.min(8, m.getBoundsZoom(b, false, window.L.point(30, 30))));
    m.setView(b.getCenter(), z);
  }

  // zoomed out -> country bubbles; zoomed in -> place groups.
  function applyZoomLayers() {
    const m = state.map.leafletMap;
    if (!m || !state.map.countriesLayer) return;
    const showCountries = m.getZoom() <= 3 && ((state.map.result && state.map.result.countries) || []).length > 0;
    if (showCountries) {
      if (m.hasLayer(state.map.clusterGroup)) m.removeLayer(state.map.clusterGroup);
      if (!m.hasLayer(state.map.countriesLayer)) m.addLayer(state.map.countriesLayer);
    } else {
      if (m.hasLayer(state.map.countriesLayer)) m.removeLayer(state.map.countriesLayer);
      if (!m.hasLayer(state.map.clusterGroup)) m.addLayer(state.map.clusterGroup);
    }
  }

  const compact = (n) => (n >= 10000 ? `${Math.round(n / 1000)}K` : n.toLocaleString());

  function renderCountryList() {
    const host = containerEl.querySelector("#placesCountryList");
    const btn = containerEl.querySelector("#placesCountryToggle");
    const countries = (state.map.result && state.map.result.countries) || [];
    btn.classList.toggle("hidden", countries.length === 0);
    host.innerHTML = countries.map((c, i) => `
      <div class="places-country-row">
        <button class="places-country-name" data-i="${i}">${escapeHtml(c.name)}</button>
        <span class="places-country-places">${c.location_count} place${c.location_count === 1 ? "" : "s"}</span>
        <button class="places-count-link" data-i="${i}">${c.photo_count.toLocaleString()}</button>
      </div>`).join("");
    host.querySelectorAll(".places-country-name").forEach((b) => b.addEventListener("click", () => {
      zoomToCountry(countries[Number(b.dataset.i)].code);
    }));
    host.querySelectorAll(".places-count-link").forEach((b) => b.addEventListener("click", () => {
      const c = countries[Number(b.dataset.i)];
      openPlaces(c.name, c.locations);
    }));
  }

  async function ensureMapLoaded() {
    const mapHost = containerEl.querySelector("#placesMapHost");
    if (!state.map.leafletMap) {
      state.map.leafletMap = window.L.map(mapHost, { worldCopyJump: true }).setView([20, 0], 2);
      window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "&copy; OpenStreetMap contributors",
        maxZoom: 18,
      }).addTo(state.map.leafletMap);
      // circles that split when tapped (zoom to their places); they cluster the place groups, so
      // same-position places stay one marker, and the number is photos.
      state.map.clusterGroup = window.L.markerClusterGroup({
        maxClusterRadius: 60, showCoverageOnHover: false, zoomToBoundsOnClick: true, spiderfyOnMaxZoom: true,
        iconCreateFunction: clusterIcon,
      });
      state.map.countriesLayer = window.L.layerGroup();
      state.map.leafletMap.addLayer(state.map.clusterGroup);
      state.map.leafletMap.on("zoomend", applyZoomLayers);
      setTimeout(() => state.map.leafletMap.invalidateSize(), 0);
    }
    if (state.map.loaded) return;
    await loadMapPins();
  }

  async function loadMapPins() {
    renderMapFilterChips();
    const statusEl = containerEl.querySelector("#placesMapStatus");
    statusEl.textContent = "Loading pins...";
    const hasFilter = state.map.persons.length > 0 || state.map.locations.length > 0;
    try {
      const result = await window.PixKulAPI.fetchMapLocations(
        hasFilter ? { persons: state.map.persons, locations: state.map.locations, personLogic: state.map.personLogic } : null
      );
      state.map.clusterGroup.clearLayers();
      state.map.countriesLayer.clearLayers();
      state.map.result = result;
      state.map.groups = groupPins(result.pins);
      const bounds = [];
      // one marker per position; a group opens all of its places.
      for (const g of state.map.groups) {
        const marker = window.L.marker([g.lat, g.lon], { icon: makePinIcon(g.placement, g.pins.length), group: g }); // group for clusterIcon()
        marker.on("click", () => openLocationSheet(g.pins.length === 1
          ? g.pins[0] : sheetPinFor(`${g.pins.length} places`, g.pins)));
        state.map.clusterGroup.addLayer(marker);
        bounds.push([g.lat, g.lon]);
      }
      // country bubbles with the photo total. tap -> straight into the country (no popup).
      for (const c of result.countries || []) {
        const size = Math.round(Math.min(52, 26 + Math.log10(Math.max(1, c.photo_count)) * 7));
        const bubble = window.L.marker([c.lat, c.lon], {
          icon: window.L.divIcon({
            className: "",
            html: `<div class="places-country-bubble" style="width:${size}px;height:${size}px">${compact(c.photo_count)}</div>`,
            iconSize: [size, size],
          }),
        });
        bubble.on("click", () => zoomToCountry(c.code));
        state.map.countriesLayer.addLayer(bubble);
      }
      renderCountryList();
      if (bounds.length > 0) {
        state.map.leafletMap.fitBounds(bounds, { padding: [30, 30], maxZoom: hasFilter ? 12 : 6 });
      }
      state.map.loaded = true;
      applyZoomLayers();
      if ((result.pins || []).length === 0) {
        statusEl.textContent = hasFilter ? "No pins match that filter." : "No located photos yet.";
      } else {
        statusEl.textContent = (result.unplaced_count || 0) > 0
          ? `${result.unplaced_count} location${result.unplaced_count === 1 ? "" : "s"} couldn't be placed on the map.`
          : "";
      }
    } catch (err) {
      statusEl.textContent = `Couldn't load map pins: ${err.message}`;
    }
  }

  // Same removable-chip + AND/OR-toggle pattern as Gallery's
  // renderFilterRow, for the same @person/#location tokens.
  function renderMapFilterChips() {
    const host = containerEl.querySelector("#placesMapFilterChip");
    host.innerHTML = "";
    state.map.persons.forEach((name) => {
      const chip = document.createElement("span");
      chip.className = "filter-chip";
      chip.innerHTML = `${escapeHtml(name)} <i class="chip-x">✕</i>`;
      chip.querySelector(".chip-x").addEventListener("click", () => {
        state.map.persons = state.map.persons.filter((p) => p !== name);
        loadMapPins();
      });
      host.appendChild(chip);
    });
    state.map.locations.forEach((loc) => {
      const chip = document.createElement("span");
      chip.className = "filter-chip";
      chip.innerHTML = `${escapeHtml(loc)} <i class="chip-x">✕</i>`;
      chip.querySelector(".chip-x").addEventListener("click", () => {
        state.map.locations = state.map.locations.filter((l) => l !== loc);
        loadMapPins();
      });
      host.appendChild(chip);
    });
    if (state.map.persons.length > 1) {
      const toggle = document.createElement("button");
      toggle.className = "person-logic-toggle";
      toggle.title = "Toggle whether multiple @people must ALL appear together (AND) or ANY of them (OR)";
      toggle.textContent = `People: ${state.map.personLogic.toUpperCase()}`;
      toggle.addEventListener("click", () => {
        state.map.personLogic = state.map.personLogic === "and" ? "or" : "and";
        loadMapPins();
      });
      host.appendChild(toggle);
    }
  }

  // @person / #location token search over the map, at parity with
  // Gallery's own search box (see gallery.js's wireSearchTokenInput
  // for the same pattern, duplicated here rather than shared since
  // each screen file is self-contained by this project's convention).
  function wireMapSearchInput() {
    const input = containerEl.querySelector("#placesMapSearchInput");
    const suggestHost = containerEl.querySelector("#placesMapSearchSuggestions");
    let activeKind = null;
    let suggestions = [];

    function renderSuggestions() {
      if (!activeKind || suggestions.length === 0) {
        suggestHost.classList.add("hidden");
        suggestHost.innerHTML = "";
        return;
      }
      suggestHost.innerHTML = suggestions.map((s) =>
        `<div class="people-suggestion-item">${activeKind === "person" ? "@" : "#"}${escapeHtml(s)}</div>`
      ).join("");
      suggestHost.classList.remove("hidden");
      suggestHost.querySelectorAll(".people-suggestion-item").forEach((el, i) => {
        el.addEventListener("click", () => addToken(activeKind, suggestions[i]));
      });
    }

    function addToken(kind, value) {
      const arr = kind === "person" ? state.map.persons : state.map.locations;
      if (!arr.includes(value)) arr.push(value);
      const { prefixIndex } = parseActiveToken(input.value);
      input.value = prefixIndex != null ? input.value.slice(0, prefixIndex) : "";
      suggestions = [];
      activeKind = null;
      renderSuggestions();
      loadMapPins();
      input.focus();
    }

    const runSuggest = debounce(() => {
      const { kind, query } = parseActiveToken(input.value);
      activeKind = kind;
      if (!kind) {
        suggestions = [];
        renderSuggestions();
        return;
      }
      window.PixKulAPI.fetchSearchSuggestions(kind, query)
        .then((result) => { suggestions = result; renderSuggestions(); })
        .catch(() => { suggestions = []; renderSuggestions(); });
    }, 250);
    input.addEventListener("input", runSuggest);

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && activeKind && suggestions.length > 0) {
        e.preventDefault();
        addToken(activeKind, suggestions[0]);
      } else if (e.key === "Backspace" && input.value === "") {
        if (state.map.locations.length > 0) state.map.locations.pop();
        else if (state.map.persons.length > 0) state.map.persons.pop();
        else return;
        loadMapPins();
      }
    });
  }

  // the open pin's ordered photo list, shared by the sheet's grid
  // and the photo viewer so swiping follows the pin's order. Paged (30 per
  // page, like before) -- a pin with thousands of photos never loads them
  // all; the viewer asks for the next page when it reaches the last loaded
  // one. `token` drops answers that arrive after the sheet was closed or
  // replaced by another pin.
  const PIN_PAGE_SIZE = 30;
  // persons/personLogic = the map's @person search when the sheet opened (the pin counts those photos).
  // removed = photos deleted from this list in the viewer (the pin header count follows sheet.total).
  const sheet = { token: 0, pin: null, persons: [], personLogic: "and", items: [], total: 0, page: 0, loadingPage: null, removed: 0 };

  function closeLocationSheet() {
    closePhotoViewer(); // the viewer belongs to this sheet's list
    sheet.token++;
    sheet.pin = null;
    const existing = document.getElementById("placesLocationSheet");
    if (existing) existing.remove();
  }

  // fetch the pin's next page (once at a time); resolves to the
  // number of new items (0 at the end or on error).
  function loadNextSheetPage() {
    if (sheet.loadingPage) return sheet.loadingPage;
    if (sheet.page > 0 && sheet.items.length >= sheet.total) return Promise.resolve(0);
    const token = sheet.token;
    // the page is worked out from what is loaded (not page + 1), and
    // items are de-duplicated by id: after a Delete in the viewer the server's
    // list has shifted by one, and page + 1 would skip a photo.
    const page = Math.floor(sheet.items.length / PIN_PAGE_SIZE) + 1;
    // same filter as the pin (place + @persons with AND/OR); fetchGallery passes person_logic through unchanged.
    sheet.loadingPage = window.PixKulAPI.fetchGallery({
      // a group or a country opens all of its places (pin.locations).
      locations: sheet.pin.locations || [sheet.pin.location_text], persons: sheet.persons, person_logic: sheet.personLogic,
    }, page, PIN_PAGE_SIZE)
      .then((result) => {
        if (token !== sheet.token) return 0;
        const items = (result && result.items) || (Array.isArray(result) ? result : []);
        if (sheet.page === 0) {
          sheet.total = result && typeof result.total === "number" ? result.total : items.length;
        }
        const seen = new Set(sheet.items.map((x) => x.id));
        const fresh = items.filter((x) => !seen.has(x.id));
        // Defensive: a page that comes back short or empty ends the list,
        // so swiping can never spin on a total that is out of date.
        if (items.length < PIN_PAGE_SIZE) sheet.total = (page - 1) * PIN_PAGE_SIZE + items.length;
        sheet.page = page;
        sheet.items.push(...fresh);
        appendSheetThumbs(fresh, sheet.items.length - fresh.length);
        return fresh.length;
      })
      .finally(() => { if (token === sheet.token) sheet.loadingPage = null; });
    return sheet.loadingPage;
  }

  // thumbnails carry their index in sheet.items (not just the file
  // id) so the viewer opens at that position of the pin's list.
  function appendSheetThumbs(items, startIndex) {
    const gridHost = document.getElementById("placesSheetThumbGrid");
    if (!gridHost || items.length === 0) return;
    if (startIndex === 0) gridHost.innerHTML = "";
    gridHost.insertAdjacentHTML("beforeend", items.map((item, k) => `
        <div class="gallery-thumb-cell places-sheet-thumb" data-index="${startIndex + k}">
          <img loading="lazy" alt="" src="${escapeHtml(window.PixKulAPI.thumbnailUrl(item.id))}" />
          ${item.file_type === "video" ? '<span class="gallery-video-badge">▶</span>' : ""}
        </div>
      `).join(""));
    gridHost.querySelectorAll(".places-sheet-thumb:not([data-wired])").forEach((cell) => {
      cell.dataset.wired = "1";
      cell.addEventListener("click", () => openPhotoViewer(Number(cell.dataset.index)));
    });
  }

  // snapshot = { persons, personLogic } to reopen with an earlier search (Back from People).
  async function openLocationSheet(pin, snapshot) {
    closeLocationSheet();
    // start a fresh list for this pin
    sheet.token++;
    sheet.pin = pin;
    sheet.items = [];
    sheet.total = 0;
    sheet.page = 0;
    sheet.loadingPage = null;
    sheet.removed = 0;
    // snapshot the map's @person search for this pin's list: the persons and AND/OR that produced
    // the map answer (what its numbers count)
    const shown = state.map.result || {};
    sheet.persons = snapshot ? [...snapshot.persons] : [...(shown.persons || state.map.persons)];
    sheet.personLogic = snapshot ? snapshot.personLogic : (shown.person_logic || state.map.personLogic);
    const overlay = document.createElement("div");
    overlay.id = "placesLocationSheet";
    overlay.className = "people-edit-overlay";
    overlay.innerHTML = `
      <div class="people-edit-card">
        <div class="people-edit-header">
          <div style="flex:1; min-width:0;">
            <div style="font-size:15px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
              ${escapeHtml(pin.location_text)}
            </div>
            <!-- placement note per place; a group lists each place below -->
            <div class="muted" style="font-size:12px; color:#999; margin-top:2px;">
              <span id="placesSheetCount">${pin.photo_count} photo${pin.photo_count === 1 ? "" : "s"}</span> &middot; last seen ${formatDate(pin.last_seen)}
              ${pin.places ? "" : (pin.precise ? "" : ` &middot; ${escapeHtml(PLACEMENT_NOTE[placementOf(pin)])}`)}
            </div>
            ${pin.places ? `<div class="places-sheet-places">${pin.places.map((p) => `
              <div class="places-sheet-place"><span class="places-pin-dot ${{ gps: "places-pin-precise", city: "places-pin-city", country: "places-pin-approx" }[placementOf(p)]}"></span>
                ${escapeHtml(p.location_text)} &middot; ${p.photo_count} photo${p.photo_count === 1 ? "" : "s"}</div>`).join("")}</div>` : ""}
          </div>
          <button class="icon-btn places-sheet-close" title="Close">✕</button>
        </div>
        <div class="people-edit-body">
          <div id="placesSheetThumbGrid" class="places-sheet-thumb-grid">
            <div class="center-screen"><p>Loading photos...</p></div>
          </div>
        </div>
      </div>
    `;
    // Appended to document.body, same #screenHost overflow:hidden
    // clipping workaround as people.js's edit card and gallery.js's
    // lightbox -- see CLAUDE.md's note on this WebView behavior.
    document.body.appendChild(overlay);
    overlay.querySelector(".places-sheet-close").addEventListener("click", closeLocationSheet);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeLocationSheet(); });

    const gridHost = overlay.querySelector("#placesSheetThumbGrid");
    const token = sheet.token;
    try {
      // first page through the shared list (same request as before: page 1, 30 items)
      await loadNextSheetPage();
      if (token !== sheet.token) return;
      if (sheet.items.length === 0) {
        gridHost.innerHTML = '<div class="center-screen"><p>No photos found for this location.</p></div>';
      }
    } catch (err) {
      if (token !== sheet.token) return;
      gridHost.innerHTML = `<div class="center-screen"><p>Couldn't load photos: ${escapeHtml(err.message)}</p></div>`;
    }
  }

  // the pin's photos open in the one shared viewer (Gallery's lightbox,
  // window.GalleryScreen.openViewer) on sheet.items, so faces, tags, date/place/event,
  // Re-scan, Open Original, Delete and swipe are the same as in Gallery. Its swipe, "n of N" and paging work in
  // the shared viewer through total()/loadMore().
  let viewerOpen = false;

  function closePhotoViewer() {
    if (viewerOpen && window.GalleryScreen && window.GalleryScreen.closeViewer) window.GalleryScreen.closeViewer();
    viewerOpen = false;
  }

  // after a Delete in the viewer -- one fewer at this pin; redraw the
  // thumbnails so their data-index matches sheet.items again.
  function afterSheetItemRemoved() {
    sheet.total = Math.max(0, sheet.total - 1);
    sheet.removed += 1;
    const countEl = document.getElementById("placesSheetCount");
    if (countEl) countEl.textContent = `${sheet.total} photo${sheet.total === 1 ? "" : "s"}`;
    if (sheet.items.length === 0) {
      const gridHost = document.getElementById("placesSheetThumbGrid");
      if (gridHost) gridHost.innerHTML = '<div class="center-screen"><p>No photos found for this location.</p></div>';
    } else {
      appendSheetThumbs(sheet.items, 0);
    }
  }

  // Back from People (a person tag in the viewer) -> this pin's list,
  // same @person snapshot, at the same photo.
  async function returnToPinPhoto(pin, persons, personLogic, fileId) {
    if (window.switchToScreen) window.switchToScreen("places");
    await openLocationSheet(pin, { persons, personLogic });
    let i = sheet.items.findIndex((x) => x.id === fileId);
    while (i === -1 && sheet.pin === pin && sheet.items.length < sheet.total) {
      if (!(await loadNextSheetPage())) break;
      i = sheet.items.findIndex((x) => x.id === fileId);
    }
    if (i !== -1 && sheet.pin === pin) openPhotoViewer(i);
  }

  function openPhotoViewer(index) {
    if (!window.GalleryScreen || !window.GalleryScreen.openViewer) return;
    if (index < 0 || index >= sheet.items.length) return;
    const pin = sheet.pin;
    const persons = sheet.persons;
    const personLogic = sheet.personLogic;
    window.GalleryScreen.openViewer({
      items: sheet.items,
      index,
      total: () => sheet.total,
      loadMore: () => loadNextSheetPage(),
      onRemoved: () => { afterSheetItemRemoved(); },
      onClose: () => { viewerOpen = false; },
      onNavigateAway: () => { closeLocationSheet(); },
      returnTo: (fileId) => { returnToPinPhoto(pin, persons, personLogic, fileId); },
    });
    viewerOpen = true;
  }

  // ==================================================================
  // Public entry point
  // ==================================================================

  async function render(container) {
    containerEl = container;
    if (!initialized) {
      // map only (no segment row, no Missing / Pending review views).
      container.innerHTML = `
        <div id="placesMapView" class="places-view-fill">
          <div class="gallery-toolbar-row" style="position:relative; z-index:20;">
            <input id="placesMapSearchInput" class="gallery-search-input" placeholder="@person, #place" autocomplete="off" />
            <div id="placesMapSearchSuggestions" class="people-suggestions hidden"></div>
          </div>
          <div id="placesMapFilterChip" class="gallery-filter-row"></div>
          <div id="placesMapStatus" class="status-text"></div>
          <!-- By country list (same totals as the bubbles; numbers open the photos). -->
          <button id="placesCountryToggle" class="places-country-toggle hidden">By country ▾</button>
          <div id="placesCountryList" class="places-country-list hidden"></div>
          <div id="placesMapHost" class="places-map-host"></div>
        </div>
      `;

      wireMapSearchInput();
      // show / hide the By country list.
      container.querySelector("#placesCountryToggle").addEventListener("click", () => {
        const list = container.querySelector("#placesCountryList");
        const open = list.classList.toggle("hidden") === false;
        container.querySelector("#placesCountryToggle").textContent = open ? "By country ▴" : "By country ▾";
      });

      initialized = true;
      ensureMapLoaded();
      return;
    }
    // Returning to an already-initialized screen: the map keeps its
    // state (Leaflet instance persists in the DOM this screen owns);
    // just make sure its size is right in case the container was
    // resized while hidden.
    if (state.map.leafletMap) { // the map is the only view
      setTimeout(() => state.map.leafletMap.invalidateSize(), 0);
    }
  }

  window.PlacesScreen = { render };
})();
