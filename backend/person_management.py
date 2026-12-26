from db import get_conn
import re
import numpy as np

RELATIONSHIP_TYPES = [
    "father", "mother", "husband", "wife",
    "son", "daughter", "brother", "sister", "friend", "relative",
    # former partners. Appended (not inserted) so the order of the
    # existing types in every dropdown stays exactly as before.
    "ex-husband", "ex-wife",
]

# a pair of people is either currently married (husband/wife) or
# formerly married (ex-husband/ex-wife), never both at once.
MARRIAGE_TYPES = ("husband", "wife")
EX_MARRIAGE_TYPES = ("ex-husband", "ex-wife")


class RelationshipConflict(ValueError):
    """the two people already carry the other kind of marriage tag
    (current vs former). main.py turns this into HTTP 409 so the client
    can ask "replace it?" and resend with replace_current=True."""

# A person still carries this auto-generated name (assigned by
# face_clustering.py) until the user renames them -- used both to
# surface them in "Needs Tagging" (main.py) and, here, to decide
# whether an emptied-out person row is safe to clean up automatically.
AUTO_NAME_RE = re.compile(r"^Person \d+$")


def find_person_by_name(name, exclude_id=None):
    with get_conn() as conn:
        if exclude_id:
            return conn.execute(
                "SELECT * FROM persons WHERE LOWER(name) = LOWER(?) AND id != ?",
                (name, exclude_id)
            ).fetchone()
        return conn.execute(
            "SELECT * FROM persons WHERE LOWER(name) = LOWER(?)", (name,)
        ).fetchone()


def rename_person(person_id, new_name):
    new_name = (new_name or "").strip()
    if not new_name:
        return {"merged": False}

    existing = find_person_by_name(new_name, exclude_id=person_id)
    if not existing:
        with get_conn() as conn:
            conn.execute("UPDATE persons SET name = ? WHERE id = ?", (new_name, person_id))
        result = {"merged": False}
        surviving_id = person_id
    else:
        target_id = existing["id"]
        with get_conn() as conn:
            conn.execute("UPDATE faces SET person_id = ? WHERE person_id = ?", (target_id, person_id))
            rels = conn.execute(
                "SELECT * FROM relationships WHERE person_id = ? OR related_person_id = ?",
                (person_id, person_id)
            ).fetchall()
            for r in rels:
                new_pid = target_id if r["person_id"] == person_id else r["person_id"]
                new_rid = target_id if r["related_person_id"] == person_id else r["related_person_id"]
                conn.execute("DELETE FROM relationships WHERE id = ?", (r["id"],))
                if new_pid == new_rid:
                    continue
                conn.execute(
                    "INSERT OR IGNORE INTO relationships (person_id, related_person_id, relationship_type) "
                    "VALUES (?, ?, ?)", (new_pid, new_rid, r["relationship_type"])
                )
            # the survivor keeps its own cluster override; if it has
            # none it takes the merged person's. A merged-away anchor ("Me")
            # moves to the survivor.
            conn.execute(
                "UPDATE persons SET cluster_override = COALESCE(cluster_override, "
                "(SELECT cluster_override FROM persons WHERE id = ?)) WHERE id = ?",
                (person_id, target_id),
            )
            conn.execute(
                "UPDATE app_settings SET value = ? WHERE key = 'persons_anchor_id' AND value = ?",
                (str(target_id), str(person_id)),
            )
            conn.execute("DELETE FROM persons WHERE id = ?", (person_id,))
            if not existing["representative_face_id"]:
                sample = conn.execute(
                    # A visible face only (not a hidden video angle)
                    "SELECT id FROM faces WHERE person_id = ? AND is_angle = 0 ORDER BY " + _fallback_order() + " LIMIT 1",
                    (target_id,)
                ).fetchone()
                if sample:
                    conn.execute("UPDATE persons SET representative_face_id = ? WHERE id = ?",
                                 (sample["id"], target_id))
            face_count = conn.execute("SELECT COUNT(*) c FROM faces WHERE person_id = ?",
                                       (target_id,)).fetchone()["c"]
        result = {"merged": True, "target_id": target_id, "target_name": new_name, "face_count": face_count}
        surviving_id = target_id

    # Automatic, scoped check: does any OTHER still-unnamed cluster
    # look like it's actually this same person, now that this one has
    # a real name to compare against? Only makes sense for a genuine
    # name (not renaming to something that itself looks auto-generated
    # -- an unlikely edge case, but checked rather than assumed away).
    # Scoped to just this one person (not a full library sweep) so
    # this stays fast enough to run synchronously on every save.
    # Wrapped defensively -- a problem here must never be able to
    # break the rename/save itself, which is the actual thing the
    # user is doing right now.
    if not AUTO_NAME_RE.match(new_name):
        try:
            from face_clustering import merge_unnamed_clusters_into_named_persons
            merge_unnamed_clusters_into_named_persons(
                dry_run=False, verbose=True, target_person_id=surviving_id,
            )
        except Exception as e:
            print(f"  [rename_person] Automatic similar-face merge skipped due to an error "
                  f"(the rename itself still succeeded): {e}")

    # after a merge, a person seen twice in one video is shown once.
    from video_faces import collapse_same_person
    with get_conn() as conn:
        collapse_same_person(conn, person_id=surviving_id)
    return result


