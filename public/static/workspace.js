'use strict';

const $ = id => document.getElementById(id);
const color = ['#566b96', '#4e7664', '#a56752', '#71628e', '#5e7281'];
const state = {
  csrf: document.body.dataset.csrf, authMode: 'login', account: null, mode: 'planner',
  draft: null, assignments: [], activeRoute: 0, map: null, layer: null,
  mapEpoch: 0, mapPick: false, busy: false, editing: null, dirty: false,
};
const geometryCache = new WeakMap();
const money = new Intl.NumberFormat('en-EG', {style: 'currency', currency: 'EGP'});

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

const clock = minutes => typeof minutes === 'string' ? minutes : [
  Math.floor(minutes / 60), minutes % 60,
].map(value => String(value).padStart(2, '0')).join(':');
const distance = meters => (meters / 1000).toFixed(1) + ' km';

async function api(url, method = 'GET', payload) {
  const response = await fetch(url, {
    method,
    headers: {'Content-Type': 'application/json', 'X-CSRF-Token': state.csrf},
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(55000),
  });
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('The server did not return a result. Please try again.');
  }
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || 'The request could not be completed.');
    error.status = response.status;
    throw error;
  }
  return result;
}

function message(id, text = '', error = false) {
  const node = $(id);
  node.textContent = text;
  node.dataset.error = String(error);
  node.hidden = !text;
}

async function task(action, label, after = '') {
  if (state.busy) return;
  state.busy = true;
  for (const id of ['dispatch','save-draft','refresh-routes','add-order','add-vehicle',
    'assigned-tab','independent-tab','pick-map','csv-import']) $(id).disabled = true;
  message('workspace-status', label);
  try {
    const result = await action();
    message('workspace-status', typeof after === 'function' ? after(result) : after);
  } catch (error) {
    message('workspace-status', error.name === 'TimeoutError'
      ? 'This request reached its time limit. Try a smaller batch or a dedicated routing server.'
      : error.message, true);
  } finally {
    state.busy = false;
    for (const id of ['dispatch','save-draft','refresh-routes','add-order','add-vehicle',
      'assigned-tab','independent-tab','pick-map','csv-import']) $(id).disabled = false;
  }
}

function authMode(mode) {
  state.authMode = mode;
  const signup = mode === 'signup';
  $('login-tab').setAttribute('aria-pressed', String(!signup));
  $('signup-tab').setAttribute('aria-pressed', String(signup));
  $('name-field').hidden = $('role-field').hidden = !signup;
  const form = $('auth-form');
  form.elements.name.required = signup;
  for (const role of form.querySelectorAll('[name="role"]')) role.required = signup;
  form.elements.password.autocomplete = signup ? 'new-password' : 'current-password';
  $('auth-title').textContent = signup ? 'Create your workspace' : 'Sign in to Routeplan';
  $('auth-submit').textContent = signup ? 'Create account' : 'Sign in';
  message('auth-message');
}

async function hydrate(open = false) {
  const data = await api('/api/workspace');
  state.account = data.account;
  state.draft = data.workspace || {fleet: [], orders: [], depot: data.depot, fuel_price: 15};
  state.assignments = data.assignments.map(item => item.payload);
  state.activeRoute = 0;
  state.dirty = false;
  if (open) state.mode = data.account.role === 'courier' ? 'assigned' : 'planner';
  $('identity').textContent = data.account.name;
  $('logout').hidden = false;
  $('auth').hidden = true;
  $('workspace').hidden = false;
  $('fuel-price').value = state.draft.fuel_price;
  syncDepot();
  render();
}

$('login-tab').onclick = () => authMode('login');
$('signup-tab').onclick = () => authMode('signup');
$('auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('auth-submit').disabled = true;
  message('auth-message', 'Connecting…');
  try {
    const result = await api('/api/account/' + state.authMode, 'POST',
                             Object.fromEntries(new FormData(event.currentTarget)));
    state.csrf = result.csrf;
    $('auth-form').elements.password.value = '';
    if (result.confirmation_required) {
      authMode('login');
      message('auth-message', 'Check your email for the confirmation link, then sign in here.');
    } else {
      await hydrate(true);
    }
  } catch (error) {
    message('auth-message', error.message, true);
  } finally {
    $('auth-submit').disabled = false;
  }
});
$('logout').onclick = async () => {
  try {
    await api('/api/account/logout', 'POST', {});
    location.reload();
  } catch (error) {
    message('workspace-status', error.message, true);
  }
};

