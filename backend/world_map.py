"""
world_map.py

Backend logic for the Map tab: distinct locations photos were taken at,
positioned for plotting on a world map, with optional person/location
filtering (reusing the exact same filter semantics as Gallery search
and Smart Query).

Positioning strategy, per file group (grouped by location_text, same
grouping key used everywhere else location data is aggregated):
  1. If any file in the group has real GPS coordinates (gps_lat/gps_lon),
     use the average of those -- a precise, real position.
  2. Otherwise (a manually-entered location, or GPS-derived text from
     before reverse geocoding ran), the CITY named in the text when
     the offline city list (place_lookup.py) has exactly one such place in
     that country (and state, if typed) -- placement "city";
  3. else that location's COUNTRY-level centroid, extracted from
     location_text -- placement "country".

The two location_text formats need different extraction strategies:
  - GPS-derived text (geocoding.py's _build_location_text) always ends
    in a clean 2-letter ISO country code as the last comma-separated
    segment -- reliable, exact.
  - Manually-entered text (LocationLabel.jsx's free-text field, e.g.
    "Goa, India") is NOT guaranteed to follow that format at all, so it
    needs fuzzy name matching against known country name variants
    instead. A location that matches neither is skipped from the map
    entirely rather than guessed at -- an unmapped photo is better than
    a wrongly-placed one.
"""

from db import get_conn
import place_lookup  # Offline city positions and country names

# ISO 3166-1 alpha-2 code -> approximate country centroid (lat, lon).
# Deliberately approximate (a country-level centroid, not a precise
# point) -- this is ONLY the fallback for photos with no GPS data at
# all, so "somewhere in the right country" is the honest, achievable
# goal, not pinpoint accuracy.
COUNTRY_CENTROIDS = {
    "US": (39.8, -98.6), "CA": (56.1, -106.3), "MX": (23.6, -102.6),
    "GB": (54.0, -2.0), "IE": (53.4, -8.0), "FR": (46.6, 2.2),
    "DE": (51.2, 10.5), "ES": (40.0, -4.0), "PT": (39.6, -8.0),
    "IT": (42.8, 12.6), "NL": (52.1, 5.3), "BE": (50.5, 4.5),
    "CH": (46.8, 8.2), "AT": (47.5, 14.6), "SE": (60.1, 18.6),
    "NO": (60.5, 8.5), "DK": (56.3, 9.5), "FI": (61.9, 25.7),
    "PL": (51.9, 19.1), "CZ": (49.8, 15.5), "GR": (39.1, 21.8),
    "RU": (61.5, 105.3), "UA": (48.4, 31.2), "TR": (38.9, 35.2),
    "IN": (20.6, 79.0), "PK": (30.4, 69.3), "BD": (23.7, 90.4),
    "LK": (7.9, 80.8), "NP": (28.4, 84.1), "CN": (35.9, 104.2),
    "JP": (36.2, 138.3), "KR": (36.5, 127.8), "TH": (15.9, 101.0),
    "VN": (14.1, 108.3), "PH": (12.9, 121.8), "MY": (4.2, 101.9),
    "SG": (1.35, 103.8), "ID": (-0.8, 113.9), "AU": (-25.3, 133.8),
    "NZ": (-41.0, 174.9), "AE": (23.4, 53.8), "SA": (23.9, 45.1),
    "IL": (31.0, 34.9), "EG": (26.8, 30.8), "ZA": (-30.6, 22.9),
    "NG": (9.1, 8.7), "KE": (-0.02, 37.9), "BR": (-14.2, -51.9),
    "AR": (-38.4, -63.6), "CL": (-35.7, -71.5), "CO": (4.6, -74.3),
    "PE": (-9.2, -75.0),
}

