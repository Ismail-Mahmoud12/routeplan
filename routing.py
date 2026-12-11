"""A capacitated vehicle-routing model with delivery time windows."""

from dataclasses import dataclass, replace
from math import asin, ceil, cos, radians, sin, sqrt

from ortools.constraint_solver import pywrapcp, routing_enums_pb2


@dataclass(frozen=True)
class Stop:
    name: str
    longitude: float
    latitude: float
    demand: int
    opens: int  # Minutes from midnight
    closes: int
    service: int = 5


@dataclass(frozen=True)
class Scenario:
    stops: tuple[Stop, ...]
    distance: tuple[tuple[int, ...], ...]  # Meters
    travel: tuple[tuple[int, ...], ...]  # Minutes
    capacities: tuple[int, ...]


DEPOT = Stop("Downtown depot", 31.2395, 30.0454, 0, 540, 900, 0)
DEMO_OFFSETS = (
    ("Zamalek", -2.4, 2.9, 3, 0, 115),
    ("Garden City", -0.7, -1.6, 2, 0, 150),
    ("Abbassia", 4.2, 3.4, 4, 0, 150),
    ("Dokki", -3.6, -0.9, 2, 25, 160),
    ("Agouza", -4.3, 1.4, 2, 45, 180),
    ("Mohandessin", -5.1, 0.5, 3, 25, 175),
    ("Manial", -1.5, -3.7, 3, 20, 160),
    ("Old Cairo", -0.8, -5.3, 2, 45, 200),
    ("Fustat", 1.4, -5.1, 4, 20, 200),
    ("Sayeda Zeinab", 1.3, -2.5, 3, 0, 160),
    ("Citadel", 3.5, -3.1, 2, 30, 200),
    ("Ataba", 2.5, 0.8, 2, 0, 150),
    ("Bab El Shaaria", 3.7, 1.5, 3, 25, 155),
    ("Sakakini", 2.8, 3.5, 2, 45, 190),
    ("Shubra", 0.6, 5.1, 3, 40, 190),
)


def make_scenario(preset: str, vehicles: int, capacity: int) -> Scenario:
    orders = tuple(
        Stop(name, DEPOT.longitude + east / 96.4, DEPOT.latitude + north / 111.2,
             demand, opens + 540, closes + 540)
        for name, east, north, demand, opens, closes in DEMO_OFFSETS
    )
    if preset == "mini":
        orders = orders[:4]
    elif preset == "tight":
        orders = tuple(replace(stop, closes=stop.opens + 45) for stop in orders)
    return build_scenario((DEPOT, *orders), (capacity,) * vehicles)


def estimated_meters(first: Stop, second: Stop) -> int:
    latitude_a, latitude_b = radians(first.latitude), radians(second.latitude)
    longitude_delta = radians(second.longitude - first.longitude)
    haversine = sin((latitude_b - latitude_a) / 2) ** 2 + (
        cos(latitude_a) * cos(latitude_b) * sin(longitude_delta / 2) ** 2
    )
    return ceil(1.25 * 12_742_000 * asin(sqrt(min(1, haversine))))


def build_scenario(stops: tuple[Stop, ...], capacities: tuple[int, ...]) -> Scenario:
    distance = tuple(tuple(estimated_meters(a, b) for b in stops) for a in stops)
    travel = tuple(tuple(ceil(meters / 500) for meters in row) for row in distance)
    return Scenario(stops, distance, travel, capacities)


def nearest_feasible(scenario: Scenario) -> list[list[int]]:
    depot = scenario.stops[0]
    remaining = set(range(1, len(scenario.stops)))
    routes = []
    for capacity in scenario.capacities:
        route = []
        node, departure, load = 0, depot.opens, 0
        while remaining:
            candidates = []
            for target in remaining:
                stop = scenario.stops[target]
                arrival = departure + scenario.travel[node][target]
                start = max(arrival, stop.opens)
                finish = start + stop.service
                if (load + stop.demand <= capacity and start <= stop.closes
                        and finish + scenario.travel[target][0] <= depot.closes):
                    candidates.append((scenario.distance[node][target], target, finish))
            if not candidates:
                break
            _, node, departure = min(candidates)
            route.append(node)
            load += scenario.stops[node].demand
            remaining.remove(node)
        routes.append(route)
    return routes


