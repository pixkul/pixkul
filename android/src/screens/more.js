// More screen -- a grid of Family Tree / Duplicates / Configuration
// tiles (per the agreed design spec), each opening as a sub-screen
// with its own back button rather than living in the bottom nav.
// Exposes window.MoreScreen.render(container), called by the router
// in app.js whenever the More tab becomes active.
//
// Each sub-screen's container is created ONCE (on first visit) and
// only ever shown/hidden after that, never torn down and rebuilt --
// family-tree.js/duplicates.js/configuration.js each only build their
// own markup the FIRST time their render() is called and just refresh
// data on later calls (same pattern People/Places/Gallery use). An
// earlier version of this file rebuilt the sub-view's container via
// innerHTML on every single tile tap, handing each screen module a
// brand-new EMPTY container every time -- their own "already
// initialized, nothing to rebuild" guard then correctly did nothing,
// leaving the screen blank (caught on-device: Family Tree -> back ->
// Family Tree again showed nothing at all, search box included).

(function () {
  "use strict";

  const TILES = [
    { key: "familyTree", icon: "🌳", label: "Family Tree", screen: () => window.FamilyTreeScreen },
    { key: "duplicates", icon: "🗂️", label: "Duplicates", screen: () => window.DuplicatesScreen },
    { key: "memories", icon: "🎬", label: "Memories", screen: () => window.MemoriesScreen },
    { key: "configuration", icon: "⚙️", label: "Configuration", screen: () => window.ConfigurationScreen },
  ];

  let containerEl = null;
  let initialized = false;

  function showGrid() {
    TILES.forEach((t) => containerEl.querySelector(`#moreSub-${t.key}`).classList.add("hidden"));
    containerEl.querySelector("#moreGridView").classList.remove("hidden");
  }

  function showSubView(tile) {
    containerEl.querySelector("#moreGridView").classList.add("hidden");
    TILES.forEach((t) => {
      containerEl.querySelector(`#moreSub-${t.key}`).classList.toggle("hidden", t.key !== tile.key);
    });
    const screen = tile.screen();
    const body = containerEl.querySelector(`#moreSubBody-${tile.key}`);
    if (screen) {
      screen.render(body);
    } else if (!body.dataset.placeheld) {
      body.dataset.placeheld = "1";
      body.innerHTML = '<div class="center-screen"><p>This screen is being built next.</p></div>';
    }
  }

  async function render(container) {
    containerEl = container;
    if (!initialized) {
      container.innerHTML = `
        <div id="moreGridView">
          <div class="more-grid">
            ${TILES.map((t) => `
              <button class="more-tile" data-key="${t.key}">
                <span class="more-tile-icon">${t.icon}</span>
                <span>${t.label}</span>
              </button>
            `).join("")}
          </div>
        </div>
        ${TILES.map((t) => `
          <div id="moreSub-${t.key}" class="places-view-fill hidden">
            <div class="toolbar-row">
              <button class="icon-btn more-back-btn" data-key="${t.key}" title="Back">←</button>
              <strong>${t.label}</strong>
            </div>
            <div id="moreSubBody-${t.key}" class="places-view-fill"></div>
          </div>
        `).join("")}
      `;
      containerEl.querySelectorAll(".more-tile").forEach((btn) => {
        btn.addEventListener("click", () => {
          const tile = TILES.find((t) => t.key === btn.dataset.key);
          if (tile) showSubView(tile);
        });
      });
      containerEl.querySelectorAll(".more-back-btn").forEach((btn) => {
        btn.addEventListener("click", showGrid);
      });
      initialized = true;
    }
  }

  function openFamilyTreeFor(personId) {
    // Called from app.js's window.navigateToFamilyTree, itself called
    // from People's tree-icon button -- containerEl is only set once
    // render() has run at least once (switchToScreen("more") always
    // does this synchronously before returning, since render() has no
    // await before it builds this screen's DOM).
    if (!containerEl) return;
    const tile = TILES.find((t) => t.key === "familyTree");
    showSubView(tile);
    if (window.FamilyTreeScreen && window.FamilyTreeScreen.selectPerson) {
      window.FamilyTreeScreen.selectPerson(personId);
    }
  }

  function openMemoriesWithSelection(items) {
    // Called from app.js's window.navigateToMemoriesConfigurator,
    // itself called from Gallery's "Send N to Memories" button.
    if (!containerEl) return;
    const tile = TILES.find((t) => t.key === "memories");
    showSubView(tile);
    if (window.MemoriesScreen && window.MemoriesScreen.setConfiguratorItems) {
      window.MemoriesScreen.setConfiguratorItems(items);
    }
  }

  window.MoreScreen = { render, openFamilyTreeFor, openMemoriesWithSelection };
})();
