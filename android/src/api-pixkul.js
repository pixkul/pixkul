// PixKul API client -- shared by every screen in this app.
//
// Every route here matches the desktop backend (backend/main.py and the
// modules it imports). If a call answers 404 or a field doesn't parse,
// the server is probably an older PixKul version: compare the route in
// backend/main.py with the one used here.

(function () {
  "use strict";

  const STORAGE_KEY_SERVER_URL = "pixkul_server_url";

  function getServerUrl() {
    return (localStorage.getItem(STORAGE_KEY_SERVER_URL) || "").replace(/\/+$/, "");
  }

  // GET /api/config/tier -> {"tier": ...}. Kept for compatibility; the
  // current server always answers the value that enables every feature.
  //
  // Fetched once per session and cached here -- it can't change
  // mid-session on the server side in any way this app needs to react
  // to live, so every caller (Configuration, Memories, on either phone
  // or TV) sharing one cached request instead of refetching on every
  // screen visit is deliberate, not a missed optimization. A failed
  // fetch clears the cache so the NEXT call retries instead of
  // permanently treating one transient network error as "tier unknown
  // forever."
  let tierPromise = null;
  function fetchTier() {
    if (!tierPromise) {
      tierPromise = apiGet("/api/config/tier").catch((err) => {
        tierPromise = null;
        throw err;
      });
    }
    return tierPromise;
  }

  // GET /api/config/feature-flags -> { [flag_name]: { label, enabled } }
  // -- generic switches for targeted UI features. Cached the same way
  // and for the same reason -- flags don't change mid-session in any
  // way this app needs to react to live, so every caller shares one
  // request rather than refetching per screen visit.
  let featureFlagsPromise = null;
  function fetchFeatureFlags() {
    if (!featureFlagsPromise) {
      featureFlagsPromise = apiGet("/api/config/feature-flags").catch((err) => {
        featureFlagsPromise = null;
        throw err;
      });
    }
    return featureFlagsPromise;
  }

  function toggleFeatureFlag(flagName) {
    // Given directly as "POST /api/config/feature-flags/{flag_name} ->
    // toggles a specific flag" -- read literally as a stateless toggle
    // (flips whatever the current value already is), not a "set to
    // this exact value" call, so no request body is sent. Not cached
    // like the read above (it's a mutation), but does clear the read
    // cache so the NEXT fetchFeatureFlags() call reflects the change
    // instead of serving a stale cached copy for the rest of the
    // session.
    return apiPost(`/api/config/feature-flags/${flagName}`).then((result) => {
      featureFlagsPromise = null;
      return result;
    });
  }

  async function apiGet(path, params) {
    const url = new URL(getServerUrl() + path);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === "") continue;
        if (Array.isArray(v)) {
          v.forEach((item) => url.searchParams.append(k, item));
        } else {
          url.searchParams.set(k, v);
        }
      }
    }
    const r = await fetch(url.toString());
    if (!r.ok) throw new Error(`${path} failed: HTTP ${r.status}`);
    return r.json();
  }

  async function apiPost(path, body) {
    const r = await fetch(getServerUrl() + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    if (!r.ok) {
      const errBody = await r.json().catch(() => ({}));
      throw new Error(errBody.detail || `${path} failed: HTTP ${r.status}`);
    }
    return r.json();
  }

  // PUT with a JSON body, and a POST that hands back the HTTP
  // status (409 "already tagged as wife -- replace?" needs the status).
  async function apiPut(path, body) {
    const r = await fetch(getServerUrl() + path, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}),
    });
    if (!r.ok) {
      const errBody = await r.json().catch(() => ({}));
      throw new Error(errBody.detail || `${path} failed: HTTP ${r.status}`);
    }
    return r.json();
  }

  async function apiPostWithStatus(path, body) {
    const r = await fetch(getServerUrl() + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}),
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, ok: r.ok, data };
  }

  async function apiDelete(path) {
    const r = await fetch(getServerUrl() + path, { method: "DELETE" });
    if (!r.ok) throw new Error(`${path} failed: HTTP ${r.status}`);
    return r.json();
  }

  function thumbnailUrl(fileId, v) {
    // GET /api/thumbnail/{file_id}; v = the shown enhanced version's id (refreshes the cache when it changes).
    return `${getServerUrl()}/api/thumbnail/${fileId}` + (v ? `?v=${v}` : "");
  }

  function faceCropUrl(faceId) {
    // GET /api/faces/{face_id}/crop (backend/main.py get_face_crop).
    return `${getServerUrl()}/api/faces/${faceId}/crop`;
  }

  function mediaUrl(fileId) {
    // GET /api/media/{file_id}.
    return `${getServerUrl()}/api/media/${fileId}`;
  }

  const PixKulAPI = {
    getServerUrl,
    // ---- enhanced versions (layers), same endpoints as the desktop ----
    originalMediaUrl(fileId) { return `${getServerUrl()}/api/media/${fileId}?original=1`; },
    layerImageUrl(layerId) { return `${getServerUrl()}/api/layers/${layerId}/image`; },
    layerThumbUrl(layerId) { return `${getServerUrl()}/api/layers/${layerId}/thumbnail`; },
    enhanceFile(fileId, strength) { return apiPost(`/api/files/${fileId}/enhance?strength=${strength || "medium"}`); },
    fetchLayers(fileId) { return apiGet(`/api/files/${fileId}/layers`); },
    // angle = clockwise degrees; base = the version on screen (layer id or "original"); omitted = newest.
    rotateFile(fileId, angle, base) {
      const b = base === undefined || base === null ? "" : `&base=${encodeURIComponent(base)}`;
      return apiPost(`/api/files/${fileId}/rotate?angle=${angle}${b}`);
    },
    setLayerShow(fileId, enhanced) { return apiPost(`/api/files/${fileId}/layers/show`, { enhanced }); },
    keepLayer(layerId) { return apiPost(`/api/layers/${layerId}/keep`); },
    discardLayer(layerId) { return apiPost(`/api/layers/${layerId}/discard`); },
    deleteLayer(layerId) { return apiDelete(`/api/layers/${layerId}`); },
    restoreBinnedLayer(layerId) { return apiPost(`/api/bin/layers/${layerId}/restore`); },
    purgeBinnedLayer(layerId) { return apiDelete(`/api/bin/layers/${layerId}`); },
    // AI deblur model status (enhanceFile(id, "deblur") runs the AI deblur on the computer)
    fetchDeblurModel() { return apiGet("/api/deblur/model"); },
    thumbnailUrl,
    faceCropUrl,
    mediaUrl,
    fetchTier,
    fetchFeatureFlags,
    toggleFeatureFlag,

    // ---- Gallery (backend/main.py) ----
    // filters: { persons: [], locations: [], q, start_date, end_date, file_type }
    // The backend reads repeated singular query params -- person=A&person=B,
    // location=X&location=Y (request.query_params.getlist("person"/"location")),
    // NOT plural "persons"/"locations" keys. Translated here so filter
    // chips actually reach the server instead of being silently dropped
    // (FastAPI ignores unrecognized query params rather than answering 400).
    fetchGallery(filters, page, pageSize) {
      // events -> repeated "event" params (desktop, *event*
      // search). An older server ignores them, so the Gallery only
      // offers event chips once it has seen event_text on gallery items.
      const { persons, locations, events, ...rest } = filters || {};
      return apiGet("/api/gallery", {
        ...rest,
        person: persons,
        location: locations,
        event: events,
        page: page || 1,
        page_size: pageSize || 60,
      });
    },
    fetchGallerySummary() {
      // GET /api/gallery/summary, returns
      // { photo_count, video_count, named_person_count }. Not currently
      // called from any screen yet.
      return apiGet("/api/gallery/summary");
    },
    fetchTimeline() {
      // GET /api/timeline (used by Gallery's year sidebar) -- no params. Returns
      // an array of every YEAR-MONTH that has at least one file, ascending
      // (oldest first): [{ year: "2019", ym: "2019-03", cnt: 12 }, ...].
      // Same is_duplicate/is_deleted/processing_status filtering as
      // /api/gallery itself, so a year only appears here if it would
      // actually show at least one photo in the grid. Powers the year
      // sidebar's full, always-available chronological year list --
      // independent of which pages of /api/gallery have been scrolled
      // to and loaded so far.
      return apiGet("/api/timeline");
    },
    fetchGalleryPosition(fileId, filters) {
      // backend/main.py get_gallery_position(), used by the slideshow (as in the
      // desktop SlideshowView.jsx). Returns the 0-based
      // offset of one specific file within the CURRENT filtered,
      // newest-first ordering -- {offset} -- so the slideshow can start
      // paginating forward from a user-pinned photo via the normal
      // /api/gallery endpoint, rather than fetching the whole filtered
      // set upfront. 404s if the file isn't part of the current filtered
      // set (deleted, or the filter changed since being pinned) -- callers
      // should fall back to starting from offset 0 in that case, exactly
      // like the reference frontend does. Same filter-param translation
      // as fetchGallery() above (plural persons/locations -> repeated
      // singular person/location query params).
      const { persons, locations, events, ...rest } = filters || {};
      return apiGet("/api/gallery/position", {
        ...rest,
        person: persons,
        location: locations,
        event: events, // same event filter as fetchGallery()
        file_id: fileId,
      });
    },
    slideshowMusicUrl() {
      // GET /api/slideshow/music (backend/main.py get_slideshow_music()) -- streams
      // from the shuffle-bag Memories' own music selection also uses, not
      // a JSON response. A fresh, cache-busted URL each call so requesting
      // this again after a track ends genuinely fetches a new random pick
      // instead of the browser silently reusing a cached response for
      // what should be a different song each time.
      return `${getServerUrl()}/api/slideshow/music?t=${Date.now()}`;
    },
    deleteMedia(fileId) {
      // DELETE /api/media/{file_id}.
      // Soft-deletes: routes through bin_management.soft_delete_file()
      // server-side, so this lands in the Bin (restorable, auto-purged
      // after 30 days), not gone immediately.
      return apiDelete(`/api/media/${fileId}`);
    },
    fetchBin() {
      // GET /api/bin (backend/main.py + bin_management.py). Lists
      // soft-deleted (from Gallery's own delete above, or Duplicates'
      // purgeConfirmedDuplicates below -- both route through the same
      // bin_management.soft_delete_file()). Each item: { id, updated_at,
      // file_type, true_datetime, filename, days_remaining }. Also
      // opportunistically auto-purges anything already past the 30-day
      // mark server-side before returning the list.
      return apiGet("/api/bin");
    },
    restoreBinnedFile(fileId) {
      // POST /api/bin/{file_id}/restore -- Moves the file back
      // to its pre-delete location in the organized repository and flips
      // is_deleted back to 0 -- every other screen's own query already
      // checks is_deleted live, so nothing else needs a manual resync.
      return apiPost(`/api/bin/${fileId}/restore`);
    },
    purgeBinnedFile(fileId) {
      // DELETE /api/bin/{file_id} -- Permanently removes one
      // binned file (its faces, thumbnail, the file on disk, and its own
      // database row). No undo past this point -- only call after an
      // explicit user confirmation.
      return apiDelete(`/api/bin/${fileId}`);
    },
    emptyBin() {
      // DELETE /api/bin -- Permanently purges every file
      // currently in the bin in one call. Returns { status, purged }.
      // No undo past this point -- only call after an explicit user
      // confirmation.
      return apiDelete("/api/bin");
    },
    setTrueDate(fileId, dateStr) {
      return apiPost(`/api/files/${fileId}/true-date`, { true_date: dateStr });
    },
    fetchShowThumbnailTags() {
      return apiGet("/api/config/show-thumbnail-tags");
    },
    fetchFileFaces(fileId) {
      // GET /api/files/{file_id}/faces, used by the lightbox's faces
      // filmstrip. Returns
      // { faces: [{ id, person_id, person_name }] }, one entry per
      // face detected in this specific photo/video.
      return apiGet(`/api/files/${fileId}/faces`);
    },
    reassignFace(faceId, targetName) {
      // POST /api/faces/{face_id}/reassign body { target_name } --
      // moves this one face to a different (existing or brand new)
      // person by name, atomically -- the same underlying operation
      // People's "Save" (rename/merge) uses, just entered from a
      // single face instead of a whole person.
      return apiPost(`/api/faces/${faceId}/reassign`, { target_name: targetName });
    },
    deleteFace(faceId) {
      // DELETE /api/faces/{face_id} -- removes this one face from this
      // one photo (the photo itself is untouched).
      return apiDelete(`/api/faces/${faceId}`);
    },
    regenerateFaces(fileId, includePreviouslyDeleted, detSize) {
      // POST /api/files/{file_id}/regenerate-faces?include_previously_deleted=&det_size=
      // -- re-runs face
      // detection for just this one file, synchronously (no
      // background job/polling needed) -- existing tags are
      // untouched, this only looks for faces the original pass
      // missed. det_size omitted uses the site-wide default; passing
      // one here is a one-photo "High-Detail Rescan" override, not a
      // global change. Response: { new_faces_added }.
      const params = new URLSearchParams();
      params.set("include_previously_deleted", includePreviouslyDeleted ? "true" : "false");
      if (detSize) params.set("det_size", detSize);
      return apiPost(`/api/files/${fileId}/regenerate-faces?${params.toString()}`);
    },
    rescanOneVideo(fileId, dryRun, redetect, includeDeleted) {
      // includeDeleted = the viewer's "bring back faces I previously deleted" box.
      // POST /api/files/{id}/video-rescan?dry_run=&redetect= -- groups the same person in this one
      // video (dry run = counts only). Answer: { status: dry_run|done|blocked, stats, conflicts, to_tag_before,
      // to_tag_after, changed_faces, frames, estimated_seconds }.
      const params = new URLSearchParams();
      params.set("dry_run", dryRun ? "true" : "false");
      params.set("redetect", redetect ? "true" : "false");
      params.set("include_deleted", includeDeleted ? "true" : "false");
      return apiPost(`/api/files/${fileId}/video-rescan?${params.toString()}`);
    },
    undoLastVideoRescan() {
      // undoes the last applied video re-scan (only faces unchanged since).
      return apiPost("/api/faces/video-rescan/undo");
    },

    // ---- Upload ----
    uploadFiles(fileList) {
      const formData = new FormData();
      for (const file of fileList) formData.append("files", file);
      return fetch(getServerUrl() + "/api/upload", { method: "POST", body: formData })
        .then((r) => {
          if (!r.ok) throw new Error(`upload failed: HTTP ${r.status}`);
          return r.json();
        });
    },

    // ---- Persons (backend/main.py + person_management.py) ----
    fetchPersons() {
      // GET /api/persons -- each item is
      // { id, name, face_count, sample_face_id, needs_tagging }.
      // needs_tagging is computed server-side (name still matches the
      // auto-generated "Person N" pattern) -- use it directly for the
      // Needs Tagging / Tagged split rather than re-deriving it
      // client-side from the name pattern.
      return apiGet("/api/persons");
    },
    savePerson(id, name) {
      // POST /api/persons/{id} body {name}. Response is
      // { status: "saved", merged: bool, ...(if merged) target_id,
      // target_name, face_count }. Merging is entirely server-side and
      // automatic: if `name` case-insensitively matches an existing
      // *different* person, that person's faces and relationships are
      // absorbed into the existing one and this id ceases to exist --
      // there is no separate "confirm merge" step to build client-side,
      // just surface merged:true in the UI after a save.
      return apiPost(`/api/persons/${id}`, { name });
    },
    deletePerson(id) {
      // DELETE /api/persons/{id} -- deletes/tombstones every face too.
      return apiDelete(`/api/persons/${id}`);
    },
    fetchRelationshipTypes() {
      // GET /api/relationship-types (no /persons/ prefix). Returns
      // a flat array of plain strings (e.g. "father", "mother",
      // "friend"), not {value,label} objects.
      return apiGet("/api/relationship-types");
    },
    fetchAllRelationships() {
      // GET /api/persons/relationships. Returns
      // by person_id (JSON keys are strings, e.g. "12"), each value an
      // array of { id, relationship_type, related_person_id,
      // related_name } -- already grouped server-side, no need to
      // group client-side.
      return apiGet("/api/persons/relationships");
    },
    // first try without replaceCurrent; a 409 answer means the two
    // already have the other kind of marriage tag (current vs former). The
    // caller asks the user and calls again with replaceCurrent = true.
    addRelationshipChecked(personId, relatedPersonId, relationshipType, replaceCurrent) {
      return apiPostWithStatus(`/api/persons/${personId}/relationships`, {
        related_person_id: relatedPersonId,
        relationship_type: relationshipType,
        replace_current: !!replaceCurrent,
      });
    },
    // Persons clusters (desktop PersonLabel.jsx): every person's
    // cluster in one call, the "Me" anchor, and a per-person override.
    fetchPersonClusters() {
      return apiGet("/api/persons/clusters");
    },
    setPersonsAnchor(personId) {
      return apiPut("/api/settings/persons-anchor", { person_id: personId == null ? null : Number(personId) });
    },
    setPersonCluster(personId, cluster) {
      return apiPut(`/api/persons/${personId}/cluster`, { cluster: cluster || null });
    },
    // bulk edit of a Gallery selection -- body {file_ids, groups,
    // exclude_ids, kind: "date"|"location"|"event", value}. groups = the
    // Gallery filter ("everything matching"), resolved by the server.
    bulkPreview(body) {
      return apiPost("/api/files/bulk-preview", body);
    },
    bulkEdit(body) {
      return apiPost("/api/files/bulk-edit", body);
    },
    undoEdit(batchId) {
      return apiPost(`/api/edits/${batchId}/undo`, {});
    },
    // direct | ready | preparing | failed. Asking starts the server's
    // playback copy for VOB/AVI/MKV/MPG/MTS/WMV/... (browsers cannot play them).
    fetchPlaybackStatus(fileId) {
      return apiGet(`/api/media/${fileId}/playback-status`);
    },
    // calls onState("preparing" | "failed" | "ready") until ready or
    // failed, re-asking every 2 s. A server without the route (an older
    // version) answers 404 -> "ready" (play the file as before). Returns a
    // cancel function.
    whenPlayable(fileId, onState) {
      let stopped = false;
      let timer = null;
      const ask = () => {
        PixKulAPI.fetchPlaybackStatus(fileId).then((r) => {
          if (stopped) return;
          if (r.status === "preparing") { onState("preparing"); timer = setTimeout(ask, 2000); }
          else if (r.status === "failed") onState("failed");
          else onState("ready");
        }).catch(() => { if (!stopped) onState("ready"); });
      };
      ask();
      return () => { stopped = true; if (timer) clearTimeout(timer); };
    },
    addRelationship(personId, relatedPersonId, relationshipType) {
      // POST /api/persons/{person_id}/relationships (person_id in the path,
      // not the body), body { related_person_id, relationship_type }.
      // Server 400s (surfaced via apiPost's errBody.detail) for a
      // relationship_type not in fetchRelationshipTypes(), or for
      // personId === relatedPersonId.
      return apiPost(`/api/persons/${personId}/relationships`, {
        related_person_id: relatedPersonId,
        relationship_type: relationshipType,
      });
    },
    deleteRelationship(relationshipId) {
      return apiDelete(`/api/relationships/${relationshipId}`);
    },
    fetchSearchSuggestions(kind, query) {
      // GET /api/search/suggestions; it
      // requires a `kind` param ("person" or "location"; anything else
      // 400s server-side). Returns a plain array of matching strings
      // (names, or location_text for kind="location"), already
      // DISTINCT and alphabetically sorted server-side via SQL LIKE
      // '%q%' -- no relevance/relationship ranking happens server-side,
      // so an "exact match first" ordering has to be done client-side
      // on this returned array if wanted.
      return apiGet("/api/search/suggestions", { kind, q: query });
    },

    // ---- Family tree (backend/main.py) ----
    fetchFamilyTree(personId) {
      // GET /api/persons/{person_id}/family-tree.
      return apiGet(`/api/persons/${personId}/family-tree`);
    },

    // ---- Smart Query (backend/main.py + smart_query.py) ----
    fetchPersonLocationTimeline(persons, personLogic) {
      // GET /api/smart-query/person-locations -- repeated person=
      // params (same convention as fetchGallery), person_logic
      // ("and"/"or", default "and" server-side). Response always has
      // both "visits" and "groups" keys; exactly one is populated --
      // "groups" (one per person, each its own visits list) only when
      // person_logic="or" AND 2+ people are given, since a flat merged
      // list would otherwise be ambiguous about whose visit is whose.
      return apiGet("/api/smart-query/person-locations", { person: persons, person_logic: personLogic || "and" });
    },
    fetchPersonsAtLocation(locations, startDate, endDate) {
      // GET /api/smart-query/location-persons -- repeated location=
      // params (always OR-combined server-side), optional start_date/
      // end_date. Response always has both "persons" and "groups"
      // keys; "groups" (one per location) only populated with 2+
      // locations, same disambiguation reasoning as above.
      return apiGet("/api/smart-query/location-persons", { location: locations, start_date: startDate, end_date: endDate });
    },

    // ---- Locations (backend/main.py + world_map.py) ----
    fetchMissingLocations(page, pageSize) {
      // GET /api/locations/missing -- files with neither GPS nor a
      // manually-set location. Returns { total, items: [{ id,
      // current_path, true_datetime, file_type }] }.
      return apiGet("/api/locations/missing", { page: page || 1, page_size: pageSize || 100 });
    },
    saveEventText(fileId, eventText) {
      // POST /api/files/{file_id}/event body { event_text }. Trimmed,
      // max 30 characters (400 above that), "" clears it (stored NULL),
      // unknown id -> 404. Returns { status, event_text }.
      return apiPost(`/api/files/${fileId}/event`, { event_text: eventText });
    },
    saveLocation(fileId, locationText) {
      // POST /api/locations/{file_id}
      // body { location_text }. Sets location_is_manual=1 and resets
      // location_reviewed=0 server-side, so a freshly-saved location
      // lands back in fetchPendingReviewLocations().
      return apiPost(`/api/locations/${fileId}`, { location_text: locationText });
    },
    clearLocation(fileId) {
      // DELETE /api/locations/{file_id}. Clears
      // location_text/location_is_manual/location_reviewed.
      return apiDelete(`/api/locations/${fileId}`);
    },
    bulkSetLocation(fileIds, locationText) {
      // POST /api/locations/bulk-set
      // body { file_ids, location_text }.
      return apiPost("/api/locations/bulk-set", { file_ids: fileIds, location_text: locationText });
    },
    fetchPendingReviewLocations(page, pageSize) {
      // GET /api/locations/pending-review.
      // Returns { total, items: [{ id, current_path, true_datetime,
      // file_type, location_text }] } -- manually-set locations not
      // yet marked reviewed.
      return apiGet("/api/locations/pending-review", { page: page || 1, page_size: pageSize || 100 });
    },
    bulkMarkLocationsReviewed() {
      // POST /api/locations/bulk-review. Marks every
      // pending-review location reviewed in one shot; returns
      // { status, count }.
      return apiPost("/api/locations/bulk-review");
    },
    // offline spelling suggestions for a typed place; never saves anything.
    async suggestPlaces(q, limit) {
      try {
        const r = await apiGet("/api/places/suggest", { q: q || "", limit: limit || 3 });
        return (r && r.suggestions) || [];
      } catch (e) {
        return [];
      }
    },

    // pins also carry placement ("gps" / "city" / "country"), manual and country (ISO code); the
    // answer has countries [{code, name, photo_count, location_count, lat, lon, locations}] for the same filter.
    fetchMapLocations(filters) {
      // GET /api/map/locations -- the pins for the Places map. Same repeated
      // convention as fetchGallery. Returns { pins: [{ location_text,
      // lat, lon, precise, photo_count, last_seen, sample_file_id }],
      // unplaced_count, persons, person_logic, locations }.
      // precise:false means the pin fell back to a country-level
      // centroid (no real GPS in that location's photos) -- render it
      // visibly differently, don't imply pinpoint accuracy.
      const { persons, locations, personLogic } = filters || {};
      return apiGet("/api/map/locations", {
        person: persons,
        location: locations,
        person_logic: personLogic || "and",
      });
    },

    // ---- Memories (backend/main.py; desktop Memories.jsx/api.js) ----
    // Memories are server-side generated VIDEOS (On This Day year videos
    // with effects/music, the Memory Configurator for a manual selection,
    // and search-driven generation). Generation always runs server-side in
    // a background thread; these calls only start a job and read its status.
    fetchMemories() {
      // GET /api/memories -- array of every memory row: { id, status
      // ("processing"|"done"|"failed"), title, memory_date,
      // error_message, video_path, memory_type ("on_this_day"|
      // "search"|"custom"), created_at }.
      return apiGet("/api/memories");
    },
    fetchOnThisDay(monthDay) {
      // GET /api/memories/on-this-day?month_day=MM-DD (omit for
      // today). Returns { month_day, today_label, years: [{ year,
      // date, eligible, file_count, memory_id, status, files: [{ id,
      // true_datetime, file_type }] }] } -- eligible:false means
      // fewer than 2 files that day (generation needs 2+); memory_id
      // is null until a memory has actually been generated for that
      // year. `files` is EVERY candidate for that year (uncapped) --
      // this is what the per-year selection grid renders, so no
      // second request is needed to browse them.
      return apiGet("/api/memories/on-this-day", monthDay ? { month_day: monthDay } : null);
    },
    generateOnThisDay(monthDay) {
      // POST /api/memories/generate-on-this-day body { month_day }
      // (null = today) -- kicks off every eligible, not-yet-generated
      // year at once in the background; { status, jobs }.
      //
      // Not called by any screen: generating without reviewing which files
      // go in can be very large on a big library. The per-year selection
      // flow (generateOnThisDayYear below) is used instead; do not wire a
      // bulk button back to this route.
      return apiPost("/api/memories/generate-on-this-day", { month_day: monthDay || null });
    },
    generateOnThisDayYear(date, fileIds) {
      // backend/main.py generate_on_this_day_year().
      // POST /api/memories/generate-on-this-day-year body { date:
      // "YYYY-MM-DD", file_ids: [int] } -- generates exactly ONE
      // year's memory from the user's own explicit pick of that year's
      // candidate photos. { status: "started", memory_id }. Like every
      // generation route, the file-count cap is enforced in the
      // background job, not on this request: a rejected job still
      // returns 200 here and shows up later as a memory row with
      // status "failed" + a readable error_message.
      return apiPost("/api/memories/generate-on-this-day-year", { date, file_ids: fileIds });
    },
    generateMemoryFromSearch(filters) {
      // POST /api/memories/generate-from-search body { persons,
      // locations, q, start_date, end_date, person_logic, title,
      // file_ids } -- same filter shape fetchGallery uses.
      // { status, memory_id }. `file_ids` (optional) is the
      // user's explicit selection: when present the server restricts
      // to exactly those ids instead of re-deriving every filter
      // match. The Memories screen always sends it, so a generation never
      // runs on an unreviewed, possibly very large filter match.
      return apiPost("/api/memories/generate-from-search", filters);
    },
    fetchMaxFilesPerMemory() {
      // GET /api/config/max-files-
      // per-memory -> { value }. The hard cap on how many files one
      // memory video may be built from, across On This Day, Create
      // From Search and the Configurator (server default 25; this
      // install's is user-configurable).
      return apiGet("/api/config/max-files-per-memory");
    },
    setMaxFilesPerMemory(value) {
      // POST /api/config/max-files-per-memory body { value }
      // -> { status: "saved", value }; 400 with a `detail` if < 1.
      return apiPost("/api/config/max-files-per-memory", { value });
    },
    fetchMusicTracks() {
      // GET /api/memories/music-tracks -- { tracks: [filename, ...] }.
      return apiGet("/api/memories/music-tracks");
    },
    generateMemoryFromSelection(body) {
      // POST /api/memories/generate-from-selection body { items:
      // [{file_id, effect, audio_choice}], title, music_filename } --
      // the Memory Configurator's own endpoint: an explicit, ordered,
      // manually curated list (genuinely different from
      // generate-from-search, which is filter-driven with automatic
      // random effects/music). { status, memory_id }.
      return apiPost("/api/memories/generate-from-selection", body);
    },
    deleteMemory(id) {
      // DELETE /api/memories/{id} -- also deletes the generated video
      // file from disk server-side if one exists.
      return apiDelete(`/api/memories/${id}`);
    },
    memoryVideoUrl(id) {
      return `${getServerUrl()}/api/memories/${id}/video`;
    },

    // ---- Duplicates (backend/main.py + duplicate_review.py) ----
    fetchDuplicates(status, paging) {
      // GET /api/duplicates?status=pending. Each item: { id, true_datetime,
      // duplicate_of, duplicate_reason, filename, keep_filename,
      // keep_true_datetime }. duplicate_of is the id of the file this
      // one was matched against (the one being kept) -- both ids are
      // real file ids, so thumbnailUrl()/mediaUrl() work on either
      // side of a side-by-side comparison directly.
      //
      // Each item also
      // carries make, model, gps_lat, gps_lon, location_text, width,
      // height, file_type for the flagged side, and the same set
      // "keep_"-prefixed for the kept side -- lets the Duplicates
      // screen show a real GPS/camera/resolution comparison per pair,
      // matching desktop's own DuplicateReview.jsx.
      // optional { limit, offset }. Without it the
      // full list, as before; an older server ignores them and also
      // returns the full list, which duplicates.js detects by length.
      return apiGet("/api/duplicates", {
        status: status || "pending",
        limit: paging && paging.limit,
        offset: paging && paging.offset,
      });
    },
    fetchDuplicateCount() {
      // GET /api/duplicates/count -- { pending: N }.
      return apiGet("/api/duplicates/count");
    },
    confirmDuplicate(id) {
      // POST /api/duplicates/{file_id}/confirm. Leaves the file
      // hidden from Gallery (is_duplicate stays 1); only purge()
      // below actually deletes anything from disk.
      return apiPost(`/api/duplicates/${id}/confirm`);
    },
    rejectDuplicate(id) {
      // POST /api/duplicates/{file_id}/reject.
      // Despite the route being named "reject", this call means "this
      // was flagged incorrectly" -- it un-flags the file and restores
      // it to Gallery, running face detection + geocoding on it since
      // duplicate-flagged files skip both during the normal pipeline.
      return apiPost(`/api/duplicates/${id}/reject`);
    },
    fetchDuplicatesPurgePreview() {
      // GET /api/duplicates/purge-preview -- dry-run of purge() below;
      // { purged, freed_bytes, failed, items: [{id, path, status,
      // size_bytes}] }, status here always "would_delete" or
      // "already_missing".
      return apiGet("/api/duplicates/purge-preview");
    },
    purgeConfirmedDuplicates() {
      // POST /api/duplicates/purge (duplicate_review.py) -- routes through
      // bin_management.soft_delete_file(), like Gallery's own delete, so a
      // confirmed duplicate lands in the Bin (restorable, auto-purged after
      // 30 days). Same response shape
      // moves: status "moved_to_bin" or "failed" (preview always says
      // "would_delete", since it never actually touches anything).
      return apiPost("/api/duplicates/purge");
    },

    // ---- Configuration (backend/main.py + repo_config.py +
    // background_jobs.py + debug_logger.py).
    // Repository/input-directory paths below are SERVER-side
    // filesystem paths (the machine running PixKul), not paths on
    // this phone -- meaningful only because this is a self-hosted
    // server the user administers themselves. ----
    // GET /api/version (backend/main.py get_version()) -> { version: "1.04" | null,
    // status: "ok" | "missing" | "invalid" }. Never throws: resolves to
    // a status so About PixKul can say WHY there is no version --
    // "not-reported" (404: a server older than this endpoint),
    // "unreachable" (no server URL saved, or the request itself failed)
    // or "invalid" (any other non-200 or non-JSON answer).
    async fetchServerVersion() {
      const base = getServerUrl();
      // with no server URL saved, a relative fetch would hit this
      // app's own http://localhost assets and look like a 404.
      if (!base) return { version: null, status: "unreachable" };
      let r;
      try {
        r = await fetch(base + "/api/version");
      } catch (err) {
        return { version: null, status: "unreachable" };
      }
      if (r.status === 404) return { version: null, status: "not-reported" };
      if (!r.ok) return { version: null, status: "invalid" };
      const body = await r.json().catch(() => null);
      if (!body || typeof body !== "object") return { version: null, status: "invalid" };
      return body;
    },
    fetchRepositories() {
      // GET /api/config/repositories -- { repositories: [{ id, path,
      // label, is_active, status, created_at, path_exists,
      // is_writable }] } -- an object, not a bare array.
      return apiGet("/api/config/repositories");
    },
    addRepository(path, label) {
      // POST /api/config/repositories body { path, label }. The
      // first repository ever added becomes active automatically;
      // every one after that is added inactive (see activateRepository).
      return apiPost("/api/config/repositories", { path, label: label || null });
    },
    activateRepository(repoId) {
      // POST /api/config/repositories/{id}/activate. Server response
      // itself says a restart is required for this to take effect --
      // surface that note in the UI, don't silently imply it's instant.
      return apiPost(`/api/config/repositories/${repoId}/activate`);
    },
    deleteRepository(repoId, deleteFiles) {
      // DELETE /api/config/repositories/{id}?delete_files=true --
      // deleteFiles=true ALSO permanently deletes every DB record
      // (files/faces/memories) under that repository's path, for a
      // repository that was moved/deleted outside PixKul. Confirm
      // clearly before passing true.
      return apiDelete(`/api/config/repositories/${repoId}${deleteFiles ? "?delete_files=true" : ""}`);
    },
    fetchRepositoryHealth() {
      // GET /api/config/repositories/health -- { unhealthy: [...] },
      // each entry a repository row plus reason: "missing" (path gone)
      // or "read-only".
      return apiGet("/api/config/repositories/health");
    },
    fetchInputDirectory() {
      // GET /api/config/input-directory -- { path } (path may be null
      // if never set).
      return apiGet("/api/config/input-directory");
    },
    setInputDirectory(path) {
      // POST /api/config/input-directory body { path }. Server 400s
      // if the path doesn't resolve to an existing directory on ITS
      // filesystem.
      return apiPost("/api/config/input-directory", { path });
    },
    startProcessing() {
      // (default body: no
      // source_dir override, move_files true). Already safely a
      // no-op ({"status":"already_running"}) if a job is already
      // running, rather than starting a second conflicting one.
      return apiPost("/api/config/start-processing", { source_dir: null, move_files: true });
    },
    fetchProcessingStatus() {
      // GET /api/config/processing-status -- { status: "idle"|
      // "running"|"done"|"error", stage, count_this_stage,
      // total_files, started_at, finished_at, error }. The real
      // Configuration tab polls this via a manual Refresh button, not
      // auto-polling/websockets (a deliberate backend design choice,
      // per background_jobs.py's own comments) -- match that
      // convention here rather than polling on a timer.
      return apiGet("/api/config/processing-status");
    },
    fetchErrorsSummary() {
      // GET /api/config/errors-summary -- { total_errors, breakdown:
      // [{error_message, count, sample_paths}] }. View-only by design
      // -- no retry action exists here; re-scanning the relevant
      // source directory is what actually retries these files.
      return apiGet("/api/config/errors-summary");
    },
    fetchSlideshowDuration() {
      return apiGet("/api/config/slideshow-duration");
    },
    setSlideshowDuration(seconds) {
      return apiPost("/api/config/slideshow-duration", { seconds });
    },
    setShowThumbnailTags(enabled) {
      return apiPost("/api/config/show-thumbnail-tags", { enabled });
    },
    fetchFaceDetectionSize() {
      // GET /api/config/face-detection-size -- { size, choices: [...] }.
      return apiGet("/api/config/face-detection-size");
    },
    setFaceDetectionSize(size) {
      return apiPost("/api/config/face-detection-size", { size });
    },
    // frames read per video for faces ({ frames, choices, default, seconds_per_frame }).
    fetchVideoFaceFrames() {
      return apiGet("/api/config/video-face-frames");
    },
    setVideoFaceFrames(frames) {
      return apiPost("/api/config/video-face-frames", { frames });
    },
    // progress of the library "Re-scan faces in videos" (it is started on the computer only).
    fetchVideoRescanStatus() {
      return apiGet("/api/faces/video-rescan/status");
    },
    fetchDebugMode() {
      return apiGet("/api/config/debug-mode");
    },
    setDebugMode(enabled) {
      return apiPost("/api/config/debug-mode", { enabled });
    },
    fetchDebugLogs() {
      // GET /api/config/debug-logs -- { logs: [{ filename,
      // created_at, size_bytes }] }, newest first, capped to the 5
      // most recent server-side.
      return apiGet("/api/config/debug-logs");
    },
    deleteDebugLog(filename) {
      return apiDelete(`/api/config/debug-logs/${encodeURIComponent(filename)}`);
    },
    rescanZeroFaces() {
      // POST /api/faces/rescan-zero-faces -- bulk re-run of face
      // detection on every file currently showing zero faces (guards
      // against a transient read failure on a past bulk import
      // looking identical to "genuinely no faces"). Same
      // already-a-no-op-if-running protection as startProcessing.
      return apiPost("/api/faces/rescan-zero-faces");
    },
    fetchRescanZeroFacesStatus() {
      return apiGet("/api/faces/rescan-zero-faces/status");
    },
  };

  window.PixKulAPI = PixKulAPI;
})();