def optimize(scenario: Scenario, baseline: list[list[int]]) -> list[list[int]] | None:
    depot = scenario.stops[0]
    manager = pywrapcp.RoutingIndexManager(len(scenario.stops), len(scenario.capacities), 0)
    model = pywrapcp.RoutingModel(manager)

    def distance(source, target):
        return scenario.distance[manager.IndexToNode(source)][manager.IndexToNode(target)]

    def duration(source, target):
        a, b = manager.IndexToNode(source), manager.IndexToNode(target)
        return scenario.stops[a].service + scenario.travel[a][b]

    def demand(index):
        return scenario.stops[manager.IndexToNode(index)].demand

    model.SetArcCostEvaluatorOfAllVehicles(model.RegisterTransitCallback(distance))
    model.AddDimensionWithVehicleCapacity(
        model.RegisterUnaryTransitCallback(demand), 0, scenario.capacities, True, "Load"
    )
    model.AddDimension(model.RegisterTransitCallback(duration), depot.closes - depot.opens,
                       depot.closes, False, "Time")
    clock = model.GetDimensionOrDie("Time")
    for vehicle in range(len(scenario.capacities)):
        clock.CumulVar(model.Start(vehicle)).SetValue(depot.opens)
    for node, stop in enumerate(scenario.stops[1:], 1):
        opens, closes = max(stop.opens, depot.opens), min(stop.closes, depot.closes)
        if opens > closes:
            return None
        clock.CumulVar(manager.NodeToIndex(node)).SetRange(opens, closes)

    parameters = pywrapcp.DefaultRoutingSearchParameters()
    parameters.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PARALLEL_CHEAPEST_INSERTION
    parameters.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    parameters.time_limit.FromMilliseconds(1100)
    complete_baseline = sum(map(len, baseline)) == len(scenario.stops) - 1
    if complete_baseline:
        model.CloseModelWithParameters(parameters)
        seed = model.ReadAssignmentFromRoutes(baseline, True)
        solution = model.SolveFromAssignmentWithParameters(seed, parameters) if seed else model.SolveWithParameters(parameters)
    else:
        solution = model.SolveWithParameters(parameters)
    if solution is None:
        return baseline if complete_baseline else None

    routes = []
    for vehicle in range(len(scenario.capacities)):
        route = []
        index = solution.Value(model.NextVar(model.Start(vehicle)))
        while not model.IsEnd(index):
            route.append(manager.IndexToNode(index))
            index = solution.Value(model.NextVar(index))
        routes.append(route)
    return routes


def summarize(scenario: Scenario, routes: list[list[int]]) -> dict:
    """Independently rebuild the earliest feasible schedule and verify each constraint."""
    result = {"routes": [], "meters": 0, "minutes": 0, "unserved": [], "served": 0}
    depot = scenario.stops[0]
    visited = set()
    if len(routes) != len(scenario.capacities):
        raise ValueError("Route count must match the fleet size.")
    for vehicle, nodes in enumerate(routes):
        previous, departure, meters, load = 0, depot.opens, 0, 0
        visits = []
        for node in [*nodes, 0]:
            if node:
                if node in visited:
                    raise ValueError("A delivery appears more than once.")
                visited.add(node)
            stop = scenario.stops[node]
            arrival = departure + scenario.travel[previous][node]
            start = max(arrival, stop.opens)
            if start > stop.closes:
                raise ValueError("A stop violates its time window.")
            departure = start + stop.service
            load += stop.demand
            meters += scenario.distance[previous][node]
            if node:
                visits.append({"node": node, "arrival": arrival, "start": start})
            previous = node
        capacity = scenario.capacities[vehicle]
        if load > capacity:
            raise ValueError("A route exceeds vehicle capacity.")
        result["routes"].append({
            "vehicle": vehicle + 1, "visits": visits, "meters": meters,
            "minutes": departure - depot.opens, "return_at": departure,
            "load": load, "capacity": capacity,
        })
        result["meters"] += meters
        result["minutes"] += departure - depot.opens
    result["unserved"] = sorted(set(range(1, len(scenario.stops))) - visited)
    result["served"] = len(visited)
    return result
