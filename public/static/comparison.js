'use strict';

const byId = id => document.getElementById(id);
const methods = {
  manual: 'Manual Baseline',
  nearest: 'Nearest Feasible',
  ortools: 'OR-Tools',
};
const explanations = {
  manual: 'Uses input order and the first eligible vehicle.',
  nearest: 'Chooses the closest pickup on the earliest feasible service day.',
  ortools: 'Prioritizes coverage, then operating cost.',
};

const number = new Intl.NumberFormat('en-EG', {maximumFractionDigits: 2});
const money = new Intl.NumberFormat('en-EG', {style: 'currency', currency: 'EGP'});
const distance = value => value.toFixed(2) + ' km';
const fleetTime = value => {
  const minutes = Math.round(value);
  return number.format(Math.floor(minutes / 60)) + 'h ' + minutes % 60 + 'm';
};
const amount = value => number.format(value);
const chartMetrics = [
  ['Orders on time', 'assigned', amount],
  ['Coverage', 'coverage', value => number.format(value) + '%'],
  ['Cost per planned order', 'cost_per_order', value => money.format(value)],
  ['Urgent on time', 'urgent_served', amount],
  ['Distance', 'distance_km', distance],
  ['Fleet time', 'total_minutes', fleetTime],
  ['Operating cost', 'operating_cost', value => money.format(value)],
  ['Estimated fuel', 'fuel_cost', value => money.format(value)],
];

let result;
let method = 'manual';
let mapPromise;
let mapController;
let redraw = 0;


function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function status(text, error = false) {
  const node = byId('comparison-status');
  node.textContent = text;
  node.hidden = !text;
  node.dataset.error = String(error);
}

const draft = {fleet: [], orders: []};
const vehicleForm = byId('vehicle-form');
const orderForm = byId('order-form');
const address = byId('comparison-address');
let editing = null;
let editorVersion = 0;
let busy = false;
let resultDepotAddress = '';

const fleetType = type => vehicleForm.elements.type.querySelector('[value="' + type + '"]')?.textContent || type;
const depot = () => ['comparison-lat', 'comparison-lng'].map(id => byId(id).valueAsNumber);

function showDraft() {
  renderClearButtons(draft, 'comparison', () => busy, draftChanged);
  for (const [key, empty] of [['fleet', 'Add a vehicle manually or import a fleet CSV.'],
    ['orders', 'Add an order manually or import an orders CSV.']]) {
    const list = byId('comparison-' + key + '-list');
    list.replaceChildren(...draft[key].map((item, index) => {
      const row = element('div', undefined, 'item');
      const info = element('div');
      info.append(element('strong', item.name), element('small', key === 'fleet'
        ? fleetType(item.type) + ' · ' + item.capacity + ' parcels'
        : (item.priority === 'urgent' ? 'Urgent' : 'Normal') + ' · ' + item.parcels + ' parcels'));
      const actions = element('div', undefined, 'row');
      const edit = element('button', 'Edit');
      const remove = element('button', 'Remove');
      edit.type = remove.type = 'button';
      edit.onclick = () => openEditor(key, index);
      remove.onclick = () => {
        if (busy) return;
        draft[key].splice(index, 1);
        draftChanged();
      };
      actions.append(edit, remove);
      row.append(info, actions);
      return row;
    }));
    if (!draft[key].length) list.append(element('p', empty, 'muted'));
  }
}

function draftChanged(text) {
  showDraft();
  ++redraw;
  mapController?.abort();
  byId('comparison-results').hidden = true;
  status(text || (result ? 'Inputs changed. Run the comparison to refresh the results.' : ''));
}

