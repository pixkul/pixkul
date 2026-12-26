import { useState, useEffect, useMemo } from "react";
import { fetchFamilyTree } from "../api";
// Placement and line routing live in a plain module so the layout tests
// (tests/family_tree) can check every drawing without a browser.
import { layoutFamilyTree, segmentPath, CARD_W, CARD_H } from "./familyTreeLayout";
import { useBackButtonClose } from "../hooks/useBackButtonClose";

const MARRIAGE_ICON = "💍";
// Couple edge types (spouse = ring, ex-spouse = grey dashed "//",
// co-parent = plain grey) are listed in familyTreeLayout.js.

export default function FamilyTreeView({ personId, onClose }) {
  const [data, setData] = useState({ nodes: [], edges: [] });
  const [error, setError] = useState(null);
  const [friendsPopover, setFriendsPopover] = useState(null);
  const [relativesPopover, setRelativesPopover] = useState(null);
  const [drilldownPersonId, setDrilldownPersonId] = useState(null);
  const closeDrilldown = useBackButtonClose(drilldownPersonId !== null, () => setDrilldownPersonId(null));

  useEffect(() => {
    fetchFamilyTree(personId).then(setData).catch((e) => setError(e.message));
  }, [personId]);

  // Cards and lines are computed once per tree as plain data: each family's
  // children under their own parents, each family's bar on its own lane.
  const layout = useMemo(() => layoutFamilyTree(data.nodes, data.edges), [data]);

  if (error) {
    return (
      <div className="tree-overlay">
        <div className="tree-header"><h2>Family Tree</h2><button onClick={onClose}>Close ✕</button></div>
        <div className="tree-error">Failed to load tree: {error}</div>
      </div>
    );
  }

  return (
    <div className="tree-overlay">
      <div className="tree-header">
        <h2>Family Tree</h2>
        <div className="tree-legend">
          <span><i className="legend-dot legend-parent" /> Parent–Child</span>
          <span><i className="legend-dot legend-sibling-line" /> Sibling</span>
          <span>{MARRIAGE_ICON} Married</span>
          {/* former marriage connector in the legend */}
          <span><i className="legend-dot legend-ex-line" /> <b className="legend-ex-slash">//</b> Former partner</span>
          {/* a hop marks two lines of different families crossing (not joining) */}
          <span><i className="legend-hop">⌒</i> Lines cross</span>
          <span><i className="legend-friend-icon">👥</i> Click for Friends</span>
          <span><i className="legend-friend-icon">👪</i> Click for Relatives</span>
          <span><i className="legend-friend-icon">🌳</i> Click to view their tree</span>
        </div>
        <button onClick={onClose}>Close ✕</button>
      </div>

      {data.nodes.length === 0 ? (
        <div className="tree-error">
          No family relationships tagged for this person yet. Go back to the Persons tab and
          add Father/Mother/Husband/Wife/Son/Daughter/Brother/Sister relationships to build a tree.
        </div>
      ) : (
        <div className="tree-container">
          {/* a canvas of the computed size; cards are placed at their
              computed x/y and the SVG draws the routed segments (with hops). */}
          <div className="tree-canvas" style={{ width: layout.width, height: layout.height }}>
          <svg className="tree-svg" width={layout.width} height={layout.height}>
            {layout.segments.map((l, i) => (
              <path key={i} d={segmentPath(l)} className={`tree-line tree-line-${l.type}`} />
            ))}
            {/* kind "ex" = two slashes across the grey dashed ex line */}
            {layout.markers.map((m, i) => (m.kind === "ex" ? (
              <g key={i} className="tree-ex-slash">
                <line x1={m.x - 7} y1={m.y + 8} x2={m.x - 2} y2={m.y - 8} />
                <line x1={m.x + 2} y1={m.y + 8} x2={m.x + 7} y2={m.y - 8} />
              </g>
            ) : (
              <text key={i} x={m.x} y={m.y} className="tree-marriage-icon" textAnchor="middle" dominantBaseline="middle">
                {MARRIAGE_ICON}
              </text>
            )))}
          </svg>
          {/* one absolutely placed card per person (all rows in one list; the
              row comes from the computed y). data-person-id lets checks find a card. */}
          {data.nodes.map((n) => {
            const c = layout.cards[n.id];
            return (
                <div key={n.id} style={{ left: c.x, top: c.y, width: CARD_W, height: CARD_H }} data-person-id={n.id} className={"tree-node tree-node-placed" + (n.id === personId ? " tree-node-focus" : "") + (n.is_in_law ? " tree-node-in-law" : "") + (n.is_ex ? " tree-node-ex" : "")}>
                  {/* former partners of this person that are not drawn in this tree */}
                  {n.ex_count > 0 && (
                    <span className="tree-ex-count" title={`${n.ex_count} former partner(s) not shown in this tree`}>// {n.ex_count}</span>
                  )}
                  {n.friend_count > 0 && (
                    <button className="tree-friend-badge tree-badge-friends" title={`${n.friend_count} friend(s)`} onClick={(e) => { e.stopPropagation(); setFriendsPopover(n); }}>
                      👥 {n.friend_count}
                    </button>
                  )}
                  {n.relative_count > 0 && (
                    <button className="tree-friend-badge tree-badge-relatives" title={`${n.relative_count} relative(s)`} onClick={(e) => { e.stopPropagation(); setRelativesPopover(n); }}>
                      👪 {n.relative_count}
                    </button>
                  )}
                  {n.has_lineage && (
                    <button
                      className="tree-lineage-badge"
                      title={n.is_in_law ? `View ${n.name}'s In-Laws hierarchy` : `View ${n.name}'s own family line`}
                      onClick={(e) => { e.stopPropagation(); setDrilldownPersonId(n.id); }}
                    >
                      🌳
                    </button>
                  )}
                  {n.sample_face_id ? (
                    <img src={`/api/faces/${n.sample_face_id}/crop`} alt="" />
                  ) : (
                    <div className="tree-node-noface">?</div>
                  )}
                  {/* long names are cut to two lines (fixed card height); full name on hover */}
                  <div className="tree-node-name" title={n.name}>{n.name}</div>
                </div>
            );
          })}
          {/* end of .tree-canvas */}
          </div>
        </div>
      )}

      {friendsPopover && (
        <PeoplePopover
          title={`${friendsPopover.name}'s Friends`}
          people={friendsPopover.friends}
          onClose={() => setFriendsPopover(null)}
          onDrillInto={setDrilldownPersonId}
        />
      )}
      {relativesPopover && (
        <PeoplePopover
          title={`${relativesPopover.name}'s Relatives`}
          people={relativesPopover.relatives}
          onClose={() => setRelativesPopover(null)}
          onDrillInto={setDrilldownPersonId}
        />
      )}

      {drilldownPersonId && (
        <div className="tree-in-law-popup-overlay">
          <FamilyTreeView personId={drilldownPersonId} onClose={closeDrilldown} />
        </div>
      )}
    </div>
  );
}

function PeoplePopover({ title, people, onClose, onDrillInto }) {
  return (
    <div className="friends-popover-overlay" onClick={onClose}>
      <div className="friends-popover" onClick={(e) => e.stopPropagation()}>
        <h3>{title} ({people.length})</h3>
        <div className="friends-popover-grid">
          {people.map((f) => {
            const clickable = f.has_own_tree;
            return (
              <div
                key={f.id}
                className={"friends-popover-item" + (clickable ? " friends-popover-item-clickable" : "")}
                title={clickable ? `View ${f.name}'s family tree` : undefined}
                onClick={clickable ? () => { onDrillInto(f.id); onClose(); } : undefined}
              >
                {f.sample_face_id ? (
                  <img src={`/api/faces/${f.sample_face_id}/crop`} alt="" />
                ) : (
                  <div className="tree-node-noface">?</div>
                )}
                <div className="friends-popover-name">{f.name}</div>
                {clickable && <div className="friends-popover-tree-hint">🌳 View tree</div>}
              </div>
            );
          })}
        </div>
        <button className="modal-close-btn" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
