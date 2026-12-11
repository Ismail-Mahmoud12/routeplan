'use strict';

const byId = id => document.getElementById(id);
const palette = ['#536a9b', '#487261', '#a26450', '#65578c', '#8b566d', '#53683e',
                 '#3e7280', '#7a6845', '#884f49', '#796997', '#426b70', '#5c6376'];
const labels = {optimized: 'OR-Tools', baseline: 'Nearest feasible'};
const state = {data: null, plan: 'optimized', vehicle: null, imported: null,
               additions: [], depot: null, runId: 0, renderId: 0};
const roadCache = new Map();
const markers = new Map();
const config = byId('settings');
const map = L.map('map', {scrollWheelZoom: false, zoomControl: false}).setView([30.0454, 31.2395], 12);
L.control.zoom({position: 'bottomright'}).addTo(map);
const tiles = document.body.dataset.tiles;
L.tileLayer(tiles || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' +
    (tiles ? ' &copy; <a href="https://carto.com/attributions">CARTO</a>' : ''),
  maxZoom: 19,
}).addTo(map);
const drawing = L.layerGroup().addTo(map);

function el(tag, content, className) {
  const element = document.createElement(tag);
  if (content !== undefined) element.textContent = content;
  if (className) element.className = className;
  return element;
}

const km = meters => (meters / 1000).toFixed(1) + ' km';
const time = minutes => [Math.floor(minutes / 60), minutes % 60]
  .map(value => String(value).padStart(2, '0')).join(':');
const windowLabel = stop => time(stop.opens) + '–' + time(stop.closes);
const locationOf = stop => [stop.latitude, stop.longitude];
const current = () => state.data[state.plan];
const visibleRoutes = () => current().routes.filter(route =>
  route.visits.length && (state.vehicle === null || state.vehicle === route.vehicle));

function fitMap() {
  if (!state.data) return;
  const nodes = state.vehicle === null
    ? state.data.stops
    : [state.data.stops[0], ...visibleRoutes().flatMap(route =>
      route.visits.map(visit => state.data.stops[visit.node]))];
  map.fitBounds(nodes.map(locationOf), {padding: [42, 42], maxZoom: 15, animate: false});
}

function marker(stop, number, color, detail, index) {
  const badge = el('span', number);
  const location = L.marker(locationOf(stop), {
    icon: L.divIcon({
      className: 'stop-number' + (index === 0 ? ' depot' : ''), html: badge,
      iconSize: [25, 25], iconAnchor: [12, 12], popupAnchor: [0, -12],
    }),
    title: stop.name, alt: stop.name, draggable: index === 0,
  }).addTo(drawing);
  location.getElement().style.setProperty('--route', color);
  const popup = el('div');
  popup.append(el('strong', stop.name), el('p', detail));
  location.bindPopup(popup);
  markers.set(index, location);
  if (index === 0) {
    location.on('dragend', event => {
      const point = event.target.getLatLng().wrap();
      state.depot = [point.lat, point.lng];
      run(null, {keepView: true});
    });
  }
}

const keyFor = ordered => ordered.map(stop =>
  stop.longitude.toFixed(6) + ',' + stop.latitude.toFixed(6)).join(';');

async function roadPath(ordered) {
  const coordinates = keyFor(ordered);
  if (roadCache.has(coordinates)) return roadCache.get(coordinates);
  const task = (async () => {
    const base = document.body.dataset.osrm;
    const response = await fetch(base + '/route/v1/driving/' + coordinates +
      '?overview=full&geometries=geojson&steps=true', {signal: AbortSignal.timeout(7000)});
    if ([408, 504].includes(response.status)) throw new DOMException('OSRM timed out', 'TimeoutError');
    if (!response.ok) throw new Error('Road geometry unavailable');
    const result = await response.json();
    const path = result.routes?.[0]?.geometry?.coordinates;
    if (!Array.isArray(path) || path.length < 2) throw new Error('No driving path');
    return path;
  })();
  roadCache.set(coordinates, task);
  if (roadCache.size > 80) roadCache.delete(roadCache.keys().next().value);
  try {
    return await task;
  } catch (error) {
    if (roadCache.get(coordinates) === task) roadCache.delete(coordinates);
    throw error;
  }
}

