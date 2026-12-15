'use strict';

const cairoDay = () => new Intl.DateTimeFormat('sv-SE', {timeZone: 'Africa/Cairo'}).format(new Date());

function setVehicleDefaults(form) {
  const {dataset} = form.elements.type.selectedOptions[0];
  form.elements.capacity.value = dataset.capacity;
  form.elements.max_weight_kg.value = dataset.weight;
  form.elements.consumption.value = dataset.consumption;
}

function readOrderEditor(form) {
  const data = Object.fromEntries(new FormData(form));
  const timeAt = field => data[field + '_date'] + 'T' + data[field];
  for (const kind of ['pickup', 'delivery']) {
    if (timeAt(kind + '_end') < timeAt(kind + '_start')) {
      throw new Error('The ' + kind + ' window ends before it starts.');
    }
    data[kind] = [Number(data[kind + '_lat']), Number(data[kind + '_lng'])];
    delete data[kind + '_lat'];
    delete data[kind + '_lng'];
  }
  if (timeAt('delivery_end') < timeAt('pickup_start')) {
    throw new Error('The delivery window closes before pickup can start.');
  }
  return data;
}

function bindEgyptAddressSearch(button, address, list, select, isCurrent = () => true, version = () => undefined) {
  button.onclick = async () => {
    const requestVersion = version();
    const query = address.value.trim();
    list.hidden = false;
    list.textContent = query ? 'Searching Egypt…' : 'Enter a street or area first.';
    if (!query) return;
    button.disabled = true;
    try {
      const response = await fetch('https://nominatim.openstreetmap.org/search?' +
        new URLSearchParams({q: query, countrycodes: 'eg', format: 'jsonv2', limit: '4'}),
        {signal: AbortSignal.timeout(6000)});
      if (!response.ok) throw new Error('Address search is unavailable. You can enter coordinates.');
      const matches = await response.json();
      if (!isCurrent(requestVersion) || address.value.trim() !== query) return;
      list.replaceChildren(...matches.map(match => {
        const option = document.createElement('button');
        option.type = 'button';
        option.textContent = match.display_name;
        option.onclick = () => {
          select(match);
          list.hidden = true;
        };
        return option;
      }));
      if (!matches.length) list.textContent = 'No matches in Egypt. You can enter coordinates.';
    } catch (error) {
      if (isCurrent(requestVersion) && address.value.trim() === query) {
        list.textContent = error.name === 'TimeoutError' ? 'Address search timed out.' : error.message;
      }
    } finally {
      button.disabled = false;
    }
  };
  address.addEventListener('input', () => { list.hidden = true; });
}

function showExclusions(plan) {
  const box = document.getElementById('exclusions');
  const rows = plan?.exclusions ?? (plan?.unassigned || []).map(order => ({order, reason: 'Saved without diagnostics.'}));
  box.hidden = !rows.length;
  box.querySelector('summary').textContent = rows.length + ' unassigned · Review reasons';
  box.querySelector('ul').replaceChildren(...rows.map(row => {
    const item = document.createElement('li');
    item.textContent = row.order + ' — ' + row.reason;
    return item;
  }));
}

function renderClearButtons(draft, scope, blocked, onChange) {
  for (const [key, noun] of [['fleet', 'vehicle'], ['orders', 'order']]) {
    const button = document.getElementById('clear-' + key);
    button.hidden = !draft[key].length;
    button.onclick = () => {
      const count = draft[key].length;
      if (!count || blocked()) return;
      const items = count + ' ' + noun + (count === 1 ? '' : 's');
      if (!window.confirm('Delete all ' + items + ' from this ' + scope + '?')) return;
      draft[key] = [];
      onChange();
    };
  }
}

const clock = minutes => typeof minutes === 'string' ? minutes : [
  Math.floor(minutes / 60), minutes % 60,
].map(value => String(value).padStart(2, '0')).join(':');
const scheduleTime = (value, route) => {
  if (!route.start_date) return clock(value);
  const day = new Date(route.start_date + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() + Math.floor(value / 1440));
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric',
  }).format(day) + ' ' + clock(value % 1440);
};

