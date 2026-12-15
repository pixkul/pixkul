import { useState, useEffect, useRef, useLayoutEffect } from "react";
import { fetchFamilyTree } from "../api";
import { useBackButtonClose } from "../hooks/useBackButtonClose";

const MARRIAGE_ICON = "💍";
// edge types drawn as a couple line between two neighbouring cards.
// "spouse" = current marriage (ring), "ex-spouse" = former marriage (grey
// dashed line with "//", no ring), "co-parent" = a child's two parents with
// no partner tag (plain grey line, no ring).
const COUPLE_EDGE_TYPES = ["spouse", "ex-spouse", "co-parent"];

export default function FamilyTreeView({ personId, onClose }) {
  const [data, setData] = useState({ nodes: [], edges: [] });
  const [error, setError] = useState(null);
  const containerRef = useRef(null);
  const nodeRefs = useRef({});
  const [lines, setLines] = useState([]);
  const [markers, setMarkers] = useState([]);
  const [friendsPopover, setFriendsPopover] = useState(null);
  const [relativesPopover, setRelativesPopover] = useState(null);
  const [drilldownPersonId, setDrilldownPersonId] = useState(null);
  const closeDrilldown = useBackButtonClose(drilldownPersonId !== null, () => setDrilldownPersonId(null));

  useEffect(() => {
    fetchFamilyTree(personId).then(setData).catch((e) => setError(e.message));
  }, [personId]);

  const pairKey = (a, b) => [a, b].sort((x, y) => x - y).join("-");

  useLayoutEffect(() => {
    if (!containerRef.current) return;
    const computeLines = () => {
      const containerRect = containerRef.current.getBoundingClientRect();
      const scrollLeft = containerRef.current.scrollLeft;
      const scrollTop = containerRef.current.scrollTop;

      const rectOf = (id) => {
        const el = nodeRefs.current[id];
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: r.left - containerRect.left + scrollLeft,
          right: r.right - containerRect.left + scrollLeft,
          top: r.top - containerRect.top + scrollTop,
          bottom: r.bottom - containerRect.top + scrollTop,
          centerX: r.left - containerRect.left + scrollLeft + r.width / 2,
          centerY: r.top - containerRect.top + scrollTop + r.height / 2,
        };
      };

      const newLines = [];
      const newMarkers = [];

      // ---------- Spouse connectors: short segment between the facing
      // edges of the two boxes, with a marriage icon at the midpoint --
      // NOT a line spanning node-center to node-center, which would run
      // straight through both photos. ----------
      // all three couple kinds share this geometry; only the line
      // class and the midpoint marker (ring, "//" or none) differ.
      const spouseEdges = data.edges.filter((e) => COUPLE_EDGE_TYPES.includes(e.edge_type));
      const drawnSpousePairs = new Set();
      spouseEdges.forEach((edge) => {
        const key = pairKey(edge.from_id, edge.to_id);
        if (drawnSpousePairs.has(key)) return;
        drawnSpousePairs.add(key);
        const r1 = rectOf(edge.from_id);
        const r2 = rectOf(edge.to_id);
        if (!r1 || !r2) return;
        const leftRect = r1.centerX <= r2.centerX ? r1 : r2;
        const rightRect = r1.centerX <= r2.centerX ? r2 : r1;
        const y = (leftRect.centerY + rightRect.centerY) / 2;
        newLines.push({ x1: leftRect.right, y1: y, x2: rightRect.left, y2: y, type: edge.edge_type });
        const midX = (leftRect.right + rightRect.left) / 2;
        if (edge.edge_type === "spouse") newMarkers.push({ x: midX, y, icon: MARRIAGE_ICON });
        else if (edge.edge_type === "ex-spouse") newMarkers.push({ x: midX, y, kind: "ex" });
      });

      // ---------- Parent-child: elbow ("org chart") connectors, grouped
      // by shared parent-set -- full siblings share ONE connector shape
      // (a drop from the parent midpoint, a horizontal bus spanning all
      // the children, and a short drop into each child) instead of each
      // getting an independent diagonal line to a possibly-distant
      // parent. This is what actually produces the clean right-angle
      // look instead of the previous tangle of angled lines. ----------
      const parentChildEdges = data.edges.filter((e) => e.edge_type === "parent-child");
      const childToParents = {};
      parentChildEdges.forEach((e) => {
        (childToParents[e.to_id] = childToParents[e.to_id] || []).push(e.from_id);
      });

      const groups = {};
      Object.entries(childToParents).forEach(([childId, parentIds]) => {
        const sig = [...parentIds].sort((a, b) => a - b).join(",");
        if (!groups[sig]) groups[sig] = { parentIds, childIds: [] };
        groups[sig].childIds.push(Number(childId));
      });

      const groupedSiblingPairs = new Set();

      Object.values(groups).forEach(({ parentIds, childIds }) => {
        const parentRects = parentIds.map(rectOf).filter(Boolean);
        const childRects = childIds
          .map((id) => ({ id, rect: rectOf(id) }))
          .filter((c) => c.rect);
        if (parentRects.length === 0 || childRects.length === 0) return;

        // Drop point: midpoint of the parent pair's bottom edge, or a
        // single parent's own bottom-center if only one is known here.
        const dropX = parentRects.reduce((sum, r) => sum + r.centerX, 0) / parentRects.length;
        const dropTopY = Math.max(...parentRects.map((r) => r.bottom));
        const childTopY = Math.min(...childRects.map((c) => c.rect.top));
        const busY = dropTopY + (childTopY - dropTopY) / 2;

        newLines.push({ x1: dropX, y1: dropTopY, x2: dropX, y2: busY, type: "parent-child" });

        const childXs = childRects.map((c) => c.rect.centerX);
        const busLeft = Math.min(dropX, ...childXs);
        const busRight = Math.max(dropX, ...childXs);
        newLines.push({ x1: busLeft, y1: busY, x2: busRight, y2: busY, type: "parent-child" });

        childRects.forEach((c) => {
          newLines.push({ x1: c.rect.centerX, y1: busY, x2: c.rect.centerX, y2: c.rect.top, type: "parent-child" });
        });

        for (let i = 0; i < childIds.length; i++) {
          for (let j = i + 1; j < childIds.length; j++) {
            groupedSiblingPairs.add(pairKey(childIds[i], childIds[j]));
          }
        }
      });

      // ---------- Sibling edges: only drawn as a separate direct line
      // when the pair ISN'T already visually connected via a shared
      // elbow group above (e.g. half-siblings whose tagged parent sets
      // don't match exactly) -- avoids a redundant second line for the
      // common case where the elbow connector already shows it. ----------
      const siblingEdges = data.edges.filter((e) => e.edge_type === "sibling");
      const drawnSiblingPairs = new Set();
      siblingEdges.forEach((edge) => {
        const key = pairKey(edge.from_id, edge.to_id);
        if (drawnSiblingPairs.has(key) || groupedSiblingPairs.has(key)) return;
        drawnSiblingPairs.add(key);
        const r1 = rectOf(edge.from_id);
        const r2 = rectOf(edge.to_id);
        if (!r1 || !r2) return;
        newLines.push({ x1: r1.centerX, y1: r1.centerY, x2: r2.centerX, y2: r2.centerY, type: "sibling" });
      });

      setLines(newLines);
      setMarkers(newMarkers);
    };
    computeLines();
    window.addEventListener("resize", computeLines);
    return () => window.removeEventListener("resize", computeLines);
  }, [data]);

  if (error) {
    return (
      <div className="tree-overlay">
        <div className="tree-header"><h2>Family Tree</h2><button onClick={onClose}>Close ✕</button></div>
        <div className="tree-error">Failed to load tree: {error}</div>
      </div>
    );
  }

  const levels = [...new Set(data.nodes.map((n) => n.level))].sort((a, b) => a - b);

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
        <div className="tree-container" ref={containerRef}>
          <svg className="tree-svg">
            {lines.map((l, i) => (
              <line key={i} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} className={`tree-line tree-line-${l.type}`} />
            ))}
            {/* kind "ex" = two slashes across the grey dashed ex line */}
            {markers.map((m, i) => (m.kind === "ex" ? (
              <g key={i} className="tree-ex-slash">
                <line x1={m.x - 7} y1={m.y + 8} x2={m.x - 2} y2={m.y - 8} />
                <line x1={m.x + 2} y1={m.y + 8} x2={m.x + 7} y2={m.y - 8} />
              </g>
            ) : (
              <text key={i} x={m.x} y={m.y} className="tree-marriage-icon" textAnchor="middle" dominantBaseline="middle">
                {m.icon}
              </text>
            )))}
          </svg>
          {levels.map((level) => (
            <div key={level} className="tree-row">
              {data.nodes.filter((n) => n.level === level).map((n) => (
                <div key={n.id} ref={(el) => (nodeRefs.current[n.id] = el)} className={"tree-node" + (n.id === personId ? " tree-node-focus" : "") + (n.is_in_law ? " tree-node-in-law" : "") + (n.is_ex ? " tree-node-ex" : "")}>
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
                  <div className="tree-node-name">{n.name}</div>
                </div>
              ))}
            </div>
          ))}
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
