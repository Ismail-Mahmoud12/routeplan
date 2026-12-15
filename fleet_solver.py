"""Pickup-and-delivery planning with heterogeneous parcel and weight capacities."""

from concurrent.futures import ThreadPoolExecutor, TimeoutError as PoolTimeout, as_completed
from dataclasses import dataclass
from datetime import date
from math import ceil
import os

from ortools.constraint_solver import pywrapcp, routing_enums_pb2

from road_network import load_matrix, load_rectangular
from routing import Stop, estimated_meters
from workspace_data import validate_drivers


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
    validate_drivers(fleet)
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


def evaluate_sequences(workspace, problem, sequences, partial=False, *, baseline=False):
    """Replay from scratch. Earliest return then latest departure minimizes span."""
    orders, fleet = workspace["orders"], workspace["fleet"]
    if len(sequences) != len(fleet):
        return None
    assigned, routes = set(), []
    events, lookup = problem.events, problem.lookup
    for k, (vehicle, nodes) in enumerate(zip(fleet, sequences)):
        if not nodes:
            continue
        prev = minute = meters = load = grams = 0
        held = set()
        for node in (*nodes, 0):
            a, b = lookup[prev], lookup[node]
            event = events[node]
            minute = max(event.opens, minute + (5 if prev else 0) + problem.duration[a][b])
            meters += problem.distance[a][b]
            if minute > event.closes:
                return None
            prev = node
            if not node:
                break
            i = event.order
            if event.kind == "pickup":
                if i in held or i in assigned:
                    return None
                held.add(i)
            elif i in held:
                held.remove(i)
                assigned.add(i)
            else:
                return None
            load += event.parcels
            grams += event.grams
            if not (0 <= load <= vehicle["capacity"] and
                    0 <= grams <= round(vehicle["max_weight_kg"] * 1000)):
                return None
        if held or load or grams:
            return None
        end, following = minute, 0
        visits = []
        for node in reversed(nodes):
            event = events[node]
            minute = min(event.closes, minute - 5 - problem.duration[lookup[node]][lookup[following]])
            if minute < event.opens:
                return None
            visits.append(dispatch_visit(event, orders[event.order], minute))
            following = node
        start = minute - problem.duration[0][lookup[following]]
        limit = workspace.get("max_shift_minutes")
        if start < 0 or (limit and end - start > limit):
            return None
        route = dispatch_route(workspace, problem, vehicle, visits[::-1], meters, start, end)
        if not partial:
            # Preserve the travel/wait split even if OSRM changes before playback.
            path = [0, *nodes, 0]
            route["leg_minutes"] = [problem.duration[lookup[a]][lookup[b]] for a,b in zip(path, path[1:])]
        route["fleet_index"] = k
        routes.append(route)
    if not partial and not baseline and any(o["priority"] == "urgent" and i not in assigned for i,o in enumerate(orders)):
        return None
    if partial:
        return {"operating_cost": sum(r["cost"] + r["time_cost"] + r["fixed_cost"] for r in routes)}
    return summarize_dispatch(workspace, problem, routes, assigned)


def plan_score(plan):
    return (-plan["assigned"], plan["operating_cost"], plan["distance_km"], plan["total_minutes"])


def small_sequences(count):
    """Every single-vehicle pickup/delivery order, including optional subsets."""
    def extend(path, remaining, held):
        if not held:
            yield [path]
        for i in remaining:
            yield from extend(path + [2*i+1], remaining - {i}, held | {i})
        for i in held:
            yield from extend(path + [2*i+2], remaining, held - {i})
    yield from extend([], set(range(count)), set())


