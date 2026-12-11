'use strict';

const byId = id => document.getElementById(id);
const palette = ['#18785a', '#3b60b4', '#ae541a', '#87449e', '#9e3c61', '#396b31',
                 '#086d8d', '#756022', '#a34632', '#7056a0', '#2d6566', '#5b647e'];
const labels = {optimized: 'OR-Tools', baseline: 'Nearest feasible'};
const state = {data: null, plan: 'optimized', vehicle: null, imported: null};
const config = byId('settings');
const map = L.map('map', {scrollWheelZoom: false, zoomControl: false}).setView([30.0454, 31.2395], 12);
L.control.zoom({position: 'bottomright'}).addTo(map);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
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

function marker(stop, number, color, detail) {
  const badge = el('span', number);
  const location = L.marker(locationOf(stop), {
    icon: L.divIcon({
      className: 'stop-number', html: badge,
      iconSize: [25, 25], iconAnchor: [12, 12], popupAnchor: [0, -12],
    }),
    title: stop.name, alt: stop.name,
  }).addTo(drawing);
  location.getElement().style.setProperty('--route', color);
  const popup = el('div');
  popup.append(el('strong', stop.name), el('p', detail));
  location.bindPopup(popup);
}

function renderMap() {
  drawing.clearLayers();
  const {stops} = state.data;
  for (const route of visibleRoutes()) {
    const color = palette[route.vehicle - 1];
    const ordered = route.visits.map(visit => stops[visit.node]);
    const path = [stops[0], ...ordered, stops[0]].map(locationOf);
    L.polyline(path, {color: '#fff', weight: 7, opacity: .9, interactive: false}).addTo(drawing);
    L.polyline(path, {color, weight: 4, opacity: .84, interactive: false}).addTo(drawing);
    route.visits.forEach((visit, index) => {
      marker(stops[visit.node], index + 1, color, 'Service starts ' + time(visit.start));
    });
  }
  if (state.vehicle === null) {
    for (const node of current().unserved) {
      marker(stops[node], '×', '#64736d', 'Unassigned · window ' + windowLabel(stops[node]));
    }
  }
  marker(stops[0], 'D', '#192a22', 'Depot · ' + windowLabel(stops[0]));
}

function savings() {
  const {optimized, baseline, stops} = state.data;
  if (!optimized || optimized.served !== stops.length - 1 ||
      baseline.served !== optimized.served || baseline.meters === 0) return null;
  return (baseline.meters - optimized.meters) / baseline.meters * 100;
}

function renderMetrics() {
  const plan = current();
  const total = state.data.stops.length - 1;
  const saved = savings();
  const cards = [
    ['Total distance', km(plan.meters), 'Includes returns to depot'],
    ['Orders assigned', plan.served + ' / ' + total, plan.unserved.length + ' unassigned'],
    ['Fleet time', plan.minutes + ' min', 'Driving, service and waiting'],
    ['Distance saved', saved === null ? '—' : saved.toFixed(1) + '%',
      saved === null ? 'Requires matching full coverage' : 'Optimized vs. baseline'],
  ];
  byId('metrics').replaceChildren(...cards.map(([label, value, note]) => {
    const card = el('div', undefined, 'metric panel');
    card.append(el('span', label), el('strong', value), el('small', note));
    return card;
  }));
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
      route.capacity + ' parcels · Return ' + time(route.return_at)), track);
    button.addEventListener('click', () => selectVehicle(
      state.vehicle === route.vehicle ? null : route.vehicle));
    fleet.append(button);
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
    : 'Both methods use the same orders and fleet settings.';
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
  const rows = manifestRows(visibleRoutes()).map(values => {
    const row = el('tr');
    row.append(...values.map(value => el('td', value)));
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

async function run(event) {
  event?.preventDefault();
  if (byId('run').disabled) return;
  const controls = [...config.querySelectorAll('input, select, button')];
  const preset = byId('preset').value;
  const payload = {
    preset: preset === 'imported' ? 'standard' : preset,
    vehicles: byId('vehicles').valueAsNumber,
    capacity: byId('capacity').valueAsNumber,
    orders: preset === 'imported' ? state.imported : null,
  };
  controls.forEach(control => { control.disabled = true; });
  config.setAttribute('aria-busy', 'true');
  showStatus('Optimizing routes…');
  try {
    const response = await fetch('/api/plan', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (!response.headers.get('content-type')?.includes('application/json')) {
      throw new Error('The planning service did not return a result. Try again.');
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    state.data = result;
    state.plan = result.optimized ? 'optimized' : 'baseline';
    state.vehicle = null;
    render();
    fitMap();
    showStatus(result.optimized ? '' :
      'No complete plan was found. Check vehicle capacity and delivery windows; the map shows the baseline.', 'error');
  } catch (error) {
    showStatus(error.message + (state.data ? ' The previous run is still displayed.' : ''), 'error');
  } finally {
    controls.forEach(control => { control.disabled = false; });
    config.removeAttribute('aria-busy');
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
  if (event.target.id !== 'orders') settingsChanged();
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
    if (byId('run').disabled) return;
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
run();