function modeChange(mode) {
  state.mode = mode;
  state.activeRoute = 0;
  state.mapPick = false;
  render();
}
$('assigned-tab').onclick = () => modeChange('assigned');
$('independent-tab').onclick = () => modeChange('planner');
$('refresh-routes').onclick = () => task(async () => {
  const data = await api('/api/workspace');
  state.assignments = data.assignments.map(item => item.payload);
  state.activeRoute = 0;
  render();
}, 'Refreshing company routes…', 'Company routes refreshed.');

const isCourier = () => state.account.role === 'courier';
const routes = () => state.mode === 'assigned' ? state.assignments : state.draft.plan?.routes || [];
const selected = () => routes()[state.activeRoute];
const currency = value => money.format(value);
const vehicleLabel = type => $('vehicle-form').elements.type.querySelector('[value="' + type + '"]')?.textContent || type;

function drawKPIs() {
  const all = routes();
  const plan = state.mode === 'planner' ? state.draft.plan : null;
  const visits = all.flatMap(route => route.visits.filter(visit => visit.kind === 'delivery'));
  const urgent = visits.filter(visit => visit.priority === 'urgent').length;
  const normal = visits.length - urgent;
  const utilization = all.reduce((acc, route) => acc + route.peak_load, 0) /
                      (all.reduce((acc, route) => acc + route.capacity, 0) || 1);
  const rate = (priority, count) => {
    const value = plan ? plan.on_time[priority] : count ? 100 : null;
    return value === null ? 'N/A' : value + '%';
  };
  const cards = [
    ['Orders assigned', plan?.assigned ?? visits.length],
    ['Total distance', distance(all.reduce((sum, route) => sum + route.meters, 0))],
    ['Estimated fuel cost', currency(all.reduce((sum, route) => sum + route.cost, 0))],
    ['Fleet utilization', (plan?.utilization ?? Math.round(utilization * 100)) + '%'],
    ['On time · urgent / normal', rate('urgent', urgent) + ' / ' + rate('normal', normal)],
  ];
  $('kpis').replaceChildren(...cards.map(([label, value]) => {
    const card = el('div', undefined, 'surface kpi');
    card.append(el('span', label), el('strong', value));
    return card;
  }));
}

function editableItem(title, description, edit, remove) {
  const item = el('div', undefined, 'item');
  const label = el('div');
  label.append(el('strong', title), el('small', description));
  const controls = el('div', undefined, 'row');
  for (const [text, action] of [['Edit', edit], ['Remove', remove]]) {
    const button = el('button', text);
    button.onclick = () => { if (!state.busy) action(); };
    controls.append(button);
  }
  item.append(label, controls);
  return item;
}

function renderDraft() {
  const fleet = state.draft.fleet;
  const orders = state.draft.orders;
  $('add-vehicle').hidden = isCourier() && fleet.length > 0;
  $('fleet-list').replaceChildren(...fleet.map((vehicle, index) => editableItem(
    vehicle.name, vehicleLabel(vehicle.type) + ' · ' + vehicle.capacity +
      ' parcels' + (vehicle.driver_name ? ' · ' + vehicle.driver_name : ''),
    () => openVehicle(index), () => { fleet.splice(index, 1); changed(); })));
  $('order-list').replaceChildren(...orders.map((order, index) => editableItem(
    order.name, order.priority === 'urgent' ? 'Urgent · ' + order.parcels + ' parcels' : order.parcels + ' parcels',
    () => openOrder(index), () => { orders.splice(index, 1); changed(); })));
  if (!fleet.length) $('fleet-list').append(el('p', 'Add a vehicle to plan deliveries.', 'muted'));
  if (!orders.length) $('order-list').append(el('p', 'Add orders manually or import your CSV.', 'muted'));
}

