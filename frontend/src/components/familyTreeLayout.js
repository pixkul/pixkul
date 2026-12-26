// Family tree layout. Everything that decides WHERE a card or a line goes
// lives here, as plain data in, plain data out, so that two families' lines
// can never be drawn on top of each other and look like one family:
//
//   input : nodes [{id, level, is_in_law, is_ex, ...}] in the server's row
//           order, edges [{from_id, to_id, edge_type}] as /family-tree sends.
//   output: { width, height, cards: {id: {x, y, w, h, row}},
//             segments: [{x1, y1, x2, y2, type, conn, hops?}], markers }
//
// Vocabulary used below:
//   row     = one generation (one distinct node.level), index 0 at the top.
//   gap g   = the space between row g and row g + 1 (g = -1 is above row 0).
//   unit    = adjacent cards joined by a couple edge (ex, person, spouse ...).
//   family  = children in one row who share exactly the same tagged parents.
//   conn    = one connector: a family, a loose sibling link or a couple that
//             is not side by side. Every segment carries its conn id.
//   lane    = one horizontal track inside a gap; one conn per lane where
//             their x ranges overlap (no shared height).

export const CARD_W = 100;      // .tree-node width (border-box)
export const CARD_H = 124;      // fixed card height (photo + two name lines)
export const CARD_GAP = 40;     // between partners in one unit (couple line length)
export const UNIT_GAP = 50;     // between units of one family
export const FAMILY_GAP = 80;   // between two families' blocks
export const MARGIN = 40;       // around the whole drawing
export const MIN_ROW_GAP = 70;  // gap height with few lanes (minimum row spacing)
export const GAP_PAD = 22;      // from a row edge to the nearest lane
export const LANE_STEP = 16;    // between two lanes
export const MIN_SEP = 14;      // minimum distance between two conns' vertical lines
export const HOP_R = 5;         // radius of the hop drawn at a crossing

export const COUPLE_EDGE_TYPES = ["spouse", "ex-spouse", "co-parent"];

const pairKey = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);

/**
 * place items left to right in their given order, each at least
 * `gapBefore` after the previous one, as close as possible to its wanted left
 * x (weighted least squares). Pool-adjacent-violators on the shifted wants;
 * deterministic, O(n). items: [{w, gapBefore, want, weight}] -> [left].
 */
export function orderedPlacement(items) {
  const offs = [];
  let off = 0;
  items.forEach((it, i) => {
    if (i > 0) off += items[i - 1].w + it.gapBefore;
    offs.push(off);
  });
  const stack = []; // {mean, weight, count}
  items.forEach((it, i) => {
    stack.push({ mean: it.want - offs[i], weight: it.weight, count: 1 });
    while (stack.length > 1 && stack[stack.length - 2].mean > stack[stack.length - 1].mean) {
      const b = stack.pop();
      const a = stack.pop();
      const w = a.weight + b.weight;
      stack.push({ mean: (a.mean * a.weight + b.mean * b.weight) / w, weight: w, count: a.count + b.count });
    }
  });
  const out = [];
  stack.forEach((blk) => { for (let k = 0; k < blk.count; k++) out.push(blk.mean + offs[out.length]); });
  return out;
}

/**
 * lay out the family tree and route all of its lines.
 * Deterministic: the same nodes and edges always give the same result.
 */
