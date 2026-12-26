// The server address is normally just "/api" (relative to wherever this
// page was loaded from). It becomes overridable so a mid-session
// reconnect (typing a new IP after the original one stops responding)
// can point every subsequent request at a different host, without
// reloading the page or losing app state.
//
// IMPORTANT: this only helps once the app is already loaded and
// running -- a service worker would be needed to help BEFORE that
// point (a cold launch into an already-dead saved address), which
// browsers only allow over HTTPS or the browsing device's own
// localhost. Accessing PixKul from a phone via its LAN IP is neither,
// so that specific case isn't solved here on purpose -- this only
// targets the disruptive, common case: the app was already open and
// working, then the connection broke underneath it.
const SERVER_OVERRIDE_KEY = "pixkul_server_override";

function computeBase() {
  const override = localStorage.getItem(SERVER_OVERRIDE_KEY);
  return override ? `http://${override}/api` : "/api";
}

let BASE = computeBase();

export function getServerOverride() {
  return localStorage.getItem(SERVER_OVERRIDE_KEY) || "";
}

// hostPort: e.g. "192.168.1.42" or "192.168.1.42:8000" (port optional,
// defaults to whatever port this page itself is currently using --
// the port essentially never changes, only the IP does). Pass an
// empty string to clear the override and fall back to the default
// relative "/api" path.
export function setServerOverride(hostPort) {
  const trimmed = (hostPort || "").trim();
  if (!trimmed) {
    localStorage.removeItem(SERVER_OVERRIDE_KEY);
  } else {
    const withPort = trimmed.includes(":") ? trimmed : `${trimmed}:${window.location.port || "8000"}`;
    localStorage.setItem(SERVER_OVERRIDE_KEY, withPort);
  }
  BASE = computeBase();
}

// Simple pub/sub so App.jsx can show/hide a global "Host Unreachable"
// overlay without every individual component needing its own
// connectivity-handling logic. Wrapping window.fetch ONCE here, rather
// than touching every fetch() call in every function below, means this
// applies transparently everywhere with zero risk of missing a call
// site in a file this size.
const connectivityListeners = new Set();
export function onConnectivityChange(callback) {
  connectivityListeners.add(callback);
  return () => connectivityListeners.delete(callback);
}

const _originalFetch = window.fetch.bind(window);
window.fetch = async function (...args) {
  try {
    const response = await _originalFetch(...args);
    // A completed round-trip -- even a 404/500 -- proves the host IS
    // reachable. Only a REJECTED fetch (network-level failure) means
    // otherwise; a normal bad status code is a completely different,
    // unrelated kind of error and must never trigger this.
    connectivityListeners.forEach((cb) => cb(true));
    return response;
  } catch (e) {
    // fetch() only rejects for genuine network failures (DNS lookup
    // failed, connection refused, timed out) -- never for a normal
    // HTTP error status. AbortError (a deliberately cancelled request,
    // e.g. a component unmounting mid-fetch) is explicitly excluded --
    // that's not evidence the host is unreachable, just a cancellation.
    if (e.name !== "AbortError") {
      connectivityListeners.forEach((cb) => cb(false));
    }
    throw e;
  }
};

export async function fetchTimeline() {
  const r = await fetch(`${BASE}/timeline`);
  if (!r.ok) throw new Error(`fetchTimeline failed: ${r.status}`);
  return r.json();
}

export async function fetchGallerySummary() {
  const r = await fetch(`${BASE}/gallery/summary`);
  if (!r.ok) throw new Error(`fetchGallerySummary failed: ${r.status}`);
  return r.json();
}

export async function fetchGallery(params) {
  const usp = new URLSearchParams();
  (params.persons || []).forEach((p) => { if (p && p.trim()) usp.append("person", p); });
  (params.locations || []).forEach((l) => { if (l && l.trim()) usp.append("location", l); });
  // *event* patterns (Gallery only).
  (params.events || []).forEach((ev) => { if (ev && ev.trim()) usp.append("event", ev); });
  // with_total lets later gallery pages skip the server's COUNT(*).
  // no_location = only files without a location.
  ["q", "year", "start_date", "end_date", "page", "page_size", "person_logic", "file_type", "with_total",
    "no_location"].forEach((k) => {
    const v = params[k];
    if (v !== "" && v != null) usp.append(k, v);
  });
  const r = await fetch(`${BASE}/gallery?${usp.toString()}`);
  if (!r.ok) throw new Error(`fetchGallery failed: ${r.status}`);
  return r.json();
}

