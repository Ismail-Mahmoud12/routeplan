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