function openEditor(key, index = null) {
  if (busy) return;
  editing = index;
  editorVersion++;
  const existing = draft[key][index];
  if (key === 'fleet') {
    vehicleForm.reset();
    setVehicleDefaults(vehicleForm);
    byId('fleet-import').hidden = index !== null;
    byId('fleet-import-status').hidden = true;
    for (const [field, value] of Object.entries(existing || {})) vehicleForm.elements[field].value = value;
    byId('vehicle-dialog').showModal();
    return;
  }
  orderForm.reset();
  byId('order-error').hidden = true;
  const today = cairoDay();
  const currentDepot = depot();
  for (const kind of ['pickup', 'delivery']) {
    const point = existing?.[kind] || (kind === 'pickup' && currentDepot.every(Number.isFinite) ? currentDepot : ['', '']);
    orderForm.elements[kind + '_lat'].value = point[0];
    orderForm.elements[kind + '_lng'].value = point[1];
    orderForm.elements[kind + '_address'].value = existing?.[kind + '_address'] ?? (kind === 'pickup' ? address.value : '');
    for (const edge of ['start', 'end']) {
      const field = kind + '_' + edge;
      const value = existing?.[field];
      const defaults = kind === 'pickup' ? ['08:00', '12:00'] : ['09:00', '18:00'];
      orderForm.elements[field].value = typeof value === 'number'
        ? [Math.floor(value / 60), value % 60].map(n => String(n).padStart(2, '0')).join(':')
        : value || defaults[edge === 'start' ? 0 : 1];
      orderForm.elements[field + '_date'].value = existing?.[field + '_date'] || today;
    }
    byId(kind + '-matches').hidden = true;
  }
  for (const field of ['name', 'priority', 'parcels', 'weight_kg']) {
    if (existing) orderForm.elements[field].value = existing[field];
  }
  byId('order-dialog').showModal();
}

function saveEditor(key, data, dialog) {
  if (editing === null) draft[key].push(data);
  else draft[key][editing] = data;
  dialog.close();
  draftChanged();
}

byId('comparison-add-vehicle').onclick = () => openEditor('fleet');
byId('comparison-add-order').onclick = () => openEditor('orders');
document.querySelectorAll('[data-close]').forEach(button => {
  button.onclick = () => button.closest('dialog').close();
});
vehicleForm.elements.type.onchange = () => setVehicleDefaults(vehicleForm);
vehicleForm.elements.driver_name.required = vehicleForm.elements.driver_email.required = true;
vehicleForm.onsubmit = event => {
  event.preventDefault();
  if (!busy) saveEditor('fleet', Object.fromEntries(new FormData(vehicleForm)), byId('vehicle-dialog'));
};
orderForm.onsubmit = event => {
  event.preventDefault();
  if (busy) return;
  try {
    saveEditor('orders', readOrderEditor(orderForm), byId('order-dialog'));
  } catch (error) {
    byId('order-error').textContent = error.message;
    byId('order-error').hidden = false;
  }
};

function updateDepotLabel() {
  const label = address.value.trim();
  byId('comparison-depot-label').textContent = label ? '· ' + label : '';
}

bindEgyptAddressSearch(byId('comparison-search-depot'), address, byId('comparison-depot-matches'), match => {
  address.value = match.display_name.slice(0, address.maxLength);
  byId('comparison-lat').value = match.lat;
  byId('comparison-lng').value = match.lon;
  updateDepotLabel();
  if (result) draftChanged();
});
address.addEventListener('input', updateDepotLabel);
address.addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    byId('comparison-search-depot').click();
  }
});
for (const kind of ['pickup', 'delivery']) {
  const input = orderForm.elements[kind + '_address'];
  const button = orderForm.querySelector('[data-kind="' + kind + '"]');
  bindEgyptAddressSearch(button, input, byId(kind + '-matches'), match => {
    input.value = match.display_name.slice(0, input.maxLength);
    orderForm.elements[kind + '_lat'].value = match.lat;
    orderForm.elements[kind + '_lng'].value = match.lon;
  }, version => byId('order-dialog').open && version === editorVersion, () => editorVersion);
}

async function comparisonRequest(url, payload) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-CSRF-Token': document.body.dataset.csrf},
    body: JSON.stringify(payload), signal: AbortSignal.timeout(45000),
  });
  if (response.status === 401) {
    location.assign('/sign-in');
    throw new Error('Sign in to continue.');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The request could not be completed.');
  return data;
}

function setBusy(value) {
  busy = value;
  byId('compare-form').querySelector('.depot-settings').inert = value;
  for (const id of ['use-workspace', 'clear-fleet', 'clear-orders', 'run-compare', 'comparison-add-vehicle', 'comparison-add-order',
    'comparison-upload-fleet', 'comparison-upload-orders', 'fleet-import-button']) {
    byId(id).disabled = value;
  }
}

