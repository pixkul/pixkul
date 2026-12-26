"""
Input generator for the family tree layout tests (tree_guard.test.mjs).

Usage:
    python3 tests/family_tree/gen_trees.py --out <dir> [--random 220] [--only <name>]

The backend's `db` module is replaced by a stub BEFORE family_tree is imported,
so nothing here can open the library database (config.py is never imported).
Relationship rows follow the backend convention: (person_id, related_person_id,
type) means "person_id IS THE <type> OF related_person_id".
"""
import argparse
import contextlib
import json
import os
import random
import sqlite3
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
BACKEND = os.path.normpath(os.path.join(HERE, "..", "..", "backend"))

_CURRENT = {"conn": None}


@contextlib.contextmanager
def _stub_get_conn():
    yield _CURRENT["conn"]


_db_stub = types.ModuleType("db")
_db_stub.get_conn = _stub_get_conn
sys.modules["db"] = _db_stub
sys.path.insert(0, BACKEND)
import family_tree  # noqa: E402  (the module under test, with the stubbed db)


class Family:
    """A small builder for one set of people and relationship rows."""

    def __init__(self, name):
        self.name = name
        self.people = {}      # id -> (name, gender)
        self.rels = []        # (person_id, related_person_id, type)
        self._next = 1

    def person(self, name, gender):
        pid = self._next
        self._next += 1
        self.people[pid] = (name, gender)
        return pid

    def rel(self, a, b, rtype):
        self.rels.append((a, b, rtype))

    def parent(self, parent, child, rng=None, reverse=False):
        """Tag parent -> child from the parent's side (father/mother) or, with
        reverse=True, from the child's side (son/daughter)."""
        pg = self.people[parent][1]
        cg = self.people[child][1]
        if reverse:
            self.rel(child, parent, "son" if cg == "m" else "daughter")
        else:
            self.rel(parent, child, "father" if pg == "m" else "mother")

    def marry(self, a, b, ex=False):
        ga = self.people[a][1]
        if ex:
            self.rel(a, b, "ex-husband" if ga == "m" else "ex-wife")
        else:
            self.rel(a, b, "husband" if ga == "m" else "wife")

    def sibling(self, a, b):
        self.rel(a, b, "brother" if self.people[a][1] == "m" else "sister")

    def build(self, root):
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        conn.executescript(
            "CREATE TABLE persons (id INTEGER PRIMARY KEY, name TEXT, representative_face_id INTEGER);"
            "CREATE TABLE faces (id INTEGER PRIMARY KEY, person_id INTEGER, is_angle INTEGER DEFAULT 0);"
            "CREATE TABLE relationships (id INTEGER PRIMARY KEY AUTOINCREMENT, person_id INTEGER,"
            " related_person_id INTEGER, relationship_type TEXT,"
            " UNIQUE(person_id, related_person_id, relationship_type));"
        )
        conn.executemany("INSERT INTO persons (id, name) VALUES (?, ?)",
                         [(pid, n) for pid, (n, _g) in self.people.items()])
        conn.executemany("INSERT OR IGNORE INTO relationships (person_id, related_person_id, relationship_type)"
                         " VALUES (?, ?, ?)", self.rels)
        _CURRENT["conn"] = conn
        try:
            tree = family_tree.build_family_tree(root)
        finally:
            _CURRENT["conn"] = None
            conn.close()
        return {"name": self.name, "root": root, "nodes": tree["nodes"], "edges": tree["edges"]}


