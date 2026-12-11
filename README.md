# Routeplan · Dispatch workspace

Routeplan helps local retailers and delivery teams plan a single-depot delivery
run. It assigns orders to vehicles, sequences stops, and shows when each driver
is expected to reach a customer. A dispatcher can load a demo or import orders,
inspect a route on the map, compare fuel costs in EGP, and share or print a
driver manifest. Click the map to add a one-parcel stop or drag the depot to
test a new warehouse location. New stops use the depot shift as their
delivery window and five minutes of service.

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

The bundled Cairo snapshot uses OSRM road data. On that snapshot, both plans
cover all 15 orders. OR-Tools reduces planned distance from 108.5 km to
82.1 km and estimated fuel cost by EGP 39.64 at the default assumptions.
The browser automatically recomputes the plan on load.

## Scope

The browser requests street geometries from OSRM and sends the solver's
coordinates to the planning API to obtain a directed OSRM road matrix.
Fuel cost equals distance in kilometers times consumption in liters per
100 km divided by 100, times fuel price. The fuel inputs default to
15 EGP/L and 10 L/100 km. Road data does not include live congestion.

OSRM's public endpoint is used by default for demonstration. Configure
`OSRM_BASE_URL` with a permitted instance for sustained traffic, and allow
CORS for browser geometry requests. If a geometry request times out, a
dashed connector indicates the fallback. Other road errors are surfaced.
A matrix timeout uses the documented geodesic estimate with a 1.25 detour
factor and 30 km/h speed. Unreachable stops produce an actionable error.

Set `CARTO_TILE_URL` to a licensed CARTO Positron raster tile template.
The default is a monochrome OpenStreetMap basemap. Order names are not sent
to OSRM. Coordinates sent to the public OSRM endpoint should be appropriate
to share with that provider. A driver link is a shareable snapshot with
the itinerary in its URL fragment. Share it with the intended driver.
The app does not save uploaded order data or maintain shared dispatch history.

## Verify and deploy

```sh
python -m unittest discover -s tests
node --check public/static/planner.js
```

Vercel can import the repository with the Flask preset. `app.py` is the entry
point and `public/` contains the assets served by Vercel's CDN. Check the home
page and `POST /api/plan` after deploying.
