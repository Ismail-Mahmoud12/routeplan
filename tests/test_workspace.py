from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from app import app
from fleet_solver import solve_dispatch
from workspace_data import read_orders, workspace


def sample():
    return workspace({
        "depot": [30.0454, 31.2395], "fuel_price": 15,
        "fleet": [{"name": "Van 1", "type": "van", "capacity": 80, "max_weight_kg": 600,
                   "consumption": 10, "driver_name": "Driver", "driver_email": "driver@example.com"}],
        "orders": read_orders(Path("public/static/egypt-orders.csv").read_text()),
    }, "company")


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = patch.dict("os.environ", {"ROUTEPLAN_SQLITE_PATH": self.tmp.name + "/tests.sqlite",
                                        "ROUTEPLAN_USE_ROADS": "0", "ROUTEPLAN_SOLVE_MS": "500",
                                        "SUPABASE_URL": "", "SUPABASE_PUBLISHABLE_KEY": "", "VERCEL": ""})
        env.start()
        self.addCleanup(env.stop)

    def signup(self, role, address):
        client = app.test_client()
        client.get("/")
        with client.session_transaction() as data:
            token = data["csrf"]
        response = client.post("/api/account/signup", json={
            "name": role, "email": address, "role": role, "password": "a-safe-example-42",
        }, headers={"X-CSRF-Token": token})
        self.assertEqual(response.status_code, 200, response.json)
        return client, {"X-CSRF-Token": response.json["csrf"]}

    def test_private_assignment_and_draft_persistence(self):
        company, headers = self.signup("company", "company@example.com")
        driver, _ = self.signup("courier", "driver@example.com")
        other, _ = self.signup("courier", "other@example.com")
        self.assertEqual(company.post("/api/workspace/dispatch", json=sample()).status_code, 403)
        run = company.post("/api/workspace/dispatch", json=sample(), headers=headers)
        self.assertEqual(run.status_code, 200, run.json)
        self.assertGreaterEqual(run.json["plan"]["assigned"], 1)
        self.assertEqual(run.json["plan"]["on_time"]["urgent"], 100)
        self.assertEqual(len(driver.get("/api/workspace").json["assignments"]), 1)
        self.assertEqual(other.get("/api/workspace").json["assignments"], [])
        self.assertEqual(len(company.get("/api/workspace").json["workspace"]["orders"]), 4)
        # Failure must not erase an existing route.
        bad_plan = sample()
        bad_plan["fleet"][0]["capacity"] = 1
        failed = company.post("/api/workspace/dispatch", json=bad_plan, headers=headers)
        self.assertEqual(failed.status_code, 400)
        self.assertEqual(len(driver.get("/api/workspace").json["assignments"]), 1)

    def test_comparison_keeps_dispatch_draft_and_assignments_separate(self):
        company, headers = self.signup("company", "compare@example.com")
        courier, courier_headers = self.signup("courier", "driver@example.com")
        self.assertEqual(company.put("/api/workspace", json=sample(), headers=headers).status_code, 200)
        before = company.get("/api/workspace").json["workspace"]
        comparison = company.post("/api/workspace/compare", json={"source": "workspace"}, headers=headers)
        self.assertEqual(comparison.status_code, 200, comparison.json)
        result = comparison.json
        self.assertEqual(set(result["plans"]), {"manual", "nearest", "ortools"})
        for plan in result["plans"].values():
            self.assertEqual(plan["routing_source"], result["routing_source"])
            self.assertEqual(plan["assigned"] + len(plan["unassigned"]), result["order_count"])
            for route in plan["routes"]:
                self.assertTrue(all(stop["opens"] <= stop["time"] <= stop["closes"] for stop in route["visits"]))
        self.assertEqual(company.get("/api/workspace").json["workspace"], before)
        self.assertEqual(courier.get("/api/workspace").json["assignments"], [])
        self.assertEqual(courier.post("/api/workspace/compare", json={"source": "sample"},
                                      headers=courier_headers).status_code, 403)

    def test_saved_comparison_reuses_exact_dispatch_and_costs(self):
        company, headers = self.signup("company", "saved@example.com")
        courier, _ = self.signup("courier", "driver@example.com")
        draft = dict(sample(), fuel_price=24.5, hourly_cost=65.5, depot_address="Custom")
        url = "/api/workspace/compare"

        def compare(data):
            return company.post(url, json=data, headers=headers)

        self.assertEqual(compare({"source": "saved"}).status_code, 400)
        dispatch = company.post("/api/workspace/dispatch", json=draft, headers=headers).json
        before = courier.get("/api/workspace").json["assignments"]
        self.assertNotIn("benchmarks", dispatch["workspace"])
        company.put("/api/workspace", json=draft, headers=headers)
        with patch("plan_comparison.solve_dispatch", side_effect=AssertionError), \
             patch("plan_comparison.prepare_dispatch", side_effect=AssertionError), \
             patch("plan_comparison.baselines", side_effect=AssertionError):
            for request in [{"source": "saved"}, dict(draft, source="draft")]:
                data = compare(request).json
                self.assertTrue(data["reused"])
                self.assertFalse(data["legacy"])
                for key, value in dispatch["plan"].items():
                    self.assertEqual(data["plans"]["ortools"][key], value)
                if request["source"] == "saved":
                    self.assertEqual(data["inputs"], draft)
        changed = compare(dict(draft, source="draft", fuel_price=10)).json
        self.assertFalse(changed["reused"])
        self.assertEqual(courier.get("/api/workspace").json["assignments"], before)
        self.assertEqual(company.get("/api/workspace").json["workspace"], dispatch["workspace"])
        company.put("/api/workspace", json=dict(draft, hourly_cost=100), headers=headers)
        self.assertEqual(compare({"source": "saved"}).status_code, 400)

    def test_legacy_comparison_keeps_routes_without_claiming_shared_matrix(self):
        from plan_comparison import compare_dispatch
        draft = sample()
        plan = solve_dispatch(draft, False)
        with patch("plan_comparison.solve_dispatch", side_effect=AssertionError):
            result = compare_dispatch(draft, False, {"plan": plan})
        self.assertTrue(result["legacy"])
        self.assertEqual(result["ranking"]["winners"], [])
        self.assertEqual(result["plans"]["ortools"]["routes"], plan["routes"])

    def test_courier_plan_does_not_publish_company_assignment(self):
        courier, headers = self.signup("courier", "driver@example.com")
        data = sample()
        data["fleet"][0]["driver_email"] = "other@example.com"
        response = courier.post("/api/workspace/dispatch", json=data, headers=headers)
        self.assertEqual(response.status_code, 200, response.json)
        self.assertEqual(response.json["plan"]["routes"][0]["driver_email"], "driver@example.com")
        self.assertEqual(courier.get("/api/workspace").json["assignments"], [])

    def test_pickup_precedes_delivery_and_capacity_is_respected(self):
        data = sample()
        data["fleet"] += [{**data["fleet"][0], "type": "motorcycle", "capacity": 4, "max_weight_kg": 8,
                          "consumption": 3, "name": "Bike", "driver_email": "bike@example.com"}]
        plan = solve_dispatch(data, use_roads=False)
        self.assertGreaterEqual(plan["assigned"], 1)
        self.assertEqual(plan["on_time"]["urgent"], 100)
        for route in plan["routes"]:
            pickups, parcels = set(), 0
            for stop in route["visits"]:
                self.assertLessEqual(stop["opens"], stop["time"])
                self.assertLessEqual(stop["time"], stop["closes"])
                if stop["kind"] == "pickup":
                    pickups.add(stop["order"])
                    parcels += stop["parcels"]
                else:
                    self.assertIn(stop["order"], pickups)
                    parcels -= stop["parcels"]
                self.assertLessEqual(parcels, route["capacity"])
            self.assertEqual(parcels, 0)

    def test_driver_conflict_and_shift_failure_preserve_assignments(self):
        company, headers = self.signup("company", "ops@example.com")
        courier, _ = self.signup("courier", "driver@example.com")
        data = sample()
        data["fleet"][0]["fixed_cost"] = 120
        url = "/api/workspace/dispatch"
        first = company.post(url, json=data, headers=headers).json
        self.assertEqual(first["plan"]["fixed_cost"], 120)
        before = courier.get("/api/workspace").json["assignments"]
        duplicate = dict(data["fleet"][0], name="Other", driver_email="DRIVER@example.com")
        conflict = dict(data, fleet=data["fleet"]+[duplicate])
        for endpoint, payload in [(url, conflict), ("/api/workspace/compare", dict(conflict, source="draft")),
                                  (url, dict(data, max_shift_minutes=1))]:
            failed = company.post(endpoint, json=payload, headers=headers)
            self.assertEqual(failed.status_code, 400)
            self.assertIn("shift" if payload["max_shift_minutes"] == 1 else "different drivers", failed.json["error"])
        self.assertEqual(company.get("/api/workspace").json["workspace"], first["workspace"])
        self.assertEqual(courier.get("/api/workspace").json["assignments"], before)
