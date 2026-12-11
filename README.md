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

On Windows, activate with `.\.venv\Scripts\Activate.ps1` in PowerShell. Open
<http://127.0.0.1:3000>. Choose **Create account** and select **Company** or
**Courier**. Without Supabase, the app uses a local SQLite database with hashed
passwords. Use test identities in this mode because it does not verify email.
The original Cairo dashboard remains at `/demo`.

## Dispatch workflow

1. A company adds vehicles with parcel and weight limits, fuel consumption and
   a driver name and email. Edit the fleet depot to set the common starting
   and return point.
2. Add pickup and delivery windows and locations manually, mark a delivery
   point on the map, or import the [Egypt sample](public/static/egypt-orders.csv).
   The sample reaches Cairo, Giza, Alexandria, Mansoura and Beni Suef, and is
   intended for a multi-vehicle fleet. Address lookup is optional and sends
   the typed query to OpenStreetMap Nominatim on explicit request.
3. **Optimize & Dispatch Routes** persists the draft and replaces the
   company's current assignments in a single database transaction. If no
   acceptable plan is found, the previous dispatch is preserved.
4. A courier opens **Company routes** to see assignments for their verified
   email. In **Independent courier**, they plan a private route with one
   vehicle. The map, pickup and delivery schedule, and OSRM maneuvers update
   when they select a route.

## Connect Supabase and Vercel

1. Create an organization and project in the [Supabase dashboard](https://supabase.com/dashboard).
2. Run [schema.sql](schema.sql) in that project's SQL Editor. It creates the
   signup trigger, profiles, workspace snapshots, assignments and row-level
   security policies. Keep **Confirm email** enabled for email signups.
3. Set the Supabase project URL and publishable key in Vercel as
   `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`. The app uses each user's
   access token for database requests. No service-role key is needed.
4. Set `ROUTEPLAN_SECRET_KEY` to a stable random secret of at least 32 bytes,
   set the Supabase Auth Site URL to the Vercel app URL, and redeploy. See
   [.env.example](.env.example) for optional settings.

The local SQLite fallback is off by default on Vercel. It can be enabled only
for a disposable preview via `ROUTEPLAN_LOCAL_DEMO=1`. Its filesystem is
ephemeral and unsuitable for real accounts or dispatch data.

## Pickup-and-delivery solver

`fleet_solver.py` feeds a directed distance and duration matrix into the
OR-Tools routing model, pairs each pickup with its delivery on the same
vehicle, and applies parcel, weight and service-time constraints. Urgent
orders carry a higher penalty and their pickup is required to be active.
If the solver cannot schedule all urgent deliveries in their windows, it
returns an error and publishes no replacement dispatch. Normal orders may
remain unassigned and are listed explicitly. On-time KPIs for a plan count
unassigned deliveries against the relevant priority group.

There is no fixed fleet or order count in the new workspace. The request
size, matrix-cell budget and solver search time are configurable operational
bounds. Scheduled times use same-day Egypt wall-clock values. The routing
service batches road matrices and street geometry, and uses a bounded
estimated fallback on timeouts. The public OSRM instance is for demos. Use
a dedicated OSRM-compatible service for sustained traffic. Its driving
profile determines road restrictions, so the default profile does not
certify heavy-truck access or provide live traffic.

## Cairo demo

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
node --check public/static/workspace.js
```

Vercel can import the repository with the Flask preset. `app.py` is the entry
point and `public/` contains the assets served by Vercel's CDN. Check the home
page and `POST /api/plan` after deploying.