# ---------------------------------------------------------------------------
# Fixed shapes (made-up names)
# ---------------------------------------------------------------------------
def single_parent_beside_couple():
    """17 people. Rosa + Theo have Iris, Nora, Leo. Iris + Victor have Ben and
    Sam; Nora is a SINGLE parent of Daisy (her only tagged parent), standing
    next to a couple whose children are in the same row. Root = Rosa."""
    f = Family("single_parent_beside_couple")
    rosa, theo = f.person("Rosa", "f"), f.person("Theo", "m")
    f.marry(theo, rosa)
    iris, nora, leo = f.person("Iris", "f"), f.person("Nora", "f"), f.person("Leo", "m")
    victor, ada = f.person("Victor", "m"), f.person("Ada", "f")
    for c in (iris, nora, leo):
        f.parent(rosa, c)
        f.parent(theo, c)
    f.marry(victor, iris)
    f.marry(leo, ada)
    ben, sam, daisy, finn = f.person("Ben", "m"), f.person("Sam", "m"), f.person("Daisy", "f"), f.person("Finn", "m")
    for c in (ben, sam):
        f.parent(iris, c)
        f.parent(victor, c)
    f.parent(nora, daisy)
    f.parent(leo, finn)
    f.parent(ada, finn)
    kate, lily = f.person("Kate", "f"), f.person("Lily", "f")
    f.marry(ben, kate)
    f.marry(sam, lily)
    mia, eli = f.person("Mia", "f"), f.person("Eli", "m")
    max_, zoe = f.person("Max", "m"), f.person("Zoe", "f")
    for c in (max_, zoe):
        f.parent(ben, c)
        f.parent(kate, c)
    for c in (mia, eli):
        f.parent(sam, c)
        f.parent(lily, c)
    return f.build(rosa)


def four_generations_two_couples():
    """25 people, 4 generations from Walter. Hugo + Clara have Adam and Noah;
    Adam + Beth have Tom and Amy; Noah + Cara have Lucy and Jack: two couples
    side by side whose children share one row. Beth's mother (June) is in the
    tree too (a married-in spouse with a parent in the row above)."""
    f = Family("four_generations_two_couples")
    walter, edna = f.person("Walter", "m"), f.person("Edna", "f")
    f.marry(walter, edna)
    hugo, paul, june = f.person("Hugo", "m"), f.person("Paul", "m"), f.person("June", "f")
    clara, rita, oscar = f.person("Clara", "f"), f.person("Rita", "f"), f.person("Oscar", "m")
    for c in (hugo, paul, june):
        f.parent(walter, c)
        f.parent(edna, c, reverse=(c == june))
    f.marry(hugo, clara)
    f.marry(paul, rita)
    f.marry(oscar, june)
    adam, noah = f.person("Adam", "m"), f.person("Noah", "m")
    ella, ruby, ivy = f.person("Ella", "f"), f.person("Ruby", "f"), f.person("Ivy", "f")
    for c in (adam, noah):
        f.parent(hugo, c)
        f.parent(clara, c)
    for c in (ella, ruby):
        f.parent(paul, c)
        f.parent(rita, c)
    f.parent(june, ivy)
    f.parent(oscar, ivy)
    beth, cara, dan, sean, glen = (f.person("Beth", "f"), f.person("Cara", "f"), f.person("Dan", "m"),
                                   f.person("Sean", "m"), f.person("Glen", "m"))
    f.marry(adam, beth)
    f.marry(noah, cara)
    f.marry(dan, ella)
    f.marry(sean, ruby)
    f.marry(glen, ivy)
    # Beth's mother June is in the row above, so Beth (Adam's wife) has her own
    # parent in the tree; the Adam + Beth unit must still stand under Adam's parents.
    f.parent(june, beth)
    tom, amy, lucy, jack, owen = (f.person("Tom", "m"), f.person("Amy", "f"), f.person("Lucy", "f"),
                                  f.person("Jack", "m"), f.person("Owen", "m"))
    for c in (tom, amy):
        f.parent(adam, c)
        f.parent(beth, c)
    for c in (lucy, jack):
        f.parent(noah, c)
        f.parent(cara, c)
    f.parent(ella, owen)
    f.parent(dan, owen)
    kai, leah = f.person("Kai", "m"), f.person("Leah", "f")
    f.parent(sean, kai)
    f.parent(sean, leah)
    f.parent(ruby, kai)
    f.parent(ruby, leah)
    return f.build(walter)


def ex_partner_cr025():
    """A person with a former partner and a current spouse, children from both."""
    f = Family("cr025_ex_partner")
    gp = f.person("Arthur", "m")
    gm = f.person("Mabel", "f")
    f.marry(gp, gm)
    mark = f.person("Mark", "m")
    f.parent(gp, mark)
    f.parent(gm, mark)
    sis = f.person("Greta", "f")
    f.parent(gp, sis)
    f.parent(gm, sis)
    ex, wife = f.person("Olga", "f"), f.person("Pia", "f")
    f.marry(mark, ex, ex=True)
    f.marry(mark, wife)
    a, b, c = f.person("Abe", "m"), f.person("Bea", "f"), f.person("Cal", "m")
    f.parent(mark, a)
    f.parent(ex, a)
    f.parent(mark, b)
    f.parent(wife, b)
    f.parent(mark, c, reverse=True)
    f.parent(wife, c, reverse=True)
    d = f.person("Dot", "f")
    f.parent(sis, d)
    return f.build(mark)


