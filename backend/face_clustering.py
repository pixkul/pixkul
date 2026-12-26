"""
face_clustering.py

Two-phase face clustering:
  Phase 1: Match each unassigned face against the AVERAGE embedding of
  every EXISTING named person. Strong matches attach directly to that
  person -- new photos of "Mom" fold into her existing record (and her
  relationships) automatically, instead of creating a new "Person N".
  Phase 2: Remaining unmatched faces get clustered via
  AgglomerativeClustering, forming new "Person N" entries.

  merge_unnamed_clusters_into_named_persons() below is a third, later
  addition: a retroactive pass for a gap the two phases above don't
  cover. Phase 1 only ever looks at faces with person_id IS NULL -- so
  a face that was already clustered into an unnamed "Person N" in an
  earlier run is no longer NULL, and is permanently invisible to Phase
  1's matching from then on, even once a later-named person is clearly
  the same real one. This function is what actually catches that case.
"""
import numpy as np
from sklearn.cluster import AgglomerativeClustering
from db import get_conn
from person_management import AUTO_NAME_RE

DEFAULT_DISTANCE_THRESHOLD = 0.6
EXISTING_PERSON_MATCH_THRESHOLD = 0.45
# Faces clustered per AgglomerativeClustering call. An N x N float64 distance matrix is
# 8 * N^2 bytes: 8,000 faces = 0.5 GB, 70,000 faces = 40 GB, so one call over every face does not scale.
CHUNK_SIZE = 8000
# In a big catch-up run (more than CHUNK_SIZE ungrouped faces) a new "Person N" is created only
# for a group of at least this many faces. Most groups of a large library are a single face or a pair
# (blurry, small or side-on faces) and would flood the Needs Tagging list. Smaller groups stay without
# a person, as "unnamed" in Show Faces. Normal runs (up to CHUNK_SIZE faces, or one photo) keep one
# card per group.
MIN_NEW_GROUP_SIZE = 3


def _blur_filter():
    """SQL condition that leaves blurry faces out, or "" while either switch is off (1.03 behaviour)."""
    from face_quality import flag
    if flag("face_quality") and flag("blurry_faces_ungrouped"):
        return " AND COALESCE(blur_state, 0) != 1"
    return ""


def _person_matrix(averages, person_ids):
    """ (row person ids, matrix): one row per person, or one per look of an optimized person (k x 512)."""
    row_ids, rows = [], []
    for pid in person_ids:
        v = averages[pid]
        if v.ndim == 2:
            row_ids.extend([pid] * len(v))
            rows.extend(v)
        else:
            row_ids.append(pid)
            rows.append(v)
    return row_ids, np.stack(rows)


def _get_person_average_embeddings():
    # Optimized people are represented by their looks (prototypes), so their faces are not read at all.
    from face_quality import flag
    protos = {}
    if flag("optimize_faces"):
        from person_summary import prototypes
        protos = prototypes()
    with get_conn() as conn:
        if protos:
            # Read only the faces of people who are not optimized, through idx_faces_person (a NOT IN
            # filter would still walk every face row, embeddings included).
            rest = [r["id"] for r in conn.execute("SELECT id FROM persons") if r["id"] not in protos]
            rows = conn.execute(
                "SELECT person_id, embedding FROM faces WHERE person_id IN (" + ",".join(map(str, rest)) + ")"
                + _blur_filter() + " AND embedding IS NOT NULL"
            ).fetchall() if rest else []
        else:
            rows = conn.execute(
                "SELECT person_id, embedding FROM faces WHERE person_id IS NOT NULL" + _blur_filter()
                + " AND embedding IS NOT NULL"  # Slimmed faces have no embedding
            ).fetchall()

    by_person = {}
    for r in rows:
        vec = np.frombuffer(r["embedding"], dtype=np.float32)
        by_person.setdefault(r["person_id"], []).append(vec)

    averages = {}
    for person_id, vecs in by_person.items():
        stacked = np.stack(vecs)
        avg = stacked.mean(axis=0)
        averages[person_id] = avg / np.linalg.norm(avg)
    averages.update(protos)  # K x 512 for optimized people
    return averages


