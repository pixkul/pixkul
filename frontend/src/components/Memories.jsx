import { useState, useEffect, useRef } from "react";
import {
  fetchMemories, fetchOnThisDay, generateOnThisDayYear,
  generateMemoryFromSearch, deleteMemory, fetchGallery, fetchMaxFilesPerMemory,
  fetchMusicTracks, generateMemoryFromSelection, thumbnailUrl,
} from "../api";
import SearchBar from "./SearchBar";

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function daysInMonth(month) {
  return new Date(2000, month, 0).getDate();
}

export default function Memories({
  selectedItems = [], onStartConfigurator = null, onClearSelection = null,
  onToggleMemorySelectItem = null,
}) {
  const [memories, setMemories] = useState([]);
  const [onThisDay, setOnThisDay] = useState(null);
  const [onThisDaySelections, setOnThisDaySelections] = useState({});
  const [generatingYear, setGeneratingYear] = useState(null);
  const [error, setError] = useState(null);

  const today = new Date();
  const [selectedMonth, setSelectedMonth] = useState(today.getMonth() + 1);
  const [selectedDay, setSelectedDay] = useState(today.getDate());
  const [useCustomDate, setUseCustomDate] = useState(false);

  const [searchFilters, setSearchFilters] = useState(null);
  const [searchPreview, setSearchPreview] = useState(null);
  const [searchPreviewLoading, setSearchPreviewLoading] = useState(false);
  const [selectedPreviewIds, setSelectedPreviewIds] = useState(new Set());
  const [maxFilesPerMemory, setMaxFilesPerMemory] = useState(25);
  const [generatingFromSearch, setGeneratingFromSearch] = useState(false);
  const pollRef = useRef(null);

  // Memory Configurator: itemConfigs tracks each selected item's
  // chosen effect (and, for videos, audio choice) by file id. Synced
  // to selectedItems whenever it changes -- a newly-added item gets
  // sensible defaults, a removed item's leftover config is dropped
  // rather than lingering.
  const [itemConfigs, setItemConfigs] = useState({});
  const [musicTracks, setMusicTracks] = useState([]);
  const [selectedMusicFilename, setSelectedMusicFilename] = useState("");
  const [configuratorTitle, setConfiguratorTitle] = useState("");
  const [generatingFromConfigurator, setGeneratingFromConfigurator] = useState(false);

  useEffect(() => {
    setItemConfigs((prev) => {
      const next = {};
      selectedItems.forEach((item) => {
        next[item.id] = prev[item.id] || { effect: "random", audio_choice: "native" };
      });
      return next;
    });
  }, [selectedItems]);

  useEffect(() => {
    fetchMaxFilesPerMemory().then((d) => setMaxFilesPerMemory(d.value)).catch(() => {});
  }, []);

  useEffect(() => {
    if (selectedItems.length > 0 && musicTracks.length === 0) {
      fetchMusicTracks().then((d) => setMusicTracks(d.tracks)).catch(() => {});
    }
  }, [selectedItems.length, musicTracks.length]);

  const currentMonthDay = () => {
    if (!useCustomDate) return null;
    return `${String(selectedMonth).padStart(2, "0")}-${String(selectedDay).padStart(2, "0")}`;
  };

  const load = () => fetchMemories().then(setMemories).catch((e) => setError(e.message));
  const loadOnThisDay = () => {
    fetchOnThisDay(currentMonthDay()).then(setOnThisDay).catch((e) => setError(e.message));
  };

  useEffect(() => {
    load();
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, []);

  useEffect(() => {
    loadOnThisDay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useCustomDate, selectedMonth, selectedDay]);

  useEffect(() => {
    const hasProcessing = memories.some((m) => m.status === "processing");
    if (hasProcessing && !pollRef.current) {
      pollRef.current = setInterval(() => { load(); loadOnThisDay(); }, 4000);
    } else if (!hasProcessing && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memories]);

  const handleResetToToday = () => {
    setUseCustomDate(false);
    setSelectedMonth(today.getMonth() + 1);
    setSelectedDay(today.getDate());
  };

  const handleMonthChange = (e) => {
    const m = Number(e.target.value);
    setSelectedMonth(m);
    setUseCustomDate(true);
    const maxDay = daysInMonth(m);
    if (selectedDay > maxDay) setSelectedDay(maxDay);
  };

  const handleDayChange = (e) => {
    setSelectedDay(Number(e.target.value));
    setUseCustomDate(true);
  };


  const toggleOnThisDaySelection = (year, fileId) => {
    setOnThisDaySelections((prev) => {
      const current = prev[year] || new Set();
      const next = new Set(current);
      if (next.has(fileId)) {
        next.delete(fileId);
      } else if (next.size < maxFilesPerMemory) {
        next.add(fileId);
      }
      return { ...prev, [year]: next };
    });
  };

  const handleGenerateOnThisDayYear = async (yearEntry) => {
    const selected = onThisDaySelections[yearEntry.year];
    if (!selected || selected.size < 2) {
      window.alert("Select at least 2 photos/videos for this year before generating.");
      return;
    }
    setGeneratingYear(yearEntry.year);
    setError(null);
    try {
      await generateOnThisDayYear(yearEntry.date, Array.from(selected));
      setOnThisDaySelections((prev) => ({ ...prev, [yearEntry.year]: new Set() }));
      load();
      loadOnThisDay();
    } catch (e) {
      setError(e.message);
    } finally {
      setGeneratingYear(null);
    }
  };

  // The missing piece being fixed: previously there was no way to see
  // which photos/videos actually matched before committing to generate
  // a memory from them. Debounced, and guards against a slow, stale
  // request landing after a newer one -- reuses Gallery's own
  // fetchGallery() rather than a separate endpoint.
  useEffect(() => {
    if (!searchFilters) { setSearchPreview(null); setSelectedPreviewIds(new Set()); return; }
    const hasAnyFilter =
      (searchFilters.persons && searchFilters.persons.length > 0) ||
      (searchFilters.locations && searchFilters.locations.length > 0) ||
      (searchFilters.q && searchFilters.q.trim()) ||
      (searchFilters.events && searchFilters.events.length > 0) ||
      searchFilters.start_date || searchFilters.end_date;
    if (!hasAnyFilter) { setSearchPreview(null); setSelectedPreviewIds(new Set()); return; }

    let cancelled = false;
    setSearchPreviewLoading(true);
    const t = setTimeout(() => {
      // Deliberately not capped -- the display should show every match,
      // however many there are; only the SELECTION (below) is capped
      // at the configured limit. A large page_size covers realistic
      // library sizes in one request rather than paginating.
      fetchGallery({ ...searchFilters, page: 1, page_size: 20000 })
        .then((data) => {
          if (cancelled) return;
          setSearchPreview(data);
          setSelectedPreviewIds(new Set());
        })
        .catch(() => { if (!cancelled) setSearchPreview(null); })
        .finally(() => { if (!cancelled) setSearchPreviewLoading(false); });
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [searchFilters]);

  const togglePreviewSelection = (id) => {
    setSelectedPreviewIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else if (next.size < maxFilesPerMemory) {
        next.add(id);
      }
      return next;
    });
  };

  const handleGenerateFromSearch = async () => {
    if (!searchFilters) return;
    if (selectedPreviewIds.size < 2) {
      window.alert("Select at least 2 photos/videos from the matches above before generating.");
      return;
    }

    const titleParts = [];
    if (searchFilters.persons?.length) titleParts.push(searchFilters.persons.join(" & "));
    if (searchFilters.locations?.length) titleParts.push(searchFilters.locations.join("/"));
    // the event text in the default title ("*" shown as a space).
    if (searchFilters.events?.length) titleParts.push(searchFilters.events.map((e) => e.replace(/\*+/g, " ").trim()).join(" / "));
    if (searchFilters.start_date || searchFilters.end_date) {
      titleParts.push(`${searchFilters.start_date || "..."} to ${searchFilters.end_date || "..."}`);
    }
    const title = titleParts.length ? titleParts.join(" — ") : (searchFilters.q || "Custom Memory");

    setGeneratingFromSearch(true);
    setError(null);
    try {
      await generateMemoryFromSearch({ ...searchFilters, title, file_ids: Array.from(selectedPreviewIds) });
      setSelectedPreviewIds(new Set());
      load();
    } catch (e) {
      setError(e.message);
    } finally {
      setGeneratingFromSearch(false);
    }
  };

  const handleEffectChange = (fileId, effect) => {
    setItemConfigs((prev) => ({ ...prev, [fileId]: { ...prev[fileId], effect } }));
  };

  const handleAudioChoiceChange = (fileId, audio_choice) => {
    setItemConfigs((prev) => ({ ...prev, [fileId]: { ...prev[fileId], audio_choice } }));
  };

  const handleRemoveFromQueue = (item) => {
    onToggleMemorySelectItem?.(item);
  };

  const handleGenerateFromConfigurator = async () => {
    if (selectedItems.length < 2) {
      window.alert("Select at least 2 photos/videos before generating.");
      return;
    }
    setGeneratingFromConfigurator(true);
    setError(null);
    try {
      const items = selectedItems.map((item) => ({
        file_id: item.id,
        effect: itemConfigs[item.id]?.effect || "random",
        audio_choice: item.file_type === "video" ? (itemConfigs[item.id]?.audio_choice || "native") : undefined,
      }));
      const resp = await generateMemoryFromSelection({
        items,
        title: configuratorTitle || "Custom Memory",
        music_filename: selectedMusicFilename || null,
      });
      if (!resp.ok) throw new Error(`Generation failed: ${resp.status}`);
      onClearSelection?.();
      setConfiguratorTitle("");
      setSelectedMusicFilename("");
      load();
    } catch (e) {
      setError(e.message);
    } finally {
      setGeneratingFromConfigurator(false);
    }
  };

  const handleDelete = async (id) => {
    await deleteMemory(id);
    load();
    loadOnThisDay();
  };

  const findMemoryById = (id) => memories.find((m) => m.id === id);
  const monthDayOptions = Array.from({ length: daysInMonth(selectedMonth) }, (_, i) => i + 1);

  return (
    <div className="memories-page">
      {error && <p style={{ color: "#f88" }}>{error}</p>}

      <div className="memory-configurator-entry">
        <button className="memory-configurator-btn" onClick={() => onStartConfigurator?.()}>
          🎬 Memory Configurator{selectedItems.length > 0 ? ` (${selectedItems.length} selected)` : ""}
        </button>
        {selectedItems.length > 0 && (
          <button className="memory-configurator-clear-btn" onClick={() => onClearSelection?.()}>
            Clear &amp; go back
          </button>
        )}
      </div>

      {selectedItems.length > 0 ? (
        <section className="memories-section">
          <h2>Build Your Memory</h2>
          <p className="memories-hint">
            {selectedItems.length} photo(s)/video(s) queued, in the order you'll play them --
            click "🎬 Memory Configurator" again any time to go back to Gallery and add more.
          </p>

          <div className="memory-configurator-queue">
            {selectedItems.map((item) => (
              <div key={item.id} className="memory-configurator-item">
                <img src={thumbnailUrl(item.id)} alt="" />
                {item.file_type === "video" && <span className="video-badge">▶</span>}
                <button
                  className="memory-configurator-remove-btn"
                  title="Remove from queue"
                  onClick={() => handleRemoveFromQueue(item)}
                >
                  ✕
                </button>
                {item.file_type === "image" && (
                  <select
                    className="memory-configurator-effect-select"
                    value={itemConfigs[item.id]?.effect || "random"}
                    onChange={(e) => handleEffectChange(item.id, e.target.value)}
                  >
                    <option value="random">Random effect</option>
                    <option value="zoom">Zoom</option>
                    <option value="pan">Pan</option>
                    <option value="fade">Fade</option>
                    <option value="merge">Merge with next photo</option>
                  </select>
                )}
                {item.file_type === "video" && (
                  <select
                    className="memory-configurator-effect-select"
                    value={itemConfigs[item.id]?.audio_choice || "native"}
                    onChange={(e) => handleAudioChoiceChange(item.id, e.target.value)}
                  >
                    <option value="native">Use video's own audio</option>
                    <option value="music">Use selected music instead</option>
                  </select>
                )}
              </div>
            ))}
          </div>

          <div className="memory-configurator-settings">
            <input
              type="text"
              placeholder="Memory title (optional)"
              value={configuratorTitle}
              onChange={(e) => setConfiguratorTitle(e.target.value)}
              className="memory-configurator-title-input"
            />
            <select
              value={selectedMusicFilename}
              onChange={(e) => setSelectedMusicFilename(e.target.value)}
              className="memory-configurator-music-select"
            >
              <option value="">Random music</option>
              {musicTracks.map((track) => (<option key={track} value={track}>{track}</option>))}
            </select>
          </div>

          <div className="memory-generate">
            <button
              className="generate-btn"
              disabled={generatingFromConfigurator || selectedItems.length < 2}
              onClick={handleGenerateFromConfigurator}
            >
              {generatingFromConfigurator ? "Generating..." : "Generate Memory"}
            </button>
          </div>
        </section>
      ) : (
        <>
          <section className="memories-section">
        <div className="memories-section-header">
          <h2>On This Day{onThisDay ? ` — ${onThisDay.today_label}` : ""}</h2>
        </div>

        <div className="date-picker-row">
          <label>Month:
            <select value={selectedMonth} onChange={handleMonthChange}>
              {MONTH_NAMES.map((name, idx) => (<option key={idx + 1} value={idx + 1}>{name}</option>))}
            </select>
          </label>
          <label>Day:
            <select value={selectedDay} onChange={handleDayChange}>
              {monthDayOptions.map((d) => (<option key={d} value={d}>{d}</option>))}
            </select>
          </label>
          {useCustomDate && (<button className="today-btn" onClick={handleResetToToday}>Reset to Today</button>)}
        </div>

        {!onThisDay ? (
          <p className="memories-hint">Loading...</p>
        ) : onThisDay.years.length === 0 ? (
          <p className="memories-hint">No photos or videos found for {onThisDay.today_label} in any year yet.</p>
        ) : (
          <div className="memory-grid">
            {onThisDay.years.map((yearEntry) => {
              const memory = yearEntry.memory_id ? findMemoryById(yearEntry.memory_id) : null;
              const selected = onThisDaySelections[yearEntry.year] || new Set();
              return (
                <div key={yearEntry.year} className="memory-card">
                  <div className="memory-year-badge">{yearEntry.year}</div>
                  {!yearEntry.eligible ? (
                    <div className="memory-status"><div>Only {yearEntry.file_count} file(s) — need 2+</div></div>
                  ) : memory?.status === "processing" ? (
                    <div className="memory-status processing"><div className="spinner" /><div>Generating...</div></div>
                  ) : memory?.status === "failed" ? (
                    <div className="memory-status failed"><div>⚠ Failed: {memory.error_message || "Unknown error"}</div></div>
                  ) : memory?.status === "done" ? (
                    <div className="memory-video-frame">
                      <video src={`/api/memories/${memory.id}/video`} controls />
                    </div>
                  ) : (
                    <>
                      <p className="memories-hint">
                        {yearEntry.file_count} file(s) available —{" "}
                        <strong>{selected.size} / {maxFilesPerMemory} selected</strong>
                      </p>
                      <div className="memory-search-preview-grid">
                        {yearEntry.files.map((f) => (
                          <img
                            key={f.id}
                            src={thumbnailUrl(f.id)}
                            alt=""
                            className={selected.has(f.id) ? "memory-preview-tile-selected" : ""}
                            onClick={() => toggleOnThisDaySelection(yearEntry.year, f.id)}
                          />
                        ))}
                      </div>
                      <button
                        className="generate-btn"
                        disabled={generatingYear === yearEntry.year || selected.size < 2}
                        onClick={() => handleGenerateOnThisDayYear(yearEntry)}
                      >
                        {generatingYear === yearEntry.year ? "Generating..." : "Generate This Year's Memory"}
                      </button>
                    </>
                  )}
                  <div className="memory-title">{yearEntry.date}</div>
                  {memory?.status === "done" && (<button className="memory-delete-btn" onClick={() => handleDelete(memory.id)}>Delete</button>)}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="memories-section">
        <h2>Create From Search</h2>
        <p className="memories-hint">
          Use @person and #location tokens, free text, and/or a date range — just like the Gallery search —
          to build a custom memory from exactly those matching photos and videos.
        </p>
        {/* *event* tokens here too (same rules as the Gallery search). */}
        <SearchBar onSearch={setSearchFilters} allowEventSearch />
        {searchPreviewLoading && (
          <p className="memories-hint">Checking what matches...</p>
        )}
        {!searchPreviewLoading && searchPreview && (
          searchPreview.items.length === 0 ? (
            <p className="memories-hint">No photos or videos match this search yet.</p>
          ) : (
            <div className="memory-search-preview">
              <p className="memories-hint">
                {searchPreview.total} match{searchPreview.total === 1 ? "" : "es"} —{" "}
                <strong>{selectedPreviewIds.size} / {maxFilesPerMemory} selected</strong>
                {selectedPreviewIds.size >= maxFilesPerMemory
                  ? " (limit reached — deselect one to pick a different file)" : ""}:
              </p>
              <div className="memory-search-preview-grid">
                {searchPreview.items.map((item) => (
                  <img
                    key={item.id}
                    src={thumbnailUrl(item.id)}
                    alt=""
                    className={selectedPreviewIds.has(item.id) ? "memory-preview-tile-selected" : ""}
                    onClick={() => togglePreviewSelection(item.id)}
                  />
                ))}
              </div>
            </div>
          )
        )}
        <div className="memory-generate">
          <button className="generate-btn" disabled={generatingFromSearch} onClick={handleGenerateFromSearch}>
            {generatingFromSearch ? "Generating..." : "Generate Memory From Search"}
          </button>
        </div>
      </section>

      <section className="memories-section">
        <h2>All Memories</h2>
        {memories.filter((m) => m.memory_type !== "on_this_day").length === 0 ? (
          <p className="memories-hint">No custom memories generated yet.</p>
        ) : (
          <div className="memory-grid">
            {memories.filter((m) => m.memory_type !== "on_this_day").map((m) => (
              <div key={m.id} className="memory-card">
                {m.status === "processing" && (<div className="memory-status processing"><div className="spinner" /><div>Generating...</div></div>)}
                {m.status === "failed" && (
                  <div className="memory-status failed">
                    <div>⚠ Failed: {m.error_message || "Unknown error"}</div>
                    <button onClick={() => handleDelete(m.id)}>Dismiss</button>
                  </div>
                )}
                {m.status === "done" && (
                  <div className="memory-video-frame">
                    <video src={`/api/memories/${m.id}/video`} controls />
                  </div>
                )}
                <div className="memory-title">{m.title || m.memory_date}</div>
                {m.status === "done" && (<button className="memory-delete-btn" onClick={() => handleDelete(m.id)}>Delete</button>)}
              </div>
            ))}
          </div>
        )}
      </section>
        </>
      )}
    </div>
  );
}