def clusters_cr026():
    """-style: two big sibling clusters side by side with in-laws."""
    f = Family("cr026_clusters")
    a, b = f.person("Alma", "f"), f.person("Bert", "m")
    f.marry(b, a)
    kids = [f.person(n, g) for n, g in (("Cleo", "f"), ("Dirk", "m"), ("Esme", "f"), ("Fritz", "m"))]
    for k in kids:
        f.parent(a, k)
        f.parent(b, k)
    for i, k in enumerate(kids):
        sp = f.person("Spouse%d" % i, "m" if f.people[k][1] == "f" else "f")
        f.marry(k, sp)
        for j in range(3):
            gk = f.person("Grand%d%d" % (i, j), "m" if j % 2 else "f")
            f.parent(k, gk)
            f.parent(sp, gk, reverse=bool(j % 2))
    return f.build(a)


def edge_cases():
    out = []
    # single parent only
    f = Family("single_parent")
    m = f.person("Una", "f")
    for n in ("Vic", "Wes", "Xia"):
        f.parent(m, f.person(n, "m"))
    out.append(f.build(m))
    # half-siblings: one father, two mothers, all shown
    f = Family("half_siblings")
    dad = f.person("Hal", "m")
    m1, m2 = f.person("Ina", "f"), f.person("Joy", "f")
    f.marry(dad, m1, ex=True)
    f.marry(dad, m2)
    for n, mom in (("Kit", m1), ("Lou", m1), ("Moe", m2), ("Ned", m2)):
        c = f.person(n, "m")
        f.parent(dad, c)
        f.parent(mom, c)
    only_dad = f.person("Ola", "f")
    f.parent(dad, only_dad)
    out.append(f.build(dad))
    # person with two partners, both current-tagged (data as users enter it)
    f = Family("two_partners")
    p = f.person("Pat", "m")
    q, r = f.person("Quin", "f"), f.person("Rae", "f")
    f.marry(p, q)
    f.marry(p, r)
    for n, mom in (("Sid", q), ("Tia", r), ("Udo", q)):
        c = f.person(n, "m")
        f.parent(p, c)
        f.parent(mom, c)
    out.append(f.build(p))
    # cousin marriage: a person reached by two paths
    f = Family("cousin_marriage")
    g1, g2 = f.person("Gil", "m"), f.person("Gwen", "f")
    f.marry(g1, g2)
    s1, s2 = f.person("Hank", "m"), f.person("Hope", "f")
    for c in (s1, s2):
        f.parent(g1, c)
        f.parent(g2, c)
    w1, w2 = f.person("Iva", "f"), f.person("Ike", "m")
    f.marry(s1, w1)
    f.marry(w2, s2)
    c1, c2, c3 = f.person("Jon", "m"), f.person("Jen", "f"), f.person("Jim", "m")
    f.parent(s1, c1)
    f.parent(w1, c1)
    f.parent(s2, c2)
    f.parent(w2, c2)
    f.parent(s2, c3)
    f.parent(w2, c3)
    f.marry(c1, c2)
    kid = f.person("Kip", "m")
    f.parent(c1, kid)
    f.parent(c2, kid)
    out.append(f.build(g1))
    # untagged co-parents (no husband/wife tag)
    f = Family("untagged_coparents")
    a, b = f.person("Ari", "m"), f.person("Bo", "f")
    c = f.person("Cy", "m")
    f.parent(a, c)
    f.parent(b, c)
    sib = f.person("Di", "f")
    f.sibling(c, sib)
    out.append(f.build(c))
    # siblings with no parents in the tree
    f = Family("siblings_no_parents")
    xs = [f.person(n, "f") for n in ("Eve", "Fay", "Gia")]
    f.sibling(xs[0], xs[1])
    f.sibling(xs[1], xs[2])
    f.sibling(xs[0], xs[2])
    out.append(f.build(xs[1]))
    # very wide row: 22 children of one couple, two of them with their own kids
    f = Family("wide_row")
    a, b = f.person("Mom", "f"), f.person("Pop", "m")
    f.marry(b, a)
    kids = []
    for i in range(22):
        k = f.person("Kid%02d" % i, "m" if i % 2 else "f")
        f.parent(a, k)
        f.parent(b, k)
        kids.append(k)
    for i in (3, 17):
        sp = f.person("Mate%d" % i, "m")
        f.marry(kids[i], sp)
        for j in range(4):
            gk = f.person("G%d_%d" % (i, j), "f")
            f.parent(kids[i], gk)
            f.parent(sp, gk)
    out.append(f.build(a))
    return out