export function layoutFamilyTree(nodes, edges) {
  const ids = new Set(nodes.map((n) => n.id));
  const nodeById = {};
  nodes.forEach((n) => { nodeById[n.id] = n; });
  const levels = [...new Set(nodes.map((n) => n.level))].sort((a, b) => a - b);
  const rowOf = {};
  const rows = levels.map(() => []);
  nodes.forEach((n) => {
    const r = levels.indexOf(n.level);
    rowOf[n.id] = r;
    rows[r].push(n.id); // server order is kept inside a row
  });
  const indexInRow = {};
  rows.forEach((row) => row.forEach((id, i) => { indexInRow[id] = i; }));

  // ---------- relationships, deduplicated (each drawn once) ----------
  const coupleType = {};
  const parentsOf = {};
  const siblingPairs = [];
  const seenSib = new Set();
  edges.forEach((e) => {
    if (!ids.has(e.from_id) || !ids.has(e.to_id) || e.from_id === e.to_id) return;
    if (COUPLE_EDGE_TYPES.includes(e.edge_type)) {
      const k = pairKey(e.from_id, e.to_id);
      if (!coupleType[k]) coupleType[k] = e.edge_type;
    } else if (e.edge_type === "parent-child") {
      (parentsOf[e.to_id] = parentsOf[e.to_id] || new Set()).add(e.from_id);
    } else if (e.edge_type === "sibling") {
      const k = pairKey(e.from_id, e.to_id);
      if (!seenSib.has(k)) { seenSib.add(k); siblingPairs.push([Math.min(e.from_id, e.to_id), Math.max(e.from_id, e.to_id)]); }
    }
  });

  // ---------- units: runs of neighbours joined by a couple edge ----------
  const rowUnits = rows.map((row) => {
    const units = [];
    row.forEach((id, i) => {
      if (i > 0 && coupleType[pairKey(row[i - 1], id)]) units[units.length - 1].push(id);
      else units.push([id]);
    });
    return units;
  });
  const adjacentCouple = (a, b) =>
    rowOf[a] === rowOf[b] && Math.abs(indexInRow[a] - indexInRow[b]) === 1 && !!coupleType[pairKey(a, b)];

  // ---------- families: same parent set, same child row ----------
  const families = [];
  const familyByKey = {};
  const familyOfChild = {};
  Object.keys(parentsOf).map(Number).sort((a, b) => a - b).forEach((child) => {
    const parents = [...parentsOf[child]].sort((a, b) => a - b);
    const key = `${parents.join(",")}|${rowOf[child]}`;
    if (!familyByKey[key]) {
      familyByKey[key] = { key, parents, children: [], row: rowOf[child] };
      families.push(familyByKey[key]);
    }
    familyByKey[key].children.push(child);
    familyOfChild[child] = familyByKey[key];
  });
  families.forEach((f) => f.children.sort((a, b) => indexInRow[a] - indexInRow[b]));
  families.sort((a, b) => a.row - b.row || indexInRow[a.children[0]] - indexInRow[b.children[0]]);
  families.forEach((f, i) => { f.id = `f${i}`; });

  // The family a unit hangs under: same rule as the server (blood member with
  // parents in a row above first), so placement and order agree.
  const unitFamily = (unit, r) => {
    const ranked = [...unit].sort((a, b) => {
      const ra = nodeById[a].is_in_law || nodeById[a].is_ex ? 1 : 0;
      const rb = nodeById[b].is_in_law || nodeById[b].is_ex ? 1 : 0;
      return ra - rb || unit.indexOf(a) - unit.indexOf(b);
    });
    for (const id of ranked) {
      const f = familyOfChild[id];
      if (f && f.parents.some((p) => rowOf[p] < r)) return f;
    }
    return null;
  };

  // ---------- card x positions ----------
  const left = {};
  const unitWidth = (u) => u.length * CARD_W + (u.length - 1) * CARD_GAP;
  const unitLeftGap = {}; // gap a unit keeps from the unit before it

  const placeRows = (fromRow) => {
    for (let r = fromRow; r < rows.length; r++) {
      const blocks = [];
      rowUnits[r].forEach((u) => {
        const f = r > 0 ? unitFamily(u, r) : null;
        const last = blocks[blocks.length - 1];
        if (f && last && last.family === f) last.units.push(u);
        else blocks.push({ family: f, units: [u] });
      });
      blocks.forEach((b) => {
        b.width = b.units.reduce((s, u) => s + unitWidth(u), 0) + (b.units.length - 1) * UNIT_GAP;
        if (b.family) {
          const ps = b.family.parents.filter((p) => rowOf[p] < r && left[p] !== undefined);
          const centre = ps.reduce((s, p) => s + left[p] + CARD_W / 2, 0) / ps.length;
          b.want = centre - b.width / 2;
        } else b.want = null;
      });
      // family-less blocks follow their left neighbour (or precede the right one)
      for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].want !== null) continue;
        if (i > 0 && blocks[i - 1].want !== null) blocks[i].want = blocks[i - 1].want + blocks[i - 1].width + FAMILY_GAP;
      }
      for (let i = blocks.length - 1; i >= 0; i--) {
        if (blocks[i].want !== null) continue;
        if (i < blocks.length - 1 && blocks[i + 1].want !== null) blocks[i].want = blocks[i + 1].want - blocks[i].width - FAMILY_GAP;
      }
      blocks.forEach((b) => { if (b.want === null) b.want = 0; });
      // Blocks keep their order and never overlap; where they do not all
      // fit under their parents the row widens (blocks are spread to the
      // nearest positions that fit), never one family under another couple.
      const lefts = orderedPlacement(blocks.map((b) => ({
        w: b.width, gapBefore: FAMILY_GAP, want: b.want, weight: b.family ? 1 : 0.3,
      })));
      blocks.forEach((b, bi) => {
        let x = lefts[bi];
        b.units.forEach((u, ui) => {
          unitLeftGap[u[0]] = ui === 0 ? FAMILY_GAP : UNIT_GAP;
          u.forEach((id, k) => { left[id] = x + k * (CARD_W + CARD_GAP); });
          x += unitWidth(u) + UNIT_GAP;
        });
      });
    }
  };

  // Parents move toward the middle of their children; a row may spread so
  // that every couple sits over its own children (order is never changed).
  const centreParents = () => {
    for (let r = rows.length - 2; r >= 0; r--) {
      const units = rowUnits[r];
      const items = units.map((u, i) => {
        const set = new Set(u);
        const kids = families.filter((f) => f.row > r && f.parents.every((p) => set.has(p))).flatMap((f) => f.children);
        const cur = left[u[0]];
        const gapBefore = i === 0 ? 0 : unitLeftGap[u[0]];
        if (!kids.length) return { w: unitWidth(u), gapBefore, want: cur, weight: 0.25 };
        const lo = Math.min(...kids.map((k) => left[k]));
        const hi = Math.max(...kids.map((k) => left[k] + CARD_W));
        return { w: unitWidth(u), gapBefore, want: (lo + hi) / 2 - unitWidth(u) / 2, weight: 1 };
      });
      const lefts = orderedPlacement(items);
      units.forEach((u, i) => u.forEach((id, k) => { left[id] = lefts[i] + k * (CARD_W + CARD_GAP); }));
    }
  };

  // a few rounds of "children under parents" and "parents over children"
  placeRows(0);
  for (let round = 0; round < 3; round++) {
    centreParents();
    placeRows(1);
  }
  centreParents();

  const allLefts = Object.values(left);
  const shift = allLefts.length ? MARGIN - Math.min(...allLefts) : 0;
  Object.keys(left).forEach((id) => { left[id] += shift; });
  const cx = (id) => left[id] + CARD_W / 2;

  // ---------- connectors ----------
  // A terminal is where a conn touches a card or a couple line:
  //   {card, side: "top" | "bottom"} or {couple: [a, b]} (drop from the line).
  const conns = [];
  families.forEach((f) => {
    const g = f.row - 1;
    conns.push({ id: f.id, type: "parent-child", gap: g, family: f, parents: f.parents, children: f.children, terms: [] });
  });
  siblingPairs.forEach(([a, b]) => {
    const fa = parentsOf[a] ? [...parentsOf[a]].sort().join(",") : null;
    const fb = parentsOf[b] ? [...parentsOf[b]].sort().join(",") : null;
    if (fa !== null && fa === fb) return; // already joined through the shared parents
    conns.push({ id: `s${a}-${b}`, type: "sibling", gap: Math.min(rowOf[a], rowOf[b]) - 1, ends: [a, b], terms: [] });
  });
  Object.keys(coupleType).sort().forEach((k) => {
    const [a, b] = k.split("-").map(Number);
    if (adjacentCouple(a, b)) return; // drawn as a short line between the cards
    conns.push({ id: `c${k}`, type: coupleType[k], gap: Math.min(rowOf[a], rowOf[b]) - 1, ends: [a, b], terms: [] });
  });

  // Occupancy of vertical lines per band: "g<i>" for gap i, "r<i>" for row i.
  const occ = {};
  const isFree = (band, x, conn) => !(occ[band] || []).some((o) => o.conn !== conn && Math.abs(o.x - x) < MIN_SEP);
  const occupy = (band, x, conn) => { (occ[band] = occ[band] || []).push({ x, conn }); };
  const usedSlots = {};

  // Bands a vertical crosses from a terminal on row rp (given side) to gap g.
  const bandsFrom = (rp, side, g) => {
    const out = [];
    if (side === "bottom") { for (let i = rp; i <= g; i++) { out.push(`g${i}`); if (i + 1 <= g) out.push(`r${i + 1}`); } }
    else { for (let i = rp - 1; i >= g; i--) { out.push(`g${i}`); if (i - 1 >= g) out.push(`r${i}`); } }
    return out;
  };
  const firstGapBand = (rp, side) => (side === "bottom" ? `g${rp}` : `g${rp - 1}`);

  const SLOT_OFFSETS = [0, -14, 14, -28, 28, -42, 42];
  const cardTerminal = (conn, id, side, preferCentre) => {
    const slotKey = `${id}:${side}`;
    const used = usedSlots[slotKey] = usedSlots[slotKey] || [];
    const band = firstGapBand(rowOf[id], side);
    const offs = preferCentre ? SLOT_OFFSETS : SLOT_OFFSETS.slice(1).concat([0]);
    let pick = null;
    for (const o of offs) {
      const x = cx(id) + o;
      if (used.some((u) => Math.abs(u - x) < MIN_SEP)) continue;
      if (!isFree(band, x, conn.id)) continue;
      pick = x; break;
    }
    if (pick === null) {
      // crowded card: take any slot not used on this card (the layout tests
      // report it if it still touches another conn's line)
      const o = offs.find((oo) => !used.some((u) => Math.abs(u - (cx(id) + oo)) < 1));
      pick = cx(id) + (o ?? 0);
    }
    used.push(pick);
    occupy(band, pick, conn.id);
    conn.terms.push({ card: id, side, x: pick });
  };

  // 1) every child's drop lands in the middle of its card
  conns.filter((c) => c.family).forEach((c) => c.children.forEach((id) => cardTerminal(c, id, rowOf[id] > c.gap ? "top" : "bottom", true)));
  // 2) a couple's drop from the middle of their couple line, moved sideways
  //    if another conn already has a vertical line there
  conns.filter((c) => c.family).forEach((c) => {
    const ps = c.parents;
    if (ps.length === 2 && adjacentCouple(ps[0], ps[1]) && rowOf[ps[0]] <= c.gap) {
      const [a, b] = indexInRow[ps[0]] < indexInRow[ps[1]] ? ps : [ps[1], ps[0]];
      const mid = (left[a] + CARD_W + left[b]) / 2;
      const band = `g${rowOf[a]}`;
      const x = [0, -12, 12].map((o) => mid + o).find((xx) => isFree(band, xx, c.id));
      if (x !== undefined) {
        occupy(band, x, c.id);
        c.terms.push({ couple: [a, b], x });
        return;
      }
    }
    // otherwise every parent drops from its own card
    ps.forEach((p) => cardTerminal(c, p, rowOf[p] <= c.gap ? "bottom" : "top", ps.length === 1));
  });
  // 3) loose sibling links and couples that are not side by side
  conns.filter((c) => !c.family).forEach((c) => c.ends.forEach((id) => cardTerminal(c, id, rowOf[id] > c.gap ? "top" : "bottom", false)));

  // ---------- vertical paths through rows (corridors) ----------
  // A terminal whose card is more than one row away from its conn's gap must
  // pass the rows in between through a free corridor between units; the
  // sideways move is a short "jog" in the gap before that row.
  const rowSpans = rows.map((_, r) => rowUnits[r].map((u) => [left[u[0]], left[u[u.length - 1]] + CARD_W]));
  const corridorX = (r, x, conn) => {
    const spans = rowSpans[r];
    const blocked = (xx) => spans.some(([a, b]) => xx > a - MIN_SEP && xx < b + MIN_SEP) || !isFree(`r${r}`, xx, conn);
    if (!blocked(x)) return x;
    const cands = [];
    for (let i = 0; i + 1 < spans.length; i++) {
      const m = (spans[i][1] + spans[i + 1][0]) / 2;
      cands.push(m, m - MIN_SEP, m + MIN_SEP);
    }
    if (spans.length) for (let k = 1; k <= 8; k++) cands.push(spans[0][0] - MIN_SEP * k - 6, spans[spans.length - 1][1] + MIN_SEP * k + 6);
    cands.sort((p, q) => Math.abs(p - x) - Math.abs(q - x) || p - q);
    return cands.find((xx) => !blocked(xx)) ?? x;
  };
  conns.forEach((c) => {
    c.terms.forEach((t) => {
      const rp = t.card !== undefined ? rowOf[t.card] : rowOf[t.couple[0]];
      const side = t.card !== undefined ? t.side : "bottom";
      const bands = bandsFrom(rp, side, c.gap);
      t.path = []; // [{band, x}] ; consecutive x changes become jogs
      let x = t.x;
      bands.forEach((band, bi) => {
        if (band[0] === "r") {
          const nx = corridorX(Number(band.slice(1)), x, c.id);
          if (nx !== x) {
            const prev = t.path[t.path.length - 1];
            prev.jogTo = nx; // jog in the gap just before this row
            x = nx;
          }
          occupy(band, x, c.id);
        } else if (bi > 0) occupy(band, x, c.id);
        t.path.push({ band, x });
      });
      t.endX = x; // x where it meets the lane
    });
  });

  // ---------- lanes (interval colouring per gap) ----------
  const laneItems = {}; // gap -> [{conn, lo, hi, kind, ref}]
  const addItem = (g, item) => { (laneItems[g] = laneItems[g] || []).push(item); };
  conns.forEach((c) => {
    const xs = c.terms.map((t) => t.endX);
    c.bar = { lo: Math.min(...xs), hi: Math.max(...xs) };
    addItem(c.gap, { conn: c.id, lo: c.bar.lo, hi: c.bar.hi, kind: "bar", ref: c });
    c.terms.forEach((t) => t.path.forEach((p) => {
      if (p.jogTo !== undefined) {
        p.jog = { lo: Math.min(p.x, p.jogTo), hi: Math.max(p.x, p.jogTo) };
        addItem(Number(p.band.slice(1)), { conn: c.id, lo: p.jog.lo, hi: p.jog.hi, kind: "jog", ref: p });
      }
    }));
  });
  const laneCount = {};
  Object.keys(laneItems).forEach((g) => {
    const items = laneItems[g].sort((a, b) => a.lo - b.lo || a.hi - b.hi || (a.conn < b.conn ? -1 : a.conn > b.conn ? 1 : 0));
    const laneEnd = [];
    items.forEach((it) => {
      let lane = laneEnd.findIndex((end) => end + MIN_SEP <= it.lo);
      if (lane === -1) { lane = laneEnd.length; laneEnd.push(it.hi); } else laneEnd[lane] = it.hi;
      it.ref[it.kind === "bar" ? "lane" : "jogLane"] = lane;
    });
    laneCount[g] = laneEnd.length;
  });

  // ---------- row and lane y positions ----------
  const needed = (n) => 2 * GAP_PAD + Math.max(0, n - 1) * LANE_STEP;
  const gapHeight = (g) => {
    const n = laneCount[g] || 0;
    if (g < 0 || g >= rows.length - 1) return n ? needed(n) : 0;
    return Math.max(MIN_ROW_GAP, needed(n));
  };
  const rowTop = [];
  const gapTop = {};
  let y = MARGIN;
  gapTop[-1] = y; y += gapHeight(-1);
  rows.forEach((_, r) => { rowTop[r] = y; y += CARD_H; gapTop[r] = y; y += gapHeight(r); });
  const height = y + MARGIN;
  const laneY = (g, lane) => {
    const n = laneCount[g] || 1;
    return gapTop[g] + (gapHeight(g) - needed(n)) / 2 + GAP_PAD + lane * LANE_STEP;
  };

  const cards = {};
  nodes.forEach((n) => { cards[n.id] = { x: left[n.id], y: rowTop[rowOf[n.id]], w: CARD_W, h: CARD_H, row: rowOf[n.id] }; });

  // ---------- segments ----------
  const segments = [];
  const markers = [];
  // couple lines between side-by-side partners (ring / "//" / plain)
  Object.keys(coupleType).sort().forEach((k) => {
    const [a, b] = k.split("-").map(Number);
    if (!adjacentCouple(a, b)) return;
    const [l, r] = left[a] < left[b] ? [a, b] : [b, a];
    const yy = rowTop[rowOf[a]] + CARD_H / 2;
    segments.push({ x1: left[l] + CARD_W, y1: yy, x2: left[r], y2: yy, type: coupleType[k], conn: `c${k}` });
    const mx = (left[l] + CARD_W + left[r]) / 2;
    if (coupleType[k] === "spouse") markers.push({ x: mx, y: yy, kind: "ring" });
    else if (coupleType[k] === "ex-spouse") markers.push({ x: mx, y: yy, kind: "ex" });
  });
  const bandY = (band) => {
    const i = Number(band.slice(1));
    return band[0] === "g" ? [gapTop[i], gapTop[i] + gapHeight(i)] : [rowTop[i], rowTop[i] + CARD_H];
  };
  conns.forEach((c) => {
    const lineType = c.type;
    const ly = laneY(c.gap, c.lane);
    c.terms.forEach((t) => {
      // start point on the card edge or on the couple line
      let sy;
      if (t.card !== undefined) sy = t.side === "bottom" ? rowTop[rowOf[t.card]] + CARD_H : rowTop[rowOf[t.card]];
      else sy = rowTop[rowOf[t.couple[0]]] + CARD_H / 2;
      let x = t.x;
      let cy = sy;
      t.path.forEach((p, pi) => {
        const last = pi === t.path.length - 1;
        const [b0, b1] = bandY(p.band);
        const down = t.card === undefined || t.side === "bottom";
        // y where this band's vertical ends: the lane (last band), the jog lane, or the band edge
        let ey = last ? ly : (down ? b1 : b0);
        if (p.jogTo !== undefined) ey = laneY(Number(p.band.slice(1)), p.jogLane);
        if (ey !== cy) segments.push({ x1: x, y1: cy, x2: x, y2: ey, type: lineType, conn: c.id });
        cy = ey;
        if (p.jogTo !== undefined) {
          segments.push({ x1: Math.min(x, p.jogTo), y1: ey, x2: Math.max(x, p.jogTo), y2: ey, type: lineType, conn: c.id });
          x = p.jogTo;
          const endY = last ? ly : (down ? b1 : b0);
          if (endY !== cy) segments.push({ x1: x, y1: cy, x2: x, y2: endY, type: lineType, conn: c.id });
          cy = endY;
        }
      });
    });
    if (c.bar.hi - c.bar.lo > 0.5) segments.push({ x1: c.bar.lo, y1: ly, x2: c.bar.hi, y2: ly, type: lineType, conn: c.id });
    if (!c.family && c.type === "spouse") markers.push({ x: (c.bar.lo + c.bar.hi) / 2, y: ly, kind: "ring" });
    if (!c.family && c.type === "ex-spouse") markers.push({ x: (c.bar.lo + c.bar.hi) / 2, y: ly, kind: "ex" });
  });

  // ---------- hops ----------
  const verticals = segments.filter((s) => s.x1 === s.x2);
  segments.filter((s) => s.y1 === s.y2 && s.x2 > s.x1).forEach((h) => {
    const hops = [];
    verticals.forEach((v) => {
      if (v.conn === h.conn) return;
      const lo = Math.min(v.y1, v.y2);
      const hi = Math.max(v.y1, v.y2);
      if (v.x1 > h.x1 + 0.5 && v.x1 < h.x2 - 0.5 && h.y1 > lo + 0.5 && h.y1 < hi - 0.5) hops.push(v.x1);
    });
    if (hops.length) h.hops = [...new Set(hops)].sort((a, b) => a - b);
  });

  const width = Math.max(0, ...nodes.map((n) => left[n.id] + CARD_W)) + MARGIN;
  return { width, height, cards, segments, markers, families: families.map((f) => ({ id: f.id, parents: f.parents, children: f.children })) };
}

/** SVG path for a horizontal segment with hops (semicircles) at crossings. */
export function segmentPath(s) {
  if (!s.hops || !s.hops.length || s.y1 !== s.y2) return `M${s.x1},${s.y1} L${s.x2},${s.y2}`;
  let d = `M${s.x1},${s.y1}`;
  s.hops.forEach((x) => { d += ` L${x - HOP_R},${s.y1} A${HOP_R},${HOP_R} 0 0 1 ${x + HOP_R},${s.y1}`; });
  return `${d} L${s.x2},${s.y2}`;
}
