"""
place_lookup.py

Offline place lookup for locations typed by hand.

The data is reverse_geocoder's own city list (every place with 1,000 or more
people), already installed with PixKul because GPS photos are named from it.
The file is found through the installed package and read once, on first use,
then kept in memory (about 145,000 rows; a few tenths of a second to load).

Typed text is free text such as "Santa Ana,California,US", "Las Vegas,US" or
"Kudelstaart,Aalsmeer,NL". _parse() splits it at commas: the last part is the
country (a 2-letter code, "UK", or a country name), a middle part that is a
state of that country narrows the search, and the remaining parts are place
names, tried in order.
"""

import csv
import difflib
import importlib.util
import os
import threading
import unicodedata

# Suggestions must look this alike (0..1, difflib ratio) to be offered.
SUGGEST_CUTOFF = 0.75
SUGGEST_MAX = 3

# ISO 3166-1 alpha-2 code -> English short name, for the Map's "By country" list.
_COUNTRY_NAMES_RAW = (
    "AD:Andorra|AE:United Arab Emirates|AF:Afghanistan|AG:Antigua and Barbuda|AI:Anguilla|AL:Albania|AM:Armenia|"
    "AO:Angola|AQ:Antarctica|AR:Argentina|AS:American Samoa|AT:Austria|AU:Australia|AW:Aruba|AX:Aland Islands|"
    "AZ:Azerbaijan|BA:Bosnia and Herzegovina|BB:Barbados|BD:Bangladesh|BE:Belgium|BF:Burkina Faso|BG:Bulgaria|"
    "BH:Bahrain|BI:Burundi|BJ:Benin|BL:Saint Barthelemy|BM:Bermuda|BN:Brunei|BO:Bolivia|BQ:Caribbean Netherlands|"
    "BR:Brazil|BS:Bahamas|BT:Bhutan|BW:Botswana|BY:Belarus|BZ:Belize|CA:Canada|CC:Cocos Islands|CD:DR Congo|"
    "CF:Central African Republic|CG:Congo|CH:Switzerland|CI:Cote d'Ivoire|CK:Cook Islands|CL:Chile|CM:Cameroon|"
    "CN:China|CO:Colombia|CR:Costa Rica|CU:Cuba|CV:Cape Verde|CW:Curacao|CX:Christmas Island|CY:Cyprus|"
    "CZ:Czechia|DE:Germany|DJ:Djibouti|DK:Denmark|DM:Dominica|DO:Dominican Republic|DZ:Algeria|EC:Ecuador|"
    "EE:Estonia|EG:Egypt|EH:Western Sahara|ER:Eritrea|ES:Spain|ET:Ethiopia|FI:Finland|FJ:Fiji|FK:Falkland Islands|"
    "FM:Micronesia|FO:Faroe Islands|FR:France|GA:Gabon|GB:United Kingdom|GD:Grenada|GE:Georgia|GF:French Guiana|"
    "GG:Guernsey|GH:Ghana|GI:Gibraltar|GL:Greenland|GM:Gambia|GN:Guinea|GP:Guadeloupe|GQ:Equatorial Guinea|"
    "GR:Greece|GT:Guatemala|GU:Guam|GW:Guinea-Bissau|GY:Guyana|HK:Hong Kong|HN:Honduras|HR:Croatia|HT:Haiti|"
    "HU:Hungary|ID:Indonesia|IE:Ireland|IL:Israel|IM:Isle of Man|IN:India|IQ:Iraq|IR:Iran|IS:Iceland|IT:Italy|"
    "JE:Jersey|JM:Jamaica|JO:Jordan|JP:Japan|KE:Kenya|KG:Kyrgyzstan|KH:Cambodia|KI:Kiribati|KM:Comoros|"
    "KN:Saint Kitts and Nevis|KP:North Korea|KR:South Korea|KW:Kuwait|KY:Cayman Islands|KZ:Kazakhstan|LA:Laos|"
    "LB:Lebanon|LC:Saint Lucia|LI:Liechtenstein|LK:Sri Lanka|LR:Liberia|LS:Lesotho|LT:Lithuania|LU:Luxembourg|"
    "LV:Latvia|LY:Libya|MA:Morocco|MC:Monaco|MD:Moldova|ME:Montenegro|MF:Saint Martin|MG:Madagascar|"
    "MH:Marshall Islands|MK:North Macedonia|ML:Mali|MM:Myanmar|MN:Mongolia|MO:Macao|MP:Northern Mariana Islands|"
    "MQ:Martinique|MR:Mauritania|MS:Montserrat|MT:Malta|MU:Mauritius|MV:Maldives|MW:Malawi|MX:Mexico|MY:Malaysia|"
    "MZ:Mozambique|NA:Namibia|NC:New Caledonia|NE:Niger|NF:Norfolk Island|NG:Nigeria|NI:Nicaragua|NL:Netherlands|"
    "NO:Norway|NP:Nepal|NR:Nauru|NU:Niue|NZ:New Zealand|OM:Oman|PA:Panama|PE:Peru|PF:French Polynesia|"
    "PG:Papua New Guinea|PH:Philippines|PK:Pakistan|PL:Poland|PM:Saint Pierre and Miquelon|PN:Pitcairn|"
    "PR:Puerto Rico|PS:Palestine|PT:Portugal|PW:Palau|PY:Paraguay|QA:Qatar|RE:Reunion|RO:Romania|RS:Serbia|"
    "RU:Russia|RW:Rwanda|SA:Saudi Arabia|SB:Solomon Islands|SC:Seychelles|SD:Sudan|SE:Sweden|SG:Singapore|"
    "SH:Saint Helena|SI:Slovenia|SJ:Svalbard and Jan Mayen|SK:Slovakia|SL:Sierra Leone|SM:San Marino|SN:Senegal|"
    "SO:Somalia|SR:Suriname|SS:South Sudan|ST:Sao Tome and Principe|SV:El Salvador|SX:Sint Maarten|SY:Syria|"
    "SZ:Eswatini|TC:Turks and Caicos Islands|TD:Chad|TG:Togo|TH:Thailand|TJ:Tajikistan|TK:Tokelau|TL:Timor-Leste|"
    "TM:Turkmenistan|TN:Tunisia|TO:Tonga|TR:Turkey|TT:Trinidad and Tobago|TV:Tuvalu|TW:Taiwan|TZ:Tanzania|"
    "UA:Ukraine|UG:Uganda|UM:US Minor Outlying Islands|US:United States|UY:Uruguay|UZ:Uzbekistan|VA:Vatican City|"
    "VC:Saint Vincent and the Grenadines|VE:Venezuela|VG:British Virgin Islands|VI:US Virgin Islands|VN:Vietnam|"
    "VU:Vanuatu|WF:Wallis and Futuna|WS:Samoa|XK:Kosovo|YE:Yemen|YT:Mayotte|ZA:South Africa|ZM:Zambia|ZW:Zimbabwe"
)
COUNTRY_NAMES = dict(item.split(":", 1) for item in _COUNTRY_NAMES_RAW.split("|"))