def _video_group_vectors(file_id=None):
    """
    {main face id: average of the normalised embeddings of the main
    face and its hidden angle faces}, for groups that have no person yet.
    """
    sums = {}
    with get_conn() as conn:
        sql = ("SELECT video_group_id, embedding FROM faces WHERE video_group_id IS NOT NULL AND person_id IS NULL"
               " AND embedding IS NOT NULL")  # Slimmed faces have no embedding
        for r in conn.execute(sql + (" AND file_id = ?" if file_id is not None else ""),
                              (file_id,) if file_id is not None else ()):
            v = np.frombuffer(r["embedding"], dtype=np.float32)
            v = v / (np.linalg.norm(v) or 1.0)
            acc = sums.setdefault(r["video_group_id"], [np.zeros_like(v), 0])
            acc[0] = acc[0] + v
            acc[1] += 1
    return {gid: acc[0] / acc[1] for gid, acc in sums.items() if acc[1] > 1}


def match_new_faces_to_existing_persons(threshold=EXISTING_PERSON_MATCH_THRESHOLD, verbose=True, file_id=None,
                                        person_averages=None):
    # Person_averages may be passed in (the video re-scan computes them once per run instead of
    # reading every face embedding again for each video).
    if person_averages is None:
        person_averages = _get_person_average_embeddings()
    if not person_averages:
        return 0

    blur = _blur_filter()
    with get_conn() as conn:
        if file_id is not None:
            # Angle faces (is_angle = 1) follow their main face, never matched on their own.
            unassigned = conn.execute(
                "SELECT id, embedding FROM faces WHERE person_id IS NULL AND is_angle = 0 AND file_id = ?" + blur
                + " AND embedding IS NOT NULL",
                (file_id,)
            ).fetchall()
        else:
            unassigned = conn.execute(
                "SELECT id, embedding FROM faces WHERE person_id IS NULL AND is_angle = 0" + blur
                + " AND embedding IS NOT NULL"
            ).fetchall()

    if not unassigned:
        return 0

    person_ids = list(person_averages.keys())
    person_ids, person_matrix = _person_matrix(person_averages, person_ids)  # Looks of optimized people
    optimized = {pid for pid in person_ids if person_averages[pid].ndim == 2}
    new_on_optimized = []  # (person, vector) for the running update of their looks
    group_vecs = _video_group_vectors(file_id)

    attached = 0
    with get_conn() as conn:
        for row in unassigned:
            # A video's main face is matched with its whole group's average look (all angles
            # together), which is steadier than any single frame.
            face_vec = group_vecs.get(row["id"])
            if face_vec is None:
                face_vec = np.frombuffer(row["embedding"], dtype=np.float32)
            face_norm = face_vec / np.linalg.norm(face_vec)

            similarities = person_matrix @ face_norm
            distances = 1.0 - similarities
            best_idx = int(np.argmin(distances))
            best_distance = float(distances[best_idx])

            if best_distance <= threshold:
                matched_person_id = person_ids[best_idx]
                conn.execute(
                    "UPDATE faces SET person_id = ? WHERE id = ?",
                    (matched_person_id, row["id"])
                )
                attached += 1
                if matched_person_id in optimized:
                    new_on_optimized.append((matched_person_id, face_norm.astype(np.float32)))
                if verbose:
                    print(f"  [face-match] face_id={row['id']} matched existing "
                          f"person_id={matched_person_id} (distance={best_distance:.3f})")

        if new_on_optimized:
            from person_summary import add_matched
            add_matched(conn, new_on_optimized)  # AC7 running update

    if verbose and attached:
        print(f"  [face-match] Attached {attached} new face(s) to existing person(s).")
    return attached


