"""
smart_query.py

Backend logic for the Smart Query section under Gallery:
  1) Person(s) -> chronological list of locations visited
  2) Location(s) (+ optional date range) -> persons present there

Both support MULTIPLE selections per query (matching the same @/#
multi-token consistency used by Gallery's own main search bar).

When a query's OR-like nature would otherwise produce an AMBIGUOUS
merged result -- e.g. "locations visited by Priya OR Rahul" merged
into one flat list gives you a "Paris" row with no way to tell whose
visit it actually was -- results are grouped by the OTHER dimension
instead (by person, or by location) rather than flattened together.
The non-ambiguous cases (a single person; AND-mode co-presence; a
single location) stay as a flat list, since there's nothing to
disambiguate.

Both reuse the same files/faces/persons joins as gallery_query.py but
aggregate rather than return a flat file list.
"""

from db import get_conn


def get_person_location_timeline(person_names, person_logic="and"):
    """
    For one or more people, returns locations visited with overall
    first/last-seen dates and photo counts.

    person_logic:
      "and" (default) -> only locations where ALL selected people
          co-appear together in at least one shared photo. Always a
          flat "visits" list -- every row inherently includes everyone
          selected, so there's no ambiguity to group away.
      "or" -> locations visited by ANY of the selected people, each
          independently. With 2+ people this returns "groups" (one
          per person, each with their own visits list) instead of a
          flat merged list, since a merged "Paris" row wouldn't tell
          you whose visit it was. A single person always returns a
          flat "visits" list regardless of person_logic (and/or are
          equivalent with only one person selected).

    Response always includes both "visits" and "groups" keys; exactly
    one is populated depending on which case applies, the other is
    empty/None -- callers should check which one is present.
    """
    person_names = [p.strip() for p in (person_names or []) if p and p.strip()]
    if not person_names:
        return {"persons": [], "person_logic": person_logic, "visits": [], "groups": None}

    placeholders = ",".join(f":p{i}" for i in range(len(person_names)))
    params = {f"p{i}": name for i, name in enumerate(person_names)}

    base_conditions = (
        "f.is_duplicate = 0 AND f.is_deleted = 0 AND f.processing_status = 'indexed' "
        "AND f.location_text IS NOT NULL AND f.location_text != ''"
    )

    with get_conn() as conn:
        if person_logic == "and" and len(person_names) > 1:
            # Only files where ALL selected people co-appear together --
            # every resulting row inherently includes everyone, so a
            # flat list is unambiguous.
            params["required_count"] = len(person_names)
            rows = conn.execute(f"""
                SELECT f.location_text,
                       MIN(f.true_datetime) AS start_date,
                       MAX(f.true_datetime) AS end_date,
                       COUNT(DISTINCT f.id) AS photo_count,
                       MIN(f.id) AS sample_file_id
                FROM files f
                WHERE {base_conditions}
                  AND f.id IN (
                      SELECT fc2.file_id FROM faces fc2
                      JOIN persons p2 ON p2.id = fc2.person_id
                      WHERE p2.name IN ({placeholders})
                      GROUP BY fc2.file_id
                      HAVING COUNT(DISTINCT p2.name) = :required_count
                  )
                GROUP BY f.location_text
                ORDER BY start_date ASC
            """, params).fetchall()
            return {
                "persons": person_names, "person_logic": person_logic,
                "visits": [dict(r) for r in rows], "groups": None,
            }

        elif len(person_names) > 1:
            # "or" with 2+ people: group by (person, location) so each
            # person's own visit history stays separate and accurate,
            # rather than merging into one ambiguous combined row.
            # Person names are an EXACT match against the persons
            # table (unlike locations, which use substring LIKE
            # matching), so a single combined GROUP BY query is exact
            # and unambiguous here -- no per-token looping needed.
            rows = conn.execute(f"""
                SELECT p.name AS person_name, f.location_text,
                       MIN(f.true_datetime) AS start_date,
                       MAX(f.true_datetime) AS end_date,
                       COUNT(DISTINCT f.id) AS photo_count,
                       MIN(f.id) AS sample_file_id
                FROM files f
                JOIN faces fc ON fc.file_id = f.id
                JOIN persons p ON p.id = fc.person_id
                WHERE {base_conditions} AND p.name IN ({placeholders})
                GROUP BY p.name, f.location_text
                ORDER BY p.name ASC, start_date ASC
            """, params).fetchall()
            by_person = {}
            for r in rows:
                d = dict(r)
                pname = d.pop("person_name")
                by_person.setdefault(pname, []).append(d)
            groups = [{"person": name, "visits": by_person.get(name, [])} for name in person_names]
            return {
                "persons": person_names, "person_logic": person_logic,
                "visits": [], "groups": groups,
            }

        else:
            # Single person -- flat list, no grouping needed regardless
            # of the requested person_logic.
            rows = conn.execute(f"""
                SELECT f.location_text,
                       MIN(f.true_datetime) AS start_date,
                       MAX(f.true_datetime) AS end_date,
                       COUNT(DISTINCT f.id) AS photo_count,
                       MIN(f.id) AS sample_file_id
                FROM files f
                JOIN faces fc ON fc.file_id = f.id
                JOIN persons p ON p.id = fc.person_id
                WHERE {base_conditions} AND p.name IN ({placeholders})
                GROUP BY f.location_text
                ORDER BY start_date ASC
            """, params).fetchall()
            return {
                "persons": person_names, "person_logic": person_logic,
                "visits": [dict(r) for r in rows], "groups": None,
            }


