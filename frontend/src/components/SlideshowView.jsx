import { useState, useEffect, useRef, useCallback } from "react";
import { fetchGallery, fetchGalleryPosition, fetchSlideshowDuration, mediaUrl, slideshowMusicUrl } from "../api";
import { usePlayableVideo } from "../hooks/usePlayableVideo";

/*
  Full-screen, auto-advancing slideshow over whatever Gallery is
  currently showing (respects the active Smart Search filter) --
  starts from a user-marked photo if one was pinned, otherwise the
  first photo in the current view.

  Loading is forward-paginated from the marked photo's position
  (via /api/gallery/position), not "fetch the whole filtered set
  upfront" -- deliberate, since an unfiltered slideshow over a very
  large library could otherwise mean a very large initial payload.
  One real consequence of only loading forward: skipping backward is
  only possible within whatever's already been loaded into this
  session -- there's no fetching of earlier pages. For a slideshow
  this is a reasonable, common limitation (you don't typically need
  to rewind past where you started), not treated as a bug.

  Photos auto-advance on a timer (the Configuration tab's default,
  fetched once per session); videos play their own real duration and
  advance on their own "ended" event, never the timer. Transitions
  are a simple CSS opacity fade -- fade out, swap the slide, fade
  back in -- rather than a two-layer crossfade, for simplicity.

  Music reuses Memories' own shuffle-bag track selection via
  /api/slideshow/music, chaining to a new random track whenever the
  current one ends, for as long as the slideshow keeps playing.
*/

const PAGE_SIZE = 50;
const FADE_MS = 400;

