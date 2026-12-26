// How the read-back works (R8). Lines that are not couple lines are
// joined into connected pieces: two segments are joined when they meet at an
// end (a T or an L) or lie on top of each other. A real crossing of two lines
// is NOT a join when the horizontal one has a hop there; without a hop it is
// an R7 violation and counted as a join (that is how a viewer would read it).
// Each piece "touches" cards (an end on or inside a card) and couples (an end
// in the space between two partners joined by a couple line). A piece is
// correct only if one tagged family explains it: it touches that family's
// parents and nothing else but some of that family's children. Every child
// must be reached exactly once, every loose sibling and couple link exactly
// once, and no piece may be left unexplained.

const EPS = 1;
const COUPLE = ["spouse", "ex-spouse", "co-parent"];
const pk = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);

const isH = (s) => Math.abs(s.y1 - s.y2) < 0.01;
const isV = (s) => Math.abs(s.x1 - s.x2) < 0.01;

function onSegment(px, py, s) {
  const minx = Math.min(s.x1, s.x2) - EPS, maxx = Math.max(s.x1, s.x2) + EPS;
  const miny = Math.min(s.y1, s.y2) - EPS, maxy = Math.max(s.y1, s.y2) + EPS;
  if (px < minx || px > maxx || py < miny || py > maxy) return false;
  const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
  const len = Math.hypot(dx, dy) || 1;
  return Math.abs((px - s.x1) * dy - (py - s.y1) * dx) / len <= EPS;
}

function segIntersection(a, b) {
  // returns {x, y} of the crossing point of two non-parallel segments, or null
  const d = (a.x2 - a.x1) * (b.y2 - b.y1) - (a.y2 - a.y1) * (b.x2 - b.x1);
  if (Math.abs(d) < 1e-9) return null;
  const t = ((b.x1 - a.x1) * (b.y2 - b.y1) - (b.y1 - a.y1) * (b.x2 - b.x1)) / d;
  const u = ((b.x1 - a.x1) * (a.y2 - a.y1) - (b.y1 - a.y1) * (a.x2 - a.x1)) / d;
  const la = Math.hypot(a.x2 - a.x1, a.y2 - a.y1) || 1, lb = Math.hypot(b.x2 - b.x1, b.y2 - b.y1) || 1;
  if (t < -EPS / la || t > 1 + EPS / la || u < -EPS / lb || u > 1 + EPS / lb) return null;
  return { x: a.x1 + t * (a.x2 - a.x1), y: a.y1 + t * (a.y2 - a.y1) };
}

function collinearOverlap(a, b) {
  if (isH(a) && isH(b) && Math.abs(a.y1 - b.y1) < EPS) {
    return Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2)) - Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2)) >= -EPS;
  }
  if (isV(a) && isV(b) && Math.abs(a.x1 - b.x1) < EPS) {
    return Math.min(Math.max(a.y1, a.y2), Math.max(b.y1, b.y2)) - Math.max(Math.min(a.y1, a.y2), Math.min(b.y1, b.y2)) >= -EPS;
  }
  return false;
}

function segHitsRect(s, r) {
  // does segment s pass through the interior of rectangle r (shrunk by 2 px)?
  const x0 = r.x + 2, x1 = r.x + r.w - 2, y0 = r.y + 2, y1 = r.y + r.h - 2;
  const inside = (x, y) => x > x0 && x < x1 && y > y0 && y < y1;
  if (inside(s.x1, s.y1) || inside(s.x2, s.y2)) return true;
  const edges = [
    { x1: x0, y1: y0, x2: x1, y2: y0 }, { x1: x1, y1: y0, x2: x1, y2: y1 },
    { x1: x1, y1: y1, x2: x0, y2: y1 }, { x1: x0, y1: y1, x2: x0, y2: y0 },
  ];
  if (isH(s) && s.y1 > y0 && s.y1 < y1) return Math.max(s.x1, s.x2) > x0 && Math.min(s.x1, s.x2) < x1;
  if (isV(s) && s.x1 > x0 && s.x1 < x1) return Math.max(s.y1, s.y2) > y0 && Math.min(s.y1, s.y2) < y1;
  return edges.some((e) => {
    const p = segIntersection(s, e);
    return p && p.x > x0 - 0.01 && p.x < x1 + 0.01 && p.y > y0 - 0.01 && p.y < y1 + 0.01 && !(isH(s) || isV(s));
  });
}