def get_persons_at_location(location_texts, start_date: str = None, end_date: str = None):
    """
    For one or more locations (substring match, multiple locations
    always combine via OR) and an optional date range, return every
    person present, with first/last-seen dates and photo counts.

    With 2+ locations, results are grouped by location (one group per
    SELECTED TOKEN, not per raw database location_text value -- since
    location matching is a LIKE substring match, a single token like
    "Paris" could otherwise match several differently-specific raw
    values like "Paris, France" and "Paris, Île-de-France, France",
    which would fragment into confusing extra sub-groups the user
    never asked for. Queried per-token in a small loop instead of one
    combined query, so grouping always matches exactly what was
    selected.) A single location stays a flat "persons" list, since
    there's nothing to disambiguate.

    Response always includes both "persons" and "groups" keys; exactly
    one is populated depending on which case applies.
    """
    location_texts = [l.strip() for l in (location_texts or []) if l and l.strip()]
    if not location_texts:
        return {"locations": [], "start_date": start_date, "end_date": end_date, "persons": [], "groups": None}

    date_conditions = []
    date_params = {}
    if start_date:
        date_conditions.append("f.true_datetime >= :start_date")
        date_params["start_date"] = start_date
    if end_date:
        ed = end_date + "T23:59:59" if len(end_date) == 10 else end_date
        date_conditions.append("f.true_datetime <= :end_date")
        date_params["end_date"] = ed
    date_where = (" AND " + " AND ".join(date_conditions)) if date_conditions else ""

    def query_one_location(loc):
        params = {"loc": f"%{loc}%", **date_params}
        with get_conn() as conn:
            rows = conn.execute(f"""
                SELECT p.id AS person_id, p.name,
                       MIN(f.true_datetime) AS first_seen,
                       MAX(f.true_datetime) AS last_seen,
                       COUNT(DISTINCT f.id) AS photo_count,
                       MIN(fc.id) AS sample_face_id
                FROM files f
                JOIN faces fc ON fc.file_id = f.id
                JOIN persons p ON p.id = fc.person_id
                WHERE f.is_duplicate = 0 AND f.is_deleted = 0 AND f.processing_status = 'indexed'
                  AND f.location_text LIKE :loc {date_where}
                  AND p.name IS NOT NULL AND p.name != ''
                GROUP BY p.id
                ORDER BY first_seen ASC
            """, params).fetchall()
        return [dict(r) for r in rows]

    if len(location_texts) > 1:
        groups = [{"location": loc, "persons": query_one_location(loc)} for loc in location_texts]
        return {
            "locations": location_texts, "start_date": start_date, "end_date": end_date,
            "persons": [], "groups": groups,
        }
    else:
        return {
            "locations": location_texts, "start_date": start_date, "end_date": end_date,
            "persons": query_one_location(location_texts[0]), "groups": None,
        }
