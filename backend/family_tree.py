"""
family_tree.py

Patrilineal-preferred family tree with in-law encapsulation.

FIXES IN THIS VERSION (based on real user testing):

1. Direct parents (father AND mother) are ALWAYS blood relatives, never
   in-laws -- an earlier version conflated two different things: "is
   this person's own ancestry auto-expanded" (the father-preference
   rule, which only decides whose ancestors we climb further) with
   "is this person actually blood-related" (which mother clearly is --
   she has a direct, explicit parent-child tag to her child, same as
   father does). Only genuinely married-in people with NO blood tie
   (e.g. father's brother's wife) are `is_in_law: true`. A blood
   relative whose own ancestors simply aren't auto-expanded (the
   non-preferred parent) gets `has_hidden_lineage: true` instead --
   the frontend shows a DIFFERENT, correctly-labeled button for this
   than the "In-Laws" one.

2. A relationship only needs to be tagged from ONE side to be
   recognized -- if John is tagged as Sam's father (explicit "father"
   tag on Sam's record) OR Sam is tagged as John's son (a "son" tag on
   John's record), either one alone is enough; the other side doesn't
   also need an explicit, separate tag. Previously, spine-building
   (_preferred_parent) only checked the EXPLICIT father/mother tag
   direction and ignored a reverse-direction son/daughter tag that
   established the same relationship from the other person's card.

3. Sibling and spouse connections are given DISTINCT edge types
   ("sibling" vs "spouse") so the frontend can render them in
   different colors -- previously both were merged into one generic
   "sibling" edge type, making it impossible to visually tell a
   sibling pair from a married couple.

sample_face_id falls back to "any existing face for this person" when
representative_face_id is NULL, matching /api/persons.
"""
from db import get_conn

MAX_ANCESTOR_GENERATIONS = 10  # safety bound against a malformed/cyclic tag chain


def _get_display_face_ids():
    with get_conn() as conn:
        override_rows = conn.execute(
            "SELECT id, representative_face_id FROM persons "
            "WHERE representative_face_id IS NOT NULL"
        ).fetchall()
        fallback_rows = conn.execute(
            "SELECT person_id, MIN(id) as face_id FROM faces "
            "WHERE person_id IS NOT NULL AND is_angle = 0 GROUP BY person_id"  # Visible faces
        ).fetchall()
    display_face = {r["person_id"]: r["face_id"] for r in fallback_rows}
    for r in override_rows:
        display_face[r["id"]] = r["representative_face_id"]
    return display_face


def _load_relationship_maps(all_rels):
    """
    CRITICAL: the storage convention is "person_id IS THE [type] OF
    related_person_id" -- e.g. (person_id=Ashok, related_person_id=
    Rahul, type="father") means ASHOK is Rahul's father (Ashok is
    the parent). This was gotten BACKWARDS in earlier versions of this
    file, which treated related_person_id as the parent instead --
    confirmed and fixed against real tagged data, not assumed.
    """
    father_of, mother_of = {}, {}
    children_of = {}       # parent_id -> set of child_id, aggregated from BOTH
                            # father/mother tags AND son/daughter reverse tags
    sibling_of = {}         # blood: brother/sister
    spouse_of = {}          # in-law: husband/wife
    friends = {}
    relatives = {}
    ex_spouse_of = {}       # former partners (ex-husband/ex-wife), both directions

    for r in all_rels:
        pid, rid, rtype = r["person_id"], r["related_person_id"], r["relationship_type"]
        if rtype == "father":
            # pid IS THE FATHER of rid: pid=parent, rid=child.
            father_of[rid] = pid
            children_of.setdefault(pid, set()).add(rid)
        elif rtype == "mother":
            mother_of[rid] = pid
            children_of.setdefault(pid, set()).add(rid)
        elif rtype in ("son", "daughter"):
            # pid IS THE SON/DAUGHTER of rid: pid=child, rid=parent.
            children_of.setdefault(rid, set()).add(pid)
        elif rtype in ("brother", "sister"):
            sibling_of.setdefault(pid, set()).add(rid)
            sibling_of.setdefault(rid, set()).add(pid)
        elif rtype in ("husband", "wife"):
            spouse_of.setdefault(pid, set()).add(rid)
            spouse_of.setdefault(rid, set()).add(pid)
        elif rtype == "friend":
            friends.setdefault(pid, set()).add(rid)
            friends.setdefault(rid, set()).add(pid)
        elif rtype == "relative":
            relatives.setdefault(pid, set()).add(rid)
            relatives.setdefault(rid, set()).add(pid)
        elif rtype in ("ex-husband", "ex-wife"):
            # kept out of spouse_of on purpose -- an ex is neither a
            # current couple (ring) nor an in-law whose family is expanded.
            ex_spouse_of.setdefault(pid, set()).add(rid)
            ex_spouse_of.setdefault(rid, set()).add(pid)

    return father_of, mother_of, children_of, sibling_of, spouse_of, friends, relatives, ex_spouse_of