// bulk edit of a Gallery selection ({file_ids, groups, exclude_ids, kind, value}).
async function postJsonBody(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) {
    let msg = `${url} failed: ${r.status}`;
    try { msg = (await r.json()).detail || msg; } catch (e) { /* keep status text */ }
    throw new Error(msg);
  }
  return r.json();
}
export const bulkPreview = (body) => postJsonBody(`${BASE}/files/bulk-preview`, body);
export const bulkEdit = (body) => postJsonBody(`${BASE}/files/bulk-edit`, body);
export const undoEdit = (batchId) => postJsonBody(`${BASE}/edits/${batchId}/undo`, {});
export async function fetchLastEdit() {
  const r = await fetch(`${BASE}/edits/last`);
  if (!r.ok) throw new Error(`fetchLastEdit failed: ${r.status}`);
  return r.json();
}

export async function fetchSearchSuggestions(kind, q = "") {
  const r = await fetch(`${BASE}/search/suggestions?kind=${kind}&q=${encodeURIComponent(q)}`);
  if (!r.ok) throw new Error(`fetchSearchSuggestions failed: ${r.status}`);
  return r.json();
}

export async function fetchPersonLocationTimeline(persons, personLogic = "and") {
  const usp = new URLSearchParams();
  (persons || []).forEach((p) => { if (p && p.trim()) usp.append("person", p); });
  usp.append("person_logic", personLogic);
  const r = await fetch(`${BASE}/smart-query/person-locations?${usp.toString()}`);
  if (!r.ok) throw new Error(`fetchPersonLocationTimeline failed: ${r.status}`);
  return r.json();
}

export async function fetchPersonsAtLocation(locations, startDate = "", endDate = "") {
  const usp = new URLSearchParams();
  (locations || []).forEach((l) => { if (l && l.trim()) usp.append("location", l); });
  if (startDate) usp.append("start_date", startDate);
  if (endDate) usp.append("end_date", endDate);
  const r = await fetch(`${BASE}/smart-query/location-persons?${usp.toString()}`);
  if (!r.ok) throw new Error(`fetchPersonsAtLocation failed: ${r.status}`);
  return r.json();
}

export async function fetchMapLocations(persons, personLogic = "and", locations) {
  const usp = new URLSearchParams();
  (persons || []).forEach((p) => { if (p && p.trim()) usp.append("person", p); });
  (locations || []).forEach((l) => { if (l && l.trim()) usp.append("location", l); });
  usp.append("person_logic", personLogic);
  const r = await fetch(`${BASE}/map/locations?${usp.toString()}`);
  if (!r.ok) throw new Error(`fetchMapLocations failed: ${r.status}`);
  return r.json();
}

// Offline spelling suggestions for a typed place (nothing is saved).
export async function suggestPlaces(q, limit = 3) {
  try {
    const usp = new URLSearchParams({ q: q || "", limit: String(limit) });
    const r = await fetch(`${BASE}/places/suggest?${usp.toString()}`);
    if (!r.ok) return [];
    return (await r.json()).suggestions || [];
  } catch (e) {
    return [];
  }
}

export async function regenerateFaces(fileId, includePreviouslyDeleted = false, detSize = null) {
  const usp = new URLSearchParams({ include_previously_deleted: includePreviouslyDeleted });
  if (detSize) usp.append("det_size", detSize);
  const r = await fetch(`${BASE}/files/${fileId}/regenerate-faces?${usp.toString()}`, { method: "POST" });
  if (!r.ok) throw new Error(`regenerateFaces failed: ${r.status}`);
  return r.json();
}

export async function fetchFileFaces(fileId) {
  const r = await fetch(`${BASE}/files/${fileId}/faces`);
  if (!r.ok) throw new Error(`fetchFileFaces failed: ${r.status}`);
  return r.json();
}

// v = the shown enhanced version's id, so the browser cache refreshes when it changes.
export function thumbnailUrl(id, v) { return v ? `${BASE}/thumbnail/${id}?v=${v}` : `${BASE}/thumbnail/${id}`; }
export function originalMediaUrl(id) { return `${BASE}/media/${id}?original=1`; }
export function mediaUrl(id) { return `${BASE}/media/${id}`; }

// direct | ready | preparing | failed (asking starts a playback copy when needed).
export async function fetchPlaybackStatus(id) {
  const r = await fetch(`${BASE}/media/${id}/playback-status`);
  if (!r.ok) throw new Error(`fetchPlaybackStatus failed: ${r.status}`);
  return r.json();
}

export async function deleteMedia(id) { return fetch(`${BASE}/media/${id}`, { method: "DELETE" }); }

