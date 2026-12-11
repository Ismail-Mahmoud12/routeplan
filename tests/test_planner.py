import unittest
from pathlib import Path

from app import app


class PlannerTests(unittest.TestCase):
    def setUp(self):
        self.client = app.test_client()

    def test_cairo_solution_serves_every_order_within_constraints(self):
        result = self.client.post("/api/plan", json={}).get_json()
        plan = result["optimized"]
        stops = result["stops"]
        visits = [visit for route in plan["routes"] for visit in route["visits"]]
        self.assertCountEqual([visit["node"] for visit in visits], range(1, 16))
        for visit in visits:
            stop = stops[visit["node"]]
            self.assertLessEqual(stop["opens"], visit["start"])
            self.assertLessEqual(visit["start"], stop["closes"])
        for route in plan["routes"]:
            self.assertLessEqual(route["load"], route["capacity"])
            self.assertLessEqual(route["return_at"], stops[0]["closes"])
        self.assertLessEqual(plan["meters"], result["baseline"]["meters"])

    def test_imported_orders_respect_custom_shift(self):
        sample = Path("public/static/sample-orders.csv").read_text()
        csv = sample.replace("09:00,15:00", "10:00,15:00")
        result = self.client.post("/api/plan", json={"orders": csv}).get_json()
        plan = result["optimized"]
        self.assertEqual(plan["served"], 4)
        self.assertTrue(all(
            visit["arrival"] >= 600
            for route in plan["routes"] for visit in route["visits"]
        ))

    def test_no_complete_plan_reports_unassigned_orders(self):
        response = self.client.post("/api/plan", json={"vehicles": 1, "capacity": 1})
        self.assertIsNone(response.json["optimized"])
        self.assertEqual(len(response.json["baseline"]["unserved"]), 15)

    def test_malformed_csv_returns_client_error(self):
        result = self.client.post("/api/plan", json={"orders": "invalid"})
        self.assertEqual(result.status_code, 400)
        self.assertIn("columns", result.json["error"])

    def test_map_edits_move_depot_and_add_a_shift_wide_order(self):
        response = self.client.post("/api/plan", json={
            "depot": [30.046, 31.241], "additions": [[30.044, 31.240]],
        })
        self.assertEqual(response.status_code, 200)
        stops = response.json["stops"]
        self.assertEqual((stops[0]["latitude"], stops[0]["longitude"]), (30.046, 31.241))
        self.assertEqual(stops[-1]["demand"], 1)
        self.assertEqual((stops[-1]["opens"], stops[-1]["closes"]),
                         (stops[0]["opens"], stops[0]["closes"]))
        self.assertEqual(self.client.post("/api/plan", json={"depot": [91, 0]}).status_code, 400)

    def test_road_timeout_uses_estimates_but_provider_error_does_not(self):
        from unittest.mock import patch

        from road_network import RoadNetworkError

        with patch("app.with_road_network", side_effect=TimeoutError):
            fallback = self.client.post("/api/plan", json={"road_network": True})
        self.assertEqual(fallback.status_code, 200)
        self.assertEqual(fallback.json["routing_source"], "timeout")
        with patch("app.with_road_network", side_effect=RoadNetworkError("No route")):
            error = self.client.post("/api/plan", json={"road_network": True})
        self.assertEqual(error.status_code, 502)