def set_primary_face(person_id, face_id):
    with get_conn() as conn:
        owner = conn.execute("SELECT person_id FROM faces WHERE id = ?", (face_id,)).fetchone()
        if not owner or owner["person_id"] != person_id:
            return False
        conn.execute("UPDATE persons SET representative_face_id = ? WHERE id = ?", (face_id, person_id))
    return True


def _fallback_order():
    """Best quality first while the Face quality switch is on; else highest confidence (1.03)."""
    from face_quality import flag
    return "quality IS NULL, quality DESC, confidence DESC" if flag("face_quality") else "confidence DESC"


def get_person_faces(person_id):
    with get_conn() as conn:
        rows = conn.execute("""
            SELECT f.id as face_id, f.file_id, f.confidence, fl.true_datetime, fl.file_type,
                   p.representative_face_id
            FROM faces f JOIN files fl ON fl.id = f.file_id JOIN persons p ON p.id = f.person_id
            WHERE f.person_id = ? AND fl.is_deleted = 0 AND f.is_angle = 0  -- Angles hidden
            ORDER BY fl.true_datetime DESC
        """, (person_id,)).fetchall()
    return [dict(r) for r in rows]


def get_person_faces_page(person_id, page=1, page_size=60, view="all"):
    """One page of a person's visible faces. view "best": representative faces first, then by quality."""
    page, page_size = max(1, int(page)), min(max(1, int(page_size)), 500)
    order = ("f.is_rep DESC, f.quality IS NULL, f.quality DESC, fl.true_datetime DESC, f.id DESC" if view == "best"
             else "fl.true_datetime DESC, f.id DESC")
    with get_conn() as conn:
        total = conn.execute(
            "SELECT COUNT(*) c FROM faces f JOIN files fl ON fl.id = f.file_id "
            "WHERE f.person_id = ? AND fl.is_deleted = 0 AND f.is_angle = 0", (person_id,)).fetchone()["c"]
        reps = conn.execute("SELECT COUNT(*) c FROM faces WHERE person_id = ? AND is_angle = 0 AND is_rep = 1",
                            (person_id,)).fetchone()["c"]
        rows = conn.execute(f"""
            SELECT f.id as face_id, f.file_id, f.confidence, fl.true_datetime, fl.file_type,
                   p.representative_face_id, f.is_rep, f.quality, COALESCE(f.slimmed, 0) AS slimmed
            FROM faces f JOIN files fl ON fl.id = f.file_id JOIN persons p ON p.id = f.person_id
            WHERE f.person_id = ? AND fl.is_deleted = 0 AND f.is_angle = 0
            ORDER BY {order} LIMIT ? OFFSET ?
        """, (person_id, page_size, (page - 1) * page_size)).fetchall()
        person = conn.execute("SELECT representative_face_id, optimized_at FROM persons WHERE id = ?",
                              (person_id,)).fetchone()
    return {"total": total, "representatives": reps, "page": page, "page_size": page_size, "view": view,
            "representative_face_id": person["representative_face_id"] if person else None,
            "optimized_at": person["optimized_at"] if person else None, "items": [dict(r) for r in rows]}