export async function fetchBin() {
  const r = await fetch(`${BASE}/bin`);
  if (!r.ok) throw new Error(`fetchBin failed: ${r.status}`);
  return r.json();
}
export async function restoreFromBin(id) {
  const r = await fetch(`${BASE}/bin/${id}/restore`, { method: "POST" });
  if (!r.ok) throw new Error(`restoreFromBin failed: ${r.status}`);
  return r.json();
}
export async function purgeFromBin(id) { return fetch(`${BASE}/bin/${id}`, { method: "DELETE" }); }
export async function emptyBin() { return fetch(`${BASE}/bin`, { method: "DELETE" }); }

export async function fetchPersons() {
  const r = await fetch(`${BASE}/persons`);
  if (!r.ok) throw new Error(`fetchPersons failed: ${r.status}`);
  return r.json();
}

export async function savePerson(id, name) {
  const r = await fetch(`${BASE}/persons/${id}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name })
  });
  if (!r.ok) throw new Error(`savePerson failed: ${r.status}`);
  return r.json();
}

export async function deletePerson(id) { return fetch(`${BASE}/persons/${id}`, { method: "DELETE" }); }

export async function fetchPersonFaces(personId) {
  const r = await fetch(`${BASE}/persons/${personId}/faces`);
  if (!r.ok) throw new Error(`fetchPersonFaces failed: ${r.status}`);
  return r.json();
}

export async function setPrimaryFace(personId, faceId) {
  return fetch(`${BASE}/persons/${personId}/primary-face`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ face_id: faceId })
  });
}

export async function clearFace(faceId) { return fetch(`${BASE}/faces/${faceId}/unassign`, { method: "POST" }); }

export async function reassignFace(faceId, targetName) {
  const r = await fetch(`${BASE}/faces/${faceId}/reassign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target_name: targetName }),
  });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    throw new Error(body.detail || `reassignFace failed: ${r.status}`);
  }
  return r.json();
}
export async function deleteFace(faceId) { return fetch(`${BASE}/faces/${faceId}`, { method: "DELETE" }); }

export async function fetchRelationshipTypes() {
  const r = await fetch(`${BASE}/relationship-types`);
  if (!r.ok) throw new Error(`fetchRelationshipTypes failed: ${r.status}`);
  return r.json();
}

export async function fetchTier() {
  const r = await fetch(`${BASE}/config/tier`);
  if (!r.ok) throw new Error(`fetchTier failed: ${r.status}`);
  return r.json();
}

export async function fetchRepositories() {
  const r = await fetch(`${BASE}/config/repositories`);
  if (!r.ok) throw new Error(`fetchRepositories failed: ${r.status}`);
  return r.json();
}
export async function fetchRepositoryHealth() {
  const r = await fetch(`${BASE}/config/repositories/health`);
  if (!r.ok) throw new Error(`fetchRepositoryHealth failed: ${r.status}`);
  return r.json();
}
export async function addRepository(path, label) {
  const r = await fetch(`${BASE}/config/repositories`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, label }),
  });
  if (!r.ok) throw new Error((await r.json()).detail || `addRepository failed: ${r.status}`);
  return r.json();
}
export async function activateRepository(id) {
  const r = await fetch(`${BASE}/config/repositories/${id}/activate`, { method: "POST" });
  if (!r.ok) throw new Error(`activateRepository failed: ${r.status}`);
  return r.json();
}
export async function deleteRepository(id, deleteFiles) {
  const r = await fetch(`${BASE}/config/repositories/${id}?delete_files=${deleteFiles}`, { method: "DELETE" });
  if (!r.ok) throw new Error(`deleteRepository failed: ${r.status}`);
  return r.json();
}
export async function fetchInputDirectory() {
  const r = await fetch(`${BASE}/config/input-directory`);
  if (!r.ok) throw new Error(`fetchInputDirectory failed: ${r.status}`);
  return r.json();
}
export async function setInputDirectory(path) {
  const r = await fetch(`${BASE}/config/input-directory`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }),
  });
  if (!r.ok) throw new Error((await r.json()).detail || `setInputDirectory failed: ${r.status}`);
  return r.json();
}
export async function browseDirectory(path) {
  const url = path ? `${BASE}/config/browse?path=${encodeURIComponent(path)}` : `${BASE}/config/browse`;
  const r = await fetch(url);
  if (!r.ok) throw new Error((await r.json()).detail || `browseDirectory failed: ${r.status}`);
  return r.json();
}
export async function startProcessing(sourceDir) {
  const r = await fetch(`${BASE}/config/start-processing`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source_dir: sourceDir || null, move_files: true }),
  });
  if (!r.ok) throw new Error(`startProcessing failed: ${r.status}`);
  return r.json();
}

