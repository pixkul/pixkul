import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { VariableSizeList as List } from "react-window";
import { fetchGallery, fetchTimeline, thumbnailUrl, mediaUrl, deleteMedia, fetchNetworkInfo, fetchGallerySummary, fetchShowThumbnailTags, uploadFiles,
  bulkPreview, undoEdit,
  fetchFeatureFlags,
} from "../api";
import PhoneQrCode from "./PhoneQrCode";
import BulkEditBar from "./BulkEditBar";
import TimelineScrubber from "./TimelineScrubber";
import SearchBar from "./SearchBar";
import Lightbox from "./Lightbox";
import SmartQueryPanel from "./SmartQueryPanel";
import SlideshowView from "./SlideshowView";
import { useBackButtonClose } from "../hooks/useBackButtonClose";
import { usePlayableVideo } from "../hooks/usePlayableVideo";

// events = *event* patterns from the search bar.
const EMPTY_FILTERS = { persons: [], locations: [], q: "", start_date: "", end_date: "", person_logic: "and", events: [] };

const YEAR_HEADER_HEIGHT = 40;
const THUMB_MIN_WIDTH = 150;
const THUMB_GAP = 6;
// Minimum row height; rows use rowHeight (stretched cells) on mouse/trackpad screens.
const ROW_HEIGHT = 156;

// True on a mouse/trackpad screen. Phones and tablets (touch) keep fixed
// 150 px thumbnails and their own scroll indicator. Checked once at load,
// like the other device checks in this app.
const FINE_POINTER = typeof window !== "undefined" && !!window.matchMedia
  && window.matchMedia("(hover: hover) and (pointer: fine)").matches;

// an element's inner size without its padding, for sizing the
// virtualized list so it fits inside .gallery-scroll (padding: 10px).
function contentBoxSize(el) {
  const cs = window.getComputedStyle(el);
  const padX = parseFloat(cs.paddingLeft || 0) + parseFloat(cs.paddingRight || 0);
  const padY = parseFloat(cs.paddingTop || 0) + parseFloat(cs.paddingBottom || 0);
  return { width: Math.max(0, el.clientWidth - padX), height: Math.max(0, el.clientHeight - padY) };
}

// the ▶ inline preview waits for a playback copy (VOB, AVI, MKV, ...)
// like the Lightbox does; a module-level component so the hook is allowed.
function InlineVideo({ item, onEnded }) {
  const playable = usePlayableVideo(item);
  if (!playable.src) {
    return (
      <div className="video-preparing" style={{ minWidth: 0, minHeight: 0, width: "100%", height: "100%", backgroundImage: `url(${thumbnailUrl(item.id)})` }}>
        <span>{playable.state === "failed" ? "Cannot play" : "Preparing…"}</span>
      </div>
    );
  }
  return (
    <video
      src={playable.src}
      autoPlay
      muted
      playsInline
      onEnded={onEnded}
      style={{ width: "100%", height: "100%", objectFit: "cover" }}
    />
  );
}