export default function SlideshowView({ filters, startFileId, onClose }) {
  const [items, setItems] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [nextPage, setNextPage] = useState(1);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [paused, setPaused] = useState(false);
  const [duration, setDuration] = useState(4);
  const [fadedOut, setFadedOut] = useState(false);
  const [finished, setFinished] = useState(false);
  const [musicSrc, setMusicSrc] = useState(null);
  const [musicMuted, setMusicMuted] = useState(false);

  const containerRef = useRef(null);
  const videoRef = useRef(null);
  const audioRef = useRef(null);
  const timerRef = useRef(null);
  const loadingMoreRef = useRef(false);

  const currentItem = items[currentIndex] || null;
  const playable = usePlayableVideo(currentItem); // playback copy for VOB/AVI/MKV/...

  // Initial setup: the configured slide duration, the starting
  // offset (from the marked photo if one exists), and the first page
  // of items from that offset. A 404/error from the position lookup
  // (e.g. the marked photo no longer matches the current filter)
  // falls back to starting from the very first item -- not a hard
  // failure.
  useEffect(() => {
    let cancelled = false;

    async function init() {
      try {
        const durationData = await fetchSlideshowDuration();
        if (!cancelled) setDuration(durationData.seconds);
      } catch {
        // keep the built-in default
      }

      let startOffset = 0;
      if (startFileId) {
        try {
          const pos = await fetchGalleryPosition(startFileId, filters);
          startOffset = pos.offset;
        } catch {
          startOffset = 0; // fall back to the beginning
        }
      }

      const startPage = Math.floor(startOffset / PAGE_SIZE) + 1;
      const indexWithinPage = startOffset % PAGE_SIZE;

      try {
        const data = await fetchGallery({ ...filters, page: startPage, page_size: PAGE_SIZE });
        if (cancelled) return;
        setItems(data.items);
        setCurrentIndex(Math.min(indexWithinPage, Math.max(0, data.items.length - 1)));
        setHasMore(startPage * PAGE_SIZE < data.total);
        setNextPage(startPage + 1);
        setLoading(false);
      } catch (e) {
        if (!cancelled) {
          setError(e.message);
          setLoading(false);
        }
      }
    }

    init();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fullscreen on start -- this effect runs once, right after the
  // user's own click on the Slideshow button, which counts as the
  // direct user gesture browsers require for a fullscreen request.
  // Wrapped defensively: a failure here (blocked, unsupported, etc.)
  // should never stop the rest of the slideshow from working.
  useEffect(() => {
    try {
      containerRef.current?.requestFullscreen?.();
    } catch {
      // fine to just play windowed
    }
    return () => {
      try {
        if (document.fullscreenElement) document.exitFullscreen();
      } catch {
        // already gone, nothing to clean up
      }
    };
  }, []);

  const loadMoreIfNeeded = useCallback(async () => {
    if (!hasMore || loadingMoreRef.current) return;
    if (currentIndex < items.length - 5) return; // only load when getting close to the end
    loadingMoreRef.current = true;
    try {
      const data = await fetchGallery({ ...filters, page: nextPage, page_size: PAGE_SIZE });
      setItems((prev) => [...prev, ...data.items]);
      setHasMore(nextPage * PAGE_SIZE < data.total);
      setNextPage((p) => p + 1);
    } catch {
      // if loading more fails, the slideshow just ends at whatever's
      // already loaded rather than crashing
      setHasMore(false);
    } finally {
      loadingMoreRef.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentIndex, items.length, hasMore, nextPage]);

  useEffect(() => { loadMoreIfNeeded(); }, [loadMoreIfNeeded]);

  const advance = useCallback((direction) => {
    setFadedOut(true);
    setTimeout(() => {
      setCurrentIndex((i) => {
        const next = i + direction;
        if (next < 0) return i; // can't go before what's loaded
        if (next >= items.length) {
          if (!hasMore) {
            setFinished(true);
            return i;
          }
          return i; // still loading more -- loadMoreIfNeeded will catch up
        }
        return next;
      });
      setFadedOut(false);
    }, FADE_MS);
  }, [items.length, hasMore]);

  // Auto-advance timer for photos only -- videos advance on their own
  // "ended" event instead, handled separately below.
  useEffect(() => {
    if (paused || finished || loading || !currentItem) return;
    if (currentItem.file_type === "video") return;
    timerRef.current = setTimeout(() => advance(1), duration * 1000);
    return () => clearTimeout(timerRef.current);
  }, [currentItem, paused, finished, loading, duration, advance]);

  const handleVideoEnded = () => {
    if (!paused) advance(1);
  };
  // a video that cannot be converted for playback is skipped.
  useEffect(() => {
    if (playable.state === "failed") handleVideoEnded();
  }, [playable.state]); // eslint-disable-line react-hooks/exhaustive-deps

  // Music: pick a first track once loading finishes, then chain to a
  // new random one every time the current one ends, for as long as
  // the slideshow keeps running.
  useEffect(() => {
    if (!loading && !musicSrc) setMusicSrc(slideshowMusicUrl());
  }, [loading, musicSrc]);

  const handleMusicEnded = () => setMusicSrc(slideshowMusicUrl());

  useEffect(() => {
    if (paused) {
      audioRef.current?.pause();
      videoRef.current?.pause();
      return;
    }
    if (currentItem?.file_type === "video") {
      // Let the video's own audio play; pause the background music
      // so the two don't overlap.
      audioRef.current?.pause();
      videoRef.current?.play().catch(() => {});
    } else {
      // A photo slide -- resume background music.
      videoRef.current?.pause();
      audioRef.current?.play().catch(() => {});
    }
  }, [paused, currentIndex, currentItem]);

  const handleClose = () => {
    clearTimeout(timerRef.current);
    onClose();
  };

  const handleRestart = () => {
    setFinished(false);
    setCurrentIndex(0);
    setPaused(false);
  };

  if (loading) {
    return (
      <div className="slideshow-overlay" ref={containerRef}>
        <div className="slideshow-loading">Loading slideshow...</div>
        <button className="slideshow-close-btn" onClick={handleClose}>✕</button>
      </div>
    );
  }

  if (error || items.length === 0) {
    return (
      <div className="slideshow-overlay" ref={containerRef}>
        <div className="slideshow-loading">{error || "No photos or videos to show."}</div>
        <button className="slideshow-close-btn" onClick={handleClose}>✕</button>
      </div>
    );
  }

  return (
    <div className="slideshow-overlay" ref={containerRef}>
      {musicSrc && (
        <audio
          ref={audioRef}
          src={musicSrc}
          autoPlay
          muted={musicMuted}
          onEnded={handleMusicEnded}
        />
      )}

      {finished ? (
        <div className="slideshow-finished">
          <p>Slideshow finished.</p>
          <div className="slideshow-finished-actions">
            <button onClick={handleRestart}>↻ Play Again</button>
            <button onClick={handleClose}>Close</button>
          </div>
        </div>
      ) : (
        <>
          <div className={"slideshow-slide" + (fadedOut ? " slideshow-slide-faded" : "")}>
            {/* wait for a playback copy; a video that cannot be converted is skipped */}
            {currentItem.file_type === "video" ? (
              playable.src ? (
                <video
                  ref={videoRef}
                  src={playable.src}
                  autoPlay
                  onEnded={handleVideoEnded}
                />
              ) : (
                <div className="video-preparing"><span>Preparing video for playback…</span></div>
              )
            ) : (
              <img src={mediaUrl(currentItem.id)} alt="" />
            )}
          </div>

          <div className="slideshow-controls">
            <button onClick={() => advance(-1)} title="Previous">⏮</button>
            <button onClick={() => setPaused((p) => !p)} title={paused ? "Play" : "Pause"}>
              {paused ? "▶" : "⏸"}
            </button>
            <button onClick={() => advance(1)} title="Next">⏭</button>
            <button onClick={() => setMusicMuted((m) => !m)} title={musicMuted ? "Unmute music" : "Mute music"}>
              {musicMuted ? "🔇" : "🔊"}
            </button>
            <button onClick={handleClose} title="Exit slideshow">✕ Exit</button>
          </div>
        </>
      )}
    </div>
  );
}