export async function uploadFiles(fileList) {
  const formData = new FormData();
  for (const file of fileList) {
    formData.append("files", file);
  }
  // No Content-Type header set manually -- the browser sets its own
  // multipart/form-data boundary automatically, and overriding it
  // here would break the upload.
  const r = await fetch(`${BASE}/upload`, { method: "POST", body: formData });
  if (!r.ok) throw new Error(`uploadFiles failed: ${r.status}`);
  return r.json();
}

export async function fetchGalleryPosition(fileId, filters) {
  const usp = new URLSearchParams();
  (filters.persons || []).forEach((p) => { if (p && p.trim()) usp.append("person", p); });
  (filters.locations || []).forEach((l) => { if (l && l.trim()) usp.append("location", l); });
  (filters.events || []).forEach((ev) => { if (ev && ev.trim()) usp.append("event", ev); });
  if (filters.q) usp.append("q", filters.q);
  if (filters.start_date) usp.append("start_date", filters.start_date);
  if (filters.end_date) usp.append("end_date", filters.end_date);
  if (filters.person_logic) usp.append("person_logic", filters.person_logic);
  if (filters.year) usp.append("year", filters.year);
  if (filters.file_type) usp.append("file_type", filters.file_type);
  if (filters.no_location) usp.append("no_location", "true");
  usp.append("file_id", fileId);
  const r = await fetch(`${BASE}/gallery/position?${usp.toString()}`);
  if (!r.ok) throw new Error(`fetchGalleryPosition failed: ${r.status}`);
  return r.json();
}

export async function fetchSlideshowDuration() {
  const r = await fetch(`${BASE}/config/slideshow-duration`);
  if (!r.ok) throw new Error(`fetchSlideshowDuration failed: ${r.status}`);
  return r.json();
}

export async function setSlideshowDuration(seconds) {
  const r = await fetch(`${BASE}/config/slideshow-duration`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seconds }),
  });
  if (!r.ok) throw new Error(`setSlideshowDuration failed: ${r.status}`);
  return r.json();
}

export async function fetchShowThumbnailTags() {
  const r = await fetch(`${BASE}/config/show-thumbnail-tags`);
  if (!r.ok) throw new Error(`fetchShowThumbnailTags failed: ${r.status}`);
  return r.json();
}

export async function setShowThumbnailTags(enabled) {
  const r = await fetch(`${BASE}/config/show-thumbnail-tags`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!r.ok) throw new Error(`setShowThumbnailTags failed: ${r.status}`);
  return r.json();
}

export async function fetchMaxFilesPerMemory() {
  const r = await fetch(`${BASE}/config/max-files-per-memory`);
  if (!r.ok) throw new Error(`fetchMaxFilesPerMemory failed: ${r.status}`);
  return r.json();
}

export async function setMaxFilesPerMemory(value) {
  const r = await fetch(`${BASE}/config/max-files-per-memory`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value }),
  });
  if (!r.ok) throw new Error(`setMaxFilesPerMemory failed: ${r.status}`);
  return r.json();
}

export async function fetchFeatureFlags() {
  const r = await fetch(`${BASE}/config/feature-flags`);
  if (!r.ok) throw new Error(`fetchFeatureFlags failed: ${r.status}`);
  return r.json();
}

export async function setFeatureFlag(flagName, enabled) {
  const r = await fetch(`${BASE}/config/feature-flags/${flagName}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!r.ok) throw new Error(`setFeatureFlag failed: ${r.status}`);
  return r.json();
}

export async function fetchFaceDetectionSize() {
  const r = await fetch(`${BASE}/config/face-detection-size`);
  if (!r.ok) throw new Error(`fetchFaceDetectionSize failed: ${r.status}`);
  return r.json();
}

export async function setFaceDetectionSize(size) {
  const r = await fetch(`${BASE}/config/face-detection-size`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ size }),
  });
  if (!r.ok) throw new Error(`setFaceDetectionSize failed: ${r.status}`);
  return r.json();
}

// "Video faces" setting (frames read per video; one setting on the computer).
export async function fetchVideoFaceFrames() {
  const r = await fetch(`${BASE}/config/video-face-frames`);
  if (!r.ok) throw new Error(`fetchVideoFaceFrames failed: ${r.status}`);
  return r.json();
}

export async function setVideoFaceFrames(frames) {
  const r = await fetch(`${BASE}/config/video-face-frames`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ frames }),
  });
  if (!r.ok) throw new Error(`setVideoFaceFrames failed: ${r.status}`);
  return r.json();
}

// "Re-scan faces in videos" for the whole library (Configuration).
export async function videoRescanStart({ scope = "untagged", dryRun = true } = {}) {
  const r = await fetch(`${BASE}/faces/video-rescan/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope, dry_run: dryRun }),
  });
  if (!r.ok) throw new Error(`videoRescanStart failed: ${r.status}`);
  return r.json();
}

