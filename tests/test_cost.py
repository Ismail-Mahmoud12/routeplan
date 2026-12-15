import os
import unittest
from unittest.mock import patch

from fleet_solver import (NoFeasiblePlan, evaluate_sequences,
                          prepare_dispatch, solve_dispatch)
from workspace_data import workspace


def scenario(count=1):
    orders = [dict(name=str(i), priority="urgent", parcels=1, weight_kg=1,
                   pickup=[30,31], delivery=[30.1,31.1], pickup_start=0, pickup_end=500,
                   delivery_start=0, delivery_end=900) for i in range(count)]
    vehicle = dict(type="van",name="Van",capacity=4,max_weight_kg=4,consumption=10)
    return workspace(dict(fleet=[vehicle],orders=orders,depot=[30,31],fuel_price=20), "company")


class CostTests(unittest.TestCase):
    def test_exact_and_replay(self):
        w = scenario(2)
        p = prepare_dispatch(w,False)
        self.assertIsNone(evaluate_sequences(w,p,[[2,1,3,4]]))
        self.assertIsNone(evaluate_sequences(w,p,[[1,2,1,2]]))
        self.assertIsNone(evaluate_sequences(w,p,[[1,2]]))
        w["fleet"][0]["max_weight_kg"] = 1
        self.assertIsNone(evaluate_sequences(w,p,[[1,3,2,4]]))
        plan = solve_dispatch(w,problem=p)
        self.assertTrue(plan["optimal"] and plan["verified"])
        self.assertEqual(plan["assigned"],2)
        self.assertAlmostEqual(plan["operating_cost"],plan["fuel_cost"]+plan["total_minutes"],places=2)
        w["fleet"][0]["max_weight_kg"] = 0.5
        with self.assertRaises(NoFeasiblePlan):
            solve_dispatch(w,problem=p)

    @patch.dict(os.environ,ROUTEPLAN_SOLVE_MS="500")
    def test_efficient_vehicle(self):
        w = scenario()
        w["fleet"].append({**w["fleet"][0],"name":"Efficient","consumption":3})
        plan = solve_dispatch(w,False)
        self.assertFalse(plan["optimal"])
        self.assertEqual(plan["routes"][0]["vehicle"],"Efficient")

    def test_tradeoff(self):
        w = scenario(2)
        w['orders'][1]['delivery'] = [30.2,31.2]
        p = prepare_dispatch(w,False)
        p.distance = [[0,1000,2000],[10000,0,1000],[1000,1000,0]]
        p.duration = [[0,1,2],[10,0,100],[1,1,0]]
        w['hourly_cost'] = 0
        cheap = solve_dispatch(w, problem=p)
        w['hourly_cost'] = 600
        fast = solve_dispatch(w, problem=p)
        self.assertLess(cheap['fuel_cost'],fast['fuel_cost'])
        self.assertGreater(cheap['total_minutes'],fast['total_minutes'])
        self.assertLess(fast['operating_cost'],cheap['fuel_cost']+10*cheap['total_minutes'])

    def test_shift_includes_wait_service_and_return(self):
        from plan_comparison import compare_dispatch
        w = scenario()
        w["orders"][0].update(pickup_end=30, delivery_start=100, priority="normal")
        p = prepare_dispatch(w, False)
        p.duration = [[0, 10], [15, 0]]
        # Latest pickup 30, delivery 100, service to 105, return 120.
        with patch("plan_comparison.prepare_dispatch", return_value=p):
            for limit, count in [(90, 1), (89, 0), (0, 1)]:
                w["max_shift_minutes"] = limit
                for plan in compare_dispatch(w, False)["plans"].values():
                    self.assertEqual(plan["assigned"], count)
                    self.assertEqual(plan["coverage"], count * 100)
                    if count:
                        self.assertEqual(plan["total_minutes"], 90)
                        self.assertEqual(plan["cost_per_order"], plan["operating_cost"])
                    else:
                        self.assertIsNone(plan["cost_per_order"])
                        self.assertIn("shift", plan["exclusions"][0]["reason"])

    @patch.dict(os.environ, ROUTEPLAN_SOLVE_MS="500")
    def test_fixed_cost_changes_vehicle_and_unused_cost_is_zero(self):
        w = scenario()
        w["fleet"].append(dict(w["fleet"][0], name="Alternative", consumption=12))
        w["fleet"][0]["fixed_cost"] = 500
        w["fleet"][1]["fixed_cost"] = 25
        p = solve_dispatch(w, False)
        self.assertEqual(p["routes"][0]["vehicle"], "Alternative")
        self.assertEqual(p["fixed_cost"], 25)
        self.assertAlmostEqual(p["operating_cost"], p["fuel_cost"] + p["total_minutes"] + 25, places=2)
        w["max_shift_minutes"] = 1
        with self.assertRaisesRegex(NoFeasiblePlan, "shift"):
            solve_dispatch(w, False)

    def test_shift_splits_routes_with_two_vehicles(self):
        w = scenario(2)
        w["fleet"].append(dict(w["fleet"][0], name="Other"))
        w["max_shift_minutes"] = 10
        for o in w["orders"]:
            o["delivery"] = list(w["depot"])
        p = solve_dispatch(w, False)
        self.assertEqual([r["minutes"] for r in p["routes"]], [10, 10])

    def test_csv_and_costs(self):
        from workspace_data import read_fleet
        header = "type,name,capacity,max_weight_kg,consumption,driver_name,driver_email"
        row = "van,Test,30,500,10,A,a@example.com"
        self.assertEqual(read_fleet(header + "\n" + row)[0]["fixed_cost"], 0)
        self.assertEqual(read_fleet(header + ",fixed_cost\n" + row + ",34.75")[0]["fixed_cost"], 34.75)
        with self.assertRaisesRegex(ValueError, "different drivers"):
            read_fleet(header + "\n" + row + "\n" + row.replace("a@", "A@"))
        with self.assertRaises(ValueError):
            read_fleet(header + ",fixed_cost\n" + row + ",-1")
        with self.assertRaises(ValueError):
            workspace(dict(scenario(), max_shift_minutes=5.5), "company")

    def test_exclusion_diagnostics(self):
        w = scenario(3)
        for o in w["orders"]:
            o["priority"] = "normal"
        w["orders"][0]["weight_kg"] = 30
        w["orders"][1].update(pickup_end=1, delivery_end=2)
        plan = solve_dispatch(w, False)
        self.assertEqual(plan["coverage"], 33.33)
        self.assertIn("weight", plan["exclusions"][0]["reason"])
        self.assertIn("window", plan["exclusions"][1]["reason"])

    def test_alternative_prices_both_routes_and_respects_payload(self):
        from fleet_solver import explain_moves
        w = scenario()
        v = w['fleet'][0]
        v['fixed_cost'] = 25
        w['fleet'].extend([dict(v, name="Alternative", fixed_cost=100),
                           dict(v, name="Small", max_weight_kg=0.5, fixed_cost=0)])
        p = prepare_dispatch(w, False)
        before = evaluate_sequences(w, p, [[1,2], [], []])
        info = explain_moves(w, p, before)['0']
        self.assertEqual(info, dict(checked=2, feasible=1, vehicle="Alternative",
                                    cost_delta=75, meters_delta=0))
        after = evaluate_sequences(w, p, [[], [1,2], []])
        self.assertEqual(explain_moves(w, p, after)['0']['cost_delta'], -75)
        self.assertEqual(before['routes'][0]['vehicle'], 'Van')

    def test_only_feasible_alternative_counted(self):
        from fleet_solver import explain_moves
        w = scenario(2)
        for order in w['orders']:
            order.update(pickup_start=30, pickup_end=30)
        w['fleet'].append(dict(w['fleet'][0], name="Other"))
        p = prepare_dispatch(w, False)
        plan = evaluate_sequences(w, p, [[1,2], [3,4]])
        for item in explain_moves(w, p, plan).values():
            self.assertEqual(item, {"checked":1, "feasible":0})

    def test_payload_explanation_and_recommendation(self):
        w = scenario()
        w["orders"][0]["weight_kg"] = 85
        w["fleet"][0]["max_weight_kg"] = 60
        with self.assertRaisesRegex(NoFeasiblePlan, "85 kg.*60 kg.*Add a vehicle"):
            solve_dispatch(w, False)

    def test_playback_leg_times_include_depot_return_and_exclude_service(self):
        w = scenario()
        w["orders"][0].update(pickup_end=30, delivery_start=100)
        p = prepare_dispatch(w, False)
        p.duration = [[0, 10], [15, 0]]
        route = solve_dispatch(w, problem=p)["routes"][0]
        self.assertEqual(route["leg_minutes"], [0, 10, 15])
        self.assertEqual(route["minutes"] - sum(route["leg_minutes"]) - 10, 55)
