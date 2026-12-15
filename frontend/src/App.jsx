import { useState, useEffect } from "react";
import Gallery from "./components/Gallery";
import PersonLabel from "./components/PersonLabel";
import Memories from "./components/Memories";
import DuplicateReview from "./components/DuplicateReview";
import ConfigurationTab from "./components/ConfigurationTab";
import HostUnreachable from "./components/HostUnreachable";
import WorldMapView from "./components/WorldMapView";
import BinTab from "./components/BinTab";
import BellNotifications from "./components/BellNotifications";
import { fetchNotificationsSummary, onConnectivityChange } from "./api";
import { useTabHistory } from "./hooks/useTabHistory";

export default function App() {
  const [tab, setTab] = useState("gallery");
  useTabHistory(tab, setTab);
  const [notifications, setNotifications] = useState({
    needs_tagging: 0, missing_locations: 0, pending_duplicates: 0,
  });

  // Lets other tabs (currently: Persons, via the 🖼️ icon) push a
  // pre-built filter into Gallery and jump straight to it.
  // galleryFilterVersion is a counter, not a boolean -- it must
  // change on every request, even repeat clicks of the same person,
  // so Gallery's effect (keyed on this value) reliably fires each time.
  const [galleryFilter, setGalleryFilter] = useState(null);
  const [galleryFilterVersion, setGalleryFilterVersion] = useState(0);

  // Same pattern, reversed direction: lets Gallery's Lightbox push a
  // specific person into view on the Persons tab (clicking a person
  // tag on a photo -> jump to that person's relationship info).
  const [personFocusId, setPersonFocusId] = useState(null);
  const [personFocusVersion, setPersonFocusVersion] = useState(0);

  // The Memory Configurator: Memories' "start configurator" action
  // switches to Gallery in selection mode; Gallery's "Done" button
  // switches back. Deliberately NOT auto-cleared on tab change like
  // galleryFilter/personFocusId above -- this is a built-up queue, not
  // a one-time navigation instruction, and needs to survive the round
  // trip to Gallery and back (and any number of repeat trips to add
  // more items) rather than being consumed and forgotten.
  const [memorySelectionActive, setMemorySelectionActive] = useState(false);
  const [memorySelectedItems, setMemorySelectedItems] = useState([]);

  // Global connection-loss detection -- api.js's wrapped window.fetch
  // notifies this on every request, from any tab, any component.
  // Rendered as an overlay ON TOP of whatever's currently showing
  // (not a replacement), so the underlying tab's state is exactly as
  // it was once reconnected -- no reload, nothing lost.
  const [serverUnreachable, setServerUnreachable] = useState(false);
  useEffect(() => {
    return onConnectivityChange((reachable) => setServerUnreachable(!reachable));
  }, []);

  const refreshNotifications = () => {
    fetchNotificationsSummary().then(setNotifications).catch(() => {});
  };

  useEffect(() => {
    refreshNotifications();
    const interval = setInterval(refreshNotifications, 15000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    // the Locations tab is gone; its list is the Gallery's "No location" filter.
    if (tab === "duplicates" || tab === "persons" || tab === "gallery") {
      const t = setTimeout(refreshNotifications, 500);
      return () => clearTimeout(t);
    }
  }, [tab]);

  // "How to get back" entries, newest last. An entry is
  // { tab: "gallery" | "map", fileId?: photo to reopen, label: text of the Back button }.
  const [returnStack, setReturnStack] = useState([]);
  const [galleryReopen, setGalleryReopen] = useState({ id: null, version: 0 });
  const pushReturn = (entry) => setReturnStack((s) => [...s, entry].slice(-10));
  const goBack = () => {
    const entry = returnStack[returnStack.length - 1];
    if (!entry) return;
    setReturnStack((s) => s.slice(0, -1));
    setTab(entry.tab);
    if (entry.fileId != null) setGalleryReopen((r) => ({ id: entry.fileId, version: r.version + 1 }));
  };
  // Gallery and Map stay mounted (hidden) while a stack entry refers to them, so their own state
  // (scroll position, open filters, map zoom/centre/search) is still there when the user comes back.
  const mountGallery = tab === "gallery" || returnStack.some((e) => e.tab === "gallery");
  const mountMap = tab === "map" || returnStack.some((e) => e.tab === "map");
  const topReturn = returnStack[returnStack.length - 1];

  const viewInGallery = (filterPatch) => {
    // leaving the Map for the Gallery (a pin was clicked): remember the map.
    if (tab === "map") pushReturn({ tab: "map", label: "map" });
    setGalleryFilter(filterPatch);
    setGalleryFilterVersion((v) => v + 1);
    setTab("gallery");
  };

  const openBin = () => setTab("bin");
  const closeBin = () => setTab("gallery");

  const viewPersonInGallery = (personName) => {
    if (!personName) return;
    viewInGallery({ persons: [personName] });
  };

  // origin = { fileId } when the click came from a photo in the Gallery viewer: remember that photo.
  const viewPersonRelationships = (personId, origin) => {
    if (!personId) return;
    if (origin && origin.fileId != null) pushReturn({ tab: "gallery", fileId: origin.fileId, label: "photo" });
    setPersonFocusId(personId);
    setPersonFocusVersion((v) => v + 1);
    setTab("persons");
  };

  const startMemorySelection = () => {
    setMemorySelectionActive(true);
    setTab("gallery");
  };

  const toggleMemorySelectItem = (item) => {
    setMemorySelectedItems((prev) => {
      const exists = prev.some((i) => i.id === item.id);
      if (exists) return prev.filter((i) => i.id !== item.id);
      return [...prev, { id: item.id, file_type: item.file_type }];
    });
  };

  const finishMemorySelection = () => {
    setMemorySelectionActive(false);
    setTab("memories");
  };

  const clearMemorySelection = () => {
    setMemorySelectedItems([]);
    setMemorySelectionActive(false);
  };

  // Once the user navigates away from Gallery, treat galleryFilter as
  // "consumed" -- Gallery already applied it (via its lazy-init on
  // mount, or the externalFilterVersion effect) by the time they leave.
  // Without this, galleryFilter stays sitting in App's state forever
  // after being set once: since Gallery fully unmounts/remounts on
  // every tab switch, clearing the filter INSIDE Gallery only resets
  // Gallery's own local state -- the next fresh mount (e.g. just
  // clicking the Gallery tab directly, with no new "View in Gallery"
  // request) would lazy-init from this same stale value all over
  // again, silently re-applying a filter the user had already cleared.
  useEffect(() => {
    if (tab !== "gallery" && galleryFilter !== null) {
      setGalleryFilter(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  // Same reasoning as galleryFilter above -- PersonLabel fully
  // unmounts/remounts on tab switch too, so this needs to be
  // explicitly cleared once consumed, or a later plain visit to
  // Persons would silently re-scroll to a stale target.
  useEffect(() => {
    if (tab !== "persons" && personFocusId !== null) {
      setPersonFocusId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const tabs = [
    { key: "gallery", icon: "🖼️", label: "Gallery" },
    { key: "persons", icon: "👥", label: "Persons" },
    { key: "map", icon: "🗺️", label: "Map" },
    { key: "duplicates", icon: "🗂️", label: "Duplicates", count: notifications.pending_duplicates },
    { key: "memories", icon: "🎞️", label: "Memories" },
    { key: "config", icon: "⚙", label: "Configuration" },
  ];

  return (
    <div className="app">
      {serverUnreachable && (
        <HostUnreachable onReconnected={() => setServerUnreachable(false)} />
      )}
      <nav className="tabs">
        <div className="app-brand">
          <img src="/icon-192.png" alt="" className="app-logo" />
          <span className="app-brand-name">PixKul</span>
        </div>
        {/* shown only while a return is pending (hidden when the stack is empty). */}
        {topReturn && (
          <button className="nav-back-btn" onClick={goBack} title="Go back to where you were">
            ← Back to {topReturn.label}
          </button>
        )}
        {tabs.map((t) => (
          <button key={t.key} className={tab === t.key ? "active" : ""} onClick={() => setTab(t.key)}>
            <span className="tab-icon">{t.icon}</span>
            <span className="tab-label">{t.label}</span>
            {t.count > 0 && <span className="tab-count-badge">{t.count}</span>}
          </button>
        ))}
        {/* "no-location" opens the Gallery filtered to files without a location */}
        <BellNotifications
          summary={notifications}
          onNavigate={(key) => (key === "no-location" ? viewInGallery({ no_location: true }) : setTab(key))}
        />
      </nav>
      <div className="tab-content">
        {mountGallery && (
          // hidden (not unmounted) while only a return entry needs it.
          <div className={tab === "gallery" ? "tab-pane" : "tab-pane tab-pane-hidden"}>
            <Gallery
              externalFilter={galleryFilter}
              externalFilterVersion={galleryFilterVersion}
              onViewPerson={viewPersonRelationships}
              reopenFileId={galleryReopen.id}
              reopenVersion={galleryReopen.version}
              memorySelectionActive={memorySelectionActive}
              memorySelectedItems={memorySelectedItems}
              onToggleMemorySelectItem={toggleMemorySelectItem}
              onFinishMemorySelection={finishMemorySelection}
              onOpenBin={openBin}
            />
          </div>
        )}
        {tab === "persons" && (
          <PersonLabel
            onViewInGallery={viewPersonInGallery}
            focusPersonId={personFocusId}
            focusVersion={personFocusVersion}
          />
        )}
        {mountMap && (
          // same keep-alive for the Map (zoom, centre and search survive a Gallery trip).
          <div className={tab === "map" ? "tab-pane" : "tab-pane tab-pane-hidden"}>
            <WorldMapView onViewInGallery={viewInGallery} />
          </div>
        )}
        {tab === "duplicates" && <DuplicateReview />}
        {tab === "memories" && (
          <Memories
            selectedItems={memorySelectedItems}
            onStartConfigurator={startMemorySelection}
            onClearSelection={clearMemorySelection}
            onToggleMemorySelectItem={toggleMemorySelectItem}
          />
        )}
        {tab === "config" && <ConfigurationTab />}
        {/* Not in the visible tabs array below -- reachable only via
            Gallery's own Bin icon, matching the deliberately "hidden"
            tab design: full tab-level view and state, just no
            permanent button cluttering the main nav for something
            used relatively rarely. */}
        {tab === "bin" && <BinTab onBack={closeBin} />}
      </div>
    </div>
  );
}
