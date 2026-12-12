"""Pickup-and-delivery planning with heterogeneous parcel and weight capacities."""

from concurrent.futures import ThreadPoolExecutor, TimeoutError as PoolTimeout, as_completed
from dataclasses import dataclass
from datetime import date
from math import ceil
import os

from ortools.constraint_solver import pywrapcp, routing_enums_pb2

from road_network import load_matrix, load_rectangular
from routing import Stop, estimated_meters


@dataclass(frozen=True)
class Event:
    point: tuple[float, float]  # latitude, longitude
    order: int
    kind: str
    opens: int
    closes: int
    parcels: int
    grams: int


def travel_data(points, use_roads):
    unique = tuple(dict.fromkeys(points))
    budget = int(os.environ.get("ROUTEPLAN_MAX_MATRIX_CELLS", "2500000"))
    if len(unique) ** 2 > budget:
        raise ValueError("This plan exceeds the configured matrix budget. Split it by depot or planning region.")
    indices = {point: i for i, point in enumerate(unique)}
    lookup = [indices[point] for point in points]
    distances, durations = None, None
    source = "estimate"
    if use_roads:
        try:
            distances, durations = road_matrix(unique)
            source = "osrm"
        except TimeoutError:
            source = "timeout"
    if distances is None:
        places = [Stop("", lng, lat, 0, 0, 0, 0) for lat, lng in unique]
        distances = [[estimated_meters(a, b) for b in places] for a in places]
        durations = [[ceil(amount / 500) for amount in row] for row in distances]
    return distances, durations, lookup, source