def _reassign_primary_if_needed(conn, person_id, removed_face_id):
    person = conn.execute("SELECT representative_face_id FROM persons WHERE id = ?",
                          (person_id,)).fetchone()
    if not person or person["representative_face_id"] != removed_face_id:
        return
    replacement = conn.execute(
        # Visible faces only
        "SELECT id FROM faces WHERE person_id = ? AND id != ? AND is_angle = 0 ORDER BY " + _fallback_order()
        + " LIMIT 1",
        (person_id, removed_face_id)
    ).fetchone()
    new_primary = replacement["id"] if replacement else None
    conn.execute("UPDATE persons SET representative_face_id = ? WHERE id = ?",
                 (new_primary, person_id))


def clear_face(face_id):
    with get_conn() as conn:
        row = conn.execute("SELECT person_id FROM faces WHERE id = ?", (face_id,)).fetchone()
        if not row:
            return False
        person_id = row["person_id"]
        conn.execute("UPDATE faces SET person_id = NULL WHERE id = ?", (face_id,))
        # A main face's hidden angle faces are cleared with it.
        conn.execute("UPDATE faces SET person_id = NULL WHERE video_group_id = ? AND is_angle = 1", (face_id,))
        if person_id is not None:
            _reassign_primary_if_needed(conn, person_id, face_id)
    return True


def reassign_face(face_id: int, target_name: str):
    """
    "This isn't [Name]" -- moves ONE specific face DIRECTLY to a
    different person: an existing one (matched by name, case-
    insensitive, the same lookup rename_person uses) or a brand new
    one if the name doesn't match anyone. This is deliberately a
    single, atomic move, not "clear, then hope someone re-tags it
    correctly later" -- the face's person_id goes straight from its
    old value to the new one, never passing through NULL/unassigned
    in between. That distinction matters: automatic clustering and
    existing-person matching only ever reconsider faces with no one
    assigned, so a face that's simply cleared remains vulnerable to
    being silently re-matched right back to the person it was just
    corrected away from, by the exact same similarity logic that
    caused the original mistake. A face reassigned this way never
    re-enters that pool at all.
    """
    target_name = (target_name or "").strip()
    if not target_name:
        return {"status": "error", "message": "A name is required"}

    with get_conn() as conn:
        row = conn.execute("SELECT person_id FROM faces WHERE id = ?", (face_id,)).fetchone()
        if not row:
            return {"status": "error", "message": "Face not found"}
        old_person_id = row["person_id"]

        existing = find_person_by_name(target_name)
        if existing:
            new_person_id = existing["id"]
            created_new = False
        else:
            cur = conn.execute("INSERT INTO persons (name) VALUES (?)", (target_name,))
            new_person_id = cur.lastrowid
            created_new = True

        conn.execute("UPDATE faces SET person_id = ? WHERE id = ?", (new_person_id, face_id))
        # A main face takes its hidden angle faces along; an angle face moved on its own
        # (only possible through the API) leaves its group and becomes a normal visible face.
        conn.execute("UPDATE faces SET person_id = ? WHERE video_group_id = ? AND is_angle = 1 AND id != ?",
                     (new_person_id, face_id, face_id))
        conn.execute("UPDATE faces SET is_angle = 0, video_group_id = NULL WHERE id = ? AND is_angle = 1",
                     (face_id,))

        if old_person_id is not None and old_person_id != new_person_id:
            _reassign_primary_if_needed(conn, old_person_id, face_id)
            _cleanup_if_orphaned(conn, old_person_id)

        new_person = conn.execute(
            "SELECT representative_face_id FROM persons WHERE id = ?", (new_person_id,)
        ).fetchone()
        if not new_person["representative_face_id"]:
            conn.execute("UPDATE persons SET representative_face_id = ? WHERE id = ?",
                         (face_id, new_person_id))


    from video_faces import collapse_same_person
    with get_conn() as conn:
        collapse_same_person(conn, person_id=new_person_id)
    return {"status": "ok", "person_id": new_person_id, "person_name": target_name, "created_new": created_new}


