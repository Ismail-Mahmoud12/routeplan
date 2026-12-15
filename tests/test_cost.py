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