def merge_unnamed_clusters_into_named_persons(threshold=EXISTING_PERSON_MATCH_THRESHOLD, dry_run=True, verbose=True, target_person_id=None):
    """
    Finds unnamed "Person N" clusters whose average embedding is close
    enough to an existing NAMED person's average embedding, and merges
    them in -- reassigning every face (and any relationships, which
    would be unusual on an unnamed person but are handled rather than
    assumed impossible) from the unnamed cluster onto the named
    person, then removing the now-empty unnamed person record.

    dry_run=True (the default) reports exactly what WOULD merge,
    without changing anything in the database. Review that output
    first -- check the proposed merges actually look right -- before
    calling this again with dry_run=False to actually apply them.

    target_person_id: when provided, scopes the comparison to just
    this one named person, rather than every named person in the
    library. This is what makes it fast enough to call synchronously
    right after a single rename (comparing every unnamed cluster
    against one person's average, not against everyone's) -- the
    unscoped, library-wide sweep (target_person_id=None) is what
    `manage.py merge-similar` uses for a full manual review pass.

    Returns a list of dicts, one per proposed/applied merge:
      {"unnamed_person_id", "unnamed_name", "face_count",
       "target_person_id", "target_name", "distance"}
    """
    with get_conn() as conn:
        persons = conn.execute("SELECT id, name FROM persons").fetchall()

    named = {p["id"]: p["name"] for p in persons if not AUTO_NAME_RE.match(p["name"] or "")}
    unnamed = {p["id"]: p["name"] for p in persons if AUTO_NAME_RE.match(p["name"] or "")}

    if target_person_id is not None:
        if target_person_id not in named:
            # Defensive: if the caller passed a person_id that turned
            # out to be unnamed, or doesn't exist, there's nothing
            # sensible to compare against -- return quietly rather
            # than error, since this runs automatically after every
            # rename and must never be the thing that breaks a save.
            return []
        named = {target_person_id: named[target_person_id]}

    if not named or not unnamed:
        if verbose:
            print("  [merge-unnamed] Nothing to do -- need at least one named and one "
                  "unnamed person to compare.")
        return []

    averages = _get_person_average_embeddings()
    named_ids = [pid for pid in named if pid in averages]
    if not named_ids:
        if verbose:
            print("  [merge-unnamed] No named person has any faces yet -- nothing to match against.")
        return []
    named_ids, named_matrix = _person_matrix(averages, named_ids)  # Looks of optimized people

    with get_conn() as conn:
        face_counts = dict(conn.execute(
            "SELECT person_id, COUNT(*) c FROM faces WHERE person_id IS NOT NULL GROUP BY person_id"
        ).fetchall())

    proposals = []
    for unnamed_id in unnamed:
        if unnamed_id not in averages:
            continue  # an unnamed person with zero faces shouldn't exist, but skip defensively rather than crash
        unnamed_vec = averages[unnamed_id]
        if unnamed_vec.ndim == 2:  # Only named people are optimized; defensive
            unnamed_vec = unnamed_vec.mean(axis=0) / (np.linalg.norm(unnamed_vec.mean(axis=0)) or 1.0)
        similarities = named_matrix @ unnamed_vec
        distances = 1.0 - similarities
        best_idx = int(np.argmin(distances))
        best_distance = float(distances[best_idx])

        if best_distance <= threshold:
            target_id = named_ids[best_idx]
            proposals.append({
                "unnamed_person_id": unnamed_id,
                "unnamed_name": unnamed[unnamed_id],
                "face_count": face_counts.get(unnamed_id, 0),
                "target_person_id": target_id,
                "target_name": named[target_id],
                "distance": best_distance,
            })

    if verbose:
        if not proposals:
            print("  [merge-unnamed] No unnamed cluster was close enough to an existing "
                  "named person to propose a merge.")
        else:
            label = "Would merge" if dry_run else "Merging"
            for p in proposals:
                print(f"  [merge-unnamed] {label}: \"{p['unnamed_name']}\" "
                      f"({p['face_count']} face(s)) -> \"{p['target_name']}\" "
                      f"(distance={p['distance']:.3f})")
            total_faces = sum(p["face_count"] for p in proposals)
            print(f"  [merge-unnamed] {len(proposals)} unnamed cluster(s), "
                  f"{total_faces} face(s) total{' (dry run -- nothing changed)' if dry_run else ''}.")

    if dry_run or not proposals:
        return proposals

    with get_conn() as conn:
        for p in proposals:
            src, dst = p["unnamed_person_id"], p["target_person_id"]

            conn.execute("UPDATE faces SET person_id = ? WHERE person_id = ?", (dst, src))

            # Relationships on an unnamed person would be unusual in
            # practice (you'd typically name someone before defining
            # who they're related to), but handled rather than assumed
            # impossible -- reassign rather than silently orphan them.
            # relationships has a UNIQUE(person_id, related_person_id,
            # relationship_type) constraint, so a reassignment that
            # would collide with a relationship the target person
            # already has is caught per-row and the (now-redundant)
            # source row is dropped instead of letting the whole merge
            # fail on one unusual pre-existing relationship.
            for row in conn.execute(
                "SELECT id, related_person_id, relationship_type FROM relationships WHERE person_id = ?", (src,)
            ).fetchall():
                try:
                    conn.execute("UPDATE relationships SET person_id = ? WHERE id = ?", (dst, row["id"]))
                except Exception:
                    conn.execute("DELETE FROM relationships WHERE id = ?", (row["id"],))
            for row in conn.execute(
                "SELECT id, person_id, relationship_type FROM relationships WHERE related_person_id = ?", (src,)
            ).fetchall():
                try:
                    conn.execute("UPDATE relationships SET related_person_id = ? WHERE id = ?", (dst, row["id"]))
                except Exception:
                    conn.execute("DELETE FROM relationships WHERE id = ?", (row["id"],))

            conn.execute("DELETE FROM persons WHERE id = ?", (src,))

    if verbose:
        print(f"  [merge-unnamed] Applied {len(proposals)} merge(s).")

    return proposals