function updateProgress() {
  byId('progress').hidden = !state.solving && !state.mapping;
}

async function renderMap() {
  const renderId = ++state.renderId;
  drawing.clearLayers();
  markers.clear();
  const {stops, routing_source: source} = state.data;
  const routes = visibleRoutes();
  const caption = byId('map-caption');
  const editHint = 'Click to add a stop · Drag depot to move it';
  state.mapping = routes.some(route => !route.geometry);
  updateProgress();
  if (state.mapping) caption.textContent = 'Loading street routes… ' + editHint;
  const tasks = routes.map(async route => {
    const color = palette[route.vehicle - 1];
    const ordered = [stops[0], ...route.visits.map(visit => stops[visit.node]), stops[0]];
    route.visits.forEach((visit, index) => {
      marker(stops[visit.node], index + 1, color, 'Service starts ' + time(visit.start), visit.node);
    });
    let path;
    let quality = 'road';
    try {
      const geometry = route.geometry || await roadPath(ordered);
      path = geometry.map(([longitude, latitude]) => [latitude, longitude]);
    } catch (error) {
      if (error.name !== 'TimeoutError') return 'unavailable';
      path = ordered.map(locationOf);
      quality = 'timeout';
    }
    if (renderId !== state.renderId) return quality;
    L.polyline(path, {color: '#fff', weight: 7, opacity: .92, interactive: false}).addTo(drawing);
    L.polyline(path, {color, weight: 4, opacity: .9, interactive: false,
                       dashArray: quality === 'timeout' ? '5 6' : null}).addTo(drawing);
    return quality;
  });
  if (state.vehicle === null) {
    for (const node of current().unserved) {
      marker(stops[node], '×', '#64736d', 'Unassigned · window ' + windowLabel(stops[node]), node);
    }
  }
  marker(stops[0], 'D', '#111827', 'Depot · ' + windowLabel(stops[0]), 0);
  const outcomes = await Promise.all(tasks);
  if (renderId !== state.renderId) return;
  state.mapping = false;
  updateProgress();
  const notes = [];
  if (source === 'timeout') notes.push('Road matrix timed out. Costs and schedules use estimates.');
  if (outcomes.includes('timeout')) notes.push('Dashed links show a street-route timeout.');
  if (outcomes.includes('unavailable')) notes.push('Some street routes are unavailable.');
  caption.textContent = [...notes, editHint].join(' ');
}

function savings() {
  const {optimized, baseline, stops} = state.data;
  if (!optimized || optimized.served !== stops.length - 1 ||
      baseline.served !== optimized.served || baseline.meters === 0) return null;
  return (baseline.meters - optimized.meters) / baseline.meters * 100;
}

const costFormat = new Intl.NumberFormat('en-EG', {
  style: 'currency', currency: 'EGP', currencyDisplay: 'code',
});
const fuelCost = meters => meters / 1000 * byId('consumption').valueAsNumber / 100 *
  byId('fuel-price').valueAsNumber;

function renderMetrics() {
  const plan = current();
  const saved = savings();
  const total = state.data.stops.length - 1;
  const load = plan.routes.reduce((sum, route) => sum + route.load, 0);
  const capacity = plan.routes.reduce((sum, route) => sum + route.capacity, 0);
  const onTime = plan.routes.flatMap(route => route.visits).filter(visit => {
    const stop = state.data.stops[visit.node];
    return visit.start >= stop.opens && visit.start <= stop.closes;
  }).length;
  const validFuel = byId('fuel-price').validity.valid && byId('consumption').validity.valid &&
    Number.isFinite(fuelCost(plan.meters));
  const savingsCost = validFuel && saved !== null
    ? fuelCost(state.data.baseline.meters - state.data.optimized.meters) : null;
  const cards = [
    ['Total distance', km(plan.meters), saved === null ? 'Comparable plans required'
      : Math.abs(saved).toFixed(1) + (saved < 0 ? '% longer vs. baseline' : '% saved vs. baseline')],
    ['Estimated fuel cost', validFuel ? costFormat.format(fuelCost(plan.meters)) : 'Check fuel inputs',
      savingsCost === null ? 'Savings unavailable' : costFormat.format(Math.abs(savingsCost)) +
        (savingsCost < 0 ? ' extra vs. baseline' : ' saved vs. baseline')],
    ['Fleet utilization', Math.round(load / capacity * 100) + '%', load + ' / ' + capacity + ' parcels'],
    ['On-time rate', Math.round(onTime / total * 100) + '%', onTime + ' / ' + total + ' orders'],
  ];
  byId('metrics').replaceChildren(...cards.map(([label, value, note]) => {
    const card = el('div', undefined, 'metric');
    card.append(el('span', label), el('strong', value), el('small', note));
    return card;
  }));
  byId('metrics').setAttribute('aria-busy', 'false');
}

