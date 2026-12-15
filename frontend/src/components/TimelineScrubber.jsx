import { useRef, useState } from "react";

export default function TimelineScrubber({ timeline, onJump }) {
  const barRef = useRef(null);
  const [hoverYear, setHoverYear] = useState(null);
  // Collapsed to a minimal tap target on mobile by default -- the full
  // year list (2026 down to 2010 or further) was eating a meaningful
  // strip of horizontal width on a narrow phone screen permanently,
  // just to be available. Same window.innerWidth>768 mobile check
  // SearchBar already uses for its own collapse-by-default behavior,
  // for consistency. Always revealed on desktop, unaffected.
  const [revealed, setRevealed] = useState(() => window.innerWidth > 768);

  const uniqueYears = [...new Set((timeline || []).map((t) => t.year))].sort(
    (a, b) => b.localeCompare(a)
  );

  if (!revealed) {
    return (
      <div className="timeline-scrubber timeline-scrubber-collapsed" onClick={() => setRevealed(true)}>
        <span className="timeline-scrubber-collapsed-hint">⋮</span>
      </div>
    );
  }

  return (
    <div className="timeline-scrubber" ref={barRef}>
      {uniqueYears.map((year) => (
        <div
          key={year}
          className={`timeline-year-label ${hoverYear === year ? "timeline-year-hover" : ""}`}
          onMouseEnter={() => setHoverYear(year)}
          onMouseLeave={() => setHoverYear(null)}
          onClick={() => {
            onJump(year);
            if (window.innerWidth <= 768) setRevealed(false);
          }}
        >
          {year}
        </div>
      ))}
    </div>
  );
}