def road_matrix(points):
    from time import monotonic

    base = os.environ.get("OSRM_BASE_URL", "https://router.project-osrm.org").rstrip("/")
    coordinates = tuple((lng, lat) for lat, lng in points)
    cache_window = int(monotonic() // 300)
    size = len(points)
    if size <= 80:
        return load_matrix(base, coordinates, cache_window)

    distances = [[0] * size for _ in points]
    durations = [[0] * size for _ in points]
    blocks = [coordinates[i:i + 40] for i in range(0, size, 40)]
    pool = ThreadPoolExecutor(max_workers=4)
    try:
        pending = {
            pool.submit(load_rectangular, base, a, b, cache_window): (i * 40, j * 40)
            for i, a in enumerate(blocks) for j, b in enumerate(blocks)
        }
        for job in as_completed(pending, timeout=10):
            row, col = pending[job]
            for grid, batch in zip((distances, durations), job.result()):
                for index, values in enumerate(batch, row):
                    grid[index][col:col + len(values)] = values
    except PoolTimeout as error:
        raise TimeoutError("The road matrix exceeded the planning time budget.") from error
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    return distances, durations


def initial_routes(fleet, orders, events, distance, duration, lookup):
    """Provide a feasible paired route seed, even for a large optional order set."""
    routes = [[] for _ in fleet]
    available = [0] * len(fleet)
    previous = [0] * len(fleet)
    ordered = sorted(range(len(orders)), key=lambda i: (
        orders[i]["priority"] != "urgent", events[2 * i + 2].closes, events[2 * i + 1].closes,
    ))
    for i in ordered:
        pickup, delivery = 2 * i + 1, 2 * i + 2
        visit, drop = events[pickup], events[delivery]
        a, b = lookup[pickup], lookup[delivery]
        offers = []
        for k, vehicle in enumerate(fleet):
            if visit.parcels > vehicle["capacity"] or visit.grams > round(vehicle["max_weight_kg"] * 1000):
                continue
            origin = lookup[previous[k]]
            start = max(visit.opens, available[k] + duration[origin][a])
            end = max(drop.opens, start + 5 + duration[a][b])
            if start > visit.closes or end > drop.closes or end + 5 + duration[b][0] > events[0].closes:
                continue
            extra = distance[origin][a] + distance[a][b] + distance[b][0] - distance[origin][0]
            offers.append((extra, end, k))
        if offers:
            _, finish, chosen = min(offers)
            routes[chosen].extend((pickup, delivery))
            available[chosen] = finish + 5
            previous[chosen] = delivery
        elif orders[i]["priority"] == "urgent":
            return None
    return routes


def prepare_dispatch(workspace, use_roads):
    fleet, orders = workspace["fleet"], workspace["orders"]
    if not fleet or not orders:
        raise ValueError("Add at least one vehicle and one order.")
    depot = tuple(workspace["depot"])
    dates = [date.fromisoformat(value) for order in orders
             for key, value in order.items() if key.endswith("_date") and value]
    start_date = min(dates) if dates else None
    horizon = (max(dates) - start_date).days * 1440 + 1439 if start_date else 1439
    events = [Event(depot, -1, "depot", 0, horizon, 0, 0)]

    for i, order in enumerate(orders):
        load = order["parcels"]
        weight = round(order["weight_kg"] * 1000)
        for kind, direction in (("pickup", 1), ("delivery", -1)):
            window = []
            for edge in ("start", "end"):
                key = f"{kind}_{edge}"
                day = order.get(f"{key}_date")
                offset = (date.fromisoformat(day) - start_date).days * 1440 if day else 0
                window.append(offset + order[key])
            events.append(Event(tuple(order[kind]), i, kind, *window, direction * load, direction * weight))
    distance, duration, lookup, source = travel_data([event.point for event in events], use_roads)
    return DispatchProblem(events, distance, duration, lookup, source, start_date)


@dataclass
class DispatchProblem:
    events: list
    distance: list
    duration: list
    lookup: list
    source: str
    start_date: date | None


class NoFeasiblePlan(ValueError):
    pass


def solve_dispatch(workspace, use_roads=True, problem=None):
    fleet = workspace["fleet"]
    orders = workspace["orders"]
    problem = problem or prepare_dispatch(workspace, use_roads)
    events, distance, duration, lookup = problem.events, problem.distance, problem.duration, problem.lookup
    horizon = events[0].closes
    manager = pywrapcp.RoutingIndexManager(len(events), len(fleet), 0)
    routing = pywrapcp.RoutingModel(manager)

    def distance_at(a, b):
        return distance[lookup[manager.IndexToNode(a)]][lookup[manager.IndexToNode(b)]]

    routing.SetArcCostEvaluatorOfAllVehicles(routing.RegisterTransitCallback(distance_at))

    def minutes(a, b):
        first, second = manager.IndexToNode(a), manager.IndexToNode(b)
        return duration[lookup[first]][lookup[second]] + (0 if first == 0 else 5)

    routing.AddDimension(routing.RegisterTransitCallback(minutes), horizon, horizon, False, "Time")
    time = routing.GetDimensionOrDie("Time")
    routing.AddDimensionWithVehicleCapacity(
        routing.RegisterUnaryTransitCallback(lambda i: events[manager.IndexToNode(i)].parcels),
        0, [vehicle["capacity"] for vehicle in fleet], True, "Parcels",
    )
    routing.AddDimensionWithVehicleCapacity(
        routing.RegisterUnaryTransitCallback(lambda i: events[manager.IndexToNode(i)].grams),
        0, [round(vehicle["max_weight_kg"] * 1000) for vehicle in fleet], True, "Weight",
    )
    solver = routing.solver()
    normal_penalty = (max(map(max, distance)) + 1) * (len(events) + len(fleet))
    urgent_penalty = normal_penalty * (len(orders) + 1)
    for i, order in enumerate(orders):
        pickup, delivery = (manager.NodeToIndex(2 * i + offset) for offset in (1, 2))
        routing.AddPickupAndDelivery(pickup, delivery)
        solver.Add(routing.VehicleVar(pickup) == routing.VehicleVar(delivery))
        solver.Add(time.CumulVar(pickup) <= time.CumulVar(delivery) + horizon * (1 - routing.ActiveVar(pickup)))
        for index in (pickup, delivery):
            event = events[manager.IndexToNode(index)]
            time.CumulVar(index).SetRange(event.opens, event.closes)
        routing.AddDisjunction([pickup], urgent_penalty if order["priority"] == "urgent" else normal_penalty)
        routing.AddDisjunction([delivery], 0)
        if order["priority"] == "urgent":
            solver.Add(routing.ActiveVar(pickup) == 1)

    for k in range(len(fleet)):
        routing.AddVariableMinimizedByFinalizer(time.CumulVar(routing.End(k)))
        routing.AddVariableMaximizedByFinalizer(time.CumulVar(routing.Start(k)))
    parameters = pywrapcp.DefaultRoutingSearchParameters()
    parameters.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PARALLEL_CHEAPEST_INSERTION
    parameters.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    parameters.time_limit.FromMilliseconds(int(os.environ.get("ROUTEPLAN_SOLVE_MS", "3500")))
    seed = initial_routes(fleet, orders, events, distance, duration, lookup)
    if seed and any(seed):
        routing.CloseModelWithParameters(parameters)
        initial = routing.ReadAssignmentFromRoutes(seed, True)
        solution = (routing.SolveFromAssignmentWithParameters(initial, parameters) or initial
                    if initial else routing.SolveWithParameters(parameters))
    else:
        solution = routing.SolveWithParameters(parameters)
    if solution is None:
        raise NoFeasiblePlan("No feasible plan was found within the search budget. Check urgent windows and vehicle capacities.")
    assigned = set()
    routes = []
    for k, vehicle in enumerate(fleet):
        index = routing.Start(k)
        starts_at = solution.Value(time.CumulVar(index))
        visits, meters = [], 0
        while not routing.IsEnd(index):
            following = solution.Value(routing.NextVar(index))
            meters += distance_at(index, following)
            index = following
            event = events[manager.IndexToNode(index)]
            if event.kind == "depot":
                continue
            order = orders[event.order]
            if event.kind == "delivery":
                assigned.add(event.order)
            visits.append(dispatch_visit(event, order, solution.Value(time.CumulVar(index))))
        if visits:
            ends_at = solution.Value(time.CumulVar(index))
            routes.append(dispatch_route(workspace, problem, vehicle, visits, meters, starts_at, ends_at))
    return summarize_dispatch(fleet, orders, routes, assigned, problem.source)


def dispatch_visit(event, order, minute):
    return {
        "order": order["name"], "order_index": event.order, "address": order[f"{event.kind}_address"],
        "point": event.point, "kind": event.kind, "priority": order["priority"],
        "time": minute, "opens": event.opens, "closes": event.closes, "parcels": abs(event.parcels),
    }


def dispatch_route(workspace, problem, vehicle, visits, meters, starts_at, ends_at):
    load = peak = 0
    for visit in visits:
        load += visit["parcels"] if visit["kind"] == "pickup" else -visit["parcels"]
        peak = max(peak, load)
    return {
        "vehicle": vehicle["name"], "type": vehicle["type"],
        "driver": vehicle["driver_name"], "driver_email": vehicle["driver_email"],
        "capacity": vehicle["capacity"], "peak_load": peak,
        "meters": meters, "cost": meters * vehicle["consumption"] * workspace["fuel_price"] / 100_000,
        "starts_at": starts_at, "ends_at": ends_at, "minutes": ends_at - starts_at,
        "depot": problem.events[0].point, "visits": visits, "routing_source": problem.source,
        "start_date": problem.start_date.isoformat() if problem.start_date else None,
    }


def summarize_dispatch(fleet, orders, routes, assigned, source):
    unassigned = [order["name"] for i, order in enumerate(orders) if i not in assigned]
    rates = {}
    for priority in ("urgent", "normal"):
        group = [i for i, order in enumerate(orders) if order["priority"] == priority]
        rates[priority] = round(100 * sum(i in assigned for i in group) / len(group)) if group else None
    return {
        "routes": routes, "unassigned": unassigned, "assigned": len(assigned),
        "distance_km": round(sum(route["meters"] for route in routes) / 1000, 2),
        "fuel_cost": round(sum(route["cost"] for route in routes), 2),
        "utilization": round(100 * sum(route["peak_load"] for route in routes) /
                             sum(vehicle["capacity"] for vehicle in fleet)),
        "on_time": rates, "routing_source": source,
    }