function driverLink(route) {
  const depot = state.data.stops[0];
  const address = (stop, detail) => ({
    name: stop.name, latitude: stop.latitude, longitude: stop.longitude, detail,
  });
  const manifest = {
    vehicle: route.vehicle,
    summary: km(route.meters) + ' · ' + route.minutes + ' min · ' + route.load + ' parcels',
    stops: [
      address(depot, 'Depart ' + time(depot.opens)),
      ...route.visits.map(visit => {
        const stop = state.data.stops[visit.node];
        return address(stop, 'Arrive ' + time(visit.arrival) + ' · Service ' + time(visit.start) +
          ' · Window ' + windowLabel(stop) + ' · ' + stop.demand + ' parcels');
      }),
      address(depot, 'Return ' + time(route.return_at)),
    ],
  };
  return location.origin + '/driver#' + encodeURIComponent(JSON.stringify(manifest));
}

function renderFleet() {
  const plan = current();
  const fleet = byId('fleet');
  fleet.replaceChildren();
  const active = plan.routes.filter(route => route.visits.length);
  byId('fleet-caption').textContent = active.length + ' of ' + plan.routes.length + ' vehicles in use';
  if (state.vehicle !== null) {
    const all = el('button', 'Show all vehicles', 'plain');
    all.type = 'button';
    all.addEventListener('click', () => selectVehicle(null));
    fleet.append(all);
  }
  for (const route of active) {
    const button = el('button', undefined, 'route');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(state.vehicle === route.vehicle));
    const color = palette[route.vehicle - 1];
    const name = el('span', 'Vehicle ' + String(route.vehicle).padStart(2, '0'));
    const dot = el('i', undefined, 'vehicle-dot');
    dot.style.background = color;
    name.prepend(dot);
    const top = el('span', undefined, 'route-top');
    top.append(name, el('span', km(route.meters)));
    const track = el('span', undefined, 'track');
    const bar = el('span', undefined, 'bar');
    bar.style.setProperty('--route', color);
    bar.style.width = route.load / route.capacity * 100 + '%';
    track.append(bar);
    button.append(top, el('small', route.visits.length + ' stops · ' + route.load + '/' +
      route.capacity + ' parcels · ' + Math.round(route.load / route.capacity * 100) +
      '% load · ' + route.minutes + ' min'), track);
    button.addEventListener('click', () => selectVehicle(
      state.vehicle === route.vehicle ? null : route.vehicle));
    const card = el('div', undefined, 'vehicle-card');
    const actions = el('div', undefined, 'driver-actions');
    const copy = el('button', 'Copy driver link', 'plain');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(driverLink(route));
        showStatus('Driver link copied.');
      } catch {
        showStatus('Clipboard unavailable. Open the print manifest to copy its URL.', 'error');
      }
    });
    const print = el('a', 'Print manifest', 'plain');
    print.href = driverLink(route);
    print.target = '_blank';
    print.rel = 'noopener noreferrer';
    actions.append(copy, print);
    card.append(button, actions);
    fleet.append(card);
  }
}

function renderComparison() {
  const element = byId('comparison');
  element.replaceChildren(el('h3', 'Plan comparison'));
  for (const mode of ['optimized', 'baseline']) {
    const plan = state.data[mode];
    const line = el('div', undefined, 'compare-line');
    line.append(el('span', labels[mode]), el('strong',
      plan ? km(plan.meters) + ' · ' + plan.served + ' stops' : 'No complete plan'));
    element.append(line);
  }
  const note = state.data.baseline.unserved.length
    ? 'Distance savings require both plans to serve all orders.'
    : 'Road distance and travel times come from the same matrix.';
  element.append(el('p', note));
}

