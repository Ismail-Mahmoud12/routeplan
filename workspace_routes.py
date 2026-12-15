"""Role-aware account, draft and dispatch endpoints."""

import csv
from functools import wraps
from pathlib import Path
import os
from secrets import compare_digest, token_urlsafe

from flask import Blueprint, current_app, g, jsonify, redirect, render_template, request, session, url_for

from fleet_solver import solve_dispatch
from plan_comparison import compare_dispatch, dispatch_snapshot
from road_network import RoadNetworkError
from workspace_data import DEFAULT_DEPOT, TYPES, email, label, read_fleet, read_orders, workspace
from workspace_store import StoreError, make_store


routes = Blueprint("workspace", __name__)


def store():
    if "workspace_store" not in g:
        g.workspace_store = make_store()
    return g.workspace_store


def csrf():
    if "csrf" not in session:
        session["csrf"] = token_urlsafe(24)
    return session["csrf"]


def api(signin=True, write=False):
    def decorate(func):
        @wraps(func)
        def handle(*args, **kwargs):
            try:
                if write and not compare_digest(
                    (session.get("csrf") or "-").encode(), request.headers.get("X-CSRF-Token", "").encode()
                ):
                    raise StoreError("Refresh the page before submitting this request.", 403)
                if signin:
                    g.workspace_token = session.get("workspace_token")
                    try:
                        g.account = store().account(g.workspace_token)
                    except StoreError as error:
                        refresh = session.get("workspace_refresh")
                        if error.status != 401 or store().mode != "supabase" or not refresh:
                            raise
                        updated = store().refresh(refresh)
                        session["workspace_token"] = g.workspace_token = updated["access"]
                        session["workspace_refresh"] = updated["refresh"]
                        g.account = store().account(g.workspace_token)
                    if g.account is None:
                        raise StoreError("Sign in to continue.", 401)
                return func(*args, **kwargs)
            except StoreError as error:
                return jsonify(error=str(error)), error.status
            except RoadNetworkError as error:
                return jsonify(error=str(error)), 502
            except (ValueError, csv.Error) as error:
                return jsonify(error=str(error)), 400
        return handle
    return decorate


def body():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        raise ValueError("Enter valid JSON data.")
    return payload


@routes.get("/")
def home():
    return render_workspace_page("landing")


@routes.get("/hue")
def hue_demo():
    return render_template("hue.html", page="hue", google_maps_key=workspace_map_key())


@routes.get("/sign-in")
def sign_in():
    return render_workspace_page("login")


@routes.get("/create-account")
def create_account():
    return render_workspace_page("signup")


@routes.get("/workspace")
def workspace_page():
    if not session.get("workspace_token"):
        return redirect(url_for("workspace.sign_in"))
    return render_workspace_page("workspace")


@routes.get("/workspace/compare")
def comparison_page():
    if not session.get("workspace_token"):
        return redirect(url_for("workspace.sign_in"))
    return render_template("comparison.html", page="comparison", types=TYPES,
                           csrf=csrf(), google_maps_key=workspace_map_key(),
                           osrm=os.environ.get("OSRM_BASE_URL", "https://router.project-osrm.org").rstrip("/"))


def workspace_map_key():
    environment = os.environ.get("VERCEL_ENV")
    preview = environment == "preview" and os.environ.get("VERCEL_GIT_COMMIT_REF") == "preview/waitlist-style"
    if environment == "production" or preview:
        return os.environ.get("GOOGLE_MAPS_API_KEY")
    return None


def render_workspace_page(page):
    mode = "setup"
    try:
        mode = store().mode
    except StoreError:
        pass
    google_maps_key = workspace_map_key() if page == "workspace" else None
    return render_template(
        "workspace.html", tracking=os.getenv("VERCEL_ENV") == "preview" and mode == "supabase", google_maps_key=google_maps_key, csrf=csrf(), mode=mode, page=page, types=TYPES,
        osrm=os.environ.get("OSRM_BASE_URL", "https://router.project-osrm.org").rstrip("/"),
    )


@routes.post("/api/account/<action>")
@api(signin=False, write=True)
def auth(action):
    if action == "logout":
        try:
            store().logout(session.get("workspace_token"))
        except StoreError:
            pass
        finally:
            session.clear()
        return jsonify(csrf=csrf())
    payload = body()
    username = email(payload.get("email"))
    password = payload.get("password", "")
    if not isinstance(password, str) or not 8 <= len(password.encode()) <= 72:
        raise ValueError("Use a password between 8 and 72 bytes.")
    if action == "signup":
        role = payload.get("role")
        if role not in ("company", "courier"):
            raise ValueError("Choose Company or Courier.")
        token = store().signup(username, password, label(payload.get("name")), role)
    elif action == "login":
        token = store().login(username, password)
    else:
        return jsonify(error="Unknown account action."), 404
    session.clear()
    if isinstance(token, dict):
        session["workspace_token"] = token["access"]
        session["workspace_refresh"] = token["refresh"]
    elif token:
        session["workspace_token"] = token
    return jsonify(csrf=csrf(), confirmation_required=token is None)