# Phase 2: clusters the faces of one chunk. rows = sqlite
# rows with id and embedding (all of them in memory at once: callers pass at most CHUNK_SIZE).
# Creates "Person N" entries and assigns the faces. Returns (number of new persons,
# {person_id: [sum of normalised embeddings, face count]}) so the chunk loop can keep running
# group averages without re-reading the database.
def _cluster_rows(rows, distance_threshold, min_size=1):
    # min_size > 1 -> clusters with fewer faces get no person; their rows are returned
    # (third value) so the caller can try them again later. min_size 1 behaves exactly as before.
    with get_conn() as conn:
        max_person = conn.execute("SELECT COALESCE(MAX(id), 0) as m FROM persons").fetchone()["m"]

    if len(rows) == 1 and min_size > 1:
        return 0, {}, list(rows)
    if len(rows) == 1:
        with get_conn() as conn:
            new_id = max_person + 1
            conn.execute("INSERT INTO persons (id, name) VALUES (?, ?)", (new_id, f"Person {new_id}"))
            conn.execute("UPDATE faces SET person_id = ? WHERE id = ?", (new_id, rows[0]["id"]))
        v = np.frombuffer(rows[0]["embedding"], dtype=np.float32)
        return 1, {new_id: [v / np.linalg.norm(v), 1]}, []

    ids = [r["id"] for r in rows]
    embeddings = np.array([np.frombuffer(r["embedding"], dtype=np.float32) for r in rows])
    norm = embeddings / np.linalg.norm(embeddings, axis=1, keepdims=True)

    clustering = AgglomerativeClustering(
        n_clusters=None, distance_threshold=distance_threshold,
        metric="cosine", linkage="average",
    ).fit(norm)
    labels = clustering.labels_

    # groups[person_id] = [sum of normalised embeddings, count], returned to the chunk loop.
    groups = {}
    leftover = []
    label_sizes = np.bincount(labels)
    with get_conn() as conn:
        label_to_person = {}
        for row, face_id, label, vec in zip(rows, ids, labels, norm):
            if label_sizes[label] < min_size:
                leftover.append(row)  # too small for its own person
                continue
            if label not in label_to_person:
                max_person += 1
                conn.execute("INSERT INTO persons (id, name) VALUES (?, ?)",
                             (max_person, f"Person {max_person}"))
                label_to_person[label] = max_person
                groups[max_person] = [np.zeros(norm.shape[1], dtype=np.float64), 0]  # new group
            conn.execute("UPDATE faces SET person_id = ? WHERE id = ?",
                         (label_to_person[label], face_id))
            # running sum, so later chunks can match against this group's average.
            groups[label_to_person[label]][0] += vec
            groups[label_to_person[label]][1] += 1
    return len(label_to_person), groups, leftover


