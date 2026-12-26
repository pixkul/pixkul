import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { layoutFamilyTree } from "../../frontend/src/components/familyTreeLayout.js";
import { checkTreeDrawing } from "./checker.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RANDOM = Number(process.env.TREE_GUARD_RANDOM || 220);

// build every tree once, in a temporary folder removed at the end.
const dir = mkdtempSync(join(tmpdir(), "pixkul-tree-guard-"));
execFileSync(process.env.PYTHON || "python3", [join(HERE, "gen_trees.py"), "--out", dir, "--random", String(RANDOM)], { stdio: "pipe" });
const trees = readdirSync(dir).filter((f) => f.endsWith(".json")).sort()
  .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
rmSync(dir, { recursive: true, force: true });

const byName = Object.fromEntries(trees.map((t) => [t.name, t]));
const idOf = (t, n) => t.nodes.find((x) => x.name === n).id;
const drawn = (t) => {
  const lay = layoutFamilyTree(t.nodes, t.edges);
  return { lay, problems: checkTreeDrawing(t, lay.cards, lay.segments) };
};
const fmt = (ps) => ps.slice(0, 12).map((p) => `${p.rule}: ${p.msg}`).join("\n");

test("generator produced the fixed shapes, edge cases and at least 200 random trees", () => {
  for (const n of ["single_parent_beside_couple", "four_generations_two_couples", "cr025_ex_partner", "cr026_clusters", "single_parent",
    "half_siblings", "two_partners", "cousin_marriage", "untagged_coparents", "siblings_no_parents", "wide_row"]) {
    assert.ok(byName[n], `missing fixture ${n}`);
  }
  assert.ok(trees.filter((t) => t.name.startsWith("random_")).length >= Math.min(200, RANDOM));
  assert.equal(byName.single_parent_beside_couple.nodes.length, 17);
  assert.equal(byName.four_generations_two_couples.nodes.length, 25);
});

test("in the single-parent-beside-couple tree the single parent's line reaches only her own child", () => {
  const t = byName.single_parent_beside_couple;
  const { problems } = drawn(t);
  assert.deepEqual(problems, [], fmt(problems));
});

test("in the four-generations-two-couples tree each couple's children stand under that couple", () => {
  const t = byName.four_generations_two_couples;
  const { lay, problems } = drawn(t);
  assert.deepEqual(problems, [], fmt(problems));
  const mid = (a, b) => (lay.cards[idOf(t, a)].x + lay.cards[idOf(t, b)].x) / 2 + 50;
  const span = (names) => [Math.min(...names.map((n) => lay.cards[idOf(t, n)].x)), Math.max(...names.map((n) => lay.cards[idOf(t, n)].x + 100))];
  const [tl, tr] = span(["Tom", "Amy"]);
  const [ll, lr] = span(["Lucy", "Jack"]);
  // the two families do not interleave, and each block is closer to its own parents
  assert.ok(tr < ll || lr < tl, "families interleave");
  const ownT = Math.abs((tl + tr) / 2 - mid("Adam", "Beth")), otherT = Math.abs((tl + tr) / 2 - mid("Noah", "Cara"));
  const ownL = Math.abs((ll + lr) / 2 - mid("Noah", "Cara")), otherL = Math.abs((ll + lr) / 2 - mid("Adam", "Beth"));
  assert.ok(ownT < otherT && ownL < otherL, "a family is closer to the other couple than to its own parents");
});

test("no two families' bars share a height where their x ranges overlap (fixed shapes)", () => {
  for (const n of ["single_parent_beside_couple", "four_generations_two_couples"]) {
    const { problems } = drawn(byName[n]);
    assert.equal(problems.filter((p) => p.rule === "R3").length, 0, fmt(problems));
  }
});

test("the same tree gives the same drawing every time", () => {
  for (const t of trees.slice(0, 40)) {
    assert.equal(JSON.stringify(layoutFamilyTree(t.nodes, t.edges)), JSON.stringify(layoutFamilyTree(t.nodes, t.edges)));
  }
});