function bindImport(buttonId, fileId, key, insideDialog = false) {
  const file = byId(fileId);
  byId(buttonId).onclick = () => { if (!busy) file.click(); };
  file.onchange = async () => {
    const [selected] = file.files;
    file.value = '';
    if (!selected || busy) return;
    const dialog = byId('vehicle-dialog');
    const dialogStatus = byId('fleet-import-status');
    const report = (text, error = false) => {
      if (insideDialog && dialog.open) {
        dialogStatus.textContent = text;
        dialogStatus.dataset.error = String(error);
        dialogStatus.hidden = false;
      } else {
        status(text, error);
      }
    };
    setBusy(true);
    report('Validating CSV…');
    try {
      const endpoint = key === 'fleet' ? '/api/workspace/fleet/import' : '/api/workspace/import';
      const response = await comparisonRequest(endpoint, {csv: await selected.text()});
      draft[key].push(...response[key]);
      if (insideDialog) dialog.close();
      const label = key === 'fleet' ? 'vehicle' : 'order';
      const count = response[key].length;
      draftChanged(count + ' ' + label + (count === 1 ? '' : 's') + ' imported.');
    } catch (error) {
      report(error.message, true);
    } finally {
      setBusy(false);
    }
  };
}

bindImport('comparison-upload-fleet', 'comparison-fleet', 'fleet');
bindImport('comparison-upload-orders', 'comparison-orders', 'orders');
bindImport('fleet-import-button', 'fleet-import-file', 'fleet', true);
showDraft();
for (const id of ['shift-limit', 'comparison-hourly', 'comparison-fuel', 'comparison-lat', 'comparison-lng', 'comparison-address']) {
  byId(id).addEventListener('input', () => { if (result) draftChanged(); });
}

function applySettings(inputs) {
  address.value = inputs.depot_address || '';
  byId('comparison-lat').value = inputs.depot[0];
  byId('comparison-lng').value = inputs.depot[1];
  byId('comparison-fuel').value = inputs.fuel_price;
  byId('shift-limit').value = inputs.max_shift_minutes ?? 0;
  byId('comparison-hourly').value = inputs.hourly_cost ?? 60;
  updateDepotLabel();
}

async function loadSettings() {
  setBusy(true);
  try {
    const response = await fetch('/api/workspace', {cache: 'no-store', signal: AbortSignal.timeout(10000)});
    if (!response.ok) throw new Error();
    const {workspace} = await response.json();
    if (workspace) applySettings(workspace);
    byId('use-workspace').hidden = !workspace?.plan;
    if (workspace?.plan) status('Compare saved plan loads the last dispatch and replaces comparison inputs only.');
  } catch {
    status('Workspace settings unavailable. Check the depot and costs before comparing.', true);
  } finally {
    setBusy(false);
  }
}
loadSettings();
byId('use-workspace').onclick = () => runComparison(true);
byId('compare-form').onsubmit = event => {
  event.preventDefault();
  runComparison(false);
};

async function runComparison(saved) {
  if (busy) return;
  if (!saved && (!draft.fleet.length || !draft.orders.length)) {
    status('Add at least one vehicle and one order.', true);
    return;
  }
  setBusy(true);
  status(saved ? 'Loading saved dispatch…' : 'Comparing three plans…');
  const depotAddress = address.value.trim();
  try {
    const data = await comparisonRequest('/api/workspace/compare', saved ? {source: 'saved'} : {
      source: 'draft', ...draft, depot: depot(), depot_address: depotAddress,
      max_shift_minutes: byId('shift-limit').valueAsNumber,
      hourly_cost: byId('comparison-hourly').valueAsNumber,
      fuel_price: byId('comparison-fuel').valueAsNumber,
    });
    result = data;
    if (data.inputs) {
      applySettings(data.inputs);
      draft.fleet = data.inputs.fleet;
      draft.orders = data.inputs.orders;
      showDraft();
    }
    resultDepotAddress = address.value.trim();
    byId('comparison-results').hidden = false;
    status((data.reused ? 'Saved Workspace plan · no re-optimization · ' : '') + data.order_count + ' orders · ' + data.vehicle_count + ' vehicles compared.');
    byId('comparison-source').textContent = data.legacy ? 'Original plan · rebuilt baselines' : data.routing_source === 'osrm'
      ? 'Shared OSRM road matrix' : data.routing_source === 'estimate'
        ? 'Shared estimated travel matrix' : 'OSRM unavailable · shared estimated travel matrix';
    selectMethod(data.plans.ortools.error ? 'manual' : 'ortools');
  } catch (error) {
    status(error.name === 'TimeoutError' ? 'The comparison timed out. Try a smaller dataset.' : error.message, true);
  } finally {
    setBusy(false);
  }
};

