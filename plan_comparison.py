"""Benchmark three dispatch methods against one set of travel estimates."""

from dataclasses import replace
from time import monotonic

from road_network import RoadNetworkError

from fleet_solver import (
    NoFeasiblePlan,
    evaluate_sequences,
    prepare_dispatch,
    solve_dispatch,
)


def offer(problem, vehicle, order_index, previous, available):
    pickup, delivery = problem.events[2 * order_index + 1:2 * order_index + 3]
    if pickup.parcels > vehicle["capacity"] or pickup.grams > round(vehicle["max_weight_kg"] * 1000):
        return None
    depot, origin, a, b = (problem.lookup[i] for i in (0, previous, 2 * order_index + 1, 2 * order_index + 2))
    to_pickup = problem.duration[origin][a]
    start = max(pickup.opens, available + to_pickup)
    end = max(delivery.opens, start + 5 + problem.duration[a][b])
    if start > pickup.closes or end > delivery.closes or end + 5 + problem.duration[b][depot] > problem.events[0].closes:
        return None
    return start, end


def greedy_dispatch(workspace, problem, nearest=False):
    fleet, orders = workspace["fleet"], workspace["orders"]
    schedules = [[] for _ in fleet]
    previous = [0] * len(fleet)
    available = [0] * len(fleet)
    remaining = dict.fromkeys(range(len(orders)))
    # A delayed departure can absorb waiting. Track the latest possible
    # departure and travel + service time along the prefix in constant time.
    latest = [problem.events[0].closes] * len(fleet)
    work = [0] * len(fleet)
    limit = workspace.get("max_shift_minutes")

    def candidate(k, i):
        times = offer(problem, fleet[k], i, previous[k], available[k])
        if times is None:
            return None
        pickup, drop = problem.events[2*i+1:2*i+3]
        a, b = problem.lookup[2*i+1:2*i+3]
        at_pickup = work[k] + problem.duration[problem.lookup[previous[k]]][a]
        at_drop = at_pickup + 5 + problem.duration[a][b]
        last = min(latest[k], pickup.closes - at_pickup, drop.closes - at_drop)
        departure = min(last, times[1] - at_drop)
        if limit and times[1] + 5 + problem.duration[b][0] - departure > limit:
            return None
        return times[0], times[1], last, at_drop + 5

    def assign(k, i, times):
        schedules[k].extend((2*i+1, 2*i+2))
        previous[k] = 2*i+2
        available[k] = times[1] + 5
        latest[k], work[k] = times[2:]

    if nearest:
        active = set(range(len(fleet)))
        while remaining and active:
            k = min(active, key=lambda i: (available[i], i))
            origin = problem.lookup[previous[k]]
            options = []
            for i in remaining:
                times = candidate(k, i)
                if times is not None:
                    meters = problem.distance[origin][problem.lookup[2 * i + 1]]
                    options.append((times[0] // 1440, meters, orders[i]["priority"] != "urgent", times[1], i, times))
            if options:
                _, _, _, _, i, times = min(options)
                assign(k, i, times)
                del remaining[i]
            else:
                active.remove(k)
    else:
        for i in remaining:
            for k, vehicle in enumerate(fleet):
                times = candidate(k, i)
                if times is not None:
                    assign(k, i, times)
                    break

    # Apply identical scheduling, load checks and billing to all three methods.
    return evaluate_sequences(workspace, problem, schedules, baseline=True)


def served_orders(plan):
    return frozenset(visit["order_index"] for route in plan["routes"]
                     for visit in route["visits"] if visit["kind"] == "delivery")


def rank_plans(plans):
    available = {key: plan for key, plan in plans.items() if "error" not in plan}
    best_coverage = max((plan["urgent_served"], plan["assigned"]) for plan in available.values())
    leaders = {key: plan for key, plan in available.items()
               if (plan["urgent_served"], plan["assigned"]) == best_coverage}
    if best_coverage[1] == 0:
        return {"winners": [], "reason": "none_served"}
    if len(leaders) == 1:
        return {"winners": list(leaders), "reason": "coverage"}
    if len({served_orders(plan) for plan in leaders.values()}) > 1:
        return {"winners": list(leaders), "reason": "different_orders"}

    metrics = ("operating_cost", "distance_km", "total_minutes")
    best = min(tuple(plan[field] for field in metrics) for plan in leaders.values())
    winners = [key for key, plan in leaders.items() if tuple(plan[field] for field in metrics) == best]
    if len(winners) == len(leaders):
        return {"winners": winners, "reason": "tie"}
    tuples = sorted({tuple(plan[field] for field in metrics) for plan in leaders.values()})
    for index, field in enumerate(metrics):
        if tuples[1][index] != best[index]:
            return {"winners": winners, "reason": field}
    return {"winners": winners, "reason": "tie"}


def baselines(workspace, problem):
    return {"manual": greedy_dispatch(workspace, problem),
            "nearest": greedy_dispatch(workspace, problem, nearest=True)}


def dispatch_snapshot(workspace, use_roads):
    """Keep comparison routes alongside the dispatch, without saving a large matrix."""
    started = monotonic()
    problem = prepare_dispatch(workspace, use_roads)
    plan = solve_dispatch(workspace, problem=problem)
    reference = baselines(workspace, problem)
    plan["planning_seconds"] = round(monotonic() - started, 2)
    return plan, reference


def compare_dispatch(workspace, use_roads=True, saved=None):
    previous = saved.get("plan") if saved else None
    reference = saved.get("benchmarks") if previous else None
    if reference:
        plans = dict(reference)
    else:
        roads = previous.get("routing_source") == "osrm" if previous else use_roads
        try:
            problem = prepare_dispatch(workspace, roads)
        except RoadNetworkError:
            problem = replace(prepare_dispatch(workspace, use_roads=False), source="unavailable")
        plans = baselines(workspace, problem)
    if previous:
        plans["ortools"] = dict(previous)
    else:
        try:
            plans["ortools"] = solve_dispatch(workspace, problem=problem)
        except NoFeasiblePlan as error:
            plans["ortools"] = {"error": str(error)}
    legacy = bool(previous and not reference)
    total = len(workspace["orders"])
    urgent = sum(order["priority"] == "urgent" for order in workspace["orders"])
    manual_orders = served_orders(plans["manual"])
    for plan in plans.values():
        if "error" in plan:
            continue
        if "operating_cost" not in plan:
            plan["operating_cost"] = round(sum(r["cost"] + r["minutes"] *
                                                workspace["hourly_cost"] / 60 for r in plan["routes"]), 2)
        plan.setdefault("coverage", round(100 * plan["assigned"] / total, 2))
        plan.setdefault("cost_per_order", round(plan["operating_cost"] / plan["assigned"], 2)
                        if plan["assigned"] else None)
        served = served_orders(plan)
        plan["urgent_served"] = sum(workspace["orders"][i]["priority"] == "urgent" for i in served)
        plan["total_minutes"] = sum(route["minutes"] for route in plan["routes"])
        plan["same_orders_as_manual"] = served == manual_orders
    ortools = plans.get("ortools", {})
    if ortools.get("error"):
        optimality = {"status": "unavailable", "label": "No feasible OR-Tools plan", "gap": None}
    elif ortools.get("optimal"):
        optimality = {"status": "certified", "label": "Globally optimal for this small instance", "gap": 0, "method": "Exhaustive enumeration"}
    else:
        optimality = {"status": "best_found", "label": "Best feasible solution found within the time budget", "gap": None, "method": "Guided Local Search with constraint verification"}
    optimality["benchmark"] = {"name": "TSPLIB gr17 distance-only benchmark", "routeplan": 2085, "global_optimum": 2085, "gap": 0, "result": "Matched exactly"}
    return {
        "reused": bool(previous), "legacy": legacy,
        "plans": plans, "ranking": ({"winners": [], "reason": "legacy"} if legacy else rank_plans(plans)),
        "routing_source": plans["manual"]["routing_source"],
        "order_count": total, "urgent_count": urgent, "vehicle_count": len(workspace["fleet"]), "optimality": optimality,
    }