function explainPlan(plan, draft, index, method) {
  const dialog = document.getElementById('route-reasons');
  const vehicles = document.getElementById('reason-vehicle');
  const orders = document.getElementById('reason-order');
  const facts = document.getElementById('reason-facts');
  const currency = new Intl.NumberFormat('en-EG', {style: 'currency', currency: 'EGP'});
  const egp = value => currency.format(value);
  const kg = value => Math.round(value * 1000) / 1000;
  function section(title, ...lines) {
    const block = document.createElement('section');
    const heading = document.createElement('strong');
    heading.textContent = title;
    block.append(heading);
    for (const text of lines) {
      const line = document.createElement('p');
      line.textContent = text;
      block.append(line);
    }
    facts.append(block);
  }
  function selectVehicle() {
    const route = plan.routes[vehicles.selectedIndex];
    const vehicle = draft.fleet[route.fleet_index] || draft.fleet.find(v =>
      v.name === route.vehicle && v.driver_email === route.driver_email);
    const drops = route.visits.filter(v => v.kind === 'delivery');
    orders.replaceChildren(...drops.map((v, i) => new Option((i+1) + '. ' + v.order + ' · ' + v.priority, v.order_index)));
    document.getElementById('reason-summary').textContent = method + ' · ' + drops.length +
      ' orders · ' + (route.meters / 1000).toFixed(2) + ' km · ' + route.minutes + ' min' +
      (route.routing_source === 'osrm' ? ' · Road matrix' : ' · Estimated travel');
    orders.onchange = () => {
      facts.replaceChildren();
      const drop = drops[orders.selectedIndex];
      const id = drop.order_index;
      let count = 0, grams = 0;
      const pickup = route.visits.find(visit => {
        const sign = visit.kind === 'pickup' ? 1 : -1;
        count += sign * visit.parcels;
        grams += sign * Math.round(draft.orders[visit.order_index].weight_kg * 1000);
        return visit.kind === 'pickup' && visit.order_index === id;
      });
      const order = draft.orders[id];
      section('Load after pickup',
        order.parcels + (order.parcels === 1 ? ' parcel · ' : ' parcels · ') + order.weight_kg + ' kg added at stop ' + (route.visits.indexOf(pickup)+1) + '.',
        count + ' of ' + route.capacity + ' parcels on board · ' + kg(grams/1000) + ' kg' +
        (vehicle ? ' of ' + vehicle.max_weight_kg + ' kg' : '') + '.',
        'Remaining capacity · ' + (route.capacity-count) + ' parcel slots' +
        (vehicle ? ' · ' + kg(vehicle.max_weight_kg-grams/1000) + ' kg' : ''));
      section('Schedule',
        'Pickup ' + scheduleTime(pickup.time, route) + ' · ' + (pickup.closes-pickup.time) + ' min before pickup closes.',
        'Delivery ' + scheduleTime(drop.time, route) + ' · deadline ' + scheduleTime(drop.closes, route) +
        ' · ' + (drop.closes-drop.time) + ' min to spare.');
      const alt = plan.alternatives?.[id];
      if (alt) {
        const lines = [alt.feasible + ' of ' + alt.checked + ' other vehicles had a feasible move in this check.'];
        if (alt.feasible) {
          const diff = (value, unit) => value === 0 ? 'same ' + unit :
            (unit === 'cost' ? egp(Math.abs(value)) : (Math.abs(value)/1000).toFixed(3) + ' km') +
            (value > 0 ? ' more' : ' less');
          lines.push('Lowest-cost move tested to ' + alt.vehicle + ' · ' + diff(alt.cost_delta, 'cost') +
                     ' · ' + diff(alt.meters_delta, 'distance') + ' across both routes.');
          if (alt.cost_delta < 0) lines.push('This move could reduce the planned cost. The saved plan is unchanged.');
        }
        lines.push('Tested consecutive pickup and delivery at up to three positions per vehicle, keeping other stops in order. Other arrangements may work.');
        section('What if another vehicle took it?', ...lines);
      } else {
        section('Assignment context', method === 'Manual Baseline' ? 'Input order, first feasible vehicle.' :
          method === 'Nearest Feasible' ? 'Closest feasible pickup on the earliest eligible day for the next available vehicle.' :
          draft.fleet.length === 1 ? 'Only one vehicle was in this plan.' :
          'No transfer check was recorded for this order. The optimizer prioritizes urgent orders, coverage and operating cost.');
      }
      if (route.time_cost != null) section('Whole route · ' + egp(route.cost + route.time_cost + (route.fixed_cost || 0)),
        'Fuel ' + egp(route.cost) + ' · Time ' + egp(route.time_cost) + ' · Fixed ' + egp(route.fixed_cost || 0));
    };
    orders.onchange();
  }
  vehicles.replaceChildren(...plan.routes.map((r,i) => new Option(r.vehicle + (r.driver ? ' · ' + r.driver : ''), i)));
  vehicles.selectedIndex = index;
  vehicles.onchange = selectVehicle;
  selectVehicle();
  dialog.showModal();
  dialog.scrollTop = 0;
}