function render() {
  const assigned = state.mode === 'assigned';
  $('courier-tabs').hidden = !isCourier();
  $('assigned-tab').setAttribute('aria-pressed', String(assigned));
  $('independent-tab').setAttribute('aria-pressed', String(!assigned));
  $('draft-tools').hidden = assigned;
  $('pick-map').hidden = assigned;
  $('refresh-routes').hidden = !assigned;
  $('workspace-title').textContent = isCourier() ? 'Courier workspace' : 'Company workspace';
  $('workspace-copy').textContent = assigned ? 'Routes assigned to ' + state.account.email
    : 'Plan pickups, deliveries, and vehicle capacity across Egypt.';
  $('dispatch').textContent = isCourier() ? 'Optimize my route' : 'Optimize & Dispatch Routes';
  if (!assigned) renderDraft();
  drawKPIs();
  const all = routes();
  $('route-list').replaceChildren(...all.map((route, index) => {
    const button = el('button', undefined, 'item route-choice');
    button.setAttribute('aria-pressed', String(index === state.activeRoute));
    const dot = el('i', undefined, 'vehicle-dot');
    dot.style.background = color[index % color.length];
    const details = el('span');
    details.append(el('strong', route.vehicle), el('small',
      (route.driver || vehicleLabel(route.type)) + ' · ' + distance(route.meters) + ' · ' + route.minutes + ' min'));
    button.append(dot, details);
    button.onclick = () => { state.activeRoute = index; render(); };
    return button;
  }));
  if (!all.length) $('route-list').append(el('p', assigned
    ? 'Company dispatches for your email will appear here.' : 'Optimize your orders to generate routes.', 'muted'));
  const route = selected();
  $('manifest-info').textContent = route ? route.visits.filter(visit => visit.kind === 'delivery').length +
    ' orders · Depart ' + clock(route.starts_at) + ' · Return ' + clock(route.ends_at)
    : 'Select an assigned route to view pickup and delivery times.';
  $('stops').replaceChildren(...(route?.visits || []).map((visit, index) => {
    const row = el('tr');
    row.append(...[index + 1, visit.order, visit.kind === 'pickup' ? 'Pickup' : 'Delivery',
      clock(visit.time), clock(visit.opens) + '–' + clock(visit.closes),
      visit.priority === 'urgent' ? 'Urgent' : 'Normal'].map(value => el('td', value)));
    return row;
  }));
  drawMap();
}

function changed() {
  state.dirty = true;
  delete state.draft.plan;
  state.activeRoute = 0;
  render();
  message('workspace-status', 'Unsaved changes.');
}

function syncDepot() {
  $('depot-lat').value = state.draft.depot[0];
  $('depot-lng').value = state.draft.depot[1];
}

function readSettings() {
  const fields = ['fuel-price', 'depot-lat', 'depot-lng'].map($);
  if (fields.some(field => !field.reportValidity() || !Number.isFinite(field.valueAsNumber))) {
    throw new Error('Enter a fuel price and valid depot coordinates.');
  }
  state.draft.fuel_price = fields[0].valueAsNumber;
  state.draft.depot = [fields[1].valueAsNumber, fields[2].valueAsNumber];
}

for (const id of ['fuel-price', 'depot-lat', 'depot-lng']) $(id).addEventListener('change', () => {
  try {
    readSettings();
    changed();
  } catch (error) {
    message('workspace-status', error.message, true);
  }
});

$('save-draft').onclick = () => task(async () => {
  readSettings();
  const result = await api('/api/workspace', 'PUT', state.draft);
  state.draft = result.workspace;
  state.dirty = false;
  render();
}, 'Saving workspace…', 'Workspace saved.');
$('dispatch').onclick = () => task(async () => {
  readSettings();
  const result = await api('/api/workspace/dispatch', 'POST', state.draft);
  state.draft = result.workspace;
  state.activeRoute = 0;
  state.dirty = false;
  render();
  return result.plan;
}, 'Planning pickup and delivery routes…', plan => {
  const result = plan.assigned + (isCourier() ? ' orders planned.' : ' orders dispatched.');
  return plan.unassigned.length ? result + ' Unassigned: ' + plan.unassigned.join(', ') + '.' : result;
});

for (const button of document.querySelectorAll('[data-close]')) {
  button.onclick = () => button.closest('dialog').close();
}

const vehicleForm = $('vehicle-form');
function defaults() {
  const option = vehicleForm.elements.type.selectedOptions[0];
  for (const [field, key] of [['capacity','capacity'],['max_weight_kg','weight'],['consumption','consumption']]) {
    vehicleForm.elements[field].value = option.dataset[key];
  }
}
vehicleForm.elements.type.onchange = defaults;
function openVehicle(index) {
  if (state.busy) return;
  state.editing = index;
  vehicleForm.reset();
  defaults();
  $('driver-fields').hidden = isCourier();
  vehicleForm.elements.driver_name.required = vehicleForm.elements.driver_email.required = !isCourier();
  const existing = state.draft.fleet[index];
  if (existing) for (const [key, value] of Object.entries(existing)) vehicleForm.elements[key].value = value;
  $('vehicle-dialog').showModal();
}

$('add-vehicle').onclick = () => openVehicle(null);
vehicleForm.onsubmit = event => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(vehicleForm));
  if (state.editing === null) state.draft.fleet.push(data);
  else state.draft.fleet[state.editing] = data;
  $('vehicle-dialog').close();
  changed();
};