def delete_face(face_id):
    with get_conn() as conn:
        row = conn.execute(
            "SELECT f.person_id, f.embedding, fl.file_hash "
            "FROM faces f JOIN files fl ON fl.id = f.file_id "
            "WHERE f.id = ?", (face_id,)
        ).fetchone()
        if not row:
            return False
        person_id = row["person_id"]
        embedding = row["embedding"]
        file_hash = row["file_hash"]
        conn.execute("DELETE FROM faces WHERE id = ?", (face_id,))
        # A deleted main face takes its hidden angle faces with it (same person, same video).
        angles = conn.execute(
            "SELECT id, embedding FROM faces WHERE video_group_id = ? AND is_angle = 1", (face_id,)).fetchall()
        conn.execute("DELETE FROM faces WHERE video_group_id = ? AND is_angle = 1", (face_id,))
        if person_id is not None:
            _reassign_primary_if_needed(conn, person_id, face_id)
            _cleanup_if_orphaned(conn, person_id)
    # Remember this face permanently, scoped to this specific photo (by
    # content hash) -- so reprocessing the SAME photo later (a reset, a
    # re-added duplicate, a restored file) won't silently re-add it, but
    # a genuinely different new photo of the same person is never
    # affected.
    if file_hash:
        from deleted_faces import tombstone_face
        tombstone_face(file_hash, embedding)
        for a in angles:  # Each angle stays deleted on a re-scan too
            tombstone_face(file_hash, a["embedding"])
    if angles:
        from faces import delete_face_crop_file
        for a in angles:
            delete_face_crop_file(a["id"])
    return True


# Deliberately stricter than EXISTING_PERSON_MATCH_THRESHOLD (0.45,
# used for merging into a named person) -- deletion is a more
# consequential, harder-to-undo action than a merge, which can be
# corrected in one tap via "This isn't [Name]" in the faces panel.
# Re-scanning a photo does NOT automatically bring a deleted face
# back either -- regenerate_faces_for_file()'s tombstone check is
# opt-in (include_previously_deleted=True), not the default -- so a
# wrong cascade here is a real cost, not a free mistake. A stricter
# default reduces how often that risk is taken.
CASCADE_DELETE_THRESHOLD = 0.35


