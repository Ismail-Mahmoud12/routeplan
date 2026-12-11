# Routeplan · Dispatch workspace

Routeplan helps local retailers and delivery teams plan a single-depot delivery
run. It assigns orders to vehicles, sequences stops, and shows when each driver
is expected to reach a customer. A dispatcher can load a demo or import orders,
inspect a route on the map, compare two plans, and export the dispatch manifest.

![Routeplan dispatch workspace showing three delivery routes in Cairo](docs/dispatch-workspace.png)

## Run locally

Use Python 3.12:

```sh
python -m venv .venv
source .venv/bin/activate
python -m pip install -e .
python app.py
```

On Windows, activate the virtual environment with
`.\.venv\Scripts\Activate.ps1` in PowerShell. Open <http://127.0.0.1:3000>.

## Import and export

Download the [sample CSV](public/static/sample-orders.csv). The file supports one
`depot` row and up to 50 `order` rows. Supply latitude, longitude, parcel counts,
same-day 24-hour time windows, and a service duration per order. The depot row's
window sets the fleet shift. All vehicles share a configurable capacity.

Select a vehicle to filter the map and schedule. The export contains all assigned
stops in the displayed plan, in route order, including each stop's time window.
Review the unassigned list before dispatching a baseline that has partial coverage.

## Optimization

- `routing.py` builds distance and duration matrices, runs the OR-Tools routing
  model, and independently reconstructs and checks the resulting schedules.
- `import_orders.py` validates the CSV before it reaches the solver.
- `app.py` serves the workspace and exposes `POST /api/plan`.
- `public/static/` and `templates/` contain the interface.

OR-Tools minimizes distance with one visit per order, a vehicle capacity
dimension, and a time dimension for travel, service, and waiting. Vehicles leave
at shift start and return by shift end. Guided local search has a 1.1-second
budget. The baseline greedily picks the nearest feasible remaining stop.
Percentage savings appear only when both plans serve all orders.

In the default simulated Cairo case, the baseline covered all 15 orders at
63.7 km and the solver covered the same 15 at 55.4 km, a 13.0% reduction.

## Scope

The model estimates distances using geodesic distance × 1.25, and time
using an assumed 30 km/h. The map shows links between stops. Street-level routes,
traffic-aware ETAs, accounts, and shared dispatch history are outside this version.
Uploaded order data is processed per request and is not saved by the app.
The basemap is provided by OpenStreetMap contributors.

## Verify and deploy

```sh
python -m unittest discover -s tests
node --check public/static/planner.js
```

Vercel can import the repository with the Flask preset. `app.py` is the entry
point and `public/` contains the assets served by Vercel's CDN. Check the home
page and `POST /api/plan` after deploying.