export default function Gallery({
  externalFilter = null, externalFilterVersion = 0, onViewPerson = null,
  reopenFileId = null, reopenVersion = 0, // reopen this photo when reopenVersion changes
  memorySelectionActive = false, memorySelectedItems = [],
  onToggleMemorySelectItem = null, onFinishMemorySelection = null,
  onOpenBin = null,
}) {
  const [items, setItems] = useState([]);
  const [timeline, setTimeline] = useState([]);
  // LAN access hint -- shown once per page load so non-technical users
  // can find the address to open PixKul from a phone or another
  // computer on the same WiFi without ever needing ipconfig/ifconfig.
  // Fetched once; if detection fails (lan_ip comes back null), the
  // banner just doesn't render rather than showing broken info.
  const [networkInfo, setNetworkInfo] = useState(null);
  const [phoneQrOn, setPhoneQrOn] = useState(false); // switch phone_qr_code
  const [showPhoneQr, setShowPhoneQr] = useState(false);
  const [showIp, setShowIp] = useState(false); // switch show_ip_address
  const [networkBannerDismissed, setNetworkBannerDismissed] = useState(false);
  const [networkCopied, setNetworkCopied] = useState(false);
  const [summary, setSummary] = useState(null);
  // Persists across re-renders within this Gallery mount, but resets
  // if the tab is left and reopened (Gallery fully unmounts on tab
  // switch) -- deliberately a lightweight, in-session choice rather
  // than something saved to the backend.
  const [slideshowStartId, setSlideshowStartId] = useState(null);
  const [showSlideshow, setShowSlideshow] = useState(false);

  useEffect(() => {
    fetchNetworkInfo().then(setNetworkInfo).catch(() => {});
    fetchFeatureFlags().then((f) => {
      setPhoneQrOn(!!(f && f.phone_qr_code && f.phone_qr_code.enabled));
      setShowIp(!!(f && f.show_ip_address && f.show_ip_address.enabled));
    }).catch(() => {});
    fetchGallerySummary().then(setSummary).catch(() => {});
  }, []);
  // Lazy-initialized from externalFilter (if present) rather than
  // always starting at EMPTY_FILTERS. This matters because Gallery is
  // conditionally rendered (App.jsx only mounts it when the active
  // tab is "gallery"), so arriving via the Persons-tab view-in-gallery
  // icon is always a FRESH MOUNT, not a re-render of an existing one.
  // Starting at EMPTY_FILTERS and correcting it a moment later (via
  // the externalFilterVersion effect below) meant TWO fetches raced
  // -- an unwanted unfiltered one from mount, and the correct filtered
  // one -- and since an unfiltered query scans more rows and returns
  // more data, it often resolved SECOND and silently overwrote the
  // correct filtered results. Seeding the initial state directly
  // avoids that race entirely: there's only ever one fetch on mount
  // when arriving with a filter already selected.
  const [filters, setFilters] = useState(() =>
    externalFilter ? { ...EMPTY_FILTERS, ...externalFilter } : EMPTY_FILTERS
  );
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [lightboxId, setLightboxId] = useState(null);
  const [showThumbnailTags, setShowThumbnailTags] = useState(true);
  useEffect(() => {
    fetchShowThumbnailTags().then((d) => setShowThumbnailTags(d.enabled)).catch(() => {});
  }, []);
  const closeLightbox = useBackButtonClose(lightboxId !== null, () => setLightboxId(null));
  const [jumpTargetYear, setJumpTargetYear] = useState(null);
  const [deletingIds, setDeletingIds] = useState({});
  const [inlinePlayingId, setInlinePlayingId] = useState(null);
  const [containerWidth, setContainerWidth] = useState(800);
  const [containerHeight, setContainerHeight] = useState(600);
  const [showSmartQuery, setShowSmartQuery] = useState(false);
  const uploadInputRef = useRef(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadResult, setUploadResult] = useState(null);

  const scrollContainerRef = useRef(null);
  const listRef = useRef(null);
  const outerRef = useRef(null);

  useEffect(() => {
    fetchTimeline().then(setTimeline).catch((e) => setError(e.message));
  }, []);

  // Guards against a genuine race condition: loadPage and jumpToYear
  // both write to items/total asynchronously, and nothing previously
  // stopped an earlier-started-but-slower request's response from
  // overwriting a later, already-completed one's results once it
  // finally resolved -- e.g. an unfiltered load still in flight when
  // a year-jump completes could clobber the year-filtered result with
  // stale multi-year data, while jumpTargetYear (set synchronously)
  // stayed correctly on the year, producing a genuinely inconsistent
  // "showing only 2026" banner over data that isn't actually filtered.
  // Every request stamps a token before starting and checks it's
  // still the latest before applying results -- an outdated response
  // is silently discarded instead of applied.
  const requestTokenRef = useRef(0);

  // the year being shown after a year jump (null = all years),
  // kept in a ref so every page request -- the first one and each one
  // scrolling loads after it -- carries the same year. Synced from
  // jumpTargetYear before the filters effect below runs, so a new search
  // (which clears the jump) never sends the old year.
  const jumpYearRef = useRef(null);
  useEffect(() => {
    jumpYearRef.current = jumpTargetYear;
  }, [jumpTargetYear]);

  // true while a page request is in flight. The `loading` state
  // only updates on the next render, so two onItemsRendered calls in the
  // same frame could otherwise both request the same next page.
  const loadingRef = useRef(false);

  // Page size for every gallery request, year jump included; a jumped
  // year keeps paging until all of its files are loaded.
  const PAGE_SIZE = 100;

  const loadPage = useCallback(async (pageNum, reset = false, year = jumpYearRef.current) => {
    const myToken = ++requestTokenRef.current;
    loadingRef.current = true;
    setLoading(true);
    setError(null);
    try {
      // year is sent on every page, so paging stays inside the jumped year.
      // only page 1 asks for the total; later pages skip the server's
      // COUNT(*) and keep the total page 1 returned.
      const data = await fetchGallery({
        ...filters, year: year || undefined, page: pageNum, page_size: PAGE_SIZE,
        with_total: pageNum === 1 ? undefined : "false",
      });
      if (myToken !== requestTokenRef.current) return null;
      setItems((prev) => (reset ? data.items : [...prev, ...data.items]));
      if (data.total != null) setTotal(data.total);
      return data;
    } catch (e) {
      if (myToken === requestTokenRef.current) setError(e.message);
      return null;
    } finally {
      if (myToken === requestTokenRef.current) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [filters]);

  // The backend query is newest-first (ORDER BY true_datetime DESC),
  // so this default, unfiltered load already shows the most recent
  // photos first, with no special-casing needed here. Scrolling down
  // triggers handleItemsRendered below, which appends page+1, page+2,
  // etc. -- each successive page is progressively OLDER content, all
  // the way back through the whole library. This used to be reversed
  // (oldest-first), which meant a fresh visit always showed whatever
  // was chronologically oldest -- looking like a stuck cache defaulting
  // to an old year, though it wasn't caching at all, just "oldest
  // first, nothing auto-scrolls" doing exactly that every time. An
  // earlier, narrower fix auto-jumped to the newest YEAR specifically,
  // but that still blocked further scrolling into other years (the
  // same restriction jumpToYear's own year-filter uses) -- reversing
  // the query itself is what actually gives free, continuous
  // scrolling from newest to oldest, reusing this exact same
  // append-only loading with no new logic required.
  useEffect(() => {
    setPage(1);
    loadPage(1, true);
  }, [filters]);

  // Applies a filter set pushed in from OUTSIDE the gallery's own
  // search bar -- e.g. the "view in gallery" icon on a Persons tab
  // card, or a "View in Gallery" button in the Smart Query panel.
  // Only fires when externalFilterVersion actually changes (a
  // counter bumped by the parent on each new request), so it never
  // interferes with normal in-gallery searching. Skipped on the very
  // first render -- the lazy initializer above already applied the
  // filter for a fresh mount, so re-applying it here would just fire
  // a second, redundant (if harmless) fetch. This remains useful as a
  // safety net for a hypothetical future case where Gallery stays
  // mounted and receives a new external filter without remounting.
  const isFirstRender = useRef(true);
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    if (externalFilterVersion > 0 && externalFilter) {
      setShowSmartQuery(false);
      setJumpTargetYear(null);
      setFilters({ ...EMPTY_FILTERS, ...externalFilter });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalFilterVersion]);

  const handleSmartQueryViewInGallery = (filterPatch) => {
    setShowSmartQuery(false);
    setJumpTargetYear(null);
    setFilters({ ...EMPTY_FILTERS, ...filterPatch });
  };

  const handleFilesSelected = async (e) => {
    const fileList = Array.from(e.target.files || []);
    e.target.value = ""; // allow selecting the exact same file(s) again later
    if (fileList.length === 0) return;
    setUploadBusy(true);
    setUploadResult(null);
    try {
      const result = await uploadFiles(fileList);
      setUploadResult(result);
    } catch (err) {
      setUploadResult({ saved: [], rejected: [{ filename: "", reason: err.message }] });
    } finally {
      setUploadBusy(false);
    }
  };

  // Uses ResizeObserver instead of only measuring once + on window
  // resize, guaranteeing containerWidth/containerHeight are accurate
  // even if the container's size settles asynchronously after mount,
  // or if the toolbar above it changes height (e.g. wrapping to two
  // lines on a narrower window once the Smart Query button was added
  // next to the search bar -- a fixed "window.innerHeight - N" offset
  // silently breaks whenever the header's real height changes).
  //
  // IMPORTANT: this is a CALLBACK ref, not a plain useRef -- the actual
  // DOM node this needs to observe unmounts and remounts every time
  // Smart Query is toggled (it lives inside `{!showSmartQuery && (...)}`).
  // A plain useRef + an effect with an empty [] dependency array only
  // runs once, on Gallery's own initial mount -- after any Smart-Query-
  // then-return cycle, the ResizeObserver was left watching a detached,
  // dead DOM node, and containerWidth/containerHeight silently stopped
  // updating (this is what caused the grid to show nothing after using
  // Smart Query's "View in Gallery" button -- stale-but-sometimes-zero
  // dimensions passed to the virtualized list). A callback ref re-runs
  // this setup every time the node itself changes, not just once, so
  // it stays correctly attached across every remount.
  const resizeObserverRef = useRef(null);
  const setScrollContainerRef = useCallback((el) => {
    scrollContainerRef.current = el;
    if (resizeObserverRef.current) {
      resizeObserverRef.current.disconnect();
      resizeObserverRef.current = null;
    }
    if (!el) return;
    const measure = () => {
      // Content box, not clientWidth/Height (which include the container's
      // padding): the list must fit inside .gallery-scroll, whose
      // overflow: hidden would otherwise clip the list's own scroll bar.
      const { width, height } = contentBoxSize(el);
      setContainerWidth(width);
      setContainerHeight(height);
    };
    measure();
    const observer = new ResizeObserver(() => measure());
    observer.observe(el);
    resizeObserverRef.current = observer;
  }, []);

  useEffect(() => {
    const measure = () => {
      if (scrollContainerRef.current) {
        // same content-box measurement as above.
        const { width, height } = contentBoxSize(scrollContainerRef.current);
        setContainerWidth(width);
        setContainerHeight(height);
      }
    };
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  const columnsPerRow = Math.max(1, Math.floor(containerWidth / (THUMB_MIN_WIDTH + THUMB_GAP)));
  // thumbnails stretch to fill the row, so no blank strip is left
  // between the last column and the scroll bar. Usable width = list width
  // minus the always-visible scroll bar (10 px, styles.css) and the row's
  // side padding (4 px each side); cells are square, rows one gap taller.
  // The scroll bar width is measured (0 on phones with overlay scroll bars).
  const ROW_SIDE_PADDING = 8;
  const [scrollbarW, setScrollbarW] = useState(10);
  useEffect(() => {
    const o = outerRef.current;
    if (!o) return;
    const w = o.offsetWidth - o.clientWidth;
    if (w !== scrollbarW) setScrollbarW(w);
  });
  const SCROLLBAR_W = scrollbarW;
  const cellSize = !FINE_POINTER ? THUMB_MIN_WIDTH : Math.max( // touch keeps 150 px
    THUMB_MIN_WIDTH,
    // not rounded down: a whole-pixel size left up to (columns - 1) px blank on the right
    Math.floor(((containerWidth - SCROLLBAR_W - ROW_SIDE_PADDING - THUMB_GAP * (columnsPerRow - 1)) / columnsPerRow) * 100) / 100
  );
  const rowHeight = cellSize + THUMB_GAP;

  const { rows, sortedFlatItems } = useMemo(() => {
    const grouped = items.reduce((acc, item) => {
      const year = item.true_datetime ? item.true_datetime.slice(0, 4) : "Unknown";
      (acc[year] = acc[year] || []).push(item);
      return acc;
    }, {});

    const years = Object.keys(grouped).sort((a, b) => b.localeCompare(a));
    const builtRows = [];
    const flatItems = [];

    years.forEach((year) => {
      builtRows.push({ type: "header", year });
      const yearItems = grouped[year];
      for (let i = 0; i < yearItems.length; i += columnsPerRow) {
        builtRows.push({ type: "thumbs", items: yearItems.slice(i, i + columnsPerRow) });
      }
      flatItems.push(...yearItems);
    });

    return { rows: builtRows, sortedFlatItems: flatItems };
  }, [items, columnsPerRow]);

  // CRITICAL FIX: react-window's VariableSizeList caches row size/
  // content internally and does NOT auto-detect that `rows` changed
  // shape when new pages load or columnsPerRow changes. Without this
  // reset, clicking a thumbnail in a row whose index shifted (e.g.
  // because a new year-header row got inserted after a page load) can
  // fire onClick with a STALE item reference -- this caused thumbnails
  // to open blank/wrong once pagination kicked in around 200+ files.
  //
  // when a page was only APPENDED (same column count, and every
  // row before the old last row unchanged), only rows from the old last
  // row on can have changed -- that row may have been partly filled, and
  // new rows follow it. Re-measuring from there instead of from row 0
  // keeps the rows already on screen from being re-measured on every page.
  // Anything else (new search, year jump, column change, or an older page
  // that adds a row ABOVE, e.g. the "Unknown" year header, which sorts
  // first) still resets from row 0.
  const prevRowsRef = useRef({ rows: [], columns: columnsPerRow, cell: cellSize });
  useEffect(() => {
    const prev = prevRowsRef.current;
    // a new cell size changes every row's height -> full reset (below).
    prevRowsRef.current = { rows, columns: columnsPerRow, cell: cellSize };
    const rowKey = (r) => (r.type === "header" ? `h${r.year}` : `t${r.items.length}:${r.items[0]?.id}`);
    let from = 0;
    if (prev.columns === columnsPerRow && prev.cell === cellSize && prev.rows.length > 0 && rows.length >= prev.rows.length) {
      const keep = prev.rows.length - 1;
      let same = true;
      for (let i = 0; i < keep; i++) {
        if (rowKey(prev.rows[i]) !== rowKey(rows[i])) { same = false; break; }
      }
      if (same) from = keep;
    }
    listRef.current?.resetAfterIndex(from, true);
  }, [rows, columnsPerRow, cellSize]);

  // Ask for the next page while about three screens of rows are still
  // unseen (at least 15 rows), so it has usually arrived before the user
  // reaches the bottom. Paging also runs in year-jump mode.
  const visibleRowCount = Math.max(1, Math.ceil(containerHeight / rowHeight)); // real row height
  const prefetchRows = Math.max(15, visibleRowCount * 3);

  // Last visible row index from the list (onItemsRendered), so the check can also
  // run when a page arrives (the visible range does not change then, so
  // onItemsRendered does not fire) and keep the prefetch buffer full.
  const lastVisibleStopRef = useRef(0);

  const maybeLoadMore = useCallback((visibleStopIndex) => {
    if (loadingRef.current || loading) return;
    if (items.length >= total) return;
    if (visibleStopIndex >= rows.length - prefetchRows) {
      const next = page + 1;
      setPage(next);
      loadPage(next);
    }
  }, [rows.length, page, loading, items.length, total, loadPage, prefetchRows]);

  const handleItemsRendered = useCallback(({ visibleStopIndex }) => {
    lastVisibleStopRef.current = visibleStopIndex;
    maybeLoadMore(visibleStopIndex);
  }, [maybeLoadMore]);

  // re-check after each page lands, until the prefetch buffer is full.
  useEffect(() => {
    if (items.length > 0) maybeLoadMore(lastVisibleStopRef.current);
  }, [items.length, loading, maybeLoadMore]);

  const jumpToYear = async (year) => {
    // the year jump is page 1 of the year through loadPage; scrolling
    // then loads the rest of that year, PAGE_SIZE files at a time.
    jumpYearRef.current = year;
    setJumpTargetYear(year);
    setPage(1);
    const data = await loadPage(1, true, year);
    if (data) {
      requestAnimationFrame(() => {
        listRef.current?.scrollToItem(0, "start");
      });
    }
  };

  const clearYearJump = () => {
    // clear the ref at once so this load is for all years.
    jumpYearRef.current = null;
    setJumpTargetYear(null);
    setPage(1);
    loadPage(1, true, null);
  };

  const handleDeleteFromLightbox = async (id) => {
    await deleteMedia(id);
    setItems((prev) => prev.filter((i) => i.id !== id));
    closeLightbox();
  };

  const handleQuickDelete = async (e, id) => {
    e.stopPropagation();
    if (!window.confirm("Remove this file from the repository?\n\nIt moves to the Bin rather than being deleted immediately — restore it there if this was a mistake. Anything left in the Bin is automatically removed after 30 days.")) {
      return;
    }
    setDeletingIds((s) => ({ ...s, [id]: true }));
    try {
      await deleteMedia(id);
      setItems((prev) => prev.filter((i) => i.id !== id));
      setTotal((t) => Math.max(0, t - 1));
    } catch (err) {
      window.alert("Failed to delete: " + err.message);
    } finally {
      setDeletingIds((s) => {
        const copy = { ...s };
        delete copy[id];
        return copy;
      });
    }
  };

  const handleSetSlideshowStart = (e, id) => {
    e.stopPropagation();
    setSlideshowStartId((current) => (current === id ? null : id));
  };

  const memorySelectedIdSet = useMemo(
    () => new Set(memorySelectedItems.map((i) => i.id)),
    [memorySelectedItems]
  );

  // ---------- select mode for bulk edit ----------
  // Selection = explicit ids + "everything matching" (all = the current
  // filter/year; years = whole years picked from a year header) - excluded
  // ids. "Everything matching" is resolved by the server, so it covers files
  // that are not loaded yet. Cleared whenever the filter or year changes.
  const EMPTY_SEL = { ids: new Set(), all: false, years: new Set(), excluded: new Set() };
  const [selectMode, setSelectMode] = useState(false);
  const [sel, setSel] = useState(EMPTY_SEL);
  const [selCount, setSelCount] = useState(0);
  const [undoToast, setUndoToast] = useState(null);
  const selAnchorRef = useRef(null);
  const clearSelection = () => { setSel(EMPTY_SEL); selAnchorRef.current = null; };
  useEffect(() => { clearSelection(); }, [filters, jumpTargetYear]); // eslint-disable-line react-hooks/exhaustive-deps
  const itemYear = (it) => (it.true_datetime ? it.true_datetime.slice(0, 4) : "Unknown");
  const inGroup = (it, s = sel) => s.all || s.years.has(itemYear(it));
  const isBulkSelected = (it, s = sel) => !s.excluded.has(it.id) && (s.ids.has(it.id) || inGroup(it, s));

  const withItemsSelected = (s, list, on) => {
    const ids = new Set(s.ids); const excluded = new Set(s.excluded);
    list.forEach((it) => {
      if (on) { excluded.delete(it.id); if (!inGroup(it, s)) ids.add(it.id); }
      else { ids.delete(it.id); if (inGroup(it, s)) excluded.add(it.id); }
    });
    return { ...s, ids, excluded };
  };

  const handleSelectClick = (e, item) => {
    if (e.shiftKey && selAnchorRef.current != null) {
      const a = sortedFlatItems.findIndex((i) => i.id === selAnchorRef.current);
      const b = sortedFlatItems.findIndex((i) => i.id === item.id);
      if (a >= 0 && b >= 0) {
        const range = sortedFlatItems.slice(Math.min(a, b), Math.max(a, b) + 1);
        setSel((s) => withItemsSelected(s, range, true));
        return;
      }
    }
    selAnchorRef.current = item.id;
    setSel((s) => withItemsSelected(s, [item], !isBulkSelected(item, s)));
  };

  const groupFor = (year) => ({
    persons: filters.persons, locations: filters.locations, events: filters.events || [],
    q: filters.q || null, start_date: filters.start_date || null, end_date: filters.end_date || null,
    person_logic: filters.person_logic || "and", year: year || null,
    no_location: !!filters.no_location,
  });
  const buildSelection = useCallback(() => ({
    file_ids: [...sel.ids],
    groups: sel.all ? [groupFor(jumpTargetYear)] : [...sel.years].map((y) => groupFor(y)),
    exclude_ids: [...sel.excluded],
  }), [sel, filters, jumpTargetYear]); // eslint-disable-line react-hooks/exhaustive-deps

  // Count: local for explicit ids; asked from the server when groups are involved.
  useEffect(() => {
    if (!sel.all && sel.years.size === 0) { setSelCount(sel.ids.size); return; }
    setSelCount(null);
    const t = setTimeout(() => {
      bulkPreview({ ...buildSelection(), kind: "date", value: "" })
        .then((r) => setSelCount(r.count)).catch(() => setSelCount(null));
    }, 200);
    return () => clearTimeout(t);
  }, [sel, buildSelection]);

  const leaveSelectMode = () => { setSelectMode(false); clearSelection(); };
  useEffect(() => {
    if (!selectMode) return undefined;
    const onKey = (e) => { if (e.key === "Escape" && !document.querySelector(".bulk-edit-overlay")) leaveSelectMode(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectMode]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleBulkApplied = (res, kind) => {
    clearSelection();
    setUndoToast({ batchId: res.batch_id, count: res.count, kind });
    setPage(1);
    loadPage(1, true); // dates move files; reload from the top
  };
  const handleUndo = async () => {
    if (!undoToast) return;
    try { await undoEdit(undoToast.batchId); } catch (e) { /* shown as already undone */ }
    setUndoToast(null);
    setPage(1);
    loadPage(1, true);
  };

  // Drag rectangle: starts after a 6 px move from a mouse-down inside the
  // list; hit-tests the thumbnails currently rendered (the list is
  // virtualised), keeps every cell touched while scrolling, and scrolls the
  // list when the pointer is near its top or bottom edge.
  const dragRef = useRef(null);
  const suppressClickRef = useRef(false);
  const [dragRect, setDragRect] = useState(null);
  const updateDrag = (clientX, clientY) => {
    const d = dragRef.current; const outer = outerRef.current;
    if (!d || !outer) return;
    const box = outer.getBoundingClientRect();
    const curY = clientY - box.top + outer.scrollTop;
    const top = Math.min(d.startY, curY), bottom = Math.max(d.startY, curY);
    const left = Math.min(d.startX, clientX), right = Math.max(d.startX, clientX);
    outer.querySelectorAll(".thumb-cell[data-id]").forEach((el) => {
      const r = el.getBoundingClientRect();
      const ct = r.top - box.top + outer.scrollTop, cb = r.bottom - box.top + outer.scrollTop;
      if (r.right >= left && r.left <= right && cb >= top && ct <= bottom) d.hits.add(Number(el.dataset.id));
    });
    const visTop = Math.max(box.top, top - outer.scrollTop + box.top);
    const visBottom = Math.min(box.bottom, bottom - outer.scrollTop + box.top);
    setDragRect({ left, top: visTop, width: right - left, height: Math.max(0, visBottom - visTop) });
    const hitItems = sortedFlatItems.filter((i) => d.hits.has(i.id));
    setSel(withItemsSelected(d.base, hitItems, true));
  };
  const handleDragMouseDown = (e) => {
    if (!selectMode || e.button !== 0 || !outerRef.current) return;
    if (e.target.closest("button, video, input, select")) return;
    const box = outerRef.current.getBoundingClientRect();
    if (e.clientX > box.right - 14) return; // the scroll bar
    dragRef.current = {
      startX: e.clientX, startY: e.clientY - box.top + outerRef.current.scrollTop, downX: e.clientX, downY: e.clientY,
      active: false, hits: new Set(), base: (e.ctrlKey || e.metaKey) ? sel : EMPTY_SEL, lastX: e.clientX, lastY: e.clientY,
    };
    const onMove = (ev) => {
      const d = dragRef.current; if (!d) return;
      d.lastX = ev.clientX; d.lastY = ev.clientY;
      if (!d.active && Math.hypot(ev.clientX - d.downX, ev.clientY - d.downY) < 6) return;
      d.active = true;
      ev.preventDefault();
      updateDrag(ev.clientX, ev.clientY);
    };
    const timer = setInterval(() => {
      const d = dragRef.current; const outer = outerRef.current;
      if (!d || !d.active || !outer) return;
      const box2 = outer.getBoundingClientRect();
      if (d.lastY > box2.bottom - 40) outer.scrollTop += 24;
      else if (d.lastY < box2.top + 40) outer.scrollTop -= 24;
      else return;
      updateDrag(d.lastX, d.lastY);
    }, 50);
    const onUp = () => {
      clearInterval(timer);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      // The click that ends a drag (if it lands on a cell) must not toggle it;
      // cleared on the next tick so a drag ending outside a cell cannot
      // swallow the user's next real click.
      if (dragRef.current && dragRef.current.active) {
        suppressClickRef.current = true;
        setTimeout(() => { suppressClickRef.current = false; }, 0);
      }
      dragRef.current = null;
      setDragRect(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const currentIndex = sortedFlatItems.findIndex((i) => i.id === lightboxId);
  const currentItem = currentIndex >= 0 ? sortedFlatItems[currentIndex] : null;

  // App's "Back to photo": reopen the photo the user left from. The Gallery stayed mounted, so the
  // item is still in the loaded list; if it is not (filter changed, photo deleted) nothing opens.
  useEffect(() => {
    if (reopenVersion > 0 && reopenFileId != null && sortedFlatItems.some((i) => i.id === reopenFileId)) {
      setLightboxId(reopenFileId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reopenVersion]);

  const goToPrev = () => {
    if (currentIndex > 0) setLightboxId(sortedFlatItems[currentIndex - 1].id);
  };
  const goToNext = () => {
    if (currentIndex >= 0 && currentIndex < sortedFlatItems.length - 1) {
      setLightboxId(sortedFlatItems[currentIndex + 1].id);
    }
  };

  const getRowHeight = (index) => {
    const row = rows[index];
    // thumbnail rows are as tall as the stretched cells.
    if (!row) return rowHeight;
    return row.type === "header" ? YEAR_HEADER_HEIGHT : rowHeight;
  };

  const Row = ({ index, style }) => {
    const row = rows[index];
    if (!row) return <div style={style} />;

    if (row.type === "header") {
      return (
        <div style={style} className="year-header-virtual">
          {row.year}
          {/* select every file of this year that matches the current search */}
          {selectMode && row.year !== "Unknown" && !sel.all && (
            <button
              className="year-select-btn"
              onClick={() => setSel((s) => {
                const years = new Set(s.years);
                if (years.has(row.year)) years.delete(row.year); else years.add(row.year);
                return { ...s, years };
              })}
            >
              {sel.years.has(row.year) ? `Unselect ${row.year}` : `Select all of ${row.year}`}
            </button>
          )}
        </div>
      );
    }

    return (
      <div style={style} className="thumb-row">
        {row.items.map((item) => {
          const isDeleting = !!deletingIds[item.id];
          const isSelected = memorySelectedIdSet.has(item.id);
          const isBulk = selectMode && isBulkSelected(item);
          return (
            <div
              key={item.id}
              className={
                "thumb-cell"
                + (isDeleting ? " thumb-cell-deleting" : "")
                + (slideshowStartId === item.id ? " thumb-cell-slideshow-start" : "")
                + (isSelected ? " thumb-cell-memory-selected" : "")
                + (isBulk ? " thumb-cell-bulk-selected" : "")
                + (item.layer_count > 0 ? " thumb-cell-layered" : "")
              }
              data-id={item.id} /* drag-rectangle hit test */
              style={{ width: cellSize, height: cellSize }} /* stretched to fill the row */
              onClick={(e) => {
                if (isDeleting) return;
                // in select mode a click (Shift = range) selects; a click that ends a drag is ignored.
                if (suppressClickRef.current) { suppressClickRef.current = false; return; }
                if (selectMode) { handleSelectClick(e, item); return; }
                if (memorySelectionActive) {
                  onToggleMemorySelectItem?.({ id: item.id, file_type: item.file_type });
                } else {
                  setLightboxId(item.id);
                }
              }}
            >
              {inlinePlayingId === item.id ? (
                <InlineVideo item={item} onEnded={() => setInlinePlayingId(null)}  />
              ) : (
                <img src={thumbnailUrl(item.id, item.shown_layer_id)} loading="lazy" alt="" draggable={!selectMode} />
              )}
              {/* original + enhanced versions under one tile */}
              {item.layer_count > 0 && (
                <span className="thumb-layers-badge" title={`Original + ${item.layer_count} enhanced version${item.layer_count === 1 ? "" : "s"}: click to see them`}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round"><path d="M12 3 2 8l10 5 10-5-10-5z" /><path d="m2 13 10 5 10-5" /><path d="m2 17.5 10 5 10-5" opacity=".6" /></svg>
                  {item.layer_count + 1}
                </span>
              )}
              {item.file_type === "video" && inlinePlayingId !== item.id && (
                <button
                  className="video-badge video-badge-play"
                  title="Play here"
                  onClick={(e) => { e.stopPropagation(); setInlinePlayingId(item.id); }}
                >
                  ▶
                </button>
              )}

              {/* select mode shows a check circle instead of delete/pin */}
              {selectMode ? (
                <div className={"thumb-bulk-mark" + (isBulk ? " thumb-bulk-mark-active" : "")}>{isBulk ? "✓" : ""}</div>
              ) : memorySelectionActive ? (
                <div className={"thumb-memory-select-mark" + (isSelected ? " thumb-memory-select-mark-active" : "")}>
                  {isSelected ? "✓" : ""}
                </div>
              ) : (
                <>
                  <button
                    className="thumb-delete-btn"
                    title="Remove from repository"
                    disabled={isDeleting}
                    onClick={(e) => handleQuickDelete(e, item.id)}
                  >
                    {isDeleting ? "…" : "🗑"}
                  </button>

                  <button
                    className={"thumb-slideshow-start-btn" + (slideshowStartId === item.id ? " thumb-slideshow-start-btn-active" : "")}
                    title={slideshowStartId === item.id ? "Slideshow will start here -- click to unset" : "Start slideshow from this photo"}
                    onClick={(e) => handleSetSlideshowStart(e, item.id)}
                  >
                    📌
                  </button>
                </>
              )}

              {showThumbnailTags && (
                <div className="thumb-tags">
                  {item.location_text && <span className="tag">{item.location_text}</span>}
                  {(item.persons || []).map((p) => (
                    <span key={p.id} className="tag person-tag">{p.name}</span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  const hasActiveFilters =
    filters.persons.length > 0 ||
    filters.locations.length > 0 ||
    (filters.events || []).length > 0 ||
    (filters.q && filters.q.length > 0) ||
    filters.start_date ||
    filters.end_date ||
    filters.no_location; // "No photos match" instead of "nothing indexed"

  if (error) {
    return (
      <div style={{ padding: 20, color: "#f88" }}>
        <h3>Failed to load gallery</h3>
        <p>{error}</p>
        <p>Check that the backend is running at http://localhost:8000</p>
      </div>
    );
  }

  return (
    <div className={"gallery-wrapper" + (selectMode ? " gallery-select-mode" : "") }>
      {/* the banner shows the address only with "Show IP address" on; otherwise it only offers the QR code */}
      {networkInfo && networkInfo.lan_ip && !networkBannerDismissed && (showIp || phoneQrOn) && (
        <div className="lan-access-banner">
          {!showIp && <span>📶 Connect the PixKul phone app on the same WiFi by scanning the QR code.</span>}
          {showIp && <span>
            📶 On the same WiFi? Open{" "}
            <strong>http://{networkInfo.lan_ip}:{networkInfo.port}</strong> on a
            phone or another computer.
            {networkInfo.hostname && (
              <>
                {" "}If that address ever stops working (routers can hand out a
                different one over time), try{" "}
                <strong>http://{networkInfo.hostname}.local:{networkInfo.port}</strong>{" "}
                instead -- it stays the same regardless.
              </>
            )}
          </span>}
          {/* QR code for the phone app */}
          {phoneQrOn && (
            <button className="lan-copy-btn" onClick={() => setShowPhoneQr((v) => !v)}>
              {showPhoneQr ? "Hide QR code" : "Show QR code"}
            </button>
          )}
          {showIp && <button
            className="lan-copy-btn"
            onClick={() => {
              const url = `http://${networkInfo.lan_ip}:${networkInfo.port}`;
              if (navigator.clipboard && window.isSecureContext) {
                navigator.clipboard.writeText(url);
              } else {
                // navigator.clipboard needs a "secure context" (HTTPS,
                // or localhost specifically) -- accessing PixKul from
                // a phone via this exact LAN-IP-over-HTTP address is
                // the one case where it's commonly unavailable, which
                // is exactly this banner's main use case. Fall back to
                // the older selection-based copy method instead.
                const temp = document.createElement("textarea");
                temp.value = url;
                temp.style.position = "fixed";
                temp.style.opacity = "0";
                document.body.appendChild(temp);
                temp.focus();
                temp.select();
                try { document.execCommand("copy"); } catch (e) { /* ignore */ }
                document.body.removeChild(temp);
              }
              setNetworkCopied(true);
              setTimeout(() => setNetworkCopied(false), 1500);
            }}
          >
            {networkCopied ? "Copied ✓" : "Copy"}
          </button>} {/* Copy only with Show IP address on */}
          <button className="lan-dismiss-btn" onClick={() => setNetworkBannerDismissed(true)}>✕</button>
        </div>
      )}
      {/* the QR code under the banner while "Show QR code" is pressed */}
      {phoneQrOn && showPhoneQr && networkInfo && networkInfo.lan_ip && !networkBannerDismissed && (
        <div className="lan-access-banner" style={{ display: "block" }}>
          <PhoneQrCode showAddress={showIp} />
        </div>
      )}
      {summary && (
        <div className="gallery-summary-bar">
          <span>{summary.photo_count.toLocaleString()} photo{summary.photo_count === 1 ? "" : "s"}</span>
          <span>{summary.video_count.toLocaleString()} video{summary.video_count === 1 ? "" : "s"}</span>
          <span>{summary.named_person_count.toLocaleString()} {summary.named_person_count === 1 ? "person" : "people"} tagged</span>
        </div>
      )}
      {memorySelectionActive && (
        <div className="memory-selection-banner">
          <span>
            Selecting photos &amp; videos for your memory --
            click any thumbnail to add or remove it.
            {" "}<strong>{memorySelectedItems.length} selected</strong>
          </span>
          <button className="memory-selection-done-btn" onClick={() => onFinishMemorySelection?.()}>
            ✓ Done -- Back to Memory Configurator
          </button>
        </div>
      )}
      <div className="gallery-toolbar">
        {!showSmartQuery && (
          <SearchBar
            key={externalFilterVersion}
            initialFilters={filters}
            allowEventSearch /* *event* search is Gallery-only */
            onSearch={(f) => { setJumpTargetYear(null); setFilters({ ...f, no_location: filters.no_location }); /* keep the No location toggle */ }}
          />
        )}
        <button
          className={"smart-query-toggle" + (showSmartQuery ? " active" : "")}
          onClick={() => setShowSmartQuery((s) => !s)}
        >
          <span className="toolbar-btn-icon">🔎</span>
          <span className="toolbar-btn-label">Smart Query</span>
        </button>
        {/* select mode for bulk date / location / event (not while picking for a memory) */}
        {!memorySelectionActive && !showSmartQuery && (
          <button
            className={"smart-query-toggle" + (selectMode ? " active" : "")}
            title="Select photos and videos to change their date, location or event together"
            onClick={() => (selectMode ? leaveSelectMode() : setSelectMode(true))}
          >
            <span className="toolbar-btn-icon">☑</span>
            <span className="toolbar-btn-label">{selectMode ? "Selecting" : "Select"}</span>
          </button>
        )}
        {selectMode && total > 0 && !sel.all && (
          <button className="slideshow-start-toggle" onClick={() => setSel({ ...EMPTY_SEL, all: true })}>
            <span className="toolbar-btn-label">Select all {total.toLocaleString()} matching</span>
          </button>
        )}
        {/* files without a location (replaces the Locations tab's list) */}
        {!showSmartQuery && (
          <button
            className={"smart-query-toggle" + (filters.no_location ? " active" : "")}
            title="Show only photos and videos without a location"
            onClick={() => { setJumpTargetYear(null); setFilters((f) => ({ ...f, no_location: !f.no_location })); }}
          >
            <span className="toolbar-btn-icon">📍</span>
            <span className="toolbar-btn-label">{filters.no_location ? "No location ✓" : "No location"}</span>
          </button>
        )}
        <button className="slideshow-start-toggle" onClick={() => setShowSlideshow(true)}>
          <span className="toolbar-btn-icon">▶</span>
          <span className="toolbar-btn-label">Slideshow</span>
        </button>
        <input
          ref={uploadInputRef}
          type="file"
          multiple
          accept="image/*,video/*"
          style={{ display: "none" }}
          onChange={handleFilesSelected}
        />
        <button
          className="upload-toggle"
          disabled={uploadBusy}
          onClick={() => uploadInputRef.current?.click()}
          title="Upload photos or videos from this device -- copies them in, your originals here are never touched or deleted. Note: mobile browser uploads may arrive without GPS location (the phone's OS strips it before the browser can read the file)."
        >
          <span className="toolbar-btn-icon">{uploadBusy ? "…" : "📤"}</span>
          <span className="toolbar-btn-label">{uploadBusy ? "Uploading..." : "Upload"}</span>
        </button>
        {onOpenBin && (
          <button className="bin-toggle" onClick={onOpenBin} title="View deleted photos and videos -- restore one, or remove it permanently">
            <span className="toolbar-btn-icon">🗑️</span>
            <span className="toolbar-btn-label">Bin</span>
          </button>
        )}
      </div>

      {uploadResult && (
        <div className="upload-result-banner">
          {/* the note below points to the Gallery's No location filter, not the removed Locations tab */}
          {uploadResult.saved.length > 0 && (
            <span className="upload-result-ok">
              ✓ {uploadResult.saved.length} file{uploadResult.saved.length === 1 ? "" : "s"} uploaded --
              processing started, they'll appear here shortly. Note: photos uploaded
              from a phone's browser this way may arrive without GPS location, even
              if the original clearly has it -- this is the phone's own operating
              system stripping it before the browser can read the file, not
              something PixKul can read around. Add a location from the Gallery
              (📍 No location, then ☑ Select and Set location) if needed.
            </span>
          )}
          {/* Re-uploads that were not added again, or brought back from the Bin. */}
          {(uploadResult.results || []).some((r) => r.status === "already_in_library") && (
            <span className="upload-result-ok">
              {uploadResult.results.filter((r) => r.status === "already_in_library").length} already in your library (not added again).
            </span>
          )}
          {(uploadResult.results || []).some((r) => r.status === "restored_from_bin") && (
            <span className="upload-result-ok">
              ✓ {uploadResult.results.filter((r) => r.status === "restored_from_bin").length} restored from the Bin, with their tags and faces.
            </span>
          )}
          {uploadResult.rejected.length > 0 && (
            <span className="upload-result-error">
              {uploadResult.rejected.map((r, i) => (
                <span key={i}>{r.filename ? `${r.filename}: ` : ""}{r.reason}</span>
              ))}
            </span>
          )}
          <button className="upload-result-dismiss" onClick={() => setUploadResult(null)}>✕</button>
        </div>
      )}

      {showSmartQuery && (
        <SmartQueryPanel onViewInGallery={handleSmartQueryViewInGallery} />
      )}

      {!showSmartQuery && (
        <>
          {jumpTargetYear && (
            <div className="year-jump-banner">
              Showing only <strong>{jumpTargetYear}</strong>.
              <button onClick={clearYearJump}>Show all years</button>
            </div>
          )}

          <div className="gallery-body">
            {/* mouse-down starts the drag rectangle in select mode */}
            <div className="gallery-scroll" ref={setScrollContainerRef} onMouseDown={handleDragMouseDown}>
              {!loading && items.length === 0 && (
                <div style={{ padding: 40, textAlign: "center", color: "#888" }}>
                  {hasActiveFilters || jumpTargetYear ? (
                    <>
                      <h3>No photos match your search.</h3>
                      <p>Try removing a filter or widening the date range.</p>
                    </>
                  ) : (
                    <>
                      <h3>No photos or videos indexed yet.</h3>
                      <p>Run <code>python manage.py run</code> to process your files.</p>
                    </>
                  )}
                </div>
              )}

              {items.length > 0 && (
                <List
                  ref={listRef}
                  outerRef={outerRef}
                  // scroll bar always shown, so its width (and the cell size) never flips.
                  style={FINE_POINTER ? { overflowY: "scroll" } : undefined /* touch: browser default */}
                  height={containerHeight}
                  width={containerWidth}
                  itemCount={rows.length}
                  itemSize={getRowHeight}
                  onItemsRendered={handleItemsRendered}
                  overscanCount={4}
                >
                  {Row}
                </List>
              )}

              {loading && <div className="loading">Loading...</div>}
            </div>
            <TimelineScrubber timeline={timeline} onJump={jumpToYear} />
          </div>
        </>
      )}

      {currentItem && (
        <Lightbox
          item={currentItem}
          onClose={closeLightbox}
          onPrev={goToPrev}
          onNext={goToNext}
          onDelete={handleDeleteFromLightbox}
          // remember which photo the click came from and close the viewer directly (no
          // history.back(): the viewer is about to be left; App brings the photo back via reopenVersion).
          onViewPerson={(personId) => {
            const fileId = lightboxId;
            setLightboxId(null);
            if (onViewPerson) onViewPerson(personId, { fileId });
          }}
          onFacesChanged={(fileId, tags) =>
            setItems((prev) => prev.map((i) => (i.id === fileId ? { ...i, persons: tags } : i)))
          }
          onDateChanged={(fileId, newDate) =>
            setItems((prev) => prev.map((i) => (i.id === fileId ? { ...i, true_datetime: newDate } : i)))
          }
          onLocationChanged={(fileId, newLocation) =>
            setItems((prev) => prev.map((i) => (i.id === fileId ? { ...i, location_text: newLocation } : i)))
          }
          // passing this shows the event-name tag in this Lightbox.
          onLayersChanged={(fileId, l) =>
            setItems((prev) => prev.map((i) => (i.id === fileId ? { ...i, ...l } : i)))
          }
          onEventChanged={(fileId, newEvent) =>
            setItems((prev) => prev.map((i) => (i.id === fileId ? { ...i, event_text: newEvent } : i)))
          }
        />
      )}

      {/* drag rectangle, bulk bar and undo toast */}
      {dragRect && <div className="drag-select-rect" style={dragRect} />}
      {selectMode && (
        <BulkEditBar
          count={selCount}
          buildSelection={buildSelection}
          onApplied={handleBulkApplied}
          onClear={clearSelection}
          onDone={leaveSelectMode}
        />
      )}
      {undoToast && (
        <div className="bulk-undo-toast">
          <span>Changed {undoToast.count.toLocaleString()} file(s).</span>
          <button onClick={handleUndo}>Undo</button>
          <button onClick={() => setUndoToast(null)}>✕</button>
        </div>
      )}

      {showSlideshow && (
        <SlideshowView
          filters={filters}
          startFileId={slideshowStartId}
          onClose={() => setShowSlideshow(false)}
        />
      )}
    </div>
  );
}