const methodButtons = [...document.querySelectorAll('[data-method]')];
methodButtons.forEach(button => {
  button.onclick = () => selectMethod(button.dataset.method);
});
byId('comparison-vehicle').onchange = drawMap;

function selectMethod(key) {
  method = key;
  const plan = result.plans[key];
  methodButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.method === key)));
  const normal = result.order_count - result.urgent_count;
  const cards = plan.error ? [['Plan unavailable', '—']] : [
    ['Orders on time', plan.assigned + ' / ' + result.order_count],
    ['Distance', distance(plan.distance_km)],
    ['Fleet time', fleetTime(plan.total_minutes)],
    ['Estimated fuel', money.format(plan.fuel_cost)],
    ['Urgent / normal on time', [
      result.urgent_count ? plan.urgent_served + '/' + result.urgent_count : 'N/A',
      normal ? (plan.assigned - plan.urgent_served) + '/' + normal : 'N/A',
    ].join(' · ')],
  ];
  byId('comparison-kpis').replaceChildren(...cards.map(([title, value]) => {
    const card = element('div', undefined, 'surface kpi');
    card.append(element('span', title), element('strong', value));
    return card;
  }));
  byId('comparison-map-title').textContent = methods[key] + ' routes';
  byId('comparison-map-insight').textContent = plan.error || explanations[key] + ' ' +
    plan.routes.length + ' vehicles used · ' + plan.unassigned.length + ' orders unassigned · Operating cost ' + money.format(plan.operating_cost) + ' · Fixed ' + money.format(plan.fixed_cost ?? 0);
  const selector = byId('comparison-vehicle');
  selector.replaceChildren(new Option('All routes', ''),
    ...(plan.routes || []).map((route, index) => new Option(
      route.vehicle + ' · ' + route.visits.length / 2 + ' orders', String(index))));
  selector.disabled = !plan.routes?.length;
  byId('why-plan').hidden = selector.disabled;
  byId('why-plan').onclick = () => explainPlan(plan, draft, Number(selector.value), methods[key]);
  showExclusions(plan);
  renderCharts();
  renderSummary();
  renderOptimality();
  drawMap();
}

function renderCharts() {
  const plans = result.plans;
  byId('comparison-charts').replaceChildren(...chartMetrics.map(([title, metric, format]) => {
    const max = Math.max(1, ...Object.values(plans).map(plan => plan[metric] || 0));
    const chart = element('article', undefined, 'surface comparison-chart');
    chart.append(element('h3', title));
    Object.entries(methods).forEach(([key, label]) => {
      const plan = plans[key];
      const row = element('div', undefined, 'comparison-chart-row' + (key === method ? ' selected' : ''));
      const caption = element('div', undefined, 'comparison-chart-label');
      caption.append(element('span', label), element('strong', plan.error ? 'Unavailable' : plan[metric] == null ? 'N/A' : format(plan[metric])));
      row.append(caption);
      if (!plan.error && plan[metric] != null) {
        const track = element('div', undefined, 'comparison-chart-track');
        const bar = element('span', undefined, 'comparison-chart-bar');
        track.setAttribute('aria-hidden', 'true');
        bar.style.width = plan[metric] / max * 100 + '%';
        track.append(bar);
        row.append(track);
      }
      chart.append(row);
    });
    return chart;
  }));
}

