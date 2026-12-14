"""Flask entry point for local runs and Vercel."""

import csv
import os
from dataclasses import asdict, replace
from math import isfinite
from secrets import token_urlsafe

from flask import Flask, jsonify, render_template, request

from import_orders import parse_orders
from road_network import RoadNetworkError, with_road_network
from routing import Stop, build_scenario, make_scenario, nearest_feasible, optimize, summarize
from workspace_routes import routes as workspace_routes

app = Flask(__name__, static_folder="public/static", static_url_path="/static")
app.config.update(
    MAX_CONTENT_LENGTH=int(os.environ.get("ROUTEPLAN_REQUEST_BYTES", "4000000")),
    SECRET_KEY=os.environ.get("ROUTEPLAN_SECRET_KEY") or token_urlsafe(48),
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=bool(os.environ.get("VERCEL")),
)

app.register_blueprint(workspace_routes)


@app.get("/demo")
def dashboard():
    return render_template("index.html", osrm_url=os.environ.get(
        "OSRM_BASE_URL", "https://router.project-osrm.org").rstrip("/"),
        tile_url=os.environ.get("CARTO_TILE_URL", ""),
    )


@app.get("/driver")
def driver():
    return render_template("driver.html")


@app.errorhandler(413)
def file_too_large(_):
    return jsonify(error="The request exceeds the deployment upload size limit."), 413


def coordinate(value):
    if not isinstance(value, list) or len(value) != 2:
        raise ValueError("Map edits require latitude and longitude.")
    latitude, longitude = value
    if (any(type(number) not in (int, float) or not isfinite(number) for number in value)
            or not -85 <= latitude <= 85 or not -180 <= longitude <= 180):
        raise ValueError("The map coordinate is out of range.")
    return latitude, longitude


def apply_edits(scenario, payload):
    stops = list(scenario.stops)
    if payload.get("depot") is not None:
        latitude, longitude = coordinate(payload["depot"])
        stops[0] = replace(stops[0], latitude=latitude, longitude=longitude)
    additions = payload.get("additions", [])
    if not isinstance(additions, list) or len(stops) - 1 + len(additions) > 50:
        raise ValueError("A plan can contain up to 50 orders.")
    depot = stops[0]
    for position in additions:
        latitude, longitude = coordinate(position)
        stops.append(Stop(f"Map stop {len(stops)}", longitude, latitude, 1,
                          depot.opens, depot.closes, 5))
    if additions or payload.get("depot") is not None:
        return build_scenario(tuple(stops), scenario.capacities)
    return scenario


@app.post("/api/plan")
def plan():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify(error="Enter valid fleet settings."), 400
    preset = payload.get("preset", "standard")
    vehicles = payload.get("vehicles", 3)
    capacity = payload.get("capacity", 16)
    orders = payload.get("orders")
    if (preset not in ("standard", "mini", "tight")
            or type(vehicles) is not int or not 1 <= vehicles <= 12
            or type(capacity) is not int or not 1 <= capacity <= 500):
        return jsonify(error="Enter 1–12 vehicles and capacity of 1–500 parcels."), 400
    if orders is not None and not isinstance(orders, str):
        return jsonify(error="The orders field must contain CSV text."), 400
    try:
        scenario = (
            make_scenario(preset, vehicles, capacity) if orders is None
            else build_scenario(parse_orders(orders), (capacity,) * vehicles)
        )
        scenario = apply_edits(scenario, payload)
    except (ValueError, csv.Error) as error:
        return jsonify(error=str(error)), 400

    routing_source = "estimate"
    if payload.get("road_network") is True:
        try:
            scenario = with_road_network(scenario)
            routing_source = "osrm"
        except TimeoutError:
            routing_source = "timeout"
        except RoadNetworkError as error:
            return jsonify(error=str(error)), 502

    baseline = nearest_feasible(scenario)
    optimized = optimize(scenario, baseline)
    return jsonify(
        routing_source=routing_source,
        stops=[asdict(stop) for stop in scenario.stops],
        baseline=summarize(scenario, baseline),
        optimized=summarize(scenario, optimized) if optimized is not None else None,
    )


if os.getenv("VERCEL_ENV") == "preview":
    from gps_preview import app as gps_preview
    app.register_blueprint(gps_preview)


if __name__ == "__main__":
    app.run(port=3000)