export async function videoRescanStatus() {
  const r = await fetch(`${BASE}/faces/video-rescan/status`);
  if (!r.ok) throw new Error(`videoRescanStatus failed: ${r.status}`);
  return r.json();
}

// Action = pause | resume | stop | undo | clear
export async function videoRescanAction(action) {
  const r = await fetch(`${BASE}/faces/video-rescan/${action}`, { method: "POST" });
  if (!r.ok) throw new Error(`videoRescan ${action} failed: ${r.status}`);
  return r.json();
}

// The one-video re-scan (Lightbox). dryRun = counts only; redetect = read the video again first.
// IncludeDeleted = the viewer's "bring back faces I previously deleted" box.
export async function rescanOneVideo(fileId, { dryRun = true, redetect = false, includeDeleted = false } = {}) {
  const usp = new URLSearchParams({ dry_run: dryRun, redetect, include_deleted: includeDeleted });
  const r = await fetch(`${BASE}/files/${fileId}/video-rescan?${usp.toString()}`, { method: "POST" });
  if (!r.ok) throw new Error(`rescanOneVideo failed: ${r.status}`);
  return r.json();
}

export function slideshowMusicUrl() {
  // A fresh URL each call (cache-busted) so the browser always
  // requests a NEW random track rather than reusing a cached response
  // for what should be a different song each time.
  return `${BASE}/slideshow/music?t=${Date.now()}`;
}

export async function fetchProcessingStatus() {
  const r = await fetch(`${BASE}/config/processing-status`);
  if (!r.ok) throw new Error(`fetchProcessingStatus failed: ${r.status}`);
  return r.json();
}

export async function fetchErrorsSummary() {
  const r = await fetch(`${BASE}/config/errors-summary`);
  if (!r.ok) throw new Error(`fetchErrorsSummary failed: ${r.status}`);
  return r.json();
}

export async function startRescanZeroFaces() {
  const r = await fetch(`${BASE}/faces/rescan-zero-faces`, { method: "POST" });
  if (!r.ok) throw new Error(`startRescanZeroFaces failed: ${r.status}`);
  return r.json();
}

export async function fetchRescanZeroFacesStatus() {
  const r = await fetch(`${BASE}/faces/rescan-zero-faces/status`);
  if (!r.ok) throw new Error(`fetchRescanZeroFacesStatus failed: ${r.status}`);
  return r.json();
}

export async function fetchDebugMode() {
  const r = await fetch(`${BASE}/config/debug-mode`);
  if (!r.ok) throw new Error(`fetchDebugMode failed: ${r.status}`);
  return r.json();
}

