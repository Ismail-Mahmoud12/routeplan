import json
import unittest
from pathlib import Path

from app import app
from workspace_data import read_fleet, read_orders

STATIC = Path(__file__).resolve().parents[1] / "public" / "static"


class HueChallenge(unittest.TestCase):
    def test_public_page(self):
        client = app.test_client()
        self.assertIn(b'HUE Logistics Challenge', client.get('/hue').data)
        self.assertIn(b'href="/hue"', client.get('/workspace', follow_redirects=True).data)
        self.assertEqual(client.get('/demo').status_code, 200)

    def test_saved_routes_match_downloadable_inputs(self):
        plan = json.loads((STATIC / 'hue.json').read_text())
        orders = read_orders((STATIC / 'hue-orders.csv').read_text())
        fleet = read_fleet((STATIC / 'hue-fleet.csv').read_text())
        self.assertEqual((len(orders), len(fleet)), (12, 4))
        self.assertEqual(sum(o['priority'] == 'urgent' for o in orders), 4)
        self.assertTrue(plan['verified'])
        self.assertFalse(plan['unassigned'])
        delivered = []
        meters = cost = 0
        for route in plan['routes']:
            vehicle = fleet[route['fleet_index']]
            self.assertEqual(route['type'], vehicle['type'])
            onboard = set()
            now = route['starts_at']
            self.assertEqual(len(route['roads']), len(route['visits']) + 1)
            for i, visit in enumerate(route['visits']):
                idx, kind = visit['order_index'], visit['kind']
                order = orders[idx]
                self.assertEqual(visit['point'], order[kind])
                self.assertEqual(visit['order'], order['name'])
                self.assertLessEqual(now + route['leg_minutes'][i], visit['time'])
                self.assertTrue(order[kind+'_start'] <= visit['time'] <= order[kind+'_end'])
                now = visit['time'] + 5
                if kind == 'pickup':
                    self.assertNotIn(idx, onboard)
                    onboard.add(idx)
                else:
                    onboard.remove(idx)
                    delivered.append(idx)
                for field, limit in [('parcels', 'capacity'), ('weight_kg', 'max_weight_kg')]:
                    self.assertLessEqual(sum(orders[j][field] for j in onboard), vehicle[limit])
            self.assertFalse(onboard)
            self.assertLessEqual(now + route['leg_minutes'][-1], route['ends_at'])
            self.assertLessEqual(route['ends_at'] - route['starts_at'], 480)
            points = [route['depot'], *(v['point'] for v in route['visits']), route['depot']]
            for leg, start, end in zip(route['roads'], points, points[1:]):
                self.assertGreaterEqual(len(leg), 2)
                for point, expected in [(leg[0], start), (leg[-1], end)]:
                    self.assertLess(max(abs(a-b) for a, b in zip(point, expected)), .004)
            meters += route['meters']
            cost += route['meters'] * vehicle['consumption'] * 24.5 / 100000 + route['minutes']
        self.assertCountEqual(delivered, range(12))
        self.assertAlmostEqual(plan['distance_km'], meters / 1000, places=2)
        self.assertAlmostEqual(plan['operating_cost'], cost, places=2)