@routes.get("/api/workspace")
@api()
def load():
    loaded = store().load(g.account, g.workspace_token)
    if loaded["workspace"]:
        loaded["workspace"].pop("benchmarks", None)
    return jsonify(
        account={"name": g.account.name, "role": g.account.role, "email": g.account.email},
        depot=DEFAULT_DEPOT, **loaded,
    )


@routes.post("/api/workspace/import")
@api(write=True)
def import_orders():
    raw = body().get("csv")
    if not isinstance(raw, str):
        raise ValueError("Upload a CSV file.")
    return jsonify(orders=read_orders(raw))


@routes.post("/api/workspace/fleet/import")
@api(write=True)
def import_fleet():
    if g.account.role != "company":
        raise StoreError("Fleet import is available in company workspaces.", 403)
    raw = body().get("csv")
    if not isinstance(raw, str):
        raise ValueError("Upload a CSV file.")
    return jsonify(fleet=read_fleet(raw))


@routes.post("/api/workspace/compare")
@api(write=True)
def compare():
    if g.account.role != "company":
        raise StoreError("Plan comparison is available in company workspaces.", 403)
    data = body()
    source = data.get("source")
    saved = None
    if source in ("workspace", "draft", "saved"):
        saved = store().load(g.account, g.workspace_token)["workspace"]
    if source == "draft":
        draft = data
    elif source in ("workspace", "saved"):
        draft = saved
        if source == "saved" and not (saved and saved.get("plan")):
            raise ValueError("No saved dispatch. Optimize in Workspace first.")
        if not draft:
            raise ValueError("Save a workspace with vehicles and orders first.")
    elif source == "sample":
        static = Path(current_app.static_folder)
        draft = {
            "orders": read_orders((static / "comparison-orders.csv").read_text(encoding="utf-8")),
            "fleet": read_fleet((static / "comparison-fleet.csv").read_text(encoding="utf-8")),
        }
    elif source == "csv":
        orders, fleet = data.get("orders"), data.get("fleet")
        if not isinstance(orders, str) or not isinstance(fleet, str):
            raise ValueError("Upload both the orders and fleet CSVs.")
        draft = {
            "orders": read_orders(orders), "fleet": read_fleet(fleet),
            "hourly_cost": data.get("hourly_cost", 60),
            "depot": data.get("depot", DEFAULT_DEPOT), "fuel_price": data.get("fuel_price", 15),
        }
    else:
        raise ValueError("Choose a dataset.")
    payload = workspace(draft, g.account.role)
    if saved and source == "draft" and workspace(saved, g.account.role) != payload:
        saved = None
    result = compare_dispatch(payload, os.environ.get("ROUTEPLAN_USE_ROADS", "1") != "0", saved)
    if source == "saved":
        result["inputs"] = payload
    return jsonify(result)


@routes.put("/api/workspace")
@api(write=True)
def save():
    payload = workspace(body(), g.account.role)
    previous = store().load(g.account, g.workspace_token)["workspace"]
    if previous and workspace(previous, g.account.role) == payload:
        for key in ("plan", "benchmarks"):
            if key in previous:
                payload[key] = previous[key]
    store().save(g.account, g.workspace_token, payload)
    payload.pop("benchmarks", None)
    return jsonify(workspace=payload)


@routes.post("/api/workspace/dispatch")
@api(write=True)
def dispatch():
    payload = workspace(body(), g.account.role)
    is_company = g.account.role == "company"
    if is_company and any(not vehicle["driver_email"] or not vehicle["driver_name"]
                          for vehicle in payload["fleet"]):
        raise ValueError("Add a driver name and email to each company vehicle.")
    if not is_company:
        for vehicle in payload["fleet"]:
            vehicle["driver_name"] = g.account.name
            vehicle["driver_email"] = g.account.email
    use_roads = os.environ.get("ROUTEPLAN_USE_ROADS", "1") != "0"
    if is_company:
        plan, payload["benchmarks"] = dispatch_snapshot(payload, use_roads)
    else:
        plan = solve_dispatch(payload, use_roads)
    if is_company and not plan["routes"]:
        details = " ".join(row["order"] + " — " + row["reason"] for row in plan["exclusions"][:5])
        raise ValueError("No orders assigned. Previous dispatch preserved. " + details)
    payload["plan"] = plan
    store().save(g.account, g.workspace_token, payload, plan["routes"] if is_company else None)
    payload.pop("benchmarks", None)
    return jsonify(workspace=payload, plan=plan)


@routes.get("/workspace/operations")
@routes.get("/hue/operations")
def operations():
    demo = request.path == "/hue/operations"
    if not demo and not session.get("workspace_token"):
        return redirect(url_for("workspace.sign_in"))
    return render_template("operations.html", page="hue" if demo else "operations",
                           demo=demo, csrf=csrf() if not demo else "", live=not demo and os.getenv("VERCEL_ENV") == "preview"
                           and store().mode == "supabase", google_maps_key=workspace_map_key(),
                           osrm=os.environ.get("OSRM_BASE_URL", "https://router.project-osrm.org").rstrip("/"))
