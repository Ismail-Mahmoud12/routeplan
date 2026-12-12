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
  ortools: 'Searches for shorter routes across the entire fleet.',
};
const colors = ['#2468d8', '#00836f', '#7446b4', '#a04c13', '#aa3864', '#067c9b'];
const number = new Intl.NumberFormat('en-EG', {maximumFractionDigits: 2});
const money = new Intl.NumberFormat('en-EG', {style: 'currency', currency: 'EGP'});
const distance = value => number.format(value) + ' km';
const fleetTime = value => {
  const minutes = Math.round(value);
  return number.format(Math.floor(minutes / 60)) + 'h ' + minutes % 60 + 'm';
};
const amount = value => number.format(value);
const chartMetrics = [
  ['Orders on time', 'assigned', amount],
  ['Urgent on time', 'urgent_served', amount],
  ['Distance', 'distance_km', distance],
  ['Fleet time', 'total_minutes', fleetTime],
  ['Estimated fuel', 'fuel_cost', value => money.format(value)],
];

let result;
let method = 'manual';
let mapPromise;
let mapController;
let redraw = 0;
const geometryCache = new WeakMap();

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

const dataset = byId('dataset');
const files = [byId('comparison-orders'), byId('comparison-fleet')];
dataset.onchange = () => {
  const upload = dataset.value === 'csv';
  byId('upload-fields').hidden = !upload;
  files.forEach(field => { field.required = upload; });
};

byId('compare-form').onsubmit = async event => {
  event.preventDefault();
  const button = byId('run-compare');
  if (button.disabled) return;
  button.disabled = dataset.disabled = true;
  const source = dataset.value;
  status('Comparing three plans…');
  try {
    const payload = {source};
    if (source === 'csv') {
      const [orders, fleet] = await Promise.all(files.map(field => field.files[0].text()));
      const [lat, lng, fuel] = ['comparison-lat', 'comparison-lng', 'comparison-fuel']
        .map(id => byId(id).valueAsNumber);
      if (![lat, lng, fuel].every(Number.isFinite)) throw new Error('Enter valid depot coordinates and fuel price.');
      Object.assign(payload, {orders, fleet, depot: [lat, lng], fuel_price: fuel});
    }
    const response = await fetch('/api/workspace/compare', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-CSRF-Token': document.body.dataset.csrf},
      body: JSON.stringify(payload), signal: AbortSignal.timeout(45000),
    });
    if (response.status === 401) {
      location.assign('/sign-in');
      return;
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The comparison could not run.');
    result = data;
    byId('comparison-results').hidden = false;
    const setName = dataset.selectedOptions[0].textContent.trim();
    status(setName + ' · ' + data.order_count + ' orders · ' + data.vehicle_count + ' vehicles compared.');
    byId('comparison-source').textContent = data.routing_source === 'osrm'
      ? 'Shared OSRM road matrix' : data.routing_source === 'estimate'
        ? 'Shared estimated travel matrix' : 'OSRM unavailable · shared estimated travel matrix';
    selectMethod(data.plans.ortools.error ? 'manual' : 'ortools');
  } catch (error) {
    status(error.name === 'TimeoutError' ? 'The comparison timed out. Try a smaller dataset.' : error.message, true);
  } finally {
    button.disabled = dataset.disabled = false;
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
    plan.routes.length + ' vehicles used · ' + plan.unassigned.length + ' orders unassigned.';
  const selector = byId('comparison-vehicle');
  selector.replaceChildren(new Option('All routes', ''),
    ...(plan.routes || []).map((route, index) => new Option(
      route.vehicle + ' · ' + route.visits.length / 2 + ' orders', String(index))));
  selector.disabled = !plan.routes?.length;
  renderCharts();
  renderSummary();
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
      caption.append(element('span', label), element('strong', plan.error ? 'Unavailable' : format(plan[metric])));
      row.append(caption);
      if (!plan.error) {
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
  const {winners, reason} = result.ranking;
  const labels = winners.map(key => methods[key]).join(' and ');
  const explanations = {
    coverage: 'served the most urgent orders, with total on-time orders as the next criterion.',
    fuel_cost: 'had the lowest estimated fuel cost among the top plans serving the same orders.',
    distance_km: 'had the shortest distance after estimated fuel cost was tied.',
    total_minutes: 'had the lowest fleet time after estimated fuel cost and distance were tied.',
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
    ['distance_km', distance], ['total_minutes', fleetTime], ['fuel_cost', value => money.format(value)],
  ];
  const changes = fields.map(([field, format]) => {
    const delta = Number((active[field] - manual[field]).toFixed(2));
    return format(Math.abs(delta)) + (delta < 0 ? ' less' : delta > 0 ? ' more' : ' difference');
  });
  savings.textContent = methods[method] + ' vs. Manual Baseline · ' + changes.join(' · ') + '.';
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
    map.pin(depot, 'D', 'Fleet depot', null, true);
    map.fit(points);
    const outline = route => [route.depot, ...route.visits.map(visit => visit.point), route.depot];
    if (!selected) {
      visible.forEach((route, index) => map.path(outline(route), colors[index % colors.length], true));
      status.textContent = 'Fleet overview shows stop-to-stop links. Select a vehicle for street geometry.';
      return;
    }
    const hue = colors[Number(selection) % colors.length];
    selected.visits.forEach((visit, index) => map.pin(visit.point, index + 1,
      visit.order + ' · ' + visit.kind + (visit.address ? ' · ' + visit.address : ''), hue));
    status.textContent = 'Loading street geometry…';
    let geometry = geometryCache.get(selected);
    if (!geometry) {
      mapController = new AbortController();
      const signal = AbortSignal.any([mapController.signal, AbortSignal.timeout(10000)]);
      try {
        geometry = await fetchStreetGeometry(selected, signal, false);
        if (!geometry.segments.some(segment => segment.estimated)) geometryCache.set(selected, geometry);
      } catch {
        geometry = {segments: [{points: outline(selected), estimated: true}]};
      }
    }
    if (epoch !== redraw) return;
    geometry.segments.forEach(segment => map.path(segment.points, hue, segment.estimated));
    status.textContent = geometry.segments.some(segment => segment.estimated)
      ? 'Dashed links indicate unavailable street geometry.' : 'Street geometry from OSRM.';
  } catch {
    if (epoch === redraw) status.textContent = 'The map could not load. The comparison metrics are available above.';
  }
}