# Common ways a country is typed that are not its code or its short name above.
_EXTRA_ALIASES = {
    "uk": "GB", "u.k.": "GB", "england": "GB", "scotland": "GB", "wales": "GB", "great britain": "GB",
    "northern ireland": "GB", "britain": "GB", "usa": "US", "u.s.": "US", "u.s.a.": "US", "america": "US",
    "united states of america": "US", "holland": "NL", "the netherlands": "NL", "uae": "AE", "dubai": "AE",
    "korea": "KR", "czech republic": "CZ", "russian federation": "RU", "vatican": "VA", "bharat": "IN",
}

_lock = threading.Lock()
_loaded = False
_BY_NAME = {}        # (cc, norm name) -> list of (name, admin1, lat, lon)
_NAMES_BY_CC = {}    # cc -> list of distinct norm names
_ADMIN_BY_CC = {}    # cc -> {norm admin1: admin1}
_CC_MEAN = {}        # cc -> (lat, lon) mean of its places (country centre when the Map's own table has none)
_ALIASES = {}        # norm country text -> cc


def _norm(s):
    """Lower case, accents removed, anything but letters and digits becomes one space."""
    s = unicodedata.normalize("NFKD", s or "")
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    out = "".join(c if c.isalnum() else " " for c in s)
    return " ".join(out.split())


