"""
gallery_query.py

Shared SQL filter-building logic for "person/location/date" style
queries, used by BOTH the Gallery search endpoint and the search-driven
Memory generation feature -- guarantees a memory generated from a
search contains EXACTLY the same files the Gallery would show.
"""


from db import get_conn


# Gallery event search. At most EVENT_MAX_TOKENS patterns, each at
# most EVENT_MAX_LEN characters (the event name itself is capped at 30).
EVENT_MAX_TOKENS = 5
EVENT_MAX_LEN = 30


def _exact_locations(locations):
    """The tokens that are exactly some file's location_text (one query for all of them)."""
    toks = sorted({l for l in (locations or []) if l and l.strip()})
    if not toks:
        return set()
    marks = ",".join("?" for _ in toks)
    with get_conn() as conn:
        rows = conn.execute(
            f"SELECT DISTINCT location_text FROM files WHERE location_text IN ({marks})", toks).fetchall()
    return {r[0] for r in rows}


def _event_like(pattern):
    """"john*marriage" -> "%john%marriage%" for LIKE ... ESCAPE '\\'.
    Literal %, _ and \\ are escaped first, then every * becomes %; the outer
    % make it a "contains" match. Returns None for a pattern with no text."""
    core = (pattern or "").strip().strip("*")[:EVENT_MAX_LEN]
    if not core.replace("*", "").strip():
        return None
    core = core.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_").replace("*", "%")
    return f"%{core}%"


def build_filtered_file_query(persons=None, locations=None, q=None,
                               start_date=None, end_date=None,
                               person_logic="and",
                               extra_conditions=None,
                               events=None):
    """
    persons: multiple names combine via `person_logic`:
        "and" (default) -> file must contain ALL selected people
        "or"             -> file must contain ANY of the selected people
    locations: multiple values always combine via OR.
    q: free-text fallback across person names and location text.
    start_date/end_date: inclusive datetime bounds.
    """
    conditions = list(extra_conditions) if extra_conditions else []
    params = {}

    if start_date:
        conditions.append("f.true_datetime >= :start_date")
        params["start_date"] = start_date
    if end_date:
        ed = end_date + "T23:59:59" if len(end_date) == 10 else end_date
        conditions.append("f.true_datetime <= :end_date")
        params["end_date"] = ed

    clean_persons = [p.strip() for p in (persons or []) if p and p.strip()]
    if clean_persons:
        if person_logic == "or":
            person_clauses = []
            for i, name in enumerate(clean_persons):
                key = f"person_{i}"
                person_clauses.append(
                    f"f.id IN (SELECT fc.file_id FROM faces fc JOIN persons p ON p.id = fc.person_id "
                    f"WHERE p.name = :{key})"
                )
                params[key] = name
            conditions.append("(" + " OR ".join(person_clauses) + ")")
        else:
            for i, name in enumerate(clean_persons):
                key = f"person_{i}"
                conditions.append(
                    f"f.id IN (SELECT fc.file_id FROM faces fc JOIN persons p ON p.id = fc.person_id "
                    f"WHERE p.name = :{key})"
                )
                params[key] = name

    loc_clauses = []
    exact = _exact_locations(locations)
    for i, loc in enumerate(locations or []):
        if not loc or not loc.strip():
            continue
        key = f"loc_{i}"
        if loc in exact:
            # A stored place text -> that place only (a Map number opens exactly its photos).
            loc_clauses.append(f"f.location_text = :{key}")
            params[key] = loc
        else:
            loc_clauses.append(f"f.location_text LIKE :{key}")
            params[key] = f"%{loc}%"
    if loc_clauses:
        conditions.append("(" + " OR ".join(loc_clauses) + ")")

    # event patterns (Gallery only; other callers pass none). Several
    # patterns combine with OR, like locations; the group is ANDed with the
    # other filters. LIKE is case-insensitive for ASCII.
    ev_clauses = []
    for i, pat in enumerate((events or [])[:EVENT_MAX_TOKENS]):
        like = _event_like(pat)
        if like is None:
            continue
        key = f"ev_{i}"
        ev_clauses.append(f"f.event_text LIKE :{key} ESCAPE '\\'")
        params[key] = like
    if ev_clauses:
        conditions.append("(" + " OR ".join(ev_clauses) + ")")

    if q and q.strip():
        conditions.append("""(
            f.id IN (SELECT fc.file_id FROM faces fc JOIN persons p ON p.id = fc.person_id
                     WHERE p.name LIKE :q)
            OR f.location_text LIKE :q
        )""")
        params["q"] = f"%{q.strip()}%"

    where_clause = " AND ".join(conditions) if conditions else "1=1"
    return where_clause, params


def get_gallery_summary():
    """
    Total photo/video counts and distinct NAMED person count, for the
    small summary shown at the top of Gallery. "Named" reuses the
    exact same AUTO_NAME_RE pattern person_management.py already uses
    to distinguish a real name from an auto-generated "Person N"
    cluster label -- an unnamed cluster isn't a meaningful "tag" yet,
    so it's excluded here the same way it's excluded from "Tagged
    People" on the Persons tab.
    """
    from person_management import AUTO_NAME_RE

    with get_conn() as conn:
        counts = conn.execute("""
            SELECT
                SUM(CASE WHEN file_type = 'image' THEN 1 ELSE 0 END) AS photo_count,
                SUM(CASE WHEN file_type = 'video' THEN 1 ELSE 0 END) AS video_count
            FROM files
            WHERE is_duplicate = 0 AND is_deleted = 0 AND processing_status = 'indexed'
        """).fetchone()
        all_names = conn.execute("SELECT name FROM persons WHERE name IS NOT NULL").fetchall()

    named_count = sum(1 for r in all_names if not AUTO_NAME_RE.match(r["name"]))

    return {
        "photo_count": counts["photo_count"] or 0,
        "video_count": counts["video_count"] or 0,
        "named_person_count": named_count,
    }