export async function setDebugMode(enabled) {
  const r = await fetch(`${BASE}/config/debug-mode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!r.ok) throw new Error(`setDebugMode failed: ${r.status}`);
  return r.json();
}

export async function fetchDebugLogs() {
  const r = await fetch(`${BASE}/config/debug-logs`);
  if (!r.ok) throw new Error(`fetchDebugLogs failed: ${r.status}`);
  return r.json();
}

export function debugLogDownloadUrl(filename) {
  return `${BASE}/config/debug-logs/${encodeURIComponent(filename)}`;
}

export async function deleteDebugLog(filename) {
  const r = await fetch(`${BASE}/config/debug-logs/${encodeURIComponent(filename)}`, { method: "DELETE" });
  if (!r.ok) throw new Error(`deleteDebugLog failed: ${r.status}`);
  return r.json();
}

export async function fetchNetworkInfo() {
  const r = await fetch(`${BASE}/network-info`);
  if (!r.ok) throw new Error(`fetchNetworkInfo failed: ${r.status}`);
  return r.json();
}

// PixKul version for the Configuration tab's "About PixKul" line.
// Resolves to {version: "1.04" | null, status: "ok" | "missing" | "invalid"}.
export async function fetchVersion() {
  const r = await fetch(`${BASE}/version`);
  if (!r.ok) throw new Error(`fetchVersion failed: ${r.status}`);
  return r.json();
}

// Persons clusters ("Me" anchor + per-person override).
export async function fetchPersonClusters() {
  const r = await fetch(`${BASE}/persons/clusters`);
  if (!r.ok) throw new Error(`fetchPersonClusters failed: ${r.status}`);
  return r.json();
}

export async function setPersonsAnchor(personId) {
  const r = await fetch(`${BASE}/settings/persons-anchor`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ person_id: personId == null ? null : Number(personId) }),
  });
  if (!r.ok) throw new Error(`setPersonsAnchor failed: ${r.status}`);
  return r.json();
}

export async function setPersonCluster(personId, cluster) {
  const r = await fetch(`${BASE}/persons/${personId}/cluster`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cluster: cluster || null }),
  });
  if (!r.ok) throw new Error(`setPersonCluster failed: ${r.status}`);
  return r.json();
}

export async function fetchAllRelationships() {
  const r = await fetch(`${BASE}/persons/relationships`);
  if (!r.ok) throw new Error(`fetchAllRelationships failed: ${r.status}`);
  return r.json();
}

export async function fetchPersonRelationships(personId) {
  const r = await fetch(`${BASE}/persons/${personId}/relationships`);
  if (!r.ok) throw new Error(`fetchPersonRelationships failed: ${r.status}`);
  return r.json();
}

// replaceCurrent = true resends after the user confirmed a 409
// ("already tagged as wife -- replace it with ex-wife?").
export async function addRelationship(personId, relatedPersonId, relationshipType, replaceCurrent = false) {
  return fetch(`${BASE}/persons/${personId}/relationships`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ related_person_id: Number(relatedPersonId), relationship_type: relationshipType,
                           replace_current: replaceCurrent })
  });
}

export async function deleteRelationship(relationshipId) {
  return fetch(`${BASE}/relationships/${relationshipId}`, { method: "DELETE" });
}

export async function fetchFamilyTree(personId) {
  const r = await fetch(`${BASE}/persons/${personId}/family-tree`);
  if (!r.ok) throw new Error(`fetchFamilyTree failed: ${r.status}`);
  return r.json();
}

export async function fetchMissingLocations() {
  const r = await fetch(`${BASE}/locations/missing?page_size=20000`);
  if (!r.ok) throw new Error(`fetchMissingLocations failed: ${r.status}`);
  return r.json();
}

export async function saveLocation(fileId, locationText) {
  return fetch(`${BASE}/locations/${fileId}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ location_text: locationText })
  });
}
// save (or, with "", clear) a file's event name.
export async function saveEventText(fileId, eventText) {
  return fetch(`${BASE}/files/${fileId}/event`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event_text: eventText })
  });
}
export async function dismissLocation(fileId) {
  return fetch(`${BASE}/locations/${fileId}/dismiss`, { method: "POST" });
}

export async function setTrueDate(fileId, dateStr) {
  const r = await fetch(`${BASE}/files/${fileId}/true-date`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ true_date: dateStr }),
  });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    throw new Error(body.detail || `setTrueDate failed: ${r.status}`);
  }
  return r.json();
}

export async function bulkSetLocation(fileIds, locationText) {
  const r = await fetch(`${BASE}/locations/bulk-set`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file_ids: fileIds, location_text: locationText }),
  });
  if (!r.ok) throw new Error(`bulkSetLocation failed: ${r.status}`);
  return r.json();
}

export async function deleteLocation(fileId) { return fetch(`${BASE}/locations/${fileId}`, { method: "DELETE" }); }

export async function fetchPendingReviewLocations() {
  const r = await fetch(`${BASE}/locations/pending-review?page_size=20000`);
  if (!r.ok) throw new Error(`fetchPendingReviewLocations failed: ${r.status}`);
  return r.json();
}

export async function bulkMarkLocationsReviewed() {
  const r = await fetch(`${BASE}/locations/bulk-review`, { method: "POST" });
  if (!r.ok) throw new Error(`bulkMarkLocationsReviewed failed: ${r.status}`);
  return r.json();
}

export async function fetchMemories() {
  const r = await fetch(`${BASE}/memories`);
  if (!r.ok) throw new Error(`fetchMemories failed: ${r.status}`);
  return r.json();
}

export async function fetchOnThisDay(monthDay = null) {
  const qs = monthDay ? `?month_day=${monthDay}` : "";
  const r = await fetch(`${BASE}/memories/on-this-day${qs}`);
  if (!r.ok) throw new Error(`fetchOnThisDay failed: ${r.status}`);
  return r.json();
}

export async function generateOnThisDay(monthDay = null) {
  return fetch(`${BASE}/memories/generate-on-this-day`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ month_day: monthDay }),
  });
}

export async function generateOnThisDayYear(date, fileIds) {
  const r = await fetch(`${BASE}/memories/generate-on-this-day-year`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ date, file_ids: fileIds }),
  });
  if (!r.ok) throw new Error(`generateOnThisDayYear failed: ${r.status}`);
  return r.json();
}

