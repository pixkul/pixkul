import { useState, useEffect, useRef } from "react";

export default function BellNotifications({ summary, onNavigate }) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef(null);

  const needsTagging = summary?.needs_tagging || 0;
  const missingLocations = summary?.missing_locations || 0;
  const pendingDuplicates = summary?.pending_duplicates || 0;
  const total = needsTagging + missingLocations + pendingDuplicates;

  // Standard click-outside-to-close, since nothing else in the app
  // has an existing pattern for this to reuse.
  useEffect(() => {
    if (!open) return;
    const handleClick = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  const go = (tabKey) => {
    setOpen(false);
    onNavigate(tabKey);
  };

  return (
    <div className="bell-notifications" ref={containerRef}>
      <button
        className={"bell-toggle" + (total > 0 ? " bell-toggle-active" : "")}
        onClick={() => setOpen((v) => !v)}
        title="Things that need your attention"
      >
        🔔
        {total > 0 && <span className="bell-badge">{total > 99 ? "99+" : total}</span>}
      </button>
      {open && (
        <div className="bell-dropdown">
          {total === 0 ? (
            <div className="bell-empty">Nothing needs your attention right now.</div>
          ) : (
            <>
              {needsTagging > 0 && (
                <button className="bell-item" onClick={() => go("persons")}>
                  <span>{needsTagging} {needsTagging === 1 ? "person" : "people"} to tag</span>
                  <span className="bell-item-arrow">→</span>
                </button>
              )}
              {/* opens the Gallery's "No location" filter (the Locations tab is gone) */}
              {missingLocations > 0 && (
                <button className="bell-item" onClick={() => go("no-location")}>
                  <span>{missingLocations} photo{missingLocations === 1 ? "" : "s"} missing location</span>
                  <span className="bell-item-arrow">→</span>
                </button>
              )}
              {pendingDuplicates > 0 && (
                <button className="bell-item" onClick={() => go("duplicates")}>
                  <span>{pendingDuplicates} possible duplicate{pendingDuplicates === 1 ? "" : "s"}</span>
                  <span className="bell-item-arrow">→</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