# attaches faces of one chunk to the groups made by EARLIER chunks (face-to-group-average
# distance <= threshold; cluster_faces() passes its distance_threshold, 0.6), so one person whose
# photos fall into several chunks ends up in one group. groups = {person_id: [sum, count]}; rows = this chunk's faces.
# Returns the rows that matched nothing. Matching runs in blocks of 1,000 faces so the
# faces x groups similarity matrix stays small.
def _match_to_groups(rows, groups, threshold):
    pids = list(groups.keys())
    matrix = np.stack([groups[pid][0] / np.linalg.norm(groups[pid][0]) for pid in pids]).astype(np.float32)
    leftover, attach = [], []
    for start in range(0, len(rows), 1000):
        block = rows[start:start + 1000]
        emb = np.array([np.frombuffer(r["embedding"], dtype=np.float32) for r in block])
        emb = emb / np.linalg.norm(emb, axis=1, keepdims=True)
        dist = 1.0 - emb @ matrix.T
        best = dist.argmin(axis=1)
        for i, (r, v, b) in enumerate(zip(block, emb, best)):
            if float(dist[i, b]) <= threshold:
                attach.append((pids[b], r["id"]))
                groups[pids[b]][0] += v
                groups[pids[b]][1] += 1
            else:
                leftover.append(r)
    if attach:
        with get_conn() as conn:
            conn.executemany("UPDATE faces SET person_id = ? WHERE id = ?", attach)
    return leftover


# Person_averages (optional) is passed on to the matching; see _cluster_faces() below.
def cluster_faces(distance_threshold=DEFAULT_DISTANCE_THRESHOLD, match_existing_first=True, file_id=None, progress=None,
                  person_averages=None):
    """
    file_id: when provided, scopes BOTH the existing-person matching
    AND the remaining-clustering step to only that one file's
    unassigned faces -- used by regenerate_faces_for_file() so
    regenerating one photo can never reshuffle unassigned faces
    elsewhere in the library that have nothing to do with it. Default
    (None) is unscoped/library-wide, unchanged from before, and is
    what every other caller (the pipeline stage, the Configuration
    tab's "Run Clustering" button, `manage.py recluster`) still uses.

    progress(done, total), if given, is called after each chunk of CHUNK_SIZE faces.
    Ungrouped faces beyond CHUNK_SIZE are handled chunk by chunk: each chunk first joins the groups of
    earlier chunks, then its remaining faces are clustered. Up to CHUNK_SIZE faces, one clustering. In a bigger run only
    groups of MIN_NEW_GROUP_SIZE or more faces get a "Person N"; the rest stay ungrouped (person_id
    NULL). Returns the number of new "Person N" entries created.
    """
    try:
        return _cluster_faces(distance_threshold, match_existing_first, file_id, progress, person_averages)
    finally:
        # Every hidden angle face takes its main face's person (also when nothing was clustered).
        from video_faces import propagate_angles, collapse_same_person
        with get_conn() as conn:
            propagate_angles(conn, file_id)
            collapse_same_person(conn, file_id=file_id)