function renderSummary() {
  if (result.legacy) {
    byId('comparison-winner').textContent = 'Saved route retained. Baselines were calculated separately.';
    byId('comparison-savings').textContent = 'Dispatch again to compare costs on one shared matrix.';
    return;
  }
  const {winners, reason} = result.ranking;
  const labels = winners.map(key => methods[key]).join(' and ');
  const explanations = {
    coverage: 'served the most urgent orders, with total on-time orders as the next criterion.',
    operating_cost: 'had the lowest estimated operating cost among the top plans serving the same orders.',
    distance_km: 'had the shortest distance after operating cost was tied.',
    total_minutes: 'had the lowest fleet time after operating cost and distance were tied.',
    tie: 'tied across the ranking metrics.',
    different_orders: 'tied on coverage counts with different orders served. The cost ranking is inconclusive.',
  };
  byId('comparison-winner').textContent = winners.length
    ? labels + ' ' + explanations[reason] : 'No method served an order.';
  const active = result.plans[method];
  const savings = byId('comparison-savings');
  if (active.error || method === 'manual') {
    savings.textContent = active.error || 'Manual Baseline is the reference.';
    return;
  }
  if (!active.same_orders_as_manual) {
    savings.textContent = methods[method] + ' served a different set of orders from Manual Baseline. The chart compares totals, and savings require the same orders.';
    return;
  }
  const manual = result.plans.manual;
  const fields = [
    ['operating_cost', value => money.format(value) + ' operating cost'], ['distance_km', distance], ['total_minutes', fleetTime], ['fuel_cost', value => money.format(value)],
  ];
  const changes = fields.map(([field, format]) => {
    const delta = Number((active[field] - manual[field]).toFixed(2));
    return format(Math.abs(delta)) + (delta < 0 ? ' less' : delta > 0 ? ' more' : ' difference');
  });
  savings.textContent = methods[method] + ' vs. Manual Baseline · ' + changes.join(' · ') + '.';
}

function renderOptimality() {
  const info = result?.optimality;
  if (!info) return;
  const certified = info.status === 'certified';
  byId('optimality-badge').textContent = certified ? 'CERTIFIED' : info.status === 'best_found' ? 'TIME-BOUNDED' : 'UNAVAILABLE';
  byId('optimality-status').textContent = info.label;
  byId('optimality-method').textContent = info.method || 'The selected instance could not be solved.';
  byId('optimality-gap').textContent = info.gap == null ? 'Not certified' : number.format(info.gap) + '%';
  byId('optimality-note').textContent = certified ? 'Every feasible assignment was enumerated for this small instance.' : info.status === 'best_found' ? 'A global optimum cannot be proven for this large instance within a practical demo time.' : 'Review the solver exclusions before comparing results.';
  const benchmark = info.benchmark;
  if (benchmark) {
    byId('benchmark-name').textContent = benchmark.name;
    byId('benchmark-routeplan').textContent = number.format(benchmark.routeplan);
    byId('benchmark-optimum').textContent = number.format(benchmark.global_optimum);
    byId('benchmark-gap').textContent = number.format(benchmark.gap) + '%';
    byId('benchmark-result').textContent = benchmark.result;
  }
}

async function drawMap() {
  const epoch = ++redraw;
  mapController?.abort();
  const plan = result.plans[method];
  const status = byId('comparison-map-status');
  const selection = byId('comparison-vehicle').value;
  status.textContent = 'Loading map…';
  try {
    mapPromise ??= createWorkspaceMap(byId('egypt-map'), byId('map-credit'), () => {});
    const map = await mapPromise;
    if (epoch !== redraw) return;
    map.clear();
    const routes = plan.routes || [];
    if (!routes.length) {
      map.fit([]);
      status.textContent = plan.error ? 'The selected method could not produce a plan.' : 'No routes to show.';
      return;
    }
    const selected = selection === '' ? null : routes[Number(selection)];
    const visible = selected ? [selected] : routes;
    const depot = visible[0].depot;
    const points = [depot, ...visible.flatMap(route => route.visits.map(visit => visit.point))];
    map.pin(depot, 'D', resultDepotAddress || 'Fleet depot', null, true);
    map.fit(points);
    mapController = new AbortController();
    await drawFleetPaths(map, visible, selected, Number(selection), status, mapController);
  } catch {
    if (epoch === redraw) status.textContent = 'The map could not load. The comparison metrics are available above.';
  }
}