const orderForm = $('order-form');
function openOrder(index, delivery) {
  if (state.busy) return;
  state.editing = index;
  orderForm.reset();
  const existing = state.draft.orders[index];
  const data = existing || {pickup: state.draft.depot, delivery: delivery || ['', ''],
                            pickup_start: '08:00', pickup_end: '12:00',
                            delivery_start: '09:00', delivery_end: '18:00'};
  for (const kind of ['pickup','delivery']) {
    orderForm.elements[kind + '_lat'].value = data[kind][0];
    orderForm.elements[kind + '_lng'].value = data[kind][1];
    for (const edge of ['start','end']) orderForm.elements[kind + '_' + edge].value = clock(data[kind + '_' + edge]);
    orderForm.elements[kind + '_address'].value = data[kind + '_address'] || '';
    $(kind + '-matches').hidden = true;
  }
  if (existing) for (const key of ['name','priority','parcels','weight_kg']) orderForm.elements[key].value = existing[key];
  $('order-dialog').showModal();
}

$('add-order').onclick = () => openOrder(null);
orderForm.onsubmit = event => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(orderForm));
  for (const kind of ['pickup','delivery']) {
    data[kind] = [Number(data[kind + '_lat']), Number(data[kind + '_lng'])];
    delete data[kind + '_lat'];
    delete data[kind + '_lng'];
  }
  if (state.editing === null) state.draft.orders.push(data);
  else state.draft.orders[state.editing] = data;
  $('order-dialog').close();
  changed();
};

for (const button of document.querySelectorAll('.search-address')) {
  button.onclick = async () => {
    const kind = button.dataset.kind;
    const raw = orderForm.elements[kind + '_address'].value.trim();
    const list = $(kind + '-matches');
    list.hidden = false;
    list.replaceChildren(el('p', raw ? 'Searching Egypt…' : 'Enter a street or area first.'));
    if (!raw) return;
    button.disabled = true;
    try {
      const response = await fetch('https://nominatim.openstreetmap.org/search?' +
        new URLSearchParams({q: raw, countrycodes: 'eg', format: 'jsonv2', limit: '4'}),
        {signal: AbortSignal.timeout(6000)});
      if (!response.ok) throw new Error('Address search is unavailable. Enter coordinates or use the map.');
      const matches = await response.json();
      list.replaceChildren(...matches.map(match => {
        const option = el('button', match.display_name);
        option.type = 'button';
        option.onclick = () => {
          orderForm.elements[kind + '_lat'].value = match.lat;
          orderForm.elements[kind + '_lng'].value = match.lon;
          list.hidden = true;
        };
        return option;
      }));
      if (!matches.length) list.append(el('p', 'No matches in Egypt. Enter coordinates or use the map.'));
    } catch (error) {
      list.replaceChildren(el('p', error.name === 'TimeoutError' ? 'Address search timed out.' : error.message));
    } finally {
      button.disabled = false;
    }
  };
}

document.querySelector('label[for="csv-import"]').addEventListener('keydown', event => {
  if (event.key === ' ' || event.key === 'Enter') {
    event.preventDefault();
    if (!state.busy) $('csv-import').click();
  }
});
$('csv-import').onchange = event => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  task(async () => {
    const result = await api('/api/workspace/import', 'POST', {csv: await file.text()});
    state.draft.orders = state.draft.orders.concat(result.orders);
    changed();
    return result.orders.length;
  }, 'Validating CSV…', count => count + ' orders added. Save or optimize to store the draft.');
};

function pin(point, text, detail, hue, depot = false) {
  const icon = L.divIcon({
    html: el('span', text), className: 'stop-pin' + (depot ? ' depot' : ''),
    iconSize: [23, 23], iconAnchor: [11, 11],
  });
  const marker = L.marker(point, {icon, title: detail}).addTo(state.layer);
  if (hue) marker.getElement().style.setProperty('--pin', hue);
  marker.bindPopup(el('p', detail));
}

function fitMap() {
  const route = selected();
  const points = route ? [route.depot, ...route.visits.map(visit => visit.point)]
    : state.mode === 'planner' ? [state.draft.depot, ...state.draft.orders.flatMap(order => [order.pickup, order.delivery])] : [];
  if (points.length) state.map.fitBounds(points, {padding: [28, 28], maxZoom: 13, animate: false});
  else state.map.setView([27.15, 30.5], 6);
}

