"""Run with PYTHONPATH=. python tests/benchmark_gr17.py.

TSPLIB95 gr17, Grötschel. Matrix from https://github.com/mastqe/tsplib/blob/master/gr17.tsp
One vehicle, all pickups before deliveries, no time charge. Each TSPLIB unit
is represented by 1 km. Held-Karp provides a separate exact reference.
"""
from functools import lru_cache
from pathlib import Path
from fleet_solver import prepare_dispatch, solve_dispatch
from workspace_data import workspace


def matrix():
    raw = Path(__file__).with_name("gr17.tsp").read_text()
    weights = iter(map(int, raw.split("EDGE_WEIGHT_SECTION")[1].split("EOF")[0].split()))
    d = [[0]*17 for _ in range(17)]
    for i in range(17):
        for j in range(i+1):
            d[i][j] = d[j][i] = next(weights)
    return d


def optimal(d):
    @lru_cache(None)
    def visit(i, remaining):
        if not remaining:
            return d[i][0]
        return min(d[i][j] + visit(j, remaining ^ (1 << j))
                   for j in range(1, 17) if remaining & (1 << j))
    value = visit(0, (1 << 17)-2)
    visit.cache_clear()
    return value


def benchmark():
    d = matrix()
    ref = optimal(d)
    assert ref == 2085
    w = workspace(dict(depot=[30,31], hourly_cost=0, fuel_price=10,
        fleet=[dict(name="Van", type="van", capacity=16, max_weight_kg=16, consumption=10)],
        orders=[dict(name=str(i), priority="urgent", parcels=1, weight_kg=1,
                     pickup=[30,31], delivery=[30,31+i/100], pickup_start=0, pickup_end=75,
                     delivery_start=80, delivery_end=1439) for i in range(1,17)]), "company")
    p = prepare_dispatch(w, False)
    p.lookup = [0] + [v for i in range(1,17) for v in (0,i)]
    p.distance = [[1000*x for x in row] for row in d]
    p.duration = [[int(x > 0) for x in row] for row in d]
    plan = solve_dispatch(w, problem=p)
    stops = plan["routes"][0]["visits"]
    tour = [0] + [int(s["order"]) for s in stops if s["kind"] == "delivery"] + [0]
    assert sorted(tour[1:-1]) == list(range(1,17))
    length = sum(d[a][b] for a,b in zip(tour,tour[1:]))
    assert length == plan["distance_km"] >= ref
    print(f"gr17 | exact {ref} | planned {length} | gap {(length/ref-1)*100:.2f}% | {plan['planning_seconds']} s")
    print(tour)


if __name__ == "__main__":
    benchmark()