# Common name/variant (lowercase) -> ISO code, for fuzzy-matching
# manually-typed free-text location entries. Not exhaustive by design
# -- covers the common ways people actually type these, and an
# unmatched location is skipped rather than guessed.
COUNTRY_NAME_ALIASES = {
    "usa": "US", "united states": "US", "u.s.": "US", "u.s.a.": "US", "america": "US",
    "uk": "GB", "united kingdom": "GB", "england": "GB", "scotland": "GB",
    "wales": "GB", "great britain": "GB",
    "ireland": "IE", "france": "FR", "germany": "DE", "spain": "ES",
    "portugal": "PT", "italy": "IT", "netherlands": "NL", "holland": "NL",
    "belgium": "BE", "switzerland": "CH", "austria": "AT", "sweden": "SE",
    "norway": "NO", "denmark": "DK", "finland": "FI", "poland": "PL",
    "czech republic": "CZ", "czechia": "CZ", "greece": "GR", "russia": "RU",
    "ukraine": "UA", "turkey": "TR", "canada": "CA", "mexico": "MX",
    "india": "IN", "pakistan": "PK", "bangladesh": "BD", "sri lanka": "LK",
    "nepal": "NP", "china": "CN", "japan": "JP", "south korea": "KR",
    "korea": "KR", "thailand": "TH", "vietnam": "VN", "philippines": "PH",
    "malaysia": "MY", "singapore": "SG", "indonesia": "ID", "australia": "AU",
    "new zealand": "NZ", "uae": "AE", "united arab emirates": "AE",
    "dubai": "AE", "saudi arabia": "SA", "israel": "IL", "egypt": "EG",
    "south africa": "ZA", "nigeria": "NG", "kenya": "KE", "brazil": "BR",
    "argentina": "AR", "chile": "CL", "colombia": "CO", "peru": "PE",
}


def _country_centroid_from_text(location_text: str):
    """
    Best-effort country centroid lookup for a location string with no
    GPS data. Tries the reliable case first (GPS-derived text always
    ends in a clean 2-letter code), then falls back to fuzzy name
    matching for manually-entered free text. Returns None if nothing
    matches -- callers must skip the location entirely in that case,
    not guess.
    """
    if not location_text:
        return None

    last_segment = location_text.split(",")[-1].strip()
    if len(last_segment) == 2 and last_segment.upper() in COUNTRY_CENTROIDS:
        return COUNTRY_CENTROIDS[last_segment.upper()]
    # The last part as any ISO code, "UK" or a country name; a country missing from the table above
    # (e.g. LU, HR, VA) -> mean of that country's places in the offline city list.
    code = place_lookup.country_code(location_text)
    if code:
        centre = COUNTRY_CENTROIDS.get(code) or place_lookup.country_centre(code)
        if centre:
            return centre

    lower_text = location_text.lower()
    for name, code in COUNTRY_NAME_ALIASES.items():
        if name in lower_text:
            return COUNTRY_CENTROIDS.get(code)

    return None