test("rules R1-R8 hold on every fixed shape and edge case", () => {
  const bad = [];
  trees.filter((t) => !t.name.startsWith("random_")).forEach((t) => {
    const { problems } = drawn(t);
    if (problems.length) bad.push(`${t.name}:\n${fmt(problems)}`);
  });
  assert.deepEqual(bad, [], bad.join("\n\n"));
});

test("rules R1-R8 hold on every seeded random tree (up to 6 generations, 150 people)", () => {
  const bad = [];
  let biggest = 0;
  trees.filter((t) => t.name.startsWith("random_")).forEach((t) => {
    biggest = Math.max(biggest, t.nodes.length);
    const { problems } = drawn(t);
    if (problems.length) bad.push(`${t.name} (${t.nodes.length} people):\n${fmt(problems)}`);
  });
  assert.deepEqual(bad, [], `${bad.length} trees fail\n` + bad.slice(0, 8).join("\n\n"));
  console.log(`random trees: ${trees.filter((t) => t.name.startsWith("random_")).length}, largest ${biggest} people`);
});

test("layout time on the largest trees stays small", () => {
  const big = [...trees].sort((a, b) => b.nodes.length - a.nodes.length).slice(0, 5);
  const t0 = performance.now();
  big.forEach((t) => layoutFamilyTree(t.nodes, t.edges));
  const ms = (performance.now() - t0) / big.length;
  console.log(`layout of the 5 largest trees (${big.map((t) => t.nodes.length).join(", ")} people): ${ms.toFixed(1)} ms each`);
  assert.ok(ms < 500);
});

test("the checker itself catches merged family lines (such a drawing must fail)", () => {
  // Hand-made drawing where every bar sits halfway between the rows, so Nora's
  // drop line ends on the Iris + Victor bar. The checker must report R8 (wrong
  // children reached) and R3 (two bars at one height).
  const tree = {
    nodes: [1, 2, 3, 4, 5, 6].map((id) => ({ id, name: ["", "Iris", "Victor", "Nora", "Ben", "Sam", "Daisy"][id] })),
    edges: [
      { from_id: 1, to_id: 2, edge_type: "spouse" },
      ...[4, 5].flatMap((c) => [{ from_id: 1, to_id: c, edge_type: "parent-child" }, { from_id: 2, to_id: c, edge_type: "parent-child" }]),
      { from_id: 3, to_id: 6, edge_type: "parent-child" },
    ],
  };
  const card = (x, y) => ({ x, y, w: 100, h: 124 });
  const cards = { 1: card(0, 0), 2: card(140, 0), 3: card(380, 0), 4: card(100, 200), 5: card(380, 200), 6: card(560, 200) };
  const busY = 162;
  const segs = [
    { x1: 100, y1: 62, x2: 140, y2: 62, type: "spouse" },
    { x1: 120, y1: 124, x2: 120, y2: busY, type: "parent-child" },     // Iris + Victor drop
    { x1: 120, y1: busY, x2: 430, y2: busY, type: "parent-child" },    // their bar, to Sam
    { x1: 150, y1: busY, x2: 150, y2: 200, type: "parent-child" },
    { x1: 430, y1: busY, x2: 430, y2: 200, type: "parent-child" },
    { x1: 430, y1: 124, x2: 430, y2: busY, type: "parent-child" },     // Nora's drop lands on that bar
    { x1: 430, y1: busY, x2: 610, y2: busY, type: "parent-child" },    // Nora's bar, same height
    { x1: 610, y1: busY, x2: 610, y2: 200, type: "parent-child" },
  ];
  const rules = new Set(checkTreeDrawing(tree, cards, segs).map((p) => p.rule));
  assert.ok(rules.has("R8"), "merged family lines were not detected");
  assert.ok(rules.has("R3"), "two bars at the same height were not detected");
});