function initMap() {
  state.map = L.map('egypt-map', {scrollWheelZoom: false}).setView([27.15, 30.5], 6);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>', maxZoom: 19,
  }).addTo(state.map);
  state.layer = L.layerGroup().addTo(state.map);
  state.map.on('click', ({latlng}) => {
    if (!state.mapPick || state.mode === 'assigned' || state.busy) return;
    state.mapPick = false;
    $('pick-map').setAttribute('aria-pressed', 'false');
    $('map-status').textContent = 'Delivery location selected.';
    const point = latlng.wrap();
    openOrder(null, [point.lat, point.lng]);
  });
  $('fit-map').onclick = fitMap;
  $('pick-map').onclick = () => {
    state.mapPick = !state.mapPick;
    $('pick-map').setAttribute('aria-pressed', String(state.mapPick));
    $('map-status').textContent = state.mapPick ? 'Click a delivery location on the map.' : 'Map selection cancelled.';
  };
}

async function fetchGeometry(route, signal) {
  const points = [route.depot, ...route.visits.map(visit => visit.point), route.depot];
  const segments = [];
  const turns = [];
  for (let start = 0; start < points.length - 1; start += 29) {
    if (signal.aborted) throw signal.reason;
    const batch = points.slice(start, start + 30);
    const coords = batch.map(([lat, lng]) => lng.toFixed(6) + ',' + lat.toFixed(6)).join(';');
    try {
      const response = await fetch(document.body.dataset.osrm + '/route/v1/driving/' + coords +
        '?overview=full&geometries=geojson&steps=true', {signal});
      if ([408, 504].includes(response.status)) throw new DOMException('Timed out', 'TimeoutError');
      if (!response.ok) throw new Error('Street routing is unavailable.');
      const result = (await response.json()).routes?.[0];
      const pairs = result?.geometry?.coordinates;
      if (!Array.isArray(pairs) || pairs.length < 2) throw new Error('No usable street path returned.');
      segments.push({points: pairs.map(([lng, lat]) => [lat, lng]), estimated: false});
      for (const leg of result.legs || []) {
        for (const step of leg.steps || []) {
          const direction = step.maneuver?.modifier ? ' ' + step.maneuver.modifier : '';
          turns.push((step.maneuver?.type || 'Continue') + direction +
            (step.name ? ' · ' + step.name : '') + ' · ' + Math.round(step.distance) + ' m');
        }
      }
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      segments.push({points: points.slice(start), estimated: true});
      break;
    }
  }
  return {segments, turns};
}

async function drawMap() {
  if (!state.map) initMap();
  state.geometryController?.abort();
  const epoch = ++state.mapEpoch;
  const route = selected();
  state.layer.clearLayers();
  $('turns').replaceChildren();
  state.map.invalidateSize();
  if (!route) {
    if (state.mode === 'planner') {
      pin(state.draft.depot, 'D', 'Fleet depot', null, true);
      state.draft.orders.forEach((order, index) => pin(order.delivery, index + 1, order.name, color[0]));
    }
    fitMap();
    $('map-status').textContent = 'Street paths appear after a route is planned.';
    return;
  }
  const hue = color[state.activeRoute % color.length];
  pin(route.depot, 'D', 'Fleet depot', null, true);
  route.visits.forEach((visit, index) => pin(visit.point, index + 1,
    visit.order + ' · ' + visit.kind + ' ' + clock(visit.time) + (visit.address ? ' · ' + visit.address : ''), hue));
  fitMap();
  $('map-status').textContent = 'Loading street paths…';
  try {
    let result = geometryCache.get(route);
    if (!result) {
      const controller = new AbortController();
      state.geometryController = controller;
      result = await fetchGeometry(route, AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]));
      if (!result.segments.some(segment => segment.estimated)) geometryCache.set(route, result);
    }
    if (epoch !== state.mapEpoch) return;
    for (const segment of result.segments) L.polyline(segment.points, {
      color: hue, weight: 4, dashArray: segment.estimated ? '6 6' : null,
    }).addTo(state.layer);
    $('turns').replaceChildren(...result.turns.map(turn => el('li', turn)));
    $('map-status').textContent = [
      result.segments.some(segment => segment.estimated)
        ? 'Street routing timed out. Dashed links show the remaining stops.' : 'Street path from OSRM.',
      route.routing_source === 'osrm' ? '' : 'Planning times and distances are estimated.',
    ].filter(Boolean).join(' ');
  } catch (error) {
    if (epoch !== state.mapEpoch) return;
    $('map-status').textContent = error.message;
  }
}

hydrate(true).catch(error => {
  if (![401, 503].includes(error.status)) message('auth-message', error.message, true);
});
