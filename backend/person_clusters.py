"""
Persons tab clusters.

Relationship rows read "person_id IS THE <type> OF related_person_id"
(see family_tree._load_relationship_maps for the same convention).
Everything here is computed on request from the relationships table;
nothing is stored except the anchor (app_settings) and an optional
per-person override (persons.cluster_override).
"""
from collections import deque

from db import get_conn

ANCHOR_KEY = "persons_anchor_id"
CLUSTERS = ("blood", "marriage", "former", "relative", "friend", "none")
PRIORITY = ("blood", "marriage", "former", "relative", "friend")

# Word for "related_person -> person" when the row says person IS THE <type> OF related_person:
# seen from related_person, person is their <type>.
_FORWARD = {
    "father": "father", "mother": "mother", "husband": "husband", "wife": "wife",
    "son": "son", "daughter": "daughter", "brother": "brother", "sister": "sister",
    "friend": "friend", "relative": "relative", "ex-husband": "ex-husband", "ex-wife": "ex-wife",
}
# Seen from person, related_person is their <inverse>. Gender of related_person
# is not known from this row, so the inverse is neutral.
_INVERSE = {
    "father": "child", "mother": "child", "son": "parent", "daughter": "parent",
    "brother": "sibling", "sister": "sibling", "husband": "spouse", "wife": "spouse",
    "friend": "friend", "relative": "relative", "ex-husband": "ex-spouse", "ex-wife": "ex-spouse",
}


def get_anchor_id():
    with get_conn() as conn:
        row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (ANCHOR_KEY,)).fetchone()
    try:
        return int(row["value"]) if row and row["value"] else None
    except (TypeError, ValueError):
        return None


def set_anchor_id(person_id):
    """person_id None clears the anchor."""
    with get_conn() as conn:
        if person_id is None:
            conn.execute("DELETE FROM app_settings WHERE key = ?", (ANCHOR_KEY,))
        else:
            conn.execute(
                "INSERT INTO app_settings (key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (ANCHOR_KEY, str(int(person_id))),
            )


def set_cluster_override(person_id, cluster):
    """cluster None (or "auto") goes back to the automatic cluster."""
    if cluster in (None, "", "auto"):
        cluster = None
    elif cluster not in CLUSTERS:
        raise ValueError(f"Unknown cluster: {cluster}")
    with get_conn() as conn:
        cur = conn.execute("UPDATE persons SET cluster_override = ? WHERE id = ?", (cluster, person_id))
        if cur.rowcount == 0:
            raise LookupError("Person not found")


def _maps(rows):
    parents, children, siblings, spouses, exes = {}, {}, {}, {}, {}
    friends, relatives, adj = {}, {}, {}

    def add(m, a, b):
        m.setdefault(a, set()).add(b)

    for r in rows:
        p, q, t = r["person_id"], r["related_person_id"], r["relationship_type"]
        if t in ("father", "mother"):        # p is q's parent
            add(parents, q, p); add(children, p, q)
        elif t in ("son", "daughter"):       # p is q's child
            add(parents, p, q); add(children, q, p)
        elif t in ("brother", "sister"):
            add(siblings, p, q); add(siblings, q, p)
        elif t in ("husband", "wife"):
            add(spouses, p, q); add(spouses, q, p)
        elif t in ("ex-husband", "ex-wife"):
            add(exes, p, q); add(exes, q, p)
        elif t == "friend":
            add(friends, p, q); add(friends, q, p)
        elif t == "relative":
            add(relatives, p, q); add(relatives, q, p)
        if t in _FORWARD:
            # adj[x] = [(y, word)] : "y is x's <word>"
            adj.setdefault(q, []).append((p, _FORWARD[t]))
            adj.setdefault(p, []).append((q, _INVERSE[t]))
    return parents, children, siblings, spouses, exes, friends, relatives, adj


def _closure(start, steps):
    seen = set(start)
    queue = deque(start)
    while queue:
        x = queue.popleft()
        for m in steps:
            for y in m.get(x, ()):
                if y not in seen:
                    seen.add(y)
                    queue.append(y)
    return seen


def _blood_of(people, parents, children, siblings):
    """Everyone who shares an ancestor with any of `people` or descends from
    them (they included): climb parents and siblings, then descend children
    and siblings. A child's other parent is not reached (not an ancestor).
    Takes a set so a whole group is closed in one pass (linear, not N
    passes -- a per-spouse loop took ~8 s on 2,000 people)."""
    up = _closure(list(people), (parents, siblings))
    return _closure(up, (children, siblings))


def _labels(anchor, adj, limit=3):
    """Shortest path words from the anchor: {pid: "brother's wife"}."""
    labels = {anchor: "me"}
    queue = deque([(anchor, [])])
    while queue:
        x, words = queue.popleft()
        if len(words) >= limit:
            continue
        for y, word in sorted(adj.get(x, ()), key=lambda t: t[0]):
            if y in labels:
                continue
            path = words + [word]
            labels[y] = "'s ".join(path)
            queue.append((y, path))
    return labels


def compute_clusters(anchor, person_ids, rows, overrides):
    """Pure function (no DB) so it can be tested on its own.
    Returns {pid: {"cluster", "auto_cluster", "override", "also", "label"}}."""
    parents, children, siblings, spouses, exes, friends, relatives, adj = _maps(rows)
    result = {}
    if anchor is None or anchor not in person_ids:
        for pid in person_ids:
            ov = overrides.get(pid)
            result[pid] = {"cluster": ov or "none", "auto_cluster": "none", "override": ov,
                           "also": [], "label": ""}
        return result

    blood = _blood_of([anchor], parents, children, siblings)
    family = set(blood)  # anchor + blood

    spouse_set = set()
    for x in family:
        spouse_set |= spouses.get(x, set())
    marriage = _blood_of(spouse_set, parents, children, siblings) - family

    ex_set = set()
    for x in family:
        ex_set |= exes.get(x, set())
    ex_partners = set()
    for e in ex_set:
        ex_partners |= spouses.get(e, set())
    former = (_blood_of(ex_set, parents, children, siblings) | ex_partners) - family

    core = family | marriage | former
    relative = set()
    for x in core:
        relative |= relatives.get(x, set())
    friend = set()
    for x in core | relative:
        friend |= friends.get(x, set())

    member = {"blood": blood - {anchor}, "marriage": marriage, "former": former,
              "relative": relative - {anchor}, "friend": friend - {anchor}}
    labels = _labels(anchor, adj)

    for pid in person_ids:
        if pid == anchor:
            result[pid] = {"cluster": "me", "auto_cluster": "me", "override": None, "also": [], "label": "me"}
            continue
        hits = [c for c in PRIORITY if pid in member[c]]
        auto = hits[0] if hits else "none"
        ov = overrides.get(pid)
        cluster = ov or auto
        also = [c for c in hits if c != cluster]
        result[pid] = {"cluster": cluster, "auto_cluster": auto, "override": ov,
                       "also": also, "label": labels.get(pid, "")}
    return result


def get_person_clusters():
    anchor = get_anchor_id()
    with get_conn() as conn:
        persons = conn.execute("SELECT id, cluster_override FROM persons").fetchall()
        rows = conn.execute(
            "SELECT person_id, related_person_id, relationship_type FROM relationships"
        ).fetchall()
    person_ids = {p["id"] for p in persons}
    overrides = {p["id"]: p["cluster_override"] for p in persons if p["cluster_override"]}
    clusters = compute_clusters(anchor, person_ids, rows, overrides)
    return {"anchor_id": anchor if anchor in person_ids else None,
            "persons": {str(k): v for k, v in clusters.items()}}