export async function generateMemory(date) {
  return fetch(`${BASE}/memories/generate`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ date })
  });
}

export async function generateMemoryFromSearch(filters) {
  return fetch(`${BASE}/memories/generate-from-search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(filters),
  });
}

export async function fetchMusicTracks() {
  const r = await fetch(`${BASE}/memories/music-tracks`);
  if (!r.ok) throw new Error(`fetchMusicTracks failed: ${r.status}`);
  return r.json();
}

export async function generateMemoryFromSelection(body) {
  return fetch(`${BASE}/memories/generate-from-selection`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function deleteMemory(id) { return fetch(`${BASE}/memories/${id}`, { method: "DELETE" }); }

// optional page (limit/offset); without them the full list, as before.
export async function fetchDuplicates(status = "pending", { limit, offset } = {}) {
  const usp = new URLSearchParams({ status });
  if (limit != null) usp.append("limit", limit);
  if (offset != null) usp.append("offset", offset);
  const r = await fetch(`${BASE}/duplicates?${usp.toString()}`);
  if (!r.ok) throw new Error(`fetchDuplicates failed: ${r.status}`);
  return r.json();
}

export async function fetchDuplicateCount() {
  const r = await fetch(`${BASE}/duplicates/count`);
  if (!r.ok) throw new Error(`fetchDuplicateCount failed: ${r.status}`);
  return r.json();
}

export async function fetchNotificationsSummary() {
  const r = await fetch(`${BASE}/notifications/summary`);
  if (!r.ok) throw new Error(`fetchNotificationsSummary failed: ${r.status}`);
  return r.json();
}

export async function confirmDuplicate(id) { return fetch(`${BASE}/duplicates/${id}/confirm`, { method: "POST" }); }
export async function rejectDuplicate(id) { return fetch(`${BASE}/duplicates/${id}/reject`, { method: "POST" }); }

export async function previewPurge() {
  const r = await fetch(`${BASE}/duplicates/purge-preview`);
  if (!r.ok) throw new Error(`previewPurge failed: ${r.status}`);
  return r.json();
}

export async function purgeDuplicates() {
  const r = await fetch(`${BASE}/duplicates/purge`, { method: "POST" });
  if (!r.ok) throw new Error(`purgeDuplicates failed: ${r.status}`);
  return r.json();
}

// "move all exact (SHA-256) duplicates to the Bin" -- a background job on
// the server. Preview = dry run of the same job (changes nothing).
async function postJson(path, what) {
  const r = await fetch(`${BASE}${path}`, { method: "POST" });
  if (!r.ok) throw new Error(`${what} failed: ${r.status}`);
  return r.json();
}
export const startExactPreview = () => postJson("/duplicates/exact-preview", "startExactPreview");
export const startExactBin = () => postJson("/duplicates/exact-bin", "startExactBin");
export const cancelExactBin = () => postJson("/duplicates/exact-bin/cancel", "cancelExactBin");
export async function fetchExactBinStatus() {
  const r = await fetch(`${BASE}/duplicates/exact-bin/status`);
  if (!r.ok) throw new Error(`fetchExactBinStatus failed: ${r.status}`);
  return r.json();
}

// ---------------- face quality and blur finder ----------------
async function jsonOrThrow(r, what) {
  if (!r.ok) {
    let detail = "";
    try { detail = (await r.json()).detail || ""; } catch { /* not JSON */ }
    throw new Error(`${what} failed: ${r.status}${detail ? " - " + detail : ""}`);
  }
  return r.json();
}

export async function fetchBlurryFaces(page = 1, pageSize = 60) {
  return jsonOrThrow(await fetch(`${BASE}/face-quality/blurry-faces?page=${page}&page_size=${pageSize}`), "fetchBlurryFaces");
}

export async function markFaceNotBlurry(faceId) {
  return jsonOrThrow(await fetch(`${BASE}/faces/${faceId}/not-blurry`, { method: "POST" }), "markFaceNotBlurry");
}

export async function fetchBlurThresholds() {
  return jsonOrThrow(await fetch(`${BASE}/face-quality/thresholds`), "fetchBlurThresholds");
}

export async function saveBlurThresholds(values) {
  return jsonOrThrow(await fetch(`${BASE}/face-quality/thresholds`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(values),
  }), "saveBlurThresholds");
}

export async function fetchQualityJob(kind) {
  return jsonOrThrow(await fetch(`${BASE}/face-quality/job/${kind}/status`), "fetchQualityJob");
}

export async function startQualityJob(kind) {
  return jsonOrThrow(await fetch(`${BASE}/face-quality/job/${kind}/start`, { method: "POST" }), "startQualityJob");
}

export async function pauseQualityJob(kind) {
  return jsonOrThrow(await fetch(`${BASE}/face-quality/job/${kind}/pause`, { method: "POST" }), "pauseQualityJob");
}

// strength: light | medium | strong; the answer is a candidate (layer_id) to Keep or Discard.
export async function enhanceFile(fileId, strength = "medium") {
  return jsonOrThrow(await fetch(`${BASE}/files/${fileId}/enhance?strength=${strength}`, { method: "POST" }), "enhanceFile");
}

// angle = clockwise degrees; base = the version on screen (layer id or "original"); omitted = newest.
export async function rotateFile(fileId, angle, base) {
  const b = base === undefined || base === null ? "" : `&base=${encodeURIComponent(base)}`;
  return jsonOrThrow(await fetch(`${BASE}/files/${fileId}/rotate?angle=${angle}${b}`, { method: "POST" }), "rotateFile");
}

// ---------------- enhanced versions (layers) ----------------
export async function fetchLayers(fileId) {
  return jsonOrThrow(await fetch(`${BASE}/files/${fileId}/layers`), "fetchLayers");
}
export async function setLayerShow(fileId, enhanced) {
  return jsonOrThrow(await fetch(`${BASE}/files/${fileId}/layers/show`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enhanced }),
  }), "setLayerShow");
}
export function layerImageUrl(layerId) { return `${BASE}/layers/${layerId}/image`; }
export function layerThumbUrl(layerId) { return `${BASE}/layers/${layerId}/thumbnail`; }
export async function keepLayer(layerId) {
  return jsonOrThrow(await fetch(`${BASE}/layers/${layerId}/keep`, { method: "POST" }), "keepLayer");
}
export async function discardLayer(layerId) {
  return jsonOrThrow(await fetch(`${BASE}/layers/${layerId}/discard`, { method: "POST" }), "discardLayer");
}
export async function deleteLayer(layerId) {
  return jsonOrThrow(await fetch(`${BASE}/layers/${layerId}`, { method: "DELETE" }), "deleteLayer");
}
export async function restoreLayerFromBin(layerId) {
  return jsonOrThrow(await fetch(`${BASE}/bin/layers/${layerId}/restore`, { method: "POST" }), "restoreLayerFromBin");
}
export async function purgeLayerFromBin(layerId) { return fetch(`${BASE}/bin/layers/${layerId}`, { method: "DELETE" }); }

// ---------------- optimize faces ----------------
export async function fetchPersonFacesPage(personId, { page = 1, pageSize = 60, view = "best" } = {}) {
  return jsonOrThrow(await fetch(`${BASE}/persons/${personId}/faces?page=${page}&page_size=${pageSize}&view=${view}`),
    "fetchPersonFacesPage");
}

export async function fetchOptimizeStatus() {
  return jsonOrThrow(await fetch(`${BASE}/optimize-faces/status`), "fetchOptimizeStatus");
}

export async function startOptimize(action, { dryRun = true, personId = null } = {}) {
  const usp = new URLSearchParams({ action, dry_run: dryRun ? "true" : "false" });
  if (personId != null) usp.append("person_id", personId);
  return jsonOrThrow(await fetch(`${BASE}/optimize-faces/start?${usp.toString()}`, { method: "POST" }), "startOptimize");
}

export async function optimizeAction(action) {
  return jsonOrThrow(await fetch(`${BASE}/optimize-faces/${action}`, { method: "POST" }), "optimizeAction");
}

export async function undoOptimizePerson(personId) {
  return jsonOrThrow(await fetch(`${BASE}/persons/${personId}/optimize-undo`, { method: "POST" }), "undoOptimizePerson");
}

export async function setOptimizeMinFaces(value) {
  return jsonOrThrow(await fetch(`${BASE}/optimize-faces/min-faces`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value }),
  }), "setOptimizeMinFaces");
}

// ---------------- phone QR code ----------------
export async function fetchPhoneQr() {
  return jsonOrThrow(await fetch(`${BASE}/network-info/qr`), "fetchPhoneQr");
}

export function phoneQrSvgUrl() {
  return `${BASE}/network-info/qr.svg`;
}

// ---------------- AI deblur model ----------------
export async function fetchDeblurModel() {
  return jsonOrThrow(await fetch(`${BASE}/deblur/model`), "fetchDeblurModel");
}
export async function downloadDeblurModel() {
  return jsonOrThrow(await fetch(`${BASE}/deblur/model/download`, { method: "POST" }), "downloadDeblurModel");
}