def delete_face_and_similar(face_id, threshold=CASCADE_DELETE_THRESHOLD, verbose=True):
    """
    Deletes one face (identical behavior to delete_face() -- full
    tombstone, primary-face reassignment, orphan cleanup) and also
    finds and deletes similar-looking faces still sitting in OTHER
    still-unnamed "Person N" clusters pending tagging.

    Compares against INDIVIDUAL faces in other unnamed clusters, not
    cluster averages -- a false-positive detection (a pattern in
    wallpaper, a pet, a reflection) sitting inside an otherwise-normal
    person's cluster would be diluted into invisibility by an average;
    comparing face-by-face catches it precisely, and only deletes the
    specific matching faces, not the whole cluster they happen to be
    in, even if that cluster contains other, unrelated faces too.

    Only cascades from a face that's genuinely part of the Needs
    Tagging flow -- unassigned, or in an unnamed "Person N" cluster.
    Deleting a face that already belongs to a NAMED person does NOT
    search for similar faces elsewhere: those are just as likely to be
    that same, already-correctly-identified person's other photos, and
    this feature exists for pending/unreviewed faces specifically, not
    as a general "delete everyone who looks like this" tool.

    Every deletion, primary and cascaded alike, goes through the exact
    same delete_face() used for a normal single delete -- so tombstone
    scoping (per-photo, by content hash), primary-face reassignment,
    and orphaned-person cleanup all behave identically whether a face
    was deleted directly or swept up by this cascade.

    Returns {"deleted_primary": bool, "cascaded": [{"face_id",
    "distance"}, ...]}.
    """
    with get_conn() as conn:
        target = conn.execute(
            "SELECT person_id, embedding FROM faces WHERE id = ?", (face_id,)
        ).fetchone()
    if not target:
        return {"deleted_primary": False, "cascaded": []}
    if target["embedding"] is None:  # A slimmed face has nothing to compare: delete it alone
        return {"deleted_primary": delete_face(face_id), "cascaded": []}

    target_person_id = target["person_id"]
    target_embedding = np.frombuffer(target["embedding"], dtype=np.float32)
    target_norm = target_embedding / np.linalg.norm(target_embedding)

    # Decide BEFORE deleting whether this face is eligible to cascade
    # -- unassigned, or belonging to a still-unnamed person.
    eligible_to_cascade = True
    if target_person_id is not None:
        with get_conn() as conn:
            person = conn.execute(
                "SELECT name FROM persons WHERE id = ?", (target_person_id,)
            ).fetchone()
        if person and not AUTO_NAME_RE.match(person["name"] or ""):
            eligible_to_cascade = False

    cascaded = []
    if eligible_to_cascade:
        with get_conn() as conn:
            rows = conn.execute(
                "SELECT f.id, f.embedding, p.name FROM faces f "
                "JOIN persons p ON p.id = f.person_id "
                "WHERE f.id != ? AND f.person_id IS NOT NULL AND f.is_angle = 0 "  # Angles go with their main
                "AND f.embedding IS NOT NULL "  # Slimmed faces are never compared
                "AND (f.person_id != ? OR ? IS NULL)",
                (face_id, target_person_id, target_person_id)
            ).fetchall()
        for row in rows:
            if not AUTO_NAME_RE.match(row["name"] or ""):
                continue  # only cascade against OTHER still-unnamed clusters
            candidate_embedding = np.frombuffer(row["embedding"], dtype=np.float32)
            candidate_norm = candidate_embedding / np.linalg.norm(candidate_embedding)
            distance = float(1.0 - np.dot(target_norm, candidate_norm))
            if distance <= threshold:
                cascaded.append({"face_id": row["id"], "distance": distance})

    deleted_primary = delete_face(face_id)

    if verbose and cascaded:
        print(f"  [delete-similar] Deleting {len(cascaded)} similar pending face(s) "
              f"alongside face_id={face_id}:")
        for c in cascaded:
            print(f"    face_id={c['face_id']} (distance={c['distance']:.3f})")

    for c in cascaded:
        delete_face(c["face_id"])

    return {"deleted_primary": deleted_primary, "cascaded": cascaded}