def grouped_seed(workspace, problem, seconds=1.2):
    """Build an alternative seed by batching nearby deliveries with a shared pickup."""
    from time import monotonic
    deadline = monotonic() + seconds
    events, lookup = problem.events, problem.lookup
    fleet = workspace["fleet"]
    groups = {}
    for n in range(1, len(events), 2):
        groups.setdefault((lookup[n], events[n].opens // 1440), []).append(n)
    if len(groups) == len(workspace["orders"]):
        return None
    sequences = [[] for _ in fleet]
    costs = [0] * len(fleet)
    for (hub, day), nodes in sorted(groups.items(), key=lambda g: (
            g[0][1], min(events[i].closes for i in g[1]), -problem.distance[0][g[0][0]])):
        nodes.sort(key=lambda i: (events[i].closes, events[i+1].closes))
        while nodes:
            options = []
            for k, vehicle in enumerate(fleet):
                if monotonic() > deadline:
                    return None
                parcels = grams = 0
                batch = []
                for n in nodes:
                    parcels += events[n].parcels
                    grams += events[n].grams
                    if parcels > vehicle["capacity"] or grams > round(vehicle["max_weight_kg"] * 1000):
                        break
                    batch.append(n)
                while batch:
                    left = [n+1 for n in batch]
                    drops = []
                    prev = hub
                    while left:
                        nxt = min(left, key=lambda i: problem.distance[prev][lookup[i]])
                        drops.append(nxt)
                        prev = lookup[nxt]
                        left.remove(nxt)
                    seq = sequences[k] + batch + drops
                    plan = evaluate_sequences({**workspace, "fleet":[vehicle]}, problem, [seq], partial=True)
                    if plan:
                        delta = plan["operating_cost"] - costs[k]
                        options.append((delta / len(batch), -len(batch), k, seq, plan["operating_cost"]))
                        break
                    batch = batch[:len(batch)//2]
            if not options:
                return None
            _, count, k, sequences[k], costs[k] = min(options)
            del nodes[:-count]
    return sequences


def solve_dispatch(workspace, use_roads=True, problem=None):
    from time import monotonic
    started = monotonic()
    problem = problem or prepare_dispatch(workspace, use_roads)
    fleet, orders = workspace["fleet"], workspace["orders"]
    exact = len(fleet) == 1 and len(orders) <= 4
    best = None
    def consider(sequences):
        nonlocal best
        if sequences is not None:
            plan = evaluate_sequences(workspace, problem, sequences)
            if plan and (best is None or plan_score(plan) < plan_score(best)):
                best = plan
    if exact:
        for sequences in small_sequences(len(orders)):
            consider(sequences)
    else:
        seed = initial_routes(fleet, orders, problem.events, problem.distance, problem.duration, problem.lookup)
        consider(seed)
        original = best
        grouped = grouped_seed(workspace, problem)
        consider(grouped)
        if best is not original:
            seed = grouped
        default = 2000 if len(orders) <= 20 else 6000 if len(orders) <= 100 else 15000
        budget = min(18000, max(100, int(os.environ.get("ROUTEPLAN_SOLVE_MS", default))))
        consider(search_routes(workspace, problem, seed, budget))
    if best is None:
        issues = []
        for i, order in enumerate(orders):
            if order["priority"] == "urgent":
                reason = exclusion_reason(workspace, problem, i)
                if not reason.startswith("Fits alone"):
                    issues.append(order["name"] + " — " + reason)
        raise NoFeasiblePlan("No valid plan found with all urgent orders. " +
                             (" ".join(issues[:5]) or "Check competing windows, capacity and shift limits."))
    best["alternatives"] = explain_moves(workspace, problem, best)
    best.update(verified=True, optimal=exact, planning_seconds=round(monotonic()-started, 2))
    return best


def search_routes(workspace, problem, seed, budget):
    fleet, orders = workspace["fleet"], workspace["orders"]
    events, distance, duration, lookup = problem.events, problem.distance, problem.duration, problem.lookup
    horizon = events[0].closes
    manager = pywrapcp.RoutingIndexManager(len(events), len(fleet), 0)
    routing = pywrapcp.RoutingModel(manager)

    def distance_at(a, b):
        return distance[lookup[manager.IndexToNode(a)]][lookup[manager.IndexToNode(b)]]

    # Integer costs in 1/6000 EGP. One hourly piastre equals one unit per minute.
    minute_cost = round(workspace.get("hourly_cost", 60) * 100)
    factors = [vehicle["consumption"] * workspace["fuel_price"] * 6000 / 100000 for vehicle in fleet]
    evaluators = {}
    fixed = [round(v.get("fixed_cost", 0) * 6000) for v in fleet]
    for k, rate in enumerate(factors):
        routing.SetFixedCostOfVehicle(fixed[k], k)
        if rate not in evaluators:
            evaluators[rate] = routing.RegisterTransitCallback(
                lambda a, b, rate=rate: round(distance_at(a, b) * rate))
        routing.SetArcCostEvaluatorOfVehicle(evaluators[rate], k)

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
    time.SetSpanCostCoefficientForAllVehicles(minute_cost)
    if workspace.get("max_shift_minutes"):
        for k in range(len(fleet)):
            time.SetSpanUpperBoundForVehicle(workspace["max_shift_minutes"], k)
    solver = routing.solver()
    # A missed normal order must cost more than any possible fleet operating cost.
    arcs = len(events) + len(fleet)
    normal_penalty = 1 + sum(fixed) + arcs * ceil(max(map(max, distance)) * max(factors)) + horizon * len(fleet) * minute_cost
    if normal_penalty * (len(orders) + 1) >= 2**62:
        raise ValueError("Cost range too large. Split the plan into smaller dispatches.")
    for i, order in enumerate(orders):
        pickup, delivery = (manager.NodeToIndex(2 * i + offset) for offset in (1, 2))
        routing.AddPickupAndDelivery(pickup, delivery)
        solver.Add(routing.VehicleVar(pickup) == routing.VehicleVar(delivery))
        solver.Add(time.CumulVar(pickup) <= time.CumulVar(delivery) + horizon * (1 - routing.ActiveVar(pickup)))
        for index in (pickup, delivery):
            event = events[manager.IndexToNode(index)]
            time.CumulVar(index).SetRange(event.opens, event.closes)
        if order["priority"] != "urgent":
            routing.AddDisjunction([pickup], normal_penalty)
            routing.AddDisjunction([delivery], 0)

    for k in range(len(fleet)):
        routing.AddVariableMinimizedByFinalizer(time.CumulVar(routing.End(k)))
        routing.AddVariableMaximizedByFinalizer(time.CumulVar(routing.Start(k)))
    parameters = pywrapcp.DefaultRoutingSearchParameters()
    parameters.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PARALLEL_CHEAPEST_INSERTION
    parameters.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    parameters.time_limit.FromMilliseconds(budget)
    if seed and any(seed):
        routing.CloseModelWithParameters(parameters)
        initial = routing.ReadAssignmentFromRoutes(seed, True)
        solution = (routing.SolveFromAssignmentWithParameters(initial, parameters) or initial
                    if initial else routing.SolveWithParameters(parameters))
    else:
        solution = routing.SolveWithParameters(parameters)
    if solution is None:
        return None
    sequences = []
    for k in range(len(fleet)):
        index = routing.Start(k)
        nodes = []
        while True:
            index = solution.Value(routing.NextVar(index))
            if routing.IsEnd(index):
                break
            nodes.append(manager.IndexToNode(index))
        sequences.append(nodes)
    return sequences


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
        "fixed_cost": vehicle.get("fixed_cost", 0),
        "time_cost": (ends_at - starts_at) * workspace.get("hourly_cost", 60) / 60,
        "meters": meters, "cost": meters * vehicle["consumption"] * workspace["fuel_price"] / 100_000,
        "starts_at": starts_at, "ends_at": ends_at, "minutes": ends_at - starts_at,
        "depot": problem.events[0].point, "visits": visits, "routing_source": problem.source,
        "start_date": problem.start_date.isoformat() if problem.start_date else None,
    }


def exclusion_reason(workspace, problem, index):
    """Report a concrete conflict or explicitly qualify the direct-trip diagnostic."""
    pickup, drop = problem.events[2*index+1:2*index+3]
    if not any(v["capacity"] >= pickup.parcels and
               round(v["max_weight_kg"] * 1000) >= pickup.grams for v in workspace["fleet"]):
        fleet = workspace["fleet"]
        max_kg = max(v["max_weight_kg"] for v in fleet)
        max_count = max(v["capacity"] for v in fleet)
        return (f"Required weight {pickup.grams/1000:g} kg · parcels {pickup.parcels}. "
                f"Fleet maxima are {max_kg:g} kg and {max_count} parcels. "
                "No single vehicle fits both limits. Add a vehicle with sufficient payload and parcel capacity.")
    a, b = problem.lookup[2*index+1:2*index+3]
    outbound = problem.duration[0][a]
    between = 5 + problem.duration[a][b]
    inbound = 5 + problem.duration[b][0]
    start = max(outbound, pickup.opens)
    finish = max(start + between, drop.opens)
    if start > pickup.closes or finish > drop.closes:
        if start > pickup.closes:
            return f"Direct pickup misses its window by {start - pickup.closes} min. Extend pickup hours or move the depot."
        return f"Direct delivery misses its window by {finish - drop.closes} min. Arrange an earlier pickup or later deadline."
    if finish + inbound > problem.events[0].closes:
        return "Direct trip returns after the planning horizon. Review the return deadline or use a closer depot."
    span = finish + inbound - min(pickup.closes, finish - between) + outbound
    if workspace.get("max_shift_minutes") and span > workspace["max_shift_minutes"]:
        return f"Direct trip needs {span} minutes, over the shift limit of {workspace['max_shift_minutes']} minutes. Try a closer depot or review staffing."
    return "Fits alone. No slot selected in this plan. Review competing windows or try an extra vehicle."


def summarize_dispatch(workspace, problem, routes, assigned):
    fleet, orders, source = workspace["fleet"], workspace["orders"], problem.source
    operating = sum(r["cost"] + r["time_cost"] + r["fixed_cost"] for r in routes)
    unassigned = [order["name"] for i, order in enumerate(orders) if i not in assigned]
    rates = {}
    for priority in ("urgent", "normal"):
        group = [i for i, order in enumerate(orders) if order["priority"] == priority]
        rates[priority] = round(100 * sum(i in assigned for i in group) / len(group)) if group else None
    return {
        "routes": routes, "unassigned": unassigned, "assigned": len(assigned),
        "distance_km": round(sum(route["meters"] for route in routes) / 1000, 2),
        "operating_cost": round(operating, 2),
        "fixed_cost": round(sum(r["fixed_cost"] for r in routes), 2),
        "coverage": round(100 * len(assigned) / len(orders), 2),
        "cost_per_order": round(operating / len(assigned), 2) if assigned else None,
        "exclusions": [{"order": o["name"], "reason": exclusion_reason(workspace, problem, i)}
                       for i, o in enumerate(orders) if i not in assigned],
        "total_minutes": sum(r["minutes"] for r in routes),
        "fuel_cost": round(sum(route["cost"] for route in routes), 2),
        "utilization": round(100 * sum(route["peak_load"] for route in routes) /
                             sum(vehicle["capacity"] for vehicle in fleet)),
        "on_time": rates, "routing_source": source,
    }


def explain_moves(workspace, problem, plan):
    """Compare local transfers without changing assignments or querying roads again."""
    from time import monotonic
    deadline = monotonic() + 1.5
    fleet = workspace["fleet"]
    sequences = [[] for _ in fleet]
    costs = [0.0] * len(fleet)
    meters = [0] * len(fleet)
    for route in plan["routes"]:
        k = route["fleet_index"]
        sequences[k] = [2*v["order_index"] + (1 if v["kind"] == "pickup" else 2)
                        for v in route["visits"]]
        costs[k] = route["cost"] + route["time_cost"] + route["fixed_cost"]
        meters[k] = route["meters"]

    def replay(k, nodes):
        trial = evaluate_sequences({**workspace, "fleet": [fleet[k]]}, problem, [nodes], partial=True)
        if trial is None:
            return None
        links = [problem.lookup[n] for n in [0, *nodes, 0]]
        length = sum(problem.distance[a][b] for a, b in zip(links, links[1:])) if nodes else 0
        return trial["operating_cost"] - costs[k], length - meters[k]

    results = {}
    if len(fleet) == 1:
        return results
    for source, path in enumerate(sequences):
        for pickup in path:
            if pickup % 2 == 0:
                continue
            if monotonic() >= deadline:
                return results
            pair = [pickup, pickup+1]
            removed = replay(source, [n for n in path if n not in pair])
            if removed is None:
                continue
            checked = feasible = 0
            best = None
            for target, stops in enumerate(sequences):
                if target == source:
                    continue
                if monotonic() >= deadline:
                    return results
                checked += 1
                # Try adjacent pickup/drop at the two nearest predecessors and at the end.
                row = problem.distance
                lookup = problem.lookup
                nearest = sorted(range(len(stops)),
                                 key=lambda j: row[lookup[stops[j-1] if j else 0]][lookup[pickup]])[:2]
                choices = []
                for pos in [*nearest, len(stops)]:
                    added = replay(target, stops[:pos] + pair + stops[pos:])
                    if added is not None:
                        choices.append((removed[0] + added[0], removed[1] + added[1], target))
                if choices:
                    feasible += 1
                    candidate = min(choices)
                    if best is None or candidate < best:
                        best = candidate
            info = {"checked": checked, "feasible": feasible}
            if best is not None:
                cost, distance, k = best
                info.update(vehicle=fleet[k]["name"], cost_delta=round(cost, 2), meters_delta=distance)
            results[str(pickup//2)] = info
    return results
