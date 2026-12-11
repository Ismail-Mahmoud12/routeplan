"""Flask entry point for local runs and Vercel."""

import csv
from dataclasses import asdict

from flask import Flask, jsonify, render_template, request

from import_orders import parse_orders
from routing import build_scenario, make_scenario, nearest_feasible, optimize, summarize

app = Flask(__name__, static_folder="public/static", static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = 128_000


@app.get("/")
def dashboard():
    return render_template("index.html")


@app.errorhandler(413)
def file_too_large(_):
    return jsonify(error="The request is too large. Use a CSV under 30 KB."), 413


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
    except (ValueError, csv.Error) as error:
        return jsonify(error=str(error)), 400

    baseline = nearest_feasible(scenario)
    optimized = optimize(scenario, baseline)
    return jsonify(
        stops=[asdict(stop) for stop in scenario.stops],
        baseline=summarize(scenario, baseline),
        optimized=summarize(scenario, optimized) if optimized is not None else None,
    )


if __name__ == "__main__":
    app.run(port=3000)
