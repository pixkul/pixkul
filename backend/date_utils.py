import re
from datetime import datetime
from dateutil import parser as dateutil_parser

MIN_VALID_YEAR = 1995
MAX_VALID_YEAR = datetime.now().year + 1

STRICT_TAGS = [
    "EXIF:DateTimeOriginal", "EXIF:CreateDate", "EXIF:ModifyDate",
    "QuickTime:CreationDate", "QuickTime:CreateDate", "QuickTime:ModifyDate",
    "QuickTime:MediaCreateDate", "QuickTime:TrackCreateDate", "Keys:CreationDate",
]
LOOSE_TAGS = [
    "XMP:DateCreated", "XMP:CreateDate", "XMP-dc:Date", "IPTC:DateCreated",
    "File:FileModifyDate", "Composite:DateTimeCreated",
]


def _strip_tz(dt):
    if dt is not None and dt.tzinfo is not None:
        return dt.replace(tzinfo=None)
    return dt


def _sanity_check(dt):
    if dt and MIN_VALID_YEAR <= dt.year <= MAX_VALID_YEAR:
        return dt
    return None


def parse_strict(value: str):
    if not value:
        return None
    v = re.sub(r"\.\d+", "", str(value).strip())
    for fmt in ("%Y:%m:%d %H:%M:%S%z", "%Y:%m:%d %H:%M:%S", "%Y:%m:%d"):
        try:
            return _strip_tz(datetime.strptime(v, fmt))
        except ValueError:
            continue
    return None


def parse_loose(value: str, dayfirst=True):
    value = str(value) if value is not None else ""
    if not value or value.startswith("0000") or value.startswith("00:00"):
        return None
    try:
        return _strip_tz(dateutil_parser.parse(value.strip(), dayfirst=dayfirst, fuzzy=True))
    except (ValueError, OverflowError, TypeError):
        return None


def _parse_filename_datetime(filename: str):
    m = re.search(r"(19|20)\d{2}[01]\d[0-3]\d[_\-]?([0-2]\d[0-5]\d[0-5]\d)", filename)
    if m:
        try:
            full_match = m.group(0)
            digits_only = re.sub(r"[^\d]", "", full_match)
            date_part = digits_only[:8]
            time_part = digits_only[8:14]
            dt = datetime.strptime(date_part + time_part, "%Y%m%d%H%M%S")
            checked = _sanity_check(dt)
            if checked:
                return checked
        except ValueError:
            pass

    m2 = re.search(r"(19|20)\d{2}[01]\d[0-3]\d", filename)
    if m2:
        try:
            dt = datetime.strptime(m2.group(0), "%Y%m%d")
            return _sanity_check(dt)
        except ValueError:
            pass
    return None


def extract_true_datetime(metadata: dict, filename_hint: str = None):
    candidates = []
    debug = {}

    for tag in STRICT_TAGS:
        raw = metadata.get(tag)
        if raw:
            dt = _sanity_check(parse_strict(raw))
            if dt:
                candidates.append(dt)
                debug[tag] = (str(raw), dt.isoformat())

    for tag in LOOSE_TAGS:
        raw = metadata.get(tag)
        if raw:
            dt = _sanity_check(parse_strict(raw)) or _sanity_check(parse_loose(raw))
            if dt:
                candidates.append(dt)
                debug[tag] = (str(raw), dt.isoformat())

    if not candidates and filename_hint:
        dt = _parse_filename_datetime(str(filename_hint))
        if dt:
            candidates.append(dt)
            debug["filename"] = (str(filename_hint), dt.isoformat())

    if not candidates:
        return None, debug

    try:
        return min(candidates), debug
    except TypeError:
        naive_candidates = [_strip_tz(c) for c in candidates]
        return min(naive_candidates), debug