def _cluster_faces(distance_threshold, match_existing_first, file_id, progress, person_averages=None):
    # The clustering itself: only visible faces (is_angle = 0); person_averages is passed on
    # to the matching.
    if match_existing_first:
        match_new_faces_to_existing_persons(file_id=file_id, person_averages=person_averages)

    # ids only first; embeddings are read one chunk at a time.
    blur = _blur_filter()  # Blurry faces form no groups while the switches are on
    blur += " AND embedding IS NOT NULL"  # Slimmed faces have no embedding
    with get_conn() as conn:
        if file_id is not None:
            all_ids = [r["id"] for r in conn.execute(
                "SELECT id FROM faces WHERE person_id IS NULL AND is_angle = 0 AND file_id = ?" + blur + " ORDER BY id",
                (file_id,)).fetchall()]
        else:
            all_ids = [r["id"] for r in conn.execute(
                "SELECT id FROM faces WHERE person_id IS NULL AND is_angle = 0" + blur + " ORDER BY id").fetchall()]

    if not all_ids:
        return 0

    def _load(ids):
        # sqlite's variable limit is 32766 in recent versions, 999 in old ones: stay well under.
        out = []
        with get_conn() as conn:
            for i in range(0, len(ids), 500):
                part = ids[i:i + 500]
                out.extend(conn.execute(
                    f"SELECT id, embedding FROM faces WHERE id IN ({','.join('?' * len(part))}) ORDER BY id",
                    part).fetchall())
        return out

    total, created, done = len(all_ids), 0, 0
    # big catch-up run -> only groups of MIN_NEW_GROUP_SIZE+ faces become persons; the faces of
    # smaller groups are kept (ids only) for one more pass at the end.
    min_size = MIN_NEW_GROUP_SIZE if (file_id is None and total > CHUNK_SIZE) else 1
    deferred = []
    groups = {}  # groups created by earlier chunks of THIS run: {person_id: [sum, count]}
    n_chunks = (total + CHUNK_SIZE - 1) // CHUNK_SIZE
    for ci in range(n_chunks):
        chunk_ids = all_ids[ci * CHUNK_SIZE:(ci + 1) * CHUNK_SIZE]
        rows = _load(chunk_ids)
        if groups:
            # same limit as the clustering inside a chunk: a stricter limit split people across chunks.
            rows = _match_to_groups(rows, groups, distance_threshold)
        if rows:
            n, new_groups, small = _cluster_rows(rows, distance_threshold, min_size)
            created += n
            groups.update(new_groups)
            deferred.extend(r["id"] for r in small)
        done += len(chunk_ids)
        if n_chunks > 1:
            print(f"  [cluster] chunk {ci + 1}/{n_chunks}: {done}/{total} faces grouped, "
                  f"{created} new person(s) so far")
        if progress:
            progress(done, total)

    # one more pass over the faces that were in small groups: they may now match a group made
    # by a later chunk, or form a group of MIN_NEW_GROUP_SIZE+ together with deferred faces of other
    # chunks. Whatever is still small after this stays without a person.
    if deferred:
        print(f"  [cluster] second pass over {len(deferred)} face(s) from small groups")
        left_ids = []
        for ci in range(0, len(deferred), CHUNK_SIZE):
            rows = _load(deferred[ci:ci + CHUNK_SIZE])
            if groups:
                rows = _match_to_groups(rows, groups, distance_threshold)
            if rows:
                n, new_groups, small = _cluster_rows(rows, distance_threshold, min_size)
                created += n
                groups.update(new_groups)
                left_ids.extend(r["id"] for r in small)
        # A face that stayed small in an early second-pass chunk may only have its group formed
        # in a LATER second-pass chunk: match what is left against every group once more
        # (matching only, no new groups).
        still_small = 0
        for ci in range(0, len(left_ids), CHUNK_SIZE):
            still_small += len(_match_to_groups(_load(left_ids[ci:ci + CHUNK_SIZE]), groups, distance_threshold)) if groups else 0
        print(f"  [cluster] {still_small} face(s) left without a person (groups smaller than "
              f"{min_size} faces); they show as unnamed in Show Faces")
    return created