function manifestRows(routes) {
  return routes.flatMap(route => route.visits.map((visit, index) => {
    const stop = state.data.stops[visit.node];
    return ['Vehicle ' + route.vehicle, index + 1, stop.name, time(visit.arrival),
            time(visit.start), windowLabel(stop), stop.demand];
  }));
}

function renderManifest() {
  const missing = current().unserved.map(index => state.data.stops[index].name);
  byId('manifest-caption').textContent = missing.length
    ? 'Unassigned: ' + missing.join(', ') : 'Service starts within every assigned delivery window.';
  byId('route-filter').textContent = state.vehicle === null ? '' : 'Vehicle ' + state.vehicle;
  const routes = visibleRoutes();
  const visits = routes.flatMap(route => route.visits.map(visit => ({visit, vehicle: route.vehicle})));
  const rows = manifestRows(routes).map((values, index) => {
    const {visit, vehicle} = visits[index];
    const stop = state.data.stops[visit.node];
    const row = el('tr');
    row.tabIndex = 0;
    row.append(...values.map(value => el('td', value)));
    const dot = el('i', undefined, 'vehicle-dot');
    dot.style.background = palette[vehicle - 1];
    row.firstChild.prepend(dot);
    const badge = el('td');
    const onTime = visit.start >= stop.opens && visit.start <= stop.closes;
    badge.append(el('span', onTime ? 'On Time' : 'Outside Window', 'pill'));
    row.append(badge);
    const highlight = active => {
      const pin = markers.get(visit.node);
      pin?.getElement()?.classList.toggle('highlighted', active);
      pin?.setZIndexOffset(active ? 1000 : 0);
    };
    row.addEventListener('mouseenter', () => highlight(true));
    row.addEventListener('mouseleave', () => highlight(false));
    row.addEventListener('focus', () => highlight(true));
    row.addEventListener('blur', () => highlight(false));
    return row;
  });
  byId('manifest').replaceChildren(...rows);
}

function render() {
  for (const mode of ['optimized', 'baseline']) {
    const button = byId(mode);
    button.disabled = !state.data[mode];
    button.setAttribute('aria-pressed', String(mode === state.plan));
  }
  byId('export').disabled = !current().served;
  renderMetrics();
  renderFleet();
  renderComparison();
  renderManifest();
  renderMap();
}

function selectVehicle(vehicle) {
  state.vehicle = vehicle;
  renderFleet();
  renderManifest();
  renderMap();
  fitMap();
  const buttons = byId('fleet').querySelectorAll('.route');
  const index = current().routes.filter(route => route.visits.length)
    .findIndex(route => route.vehicle === vehicle);
  (index >= 0 ? buttons[index] : buttons[0])?.focus();
}

function showStatus(message, kind = '') {
  const status = byId('status');
  status.textContent = message;
  status.dataset.kind = kind;
  status.hidden = !message;
}

function settingsChanged() {
  if (state.data) {
    showStatus('Settings changed. The map and export still show the previous run.');
  }
}

async function run(event, {keepView = false, quiet = false} = {}) {
  event?.preventDefault();
  if (!config.reportValidity()) return;
  const runId = ++state.runId;
  state.controller?.abort();
  state.controller = new AbortController();
  const preset = byId('preset').value;
  const payload = {
    preset: preset === 'imported' ? 'standard' : preset,
    vehicles: byId('vehicles').valueAsNumber,
    capacity: byId('capacity').valueAsNumber,
    orders: preset === 'imported' ? state.imported : null,
    additions: state.additions,
    depot: state.depot,
    road_network: true,
  };
  state.solving = true;
  updateProgress();
  config.setAttribute('aria-busy', 'true');
  if (!quiet) showStatus('Optimizing routes…');
  try {
    const response = await fetch('/api/plan', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
      signal: state.controller.signal,
    });
    if (!response.headers.get('content-type')?.includes('application/json')) {
      throw new Error('The planning service did not return a result. Try again.');
    }
    const result = await response.json();
    if (runId !== state.runId) return;
    if (!response.ok) throw new Error(result.error);
    if (quiet && result.routing_source === 'timeout' && state.data) {
      showStatus('Live road data timed out. The verified Cairo demo is still displayed.', 'error');
      return;
    }
    state.data = result;
    state.plan = result.optimized ? 'optimized' : 'baseline';
    state.vehicle = null;
    render();
    if (!keepView) fitMap();
    showStatus(result.optimized ? '' :
      'No complete plan was found. Check vehicle capacity and delivery windows; the map shows the baseline.', 'error');
  } catch (error) {
    if (runId !== state.runId) return;
    showStatus(error.message + (state.data ? ' The previous run is still displayed.' : ''), 'error');
  } finally {
    if (runId === state.runId) {
      state.solving = false;
      updateProgress();
      config.removeAttribute('aria-busy');
    }
  }
}