def _cleanup_if_orphaned(conn, person_id):
    """
    If deleting a face left an UNNAMED person ("Person N", never
    renamed) with zero faces remaining, remove that empty person row
    entirely -- otherwise it lingers forever as a phantom, empty card
    in Needs Tagging with nothing left to actually tag (the bug this
    fixes). A NAMED person is NEVER cleaned up this way, regardless of
    face count, since they may hold relationship/family-tree data
    worth keeping.

    The relationship check below is a defensive safety net: the "of
    person..." dropdown when adding a relationship already excludes
    unnamed persons, so this case shouldn't be reachable in practice --
    but checking directly here costs nothing and means this function
    stays correct even if that UI-level restriction ever changes.
    """
    row = conn.execute("SELECT name FROM persons WHERE id = ?", (person_id,)).fetchone()
    if not row or not AUTO_NAME_RE.match(row["name"] or ""):
        return
    remaining = conn.execute(
        "SELECT COUNT(*) as c FROM faces WHERE person_id = ?", (person_id,)
    ).fetchone()["c"]
    if remaining > 0:
        return
    has_relationship = conn.execute(
        "SELECT COUNT(*) as c FROM relationships WHERE person_id = ? OR related_person_id = ?",
        (person_id, person_id)
    ).fetchone()["c"]
    if has_relationship > 0:
        return
    conn.execute("DELETE FROM persons WHERE id = ?", (person_id,))


# replace_current=True replaces the pair's other kind of marriage tag (current vs former).
def add_relationship(person_id, related_person_id, relationship_type, replace_current=False):
    if relationship_type not in RELATIONSHIP_TYPES:
        raise ValueError(f"Invalid relationship_type: {relationship_type}")
    if person_id == related_person_id:
        raise ValueError("A person cannot have a relationship with themselves")
    with get_conn() as conn:
        # current and former marriage tags exclude each other for
        # the same two people, whichever card they were tagged from.
        if relationship_type in MARRIAGE_TYPES or relationship_type in EX_MARRIAGE_TYPES:
            other_kind = EX_MARRIAGE_TYPES if relationship_type in MARRIAGE_TYPES else MARRIAGE_TYPES
            marks = ",".join("?" * len(other_kind))
            pair_sql = ("((person_id = ? AND related_person_id = ?) OR "
                        "(person_id = ? AND related_person_id = ?))")
            pair_args = (person_id, related_person_id, related_person_id, person_id)
            clash = conn.execute(
                f"SELECT relationship_type FROM relationships WHERE {pair_sql} "
                f"AND relationship_type IN ({marks}) LIMIT 1",
                (*pair_args, *other_kind),
            ).fetchone()
            if clash:
                if not replace_current:
                    raise RelationshipConflict(
                        f"These two people are already tagged as {clash['relationship_type']}. "
                        f"Replace it with {relationship_type}?"
                    )
                conn.execute(
                    f"DELETE FROM relationships WHERE {pair_sql} AND relationship_type IN ({marks})",
                    (*pair_args, *other_kind),
                )
        conn.execute(
            "INSERT OR IGNORE INTO relationships (person_id, related_person_id, relationship_type) "
            "VALUES (?, ?, ?)", (person_id, related_person_id, relationship_type)
        )


def delete_relationship(relationship_id):
    with get_conn() as conn:
        conn.execute("DELETE FROM relationships WHERE id = ?", (relationship_id,))


def get_relationships_for_person(person_id):
    with get_conn() as conn:
        rows = conn.execute("""
            SELECT r.id, r.relationship_type, r.related_person_id, p.name as related_name
            FROM relationships r JOIN persons p ON p.id = r.related_person_id
            WHERE r.person_id = ? ORDER BY r.relationship_type, p.name
        """, (person_id,)).fetchall()
    return [dict(r) for r in rows]


def get_all_relationships():
    """
    Every relationship, grouped by person_id -- one query instead of
    the N separate ones a naive per-person loop would need. Used by
    the Persons tab, which previously fired one HTTP request per
    person on every load; with hundreds of people that meant hundreds
    of simultaneous requests for what's fundamentally one small table.
    """
    with get_conn() as conn:
        rows = conn.execute("""
            SELECT r.id, r.person_id, r.relationship_type, r.related_person_id, p.name as related_name
            FROM relationships r JOIN persons p ON p.id = r.related_person_id
            ORDER BY r.relationship_type, p.name
        """).fetchall()
    grouped = {}
    for r in rows:
        d = dict(r)
        pid = d.pop("person_id")
        grouped.setdefault(pid, []).append(d)
    return grouped