def build_family_tree(root_person_id):
    with get_conn() as conn:
        all_rels = conn.execute("SELECT * FROM relationships").fetchall()
        all_persons = {
            r["id"]: dict(r) for r in conn.execute(
                "SELECT id, name, representative_face_id FROM persons"
            ).fetchall()
        }

    if root_person_id not in all_persons:
        return {"nodes": [], "edges": []}

    display_face_ids = _get_display_face_ids()
    # ex_spouse_of added (former partners).
    father_of, mother_of, children_of, sibling_of, spouse_of, friends, relatives, ex_spouse_of = \
        _load_relationship_maps(all_rels)

    # Reverse lookup covering BOTH explicit father/mother tags and
    # reverse-direction son/daughter tags -- fix #2: a relationship
    # only needs to be tagged from one side.
    parent_ids_of = {}
    for parent_id, kids in children_of.items():
        for child_id in kids:
            parent_ids_of.setdefault(child_id, set()).add(parent_id)

    def has_own_tagged_parent(pid):
        return bool(father_of.get(pid) or mother_of.get(pid) or parent_ids_of.get(pid))

    def preferred_parent(person_id):
        """Father if explicitly tagged, else mother if explicitly
        tagged, else whatever's inferable from a reverse son/daughter
        tag (fix #2), else None."""
        if person_id in father_of:
            return father_of[person_id], "father"
        if person_id in mother_of:
            return mother_of[person_id], "mother"
        inferred = parent_ids_of.get(person_id)
        if inferred:
            return sorted(inferred)[0], "inferred"
        return None, None

    def other_known_parents(person_id, preferred_id):
        """Every OTHER parent known for person_id (explicit or
        inferred), besides the preferred one -- these are still BLOOD
        relatives (fix #1), just not the auto-expanded side."""
        others = set()
        f = father_of.get(person_id)
        if f and f != preferred_id:
            others.add(f)
        m = mother_of.get(person_id)
        if m and m != preferred_id:
            others.add(m)
        for p in parent_ids_of.get(person_id, set()):
            if p != preferred_id:
                others.add(p)
        return others

    # ---------- Build the spine (root -> preferred parent -> ...) ----------
    spine = [root_person_id]
    seen_spine = {root_person_id}
    current = root_person_id
    for _ in range(MAX_ANCESTOR_GENERATIONS):
        parent_id, _ptype = preferred_parent(current)
        if not parent_id or parent_id not in all_persons or parent_id in seen_spine:
            break
        spine.append(parent_id)
        seen_spine.add(parent_id)
        current = parent_id

    levels = {pid: -i for i, pid in enumerate(spine)}
    visited = set(spine)
    in_law_ids = set()           # married in, NO blood tie
    hidden_lineage_ids = set()   # blood, but their own ancestors aren't auto-expanded (non-preferred side)

    # ---------- At every spine level: blood siblings + spine's own spouse ----------
    generation = {}
    for i, pid in enumerate(spine):
        lvl = levels[pid]
        gen = generation.setdefault(lvl, set())
        gen.add(pid)
        for sib in sibling_of.get(pid, set()):
            if sib in all_persons:
                gen.add(sib)
                if sib not in levels:
                    levels[sib] = lvl
                    visited.add(sib)
        for sp in spouse_of.get(pid, set()):
            if sp in all_persons and sp not in visited:
                gen.add(sp)
                levels[sp] = lvl
                visited.add(sp)
                if i == 0:
                    # This IS root's own spouse -- root marrying someone
                    # isn't "in-law to root's own family", it's root's own
                    # direct relationship. Always "Other Side", never In-Laws.
                    is_blood_co_parent = True
                else:
                    # For any OTHER spine member, their spouse is only
                    # "Other Side" (not In-Laws) if that spouse is ALSO a
                    # blood parent of the spine child directly below them
                    # (an explicit husband/wife tag between two people who
                    # are ALSO both separately tagged as that child's
                    # parents -- i.e. this genuinely is the other parent,
                    # not an unrelated in-law).
                    spine_child = spine[i - 1]
                    is_blood_co_parent = (
                        father_of.get(spine_child) == sp
                        or mother_of.get(spine_child) == sp
                        or sp in parent_ids_of.get(spine_child, set())
                    )
                if is_blood_co_parent:
                    if has_own_tagged_parent(sp):
                        hidden_lineage_ids.add(sp)
                else:
                    in_law_ids.add(sp)

    # ---------- Spouses of the siblings just added (e.g. father's brother's wife) ----------
    for lvl in list(generation.keys()):
        for pid in list(generation[lvl]):
            if pid in in_law_ids:
                continue
            for sp in spouse_of.get(pid, set()):
                if sp in all_persons and sp not in generation[lvl]:
                    generation[lvl].add(sp)
                    if sp not in levels:
                        levels[sp] = lvl
                        visited.add(sp)
                        in_law_ids.add(sp)

    # ---------- Add the non-preferred parent(s) at each spine level -- BLOOD, not in-law (fix #1) ----------
    blood_pairs = []  # (preferred_id, other_id) needing a "spouse"-styled edge, but NOT flagged in-law
    for spine_child in spine:
        preferred_id, _ptype = preferred_parent(spine_child)
        if not preferred_id or preferred_id not in levels:
            continue
        for other_id in other_known_parents(spine_child, preferred_id):
            if other_id in all_persons and other_id not in visited:
                lvl = levels[preferred_id]
                generation.setdefault(lvl, set()).add(other_id)
                levels[other_id] = lvl
                visited.add(other_id)
                # Blood relative -- explicitly NOT added to in_law_ids.
                if has_own_tagged_parent(other_id):
                    hidden_lineage_ids.add(other_id)
                blood_pairs.append((preferred_id, other_id))

    # ---------- Fold in children of BLOOD relatives at each ancestor generation ----------
    ancestor_levels = sorted([lvl for lvl in generation if lvl < 0], reverse=True)
    for lvl in ancestor_levels:
        child_lvl = lvl + 1
        child_gen = generation.setdefault(child_lvl, set())
        for person_id in generation[lvl]:
            if person_id in in_law_ids:
                continue
            for child_id in children_of.get(person_id, set()):
                if child_id not in all_persons:
                    continue
                if child_id not in levels:
                    levels[child_id] = child_lvl
                    child_gen.add(child_id)
                    visited.add(child_id)
                elif levels[child_id] == child_lvl:
                    child_gen.add(child_id)
                    visited.add(child_id)
        # SEPARATE pass: add a spouse for every blood person just folded
        # into this generation. This mirrors the root's-own-generation
        # fix above -- this loop only ever discovers people via a
        # parent-child tag (e.g. Arjun, Deepa, and Priya all
        # sharing parents Prakash & Shanta), and had NO spouse-adding
        # logic anywhere in it, so their spouses (Kavita, Manoj)
        # were silently never shown at all -- not an ordering bug like
        # the previous one, just a genuinely missing step.
        for pid in list(child_gen):
            if pid in in_law_ids:
                continue
            for sp in spouse_of.get(pid, set()):
                if sp in all_persons and sp not in levels:
                    child_gen.add(sp)
                    levels[sp] = child_lvl
                    visited.add(sp)
                    in_law_ids.add(sp)

    # ---------- Children of EVERYONE in root's own generation (root
    # AND siblings -- not just root_person_id alone), then recursively
    # fold in further descendants too. Necessary because siblings live
    # at level 0 (root's own generation), and the separate ancestor-level
    # folding step above only processes levels < 0 (actual ancestor
    # generations), never level 0 itself -- without this, a sibling's
    # own children wouldn't appear in the tree at all. Seeding from
    # every blood member of generation[0] -- not just root -- covers
    # this. ----------
    root_children_lvl = 1
    root_children_gen = generation.setdefault(root_children_lvl, set())
    for parent_id in list(generation.get(0, set())):
        if parent_id in in_law_ids:
            continue  # an in-law's children from elsewhere aren't this lineage
        for child_id in children_of.get(parent_id, set()):
            if child_id not in all_persons or child_id in levels:
                continue
            root_children_gen.add(child_id)
            levels[child_id] = root_children_lvl
            visited.add(child_id)
            for sp in spouse_of.get(child_id, set()):
                if sp in all_persons and sp not in levels:
                    root_children_gen.add(sp)
                    levels[sp] = root_children_lvl
                    visited.add(sp)
                    in_law_ids.add(sp)
            for sib in sibling_of.get(child_id, set()):
                if sib in all_persons and sib not in levels:
                    root_children_gen.add(sib)
                    levels[sib] = root_children_lvl
                    visited.add(sib)

    # SEPARATE second pass: add a spouse for EVERY blood person now in
    # this generation, regardless of how they were discovered above.
    # Necessary for an order-dependent case: when a sibling was
    # discovered via the CASCADE above (as another child's brother/
    # sister) rather than via their own direct parent-child tag, a
    # single combined pass would skip adding that sibling's own
    # spouse entirely -- because by the time the outer loop reached
    # them directly, they were already marked "in levels" and the
    # whole block (including the spouse-adding code) got skipped via
    # `continue`. Doing spouse-adding as its own dedicated pass over
    # everyone already found means it can never be short-circuited by
    # which order people happened to be discovered in.
    for pid in list(root_children_gen):
        if pid in in_law_ids:
            continue
        for sp in spouse_of.get(pid, set()):
            if sp in all_persons and sp not in levels:
                root_children_gen.add(sp)
                levels[sp] = root_children_lvl
                visited.add(sp)
                in_law_ids.add(sp)

    current_lvl = root_children_lvl
    for _ in range(MAX_ANCESTOR_GENERATIONS):
        next_lvl = current_lvl + 1
        next_gen = generation.setdefault(next_lvl, set())
        added_any = False
        for person_id in list(generation.get(current_lvl, set())):
            if person_id in in_law_ids:
                continue  # an in-law's OTHER children (from elsewhere) aren't this lineage
            for child_id in children_of.get(person_id, set()):
                if child_id not in all_persons or child_id in levels:
                    continue
                levels[child_id] = next_lvl
                next_gen.add(child_id)
                visited.add(child_id)
                added_any = True
                for sp in spouse_of.get(child_id, set()):
                    if sp in all_persons and sp not in levels:
                        levels[sp] = next_lvl
                        next_gen.add(sp)
                        visited.add(sp)
                        in_law_ids.add(sp)
        if not added_any:
            break
        current_lvl = next_lvl

    # ---------- former partners (ex-husband / ex-wife) ----------
    # Placed only where they explain the picture: every ex of the root, and
    # any ex who is a parent of someone already in the tree (the other parent
    # of a child from an earlier marriage). They go on their partner's row and
    # are NOT in-laws (their own family is not expanded). Exes left out only
    # raise their partner's ex_count badge. Runs after every expansion pass,
    # so an ex never pulls further people in.
    ex_ids = set()
    for pid in sorted(levels, key=lambda p: (levels[p], p)):
        if pid in in_law_ids:
            continue
        for ex in sorted(ex_spouse_of.get(pid, set())):
            if ex not in all_persons:
                continue
            if ex in levels:
                continue  # already in the tree some other way (e.g. as a blood_pairs parent)
            shares_child = any(c in visited for c in children_of.get(ex, set()))
            if pid == root_person_id or shares_child:
                levels[ex] = levels[pid]
                generation.setdefault(levels[pid], set()).add(ex)
                visited.add(ex)
                ex_ids.add(ex)

    # ---------- Order each level ----------
    # IMPORTANT: spouse pairs are treated as one inseparable UNIT first,
    # THEN sibling-linked units are chained next to each other. Pulling
    # ALL same-level connections (siblings AND spouse) indiscriminately,
    # in one flat pass, breaks on a specific case: if person A has both
    # a sibling B and A's own spouse C, processing A first pulls in
    # BOTH B and C immediately -- which "uses up" adjacency before B's
    # own turn comes to be paired with B's actual spouse D, leaving B
    # stranded next to C (A's spouse) instead of D. Building couples as
    # atomic units before chaining them by sibling relationship avoids
    # this entirely.
    def name_of(pid):
        return all_persons[pid]["name"]

    order = {}
    # Tracks, level by level as they're finalized (levels are processed
    # in ascending order, so a parent level is always positioned before
    # any level of its children), where each person ended up within
    # their row. Used below to position a person's UNIT near their
    # actual parents' position, rather than wherever alphabetical order
    # happens to place them -- without this, a child can end up visually
    # far from their real parents, forcing the elbow connector's
    # horizontal bus line to stretch across and overlap unrelated
    # family units. This was invisible with the old straight-line
    # rendering (just looked like one of many crossing lines) but very
    # obviously wrong once elbow connectors made the mismatch explicit.
    position = {}

    def combined_parents_of(pid):
        parents = set()
        if pid in father_of:
            parents.add(father_of[pid])
        if pid in mother_of:
            parents.add(mother_of[pid])
        parents |= parent_ids_of.get(pid, set())
        return parents

    # Untagged co-parents (blood_pairs) as unit partners; tagged exes
    # keep their own ex placement, so they are left out here.
    coparent_of = {}
    for a, b in blood_pairs:
        if b in ex_spouse_of.get(a, set()) or b in spouse_of.get(a, set()):
            continue
        coparent_of.setdefault(a, set()).add(b)
        coparent_of.setdefault(b, set()).add(a)

    for lvl in sorted(generation.keys()):
        people = generation[lvl]
        people_set = set(people)

        units = []
        assigned = set()
        # a unit is one row block of partners:
        #   [ex's new spouse, ex, ..., person, current spouse, spouse's ex, ...]
        # so every couple line (ring or ex "//") joins two neighbours. Exes are
        # visited last, so they are attached to their partner's unit rather
        # than opening one of their own.
        def free(x, taken):
            return x in people_set and x not in assigned and x not in taken

        for pid in sorted(people, key=lambda p: (p in ex_ids, name_of(p) or "")):
            if pid in assigned:
                continue
            taken = {pid}
            spouse = [s for s in sorted(spouse_of.get(pid, set())) if free(s, taken)][:1]
            # A child's two parents with no partner tag ("co-parent" edge)
            # stand side by side too, so their couple line and the family's
            # drop line never have to run past other cards.
            if not spouse:
                spouse = [s for s in sorted(coparent_of.get(pid, set())) if free(s, taken)][:1]
            taken.update(spouse)
            left = []
            for ex in sorted(ex_spouse_of.get(pid, set())):
                if not free(ex, taken):
                    continue
                taken.add(ex)
                ex_new = [s for s in sorted(spouse_of.get(ex, set())) if free(s, taken)][:1]
                taken.update(ex_new)
                left = ex_new + [ex] + left
            right = list(spouse)
            for sp in spouse:
                for ex in sorted(ex_spouse_of.get(sp, set())):
                    if free(ex, taken):
                        taken.add(ex)
                        right.append(ex)
            unit = left + [pid] + right
            units.append(unit)
            assigned.update(unit)

        # Units are grouped by family below: only one anchor member's parents
        # place a unit, and siblings are chained only inside a family, so one
        # couple's children never slide under another couple.
        def unit_family(unit):
            """The family a row unit hangs under = the parent set (already
            placed in a row above) of ONE anchor member: the first blood member
            (not an in-law, not an ex) with placed parents, else any member with
            placed parents, else None. Returns a sorted tuple of parent ids or None.
            Only the anchor counts, so a spouse's own parents never move the unit;
            the spouse's line to them is drawn as a crossing (hop) by the frontend."""
            ranked = sorted(unit, key=lambda p: (p in in_law_ids or p in ex_ids, unit.index(p)))
            for pid in ranked:
                placed = tuple(sorted(par for par in combined_parents_of(pid) if par in position))
                if placed:
                    return placed
            return None

        def units_are_siblings(u1, u2):
            for a in u1:
                for b in u2:
                    if b in sibling_of.get(a, set()):
                        return True
            return False

        # Group units by family. A unit with no placed parents joins the
        # family of a sibling unit (brother/sister tag only), so tagged siblings
        # still stand together; otherwise it stays family-less (sorted by name,
        # after the families).
        unit_fam = {tuple(u): unit_family(u) for u in units}
        for u in sorted(units, key=lambda u: min(name_of(p) or "" for p in u)):
            if unit_fam[tuple(u)] is not None:
                continue
            for other in units:
                fam = unit_fam[tuple(other)]
                if fam is not None and units_are_siblings(u, other):
                    unit_fam[tuple(u)] = fam
                    break

        def family_rank(fam):
            # Families keep the left-to-right order of their parents
            # (mean index of the parents in their rows; ties by parent ids so the
            # order is the same on every reload). Family-less units last.
            if fam is None:
                return (1, 0.0, ())
            return (0, sum(position[p] for p in fam) / len(fam), fam)

        families = {}
        for u in units:
            families.setdefault(unit_fam[tuple(u)], []).append(u)

        final_units = []
        for fam in sorted(families, key=family_rank):
            members = sorted(families[fam], key=lambda u: min(name_of(p) or "" for p in u))
            # Sibling chaining only INSIDE one family group, so
            # half-siblings stay together without pulling units across families.
            placed_unit_ids = set()
            for unit in members:
                ukey = tuple(unit)
                if ukey in placed_unit_ids:
                    continue
                final_units.append(unit)
                placed_unit_ids.add(ukey)
                for other in members:
                    okey = tuple(other)
                    if okey not in placed_unit_ids and units_are_siblings(unit, other):
                        final_units.append(other)
                        placed_unit_ids.add(okey)

        order[lvl] = [pid for unit in final_units for pid in unit]
        for i, pid in enumerate(order[lvl]):
            position[pid] = i

    ordered_pids = [pid for lvl in sorted(order.keys()) for pid in order[lvl]]

    # ---------- Build response ----------
    nodes, edges, seen_edges = [], [], set()

    for pid in ordered_pids:
        p = all_persons[pid]

        def _badge_list(mapping):
            out = []
            for other_id in mapping.get(pid, set()):
                op = all_persons.get(other_id)
                if op:
                    out.append({"id": other_id, "name": op["name"],
                               "sample_face_id": display_face_ids.get(other_id),
                               "has_own_tree": has_own_tagged_parent(other_id)})
            out.sort(key=lambda x: x["name"] or "")
            return out

        is_in_law = pid in in_law_ids
        has_hidden_lineage = pid in hidden_lineage_ids
        # In-laws get the "In-Laws" button; blood relatives whose own
        # ancestors aren't auto-expanded get a differently-labeled one.
        has_lineage = (is_in_law or has_hidden_lineage) and has_own_tagged_parent(pid)

        # is_ex = drawn here as someone's former partner (dashed card);
        # ex_count = this person's former partners NOT drawn in this tree.
        nodes.append({
            "id": pid, "name": p["name"], "level": levels[pid],
            "sample_face_id": display_face_ids.get(pid), "node_type": "person",
            "friends": _badge_list(friends), "friend_count": len(friends.get(pid, set())),
            "relatives": _badge_list(relatives), "relative_count": len(relatives.get(pid, set())),
            "is_in_law": is_in_law, "has_lineage": has_lineage,
            "is_ex": pid in ex_ids,
            "ex_count": len([e for e in ex_spouse_of.get(pid, set()) if e not in visited]),
        })

    # Sibling edges (blood) -- distinct edge_type from spouse edges (fix #3)
    for pid in ordered_pids:
        for sib in sibling_of.get(pid, set()):
            if sib in visited:
                key = ("sibling",) + tuple(sorted([pid, sib]))
                if key not in seen_edges:
                    seen_edges.add(key)
                    edges.append({"from_id": pid, "to_id": sib, "edge_type": "sibling"})

    # Spouse edges (in-law), including blood_pairs (non-preferred
    # parent shown alongside the preferred one -- visually a couple,
    # even without an explicit husband/wife tag between them)
    for pid in ordered_pids:
        for sp in spouse_of.get(pid, set()):
            if sp in visited:
                key = ("spouse",) + tuple(sorted([pid, sp]))
                if key not in seen_edges:
                    seen_edges.add(key)
                    edges.append({"from_id": pid, "to_id": sp, "edge_type": "spouse"})

    # former partners -> "ex-spouse" (grey "//" connector, no ring).
    for pid in ordered_pids:
        for ex in sorted(ex_spouse_of.get(pid, set())):
            if ex in visited:
                key = ("spouse",) + tuple(sorted([pid, ex]))
                if key not in seen_edges:
                    seen_edges.add(key)
                    edges.append({"from_id": pid, "to_id": ex, "edge_type": "ex-spouse"})

    # a child's two parents are drawn as a couple. They used to get a
    # "spouse" edge (ring) even with no husband/wife tag at all; now a tagged
    # ex gets "ex-spouse" (handled above, same key) and an untagged pair gets
    # "co-parent" (plain grey line), so no marriage is implied.
    for preferred_id, other_id in blood_pairs:
        key = ("spouse",) + tuple(sorted([preferred_id, other_id]))
        if key not in seen_edges:
            seen_edges.add(key)
            edges.append({"from_id": preferred_id, "to_id": other_id, "edge_type": "co-parent"})

    # Parent-child edges
    for pid in ordered_pids:
        for parent_candidate, kids in children_of.items():
            if pid in kids and parent_candidate in visited:
                key = ("parent-child", parent_candidate, pid)
                if key not in seen_edges:
                    seen_edges.add(key)
                    edges.append({"from_id": parent_candidate, "to_id": pid, "edge_type": "parent-child"})

    return {"nodes": nodes, "edges": edges}