function csvField(value) {
  const raw = String(value);
  const guarded = /^\s*[=+@-]|^[\t\r\n]/.test(raw) ? "'" + raw : raw;
  return '"' + guarded.replaceAll('"', '""') + '"';
}

function exportManifest() {
  const fields = ['Vehicle', 'Sequence', 'Stop', 'Arrival', 'Service starts', 'Window', 'Parcels'];
  const rows = manifestRows(current().routes);
  const content = [fields, ...rows].map(row => row.map(csvField).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\ufeff', content], {type: 'text/csv;charset=utf-8'}));
  const link = el('a');
  link.href = url;
  link.download = 'routeplan-' + state.plan + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

for (const mode of ['optimized', 'baseline']) {
  byId(mode).addEventListener('click', () => {
    if (!state.data?.[mode]) return;
    state.plan = mode;
    state.vehicle = null;
    render();
    fitMap();
  });
}
byId('fit').addEventListener('click', fitMap);
byId('export').addEventListener('click', exportManifest);
config.addEventListener('submit', run);
config.addEventListener('input', event => {
  if (['fuel-price', 'consumption'].includes(event.target.id)) {
    if (state.data) renderMetrics();
  } else {
    settingsChanged();
  }
});
function resetEdits() {
  state.additions = [];
  state.depot = null;
  run();
}
byId('preset').addEventListener('change', resetEdits);
byId('reset-edits').addEventListener('click', resetEdits);
map.on('click', ({latlng}) => {
  const originalOrders = state.data ? state.data.stops.length - 1 : 15;
  if (originalOrders >= 50 || state.additions.length >= 50) {
    showStatus('A plan can contain up to 50 orders.', 'error');
    return;
  }
  const point = latlng.wrap();
  state.additions.push([point.lat, point.lng]);
  run(null, {keepView: true});
});
document.querySelector('.upload').addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    byId('orders').click();
  }
});
byId('orders').addEventListener('change', async event => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  if (file.size > 30_000) {
    showStatus('Choose a CSV under 30 KB.', 'error');
    return;
  }
  try {
    const orders = await file.text();
    state.additions = [];
    state.depot = null;
    state.imported = orders;
    const option = byId('preset').querySelector('[value="imported"]');
    option.textContent = file.name;
    option.hidden = false;
    byId('preset').value = 'imported';
    config.requestSubmit();
  } catch {
    showStatus('The CSV could not be read.', 'error');
  }
});
async function start() {
  const initialRun = state.runId;
  try {
    const response = await fetch('/static/cairo-demo.json');
    if (!response.ok) throw new Error('Demo snapshot unavailable');
    const demo = await response.json();
    if (state.runId !== initialRun) return;
    for (const type of ['optimized', 'baseline']) {
      for (const route of demo[type]?.routes ?? []) {
        if (!route.geometry) continue;
        const nodes = [0, ...route.visits.map(visit => visit.node), 0];
        roadCache.set(keyFor(nodes.map(index => demo.stops[index])), Promise.resolve(route.geometry));
      }
    }
    state.data = demo;
    render();
    fitMap();
  } catch {
    // The optimization endpoint can still populate the workspace.
  }
  if (state.runId === initialRun) run(null, {quiet: Boolean(state.data)});
}
start();
