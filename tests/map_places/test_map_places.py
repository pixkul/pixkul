"""Guard tests for typed-place positions, suggestions and country totals. No database and no network: place_lookup reads only the installed city list."""
import os
import socket
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "backend"))

import place_lookup  # noqa: E402


class NoNetwork:
    """AC6: any socket use during a lookup fails the test."""

    def __enter__(self):
        self._orig = socket.socket

        def blocked(*a, **k):
            raise AssertionError("network used")
        socket.socket = blocked
        return self

    def __exit__(self, *exc):
        socket.socket = self._orig


class ResolveTests(unittest.TestCase):
    def test_one_city_gives_its_position(self):
        lat, lon = place_lookup.resolve("Santa Ana,California,US")
        self.assertAlmostEqual(lat, 33.75, places=1)
        self.assertAlmostEqual(lon, -117.87, places=1)
        self.assertIsNotNone(place_lookup.resolve("Seattle,US"))

    def test_several_cities_or_none_stay_unresolved(self):
        self.assertIsNone(place_lookup.resolve("Las Vegas,US"))          # Nevada and New Mexico
        self.assertIsNone(place_lookup.resolve("Lake Bear,California,US"))  # not in the list
        self.assertIsNone(place_lookup.resolve("Kaukenhoff,NL"))
        self.assertIsNone(place_lookup.resolve("Paris"))                 # no country part

    def test_next_part_is_tried(self):
        self.assertEqual(place_lookup.resolve("Kudelstaart,Aalsmeer,NL"), place_lookup.resolve("Aalsmeer,NL"))
        self.assertIsNotNone(place_lookup.resolve("Aalsmeer,NL"))

    def test_typed_state_narrows(self):
        nv = place_lookup.resolve("Las Vegas,Nevada,US")
        self.assertIsNotNone(nv)
        self.assertAlmostEqual(nv[1], -115.14, places=1)

    def test_offline(self):
        with NoNetwork():
            place_lookup.resolve("Santa Ana,California,US")
            place_lookup.suggest("Lake Bear,California,US")


class SuggestTests(unittest.TestCase):
    def texts(self, q):
        return [s["text"] for s in place_lookup.suggest(q)]

    def test_misspelt_and_word_order(self):
        self.assertEqual(self.texts("Lake Bear,California,US")[0], "Big Bear Lake, California, US")
        self.assertIn("Amstelveen, North Holland, NL", self.texts("Amstelven,NL"))

    def test_ambiguous_lists_each(self):
        self.assertEqual(self.texts("Las Vegas,US"), ["Las Vegas, Nevada, US", "Las Vegas, New Mexico, US"])

    def test_exact_place_needs_nothing(self):
        self.assertEqual(self.texts("Santa Ana,California,US"), [])
        self.assertEqual(self.texts("Santa Ana, California, US"), [])

    def test_at_most_three_and_short_text(self):
        self.assertLessEqual(len(self.texts("Lake")), 3)
        self.assertEqual(self.texts("La"), [])


class CountryTests(unittest.TestCase):
    def test_country_code(self):
        self.assertEqual(place_lookup.country_code("Callis,UK"), "GB")
        self.assertEqual(place_lookup.country_code("Goa, India"), "IN")
        self.assertEqual(place_lookup.country_code("Aalsmeer, North Holland, NL"), "NL")
        self.assertIsNone(place_lookup.country_code("Somewhere"))

    def test_country_totals(self):
        import types
        sys.modules.setdefault("db", types.SimpleNamespace(get_conn=None))
        import world_map
        pins = [
            {"location_text": "Santa Ana,California,US", "lat": 33.7, "lon": -117.9, "photo_count": 619, "country": "US"},
            {"location_text": "Las Vegas,US", "lat": 39.8, "lon": -98.6, "photo_count": 208, "country": "US"},
            {"location_text": "Aalsmeer,NL", "lat": 52.3, "lon": 4.8, "photo_count": 135, "country": "NL"},
            {"location_text": "Callis,UK", "lat": 54.0, "lon": -2.0, "photo_count": 33, "country": "GB"},
            {"location_text": "Leeds, England, GB", "lat": 53.8, "lon": -1.5, "photo_count": 1, "country": "GB"},
        ]
        rows = world_map._country_totals(pins)
        self.assertEqual([r["code"] for r in rows], ["US", "NL", "GB"])
        us = rows[0]
        self.assertEqual((us["photo_count"], us["location_count"]), (827, 2))
        self.assertEqual(us["locations"], ["Santa Ana,California,US", "Las Vegas,US"])
        self.assertEqual(rows[2]["photo_count"], 34)          # UK and GB are one country
        self.assertEqual(sum(r["photo_count"] for r in rows), sum(p["photo_count"] for p in pins))


if __name__ == "__main__":
    unittest.main(verbosity=2)