def _sorted_words(s):
    return " ".join(sorted(s.split()))


def _csv_path():
    spec = importlib.util.find_spec("reverse_geocoder")
    if spec is None or not spec.origin:
        return None
    return os.path.join(os.path.dirname(spec.origin), "rg_cities1000.csv")


def _load():
    """Read the city list once per process (thread safe). Missing file -> empty tables, every lookup finds nothing."""
    global _loaded
    if _loaded:
        return
    with _lock:
        if _loaded:
            return
        sums = {}
        path = _csv_path()
        if path and os.path.exists(path):
            with open(path, encoding="utf-8", newline="") as fh:
                for row in csv.DictReader(fh):
                    try:
                        lat, lon = float(row["lat"]), float(row["lon"])
                    except (KeyError, ValueError):
                        continue
                    cc, name, admin1 = row.get("cc", ""), row.get("name", ""), row.get("admin1", "")
                    if not cc or not name:
                        continue
                    key = (cc, _norm(name))
                    lst = _BY_NAME.get(key)
                    if lst is None:
                        _BY_NAME[key] = lst = []
                        _NAMES_BY_CC.setdefault(cc, []).append(key[1])
                    lst.append((name, admin1, lat, lon))
                    if admin1:
                        _ADMIN_BY_CC.setdefault(cc, {})[_norm(admin1)] = admin1
                    s = sums.setdefault(cc, [0.0, 0.0, 0])
                    s[0] += lat
                    s[1] += lon
                    s[2] += 1
        for cc, (a, b, n) in sums.items():
            _CC_MEAN[cc] = (a / n, b / n)
        for cc, name in COUNTRY_NAMES.items():
            _ALIASES[_norm(name)] = cc
        for text, cc in _EXTRA_ALIASES.items():
            _ALIASES[_norm(text)] = cc
        _loaded = True


def _country_of_part(part):
    """'US' / 'us' / 'UK' / 'United States' / 'Holland' -> ISO code, else None."""
    p = (part or "").strip()
    if len(p) == 2 and p.isalpha():
        code = p.upper()
        if code == "UK":
            return "GB"
        if code in COUNTRY_NAMES:
            return code
    return _ALIASES.get(_norm(p))


def _parse(text):
    """'Santa Ana,California,US' -> ('US', 'California', ['Santa Ana']). cc None when no country part is found."""
    _load()
    parts = [p.strip() for p in (text or "").split(",") if p.strip()]
    if not parts:
        return None, None, []
    cc = _country_of_part(parts[-1]) if len(parts) > 1 or len(parts[-1]) > 2 else None
    rest = parts[:-1] if cc else parts
    state = None
    names = []
    admins = _ADMIN_BY_CC.get(cc, {}) if cc else {}
    for i, p in enumerate(rest):
        # The first part is always a place name; a later part may be the state.
        if i > 0 and state is None and _norm(p) in admins:
            state = admins[_norm(p)]
        else:
            names.append(p)
    return cc, state, names


def _distinct_places(rows):
    """Rows of one name: places closer than about 10 km in the same state count as one place."""
    seen = []
    for name, admin1, lat, lon in rows:
        if not any(a == admin1 and abs(la - lat) < 0.1 and abs(lo - lon) < 0.1 for _, a, la, lo in seen):
            seen.append((name, admin1, lat, lon))
    return seen


def resolve(text):
    """Position (lat, lon) of a typed place, or None.

    Needs a recognised country. Place names are tried in order (first part, then the next); the first name that
    exists decides: exactly one place -> its position; several (e.g. Las Vegas in Nevada and New Mexico) -> None.
    A typed state limits the search to that state.
    """
    cc, state, names = _parse(text)
    if not cc:
        return None
    for n in names:
        rows = _BY_NAME.get((cc, _norm(n)), [])
        if state:
            rows = [r for r in rows if r[1] == state]
        places = _distinct_places(rows)
        if len(places) == 1:
            return places[0][2], places[0][3]
        if len(places) > 1:
            return None
    return None