def get_map_locations(persons=None, person_logic="and", locations=None):
    """
    Returns every distinct location (by location_text, the same
    grouping key used throughout the app) matching the given filters,
    each with a plottable (lat, lon), a photo count, and a sample file
    id for a thumbnail preview. Locations that can't be positioned at
    all (no GPS in the group AND no country match from the text) are
    excluded from the result -- reported separately as a count so the
    UI can be honest about them rather than silently dropping them
    with no explanation.
    """
    from gallery_query import build_filtered_file_query

    extra_conditions = [
        "f.is_duplicate = 0", "f.is_deleted = 0", "f.processing_status = 'indexed'",
        "f.location_text IS NOT NULL", "f.location_text != ''",
    ]
    where_clause, params = build_filtered_file_query(
        persons=persons, locations=locations, person_logic=person_logic,
        extra_conditions=extra_conditions,
    )

    with get_conn() as conn:
        rows = conn.execute(f"""
            WITH filtered AS (
                -- GPS exactly (0, 0) is the "no fix" placeholder, and a location the user typed
                -- (location_is_manual = 1) must win over any old GPS of the same file: both give NULL
                -- here, so AVG() below ignores them and a group with no GPS left is placed by its text.
                SELECT f.id, f.location_text,
                       CASE WHEN f.location_is_manual = 1 OR (f.gps_lat = 0 AND f.gps_lon = 0)
                            THEN NULL ELSE f.gps_lat END AS gps_lat,
                       CASE WHEN f.location_is_manual = 1 OR (f.gps_lat = 0 AND f.gps_lon = 0)
                            THEN NULL ELSE f.gps_lon END AS gps_lon,
                       f.true_datetime,
                       f.location_is_manual,  -- pin.manual (typed by hand)
                       ROW_NUMBER() OVER (
                           PARTITION BY f.location_text ORDER BY f.true_datetime DESC
                       ) AS rn
                FROM files f
                WHERE {where_clause}
            )
            SELECT location_text,
                   AVG(gps_lat) AS avg_lat,
                   AVG(gps_lon) AS avg_lon,
                   COUNT(*) AS photo_count,
                   MAX(true_datetime) AS last_seen,
                   MAX(COALESCE(location_is_manual, 0)) AS manual,
                   MAX(CASE WHEN rn = 1 THEN id END) AS last_seen_file_id
            FROM filtered
            GROUP BY location_text
            ORDER BY photo_count DESC
        """, params).fetchall()

    pins = []
    unplaced_count = 0
    for r in rows:
        d = dict(r)
        if d["avg_lat"] is not None and d["avg_lon"] is not None:
            lat, lon = d["avg_lat"], d["avg_lon"]
            precise = True
            placement = "gps"
        else:
            # The city named in the text when exactly one matches, else the country centre.
            city = place_lookup.resolve(d["location_text"])
            if city is not None:
                lat, lon = city
                placement = "city"
            else:
                centroid = _country_centroid_from_text(d["location_text"])
                if centroid is None:
                    unplaced_count += 1
                    continue
                lat, lon = centroid
                placement = "country"
            precise = False
        pins.append({
            "location_text": d["location_text"],
            "lat": lat,
            "lon": lon,
            "precise": precise,
            "photo_count": d["photo_count"],
            "last_seen": d["last_seen"],
            "sample_file_id": d["last_seen_file_id"],
            # New, additive fields (older clients ignore them).
            "placement": placement,
            "manual": bool(d["manual"]),
            "country": place_lookup.country_code(d["location_text"]),
        })

    return {
        "pins": pins,
        "countries": _country_totals(pins),
        "unplaced_count": unplaced_count,
        "persons": persons or [],
        "person_logic": person_logic,
        "locations": locations or [],
    }


def _country_totals(pins):
    """One row per country from the (already filtered) pins: total photos, number of places, the exact
    place texts (so a click can open exactly these photos in Gallery), and a position for the country bubble
    (COUNTRY_CENTROIDS, else the photo-weighted mean of its pins). Pins with no recognised country are grouped
    under code None ("Unknown"). Sorted by photo count, largest first."""
    by = {}
    for p in pins:
        code = p.get("country")
        c = by.setdefault(code, {"code": code, "name": place_lookup.country_name(code) if code else "Unknown",
                                 "photo_count": 0, "location_count": 0, "locations": [], "_lat": 0.0, "_lon": 0.0})
        c["photo_count"] += p["photo_count"]
        c["location_count"] += 1
        c["locations"].append(p["location_text"])
        c["_lat"] += p["lat"] * p["photo_count"]
        c["_lon"] += p["lon"] * p["photo_count"]
    out = []
    for code, c in by.items():
        if code in COUNTRY_CENTROIDS:
            c["lat"], c["lon"] = COUNTRY_CENTROIDS[code]
        else:
            n = c["photo_count"] or 1
            c["lat"], c["lon"] = c["_lat"] / n, c["_lon"] / n
        del c["_lat"], c["_lon"]
        out.append(c)
    out.sort(key=lambda c: (-c["photo_count"], c["name"]))
    return out