/**
 * check one drawing.
 * @param tree   {nodes, edges} as /api/persons/{id}/family-tree returns
 * @param cards  {id: {x, y, w, h}}
 * @param segs   [{x1, y1, x2, y2, type, hops?}]
 * @returns      [{rule, msg}]  (empty = all rules pass)
 */
export function checkTreeDrawing(tree, cards, segs) {
  const out = [];
  const name = {};
  tree.nodes.forEach((n) => { name[n.id] = n.name; });
  const nm = (ids) => [...ids].map((i) => name[i] ?? i).sort().join(", ");
  const ids = new Set(tree.nodes.map((n) => n.id));
  const v = (rule, msg) => out.push({ rule, msg });

  // ---------- expected relationships ----------
  const coupleEdges = new Map();
  const parentsOf = {};
  const sibPairs = new Set();
  tree.edges.forEach((e) => {
    if (!ids.has(e.from_id) || !ids.has(e.to_id)) return;
    if (COUPLE.includes(e.edge_type)) coupleEdges.set(pk(e.from_id, e.to_id), e.edge_type);
    else if (e.edge_type === "parent-child") (parentsOf[e.to_id] = parentsOf[e.to_id] || new Set()).add(e.from_id);
    else if (e.edge_type === "sibling") sibPairs.add(pk(e.from_id, e.to_id));
  });
  const famOf = {};
  const families = new Map(); // key -> {parents:Set, kids:Set}
  Object.entries(parentsOf).forEach(([c, ps]) => {
    const key = [...ps].sort((a, b) => a - b).join(",");
    if (!families.has(key)) families.set(key, { key, parents: new Set(ps), kids: new Set() });
    families.get(key).kids.add(Number(c));
    famOf[c] = key;
  });

  // ---------- R5: no card overlap ----------
  const cardIds = Object.keys(cards).map(Number);
  for (let i = 0; i < cardIds.length; i++) {
    for (let j = i + 1; j < cardIds.length; j++) {
      const a = cards[cardIds[i]], b = cards[cardIds[j]];
      if (a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS) {
        v("R5", `cards overlap: ${nm([cardIds[i], cardIds[j]])}`);
      }
    }
  }

  // ---------- couple lines (short lines between two partner cards) ----------
  const touchCard = (x, y) => cardIds.filter((id) => {
    const r = cards[id];
    return x >= r.x - EPS && x <= r.x + r.w + EPS && y >= r.y - EPS && y <= r.y + r.h + EPS;
  });
  const coupleLines = [];
  const routed = [];
  segs.forEach((s) => {
    if (COUPLE.includes(s.type) && isH(s)) {
      const a = touchCard(Math.min(s.x1, s.x2), s.y1), b = touchCard(Math.max(s.x1, s.x2), s.y1);
      if (a.length === 1 && b.length === 1 && a[0] !== b[0]) { coupleLines.push({ s, a: a[0], b: b[0] }); return; }
    }
    routed.push(s);
  });
  const coupleRegion = (cl) => {
    const ra = cards[cl.a], rb = cards[cl.b];
    return { x0: Math.min(cl.s.x1, cl.s.x2) - EPS, x1: Math.max(cl.s.x1, cl.s.x2) + EPS,
      y0: Math.min(ra.y, rb.y) - EPS, y1: Math.max(ra.y + ra.h, rb.y + rb.h) + EPS };
  };
  const drawnCouple = new Map();
  coupleLines.forEach((cl) => {
    const k = pk(cl.a, cl.b);
    if (!coupleEdges.has(k)) v("R6", `couple line between ${nm([cl.a, cl.b])} has no couple relationship`);
    drawnCouple.set(k, (drawnCouple.get(k) || 0) + 1);
  });

  // ---------- R2: no line through an unrelated card ----------
  segs.forEach((s) => {
    cardIds.forEach((id) => {
      const r = cards[id];
      const ownEnd = [[s.x1, s.y1], [s.x2, s.y2]].some(([x, y]) => x > r.x && x < r.x + r.w && y > r.y && y < r.y + r.h);
      if (!ownEnd && segHitsRect(s, r)) v("R2", `a ${s.type} line runs through the card of ${name[id]}`);
    });
  });

  // ---------- join routed segments into pieces ----------
  const parent = routed.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const join = (i, j) => { parent[find(i)] = find(j); };
  const isEnd = (p, s) => (Math.abs(p.x - s.x1) <= EPS && Math.abs(p.y - s.y1) <= EPS) || (Math.abs(p.x - s.x2) <= EPS && Math.abs(p.y - s.y2) <= EPS);
  const hasHop = (h, x) => (h.hops || []).some((hx) => Math.abs(hx - x) <= EPS);
  for (let i = 0; i < routed.length; i++) {
    for (let j = i + 1; j < routed.length; j++) {
      const a = routed[i], b = routed[j];
      if (collinearOverlap(a, b)) { join(i, j); continue; }
      const p = segIntersection(a, b);
      if (!p) continue;
      if (isEnd(p, a) || isEnd(p, b)) { join(i, j); continue; }
      const h = isH(a) ? a : isH(b) ? b : null;
      const vv = h === a ? b : a;
      if (h && isV(vv) && hasHop(h, vv.x1)) continue; // crossing drawn with a hop: not joined
      v("R7", `two lines cross without a hop at (${Math.round(p.x)}, ${Math.round(p.y)})`);
      join(i, j);
    }
  }

  // ---------- R3: bars of different pieces never share a height where they overlap ----------
  for (let i = 0; i < routed.length; i++) {
    for (let j = i + 1; j < routed.length; j++) {
      const a = routed[i], b = routed[j];
      if (!isH(a) || !isH(b) || Math.abs(a.y1 - b.y1) >= EPS) continue;
      const gap = Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2)) - Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2));
      if (gap < 4 && (a.conn === undefined || a.conn !== b.conn)) {
        v("R3", `two horizontal lines share y=${Math.round(a.y1)} and meet or overlap near x=${Math.round(Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2)))}`);
      }
    }
  }

  // ---------- what each piece touches ----------
  const pieces = new Map();
  routed.forEach((s, i) => {
    const r = find(i);
    if (!pieces.has(r)) pieces.set(r, { segs: [], touched: new Set(), ends: [] });
    pieces.get(r).segs.push(s);
  });
  pieces.forEach((pc) => {
    pc.segs.forEach((s) => {
      [[s.x1, s.y1], [s.x2, s.y2]].forEach(([x, y]) => {
        const hitCards = touchCard(x, y);
        const hitCouples = coupleLines.filter((cl) => {
          const g = coupleRegion(cl);
          return x >= g.x0 && x <= g.x1 && y >= g.y0 && y <= g.y1;
        });
        hitCards.forEach((id) => pc.touched.add(id));
        hitCouples.forEach((cl) => { pc.touched.add(cl.a); pc.touched.add(cl.b); });
        const onOther = pc.segs.some((o) => o !== s && onSegment(x, y, o));
        if (!hitCards.length && !hitCouples.length && !onOther) v("R1", `a ${s.type} line ends in empty space at (${Math.round(x)}, ${Math.round(y)})`);
      });
    });
  });

  // ---------- R8 read-back and R6 ----------
  const reached = {};      // child -> count
  const sibDrawn = new Map();
  const coupleRouted = new Map();
  pieces.forEach((pc) => {
    const T = pc.touched;
    let matched = false;
    for (const f of families.values()) {
      if (![...f.parents].every((p) => T.has(p))) continue;
      const rest = [...T].filter((x) => !f.parents.has(x));
      if (rest.length && rest.every((x) => f.kids.has(x))) {
        rest.forEach((c) => {
          reached[c] = (reached[c] || 0) + 1;
          // every child inside its parents' span: its card is under the piece's horizontal extent
          const xs = pc.segs.flatMap((s) => [s.x1, s.x2]);
          const ccx = cards[c].x + cards[c].w / 2;
          if (ccx < Math.min(...xs) - cards[c].w / 2 || ccx > Math.max(...xs) + cards[c].w / 2) v("R8", `${name[c]} is outside the span of the line from ${nm(f.parents)}`);
        });
        matched = true;
        break;
      }
    }
    if (matched) return;
    if (T.size === 2) {
      const [a, b] = [...T];
      const k = pk(a, b);
      if (sibPairs.has(k)) { sibDrawn.set(k, (sibDrawn.get(k) || 0) + 1); return; }
      if (coupleEdges.has(k)) { coupleRouted.set(k, (coupleRouted.get(k) || 0) + 1); return; }
    }
    v("R8", `one connected line touches {${nm(T)}}, which is not one family or one tagged link`);
  });
  families.forEach((f) => {
    f.kids.forEach((c) => {
      if (!reached[c]) v("R8", `${name[c]} is not reached by the line from parents ${nm(f.parents)}`);
      else if (reached[c] > 1) v("R6", `${name[c]} is reached ${reached[c]} times from parents ${nm(f.parents)}`);
    });
  });
  sibPairs.forEach((k) => {
    const [a, b] = k.split("-").map(Number);
    if (famOf[a] !== undefined && famOf[a] === famOf[b]) return; // shown through the shared parents
    const n = sibDrawn.get(k) || 0;
    if (n !== 1) v("R6", `sibling link ${nm([a, b])} drawn ${n} times`);
  });
  coupleEdges.forEach((_t, k) => {
    const n = (drawnCouple.get(k) || 0) + (coupleRouted.get(k) || 0);
    if (n !== 1) v("R6", `couple ${nm(k.split("-").map(Number))} drawn ${n} times`);
  });

  // ---------- R4: a family's children stand together in their row ----------
  const partners = {};
  coupleEdges.forEach((_t, k) => {
    const [a, b] = k.split("-").map(Number);
    (partners[a] = partners[a] || new Set()).add(b);
    (partners[b] = partners[b] || new Set()).add(a);
  });
  // A child who stands right beside a partner who is a child of ANOTHER family
  // (cousin marriage, or a married-in spouse whose parents are in the tree) can
  // stand with only one of the two families; that child is left out of its
  // own family's contiguity check (its line to its parents is still checked
  // by R1, R2, R7 and R8).
  const sameRowNeighbours = (id) => cardIds.filter((o) => o !== id && Math.abs(cards[o].y - cards[id].y) < EPS
    && Math.abs(cards[o].x - cards[id].x) < cards[id].w + 60);
  const standsWithOtherFamily = (c, f) => sameRowNeighbours(c).some((o) =>
    (partners[c] || new Set()).has(o) && famOf[o] !== undefined && famOf[o] !== f.key);
  families.forEach((f) => {
    const byRow = {};
    f.kids.forEach((c) => {
      if (standsWithOtherFamily(c, f)) return;
      (byRow[cards[c].y] = byRow[cards[c].y] || []).push(c);
    });
    Object.entries(byRow).forEach(([y, kids]) => {
      const row = cardIds.filter((id) => Math.abs(cards[id].y - Number(y)) < EPS).sort((a, b) => cards[a].x - cards[b].x);
      const pos = kids.map((k) => row.indexOf(k));
      const lo = Math.min(...pos), hi = Math.max(...pos);
      for (let i = lo; i <= hi; i++) {
        const id = row[i];
        if (f.kids.has(id)) continue;
        if ([...(partners[id] || [])].some((p) => f.kids.has(p))) continue;
        v("R4", `${name[id]} stands between the children of ${nm(f.parents)}`);
      }
    });
  });
  return out;
}