def format_place(name, admin1, cc):
    """Same shape as GPS-derived text (geocoding._build_location_text): 'Name, State, CC'."""
    return ", ".join(p for p in (name, admin1, cc) if p)


def suggest(text, limit=SUGGEST_MAX):
    """Up to `limit` existing places spelled like the place typed in `text`.

    Searches the typed country (every country when none is typed); when a state is typed and some suggestions lie
    in it, only those are kept. When the name exists exactly, only the exact places are offered (e.g. "Las Vegas,US"
    -> Nevada and New Mexico). Score = letter likeness of the name, also compared with its words in any order, plus
    a small bonus for each typed word the place shares (so "Lake Bear" finds Big Bear Lake). Each suggestion is
    {"text", "lat", "lon", "score"}; the text is 'Name, State, CC'. A suggestion equal to what was typed (ignoring
    spaces and case) is left out. Nothing is changed anywhere: the caller decides.
    """
    cc, state, names = _parse(text)
    if not names:
        return []
    want = _norm(names[0])
    if len(want) < 3:
        return []
    want_sorted = _sorted_words(want)
    want_words = set(want.split())
    if cc:
        pool = [(cc, n) for n in _NAMES_BY_CC.get(cc, [])]
    else:
        pool = [(c, n) for c, lst in _NAMES_BY_CC.items() for n in lst]

    typed_norm = _norm(text)
    found = {}
    exact_seen = False  # the typed name exists exactly (even if the only such place is what was typed)
    matcher = difflib.SequenceMatcher(autojunk=False)
    matcher.set_seq2(want)
    sorted_matcher = difflib.SequenceMatcher(autojunk=False)
    sorted_matcher.set_seq2(want_sorted)
    for c, n in pool:
        if n == want:
            score = 1.0
        else:
            matcher.set_seq1(n)
            score = 0.0
            if matcher.real_quick_ratio() >= SUGGEST_CUTOFF and matcher.quick_ratio() >= SUGGEST_CUTOFF:
                score = matcher.ratio()
            if " " in n or " " in want:
                sorted_matcher.set_seq1(_sorted_words(n))
                if sorted_matcher.real_quick_ratio() >= SUGGEST_CUTOFF and sorted_matcher.quick_ratio() >= SUGGEST_CUTOFF:
                    score = max(score, sorted_matcher.ratio())
            if score < SUGGEST_CUTOFF:
                continue
            shared = len(want_words & set(n.split())) / len(want_words)
            score = min(0.99, score + 0.1 * shared)
        for name, admin1, lat, lon in _distinct_places(_BY_NAME[(c, n)]):
            if n == want and (not state or admin1 == state):
                exact_seen = True
            t = format_place(name, admin1, c)
            if _norm(t) == typed_norm:
                continue
            if t not in found or found[t]["score"] < score:
                found[t] = {"text": t, "lat": lat, "lon": lon, "score": round(score, 3), "exact": n == want}
    out = list(found.values())
    if state:
        in_state = [s for s in out if f", {state}, " in s["text"]]
        if in_state:
            out = in_state
    if exact_seen:
        out = [s for s in out if s["exact"]]
    out.sort(key=lambda s: (-s["score"], s["text"]))
    for s in out:
        del s["exact"]
    return out[:max(0, int(limit))]


def country_code(text):
    """Country code of a location text (last part: code, 'UK', or a name), or None."""
    _load()
    parts = [p.strip() for p in (text or "").split(",") if p.strip()]
    if not parts:
        return None
    return _country_of_part(parts[-1])


def country_name(code):
    return COUNTRY_NAMES.get(code or "", code or "Unknown")


def country_centre(code):
    """Mean position of the country's places in the city list (used when the Map's own table has no centre)."""
    _load()
    return _CC_MEAN.get(code)