# ---------------------------------------------------------------------------
# Seeded random trees
# ---------------------------------------------------------------------------
def random_tree(seed, max_gens=6, max_people=150):
    rng = random.Random(seed)
    f = Family("random_%d" % seed)
    gens = rng.randint(2, max_gens)
    names = iter("P%03d" % i for i in range(10000))

    def new(g=None):
        return f.person(next(names), g or rng.choice("mf"))

    founders = []
    for _ in range(rng.randint(1, 2)):
        a, b = new("m"), new("f")
        f.marry(a, b)
        founders.append((a, b))
    couples = list(founders)       # couples of the current generation: (a, b or None)
    blood = set(x for c in founders for x in c)
    for gen in range(1, gens):
        next_couples = []
        gen_blood = []
        for (a, b) in couples:
            if len(f.people) >= max_people:
                break
            n_kids = rng.choice([0, 1, 1, 2, 2, 2, 3, 3, 4, 5, 6])
            kids = []
            for _ in range(n_kids):
                if len(f.people) >= max_people:
                    break
                k = new()
                kids.append(k)
                rev = rng.random() < 0.3
                f.parent(a, k, reverse=rev)
                if b is not None and rng.random() < 0.95:
                    f.parent(b, k, reverse=rng.random() < 0.3)
            if len(kids) >= 2 and rng.random() < 0.3:
                f.sibling(kids[0], kids[1])
            gen_blood.extend(kids)
        rng.shuffle(gen_blood)
        used = set()
        for k in gen_blood:
            if k in used or len(f.people) >= max_people:
                continue
            roll = rng.random()
            if roll < 0.55:
                sp = new("f" if f.people[k][1] == "m" else "m")
                f.marry(k, sp)
                if rng.random() < 0.12:
                    # in-law with own tagged parents (shown only in their drill-down)
                    pa = new("m")
                    f.parent(pa, sp)
                next_couples.append((k, sp))
                used.add(k)
                if rng.random() < 0.08:
                    ex = new("f" if f.people[k][1] == "m" else "m")
                    f.marry(k, ex, ex=True)
                    next_couples.append((k, ex))
            elif roll < 0.62:
                # cousin marriage with another blood member of this generation
                others = [o for o in gen_blood if o not in used and o != k]
                if others:
                    o = rng.choice(others)
                    f.marry(k, o)
                    used.update((k, o))
                    next_couples.append((k, o))
            elif roll < 0.70:
                next_couples.append((k, None))        # single parent
                used.add(k)
            elif roll < 0.74:
                sp = new()
                next_couples.append((k, sp))          # untagged co-parent
                used.add(k)
        couples = next_couples
        blood.update(gen_blood)
        if not couples:
            break
    people = sorted(f.people)
    # a third of the trees are drawn from a founder (the whole descent, the
    # widest rows); the rest from a random person (spine, in-laws, exes)
    root = founders[0][rng.randint(0, 1)] if rng.random() < 0.35 else rng.choice(people)
    return f.build(root)


def all_trees(n_random=220, only=None):
    trees = [single_parent_beside_couple(), four_generations_two_couples(), ex_partner_cr025(), clusters_cr026()] + edge_cases()
    for seed in range(1, n_random + 1):
        trees.append(random_tree(seed))
    if only:
        trees = [t for t in trees if t["name"] == only]
    return trees


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--random", type=int, default=220)
    ap.add_argument("--only")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    trees = all_trees(args.random, args.only)
    for t in trees:
        with open(os.path.join(args.out, t["name"] + ".json"), "w") as fh:
            json.dump(t, fh)
    print("wrote %d trees to %s" % (len(trees), args.out))


if __name__ == "__main__":
    main()
