'use strict';

// The simulation owns only a clock, derived counters and its own map layers.
const openPlayback = (() => {
  const cache = new WeakMap();
  let mapPromise;
  const get = id => document.getElementById('sim-' + id);
  const stops = route => [route.depot, ...route.visits.map(v => v.point), route.depot];

  function track(points) {
    const lengths = [0];
    for (let i=1; i<points.length; i++) {
      const [lat, lng] = points[i], [a,b] = points[i-1];
      lengths.push(lengths[i-1] + Math.hypot(lat-a, (lng-b)*Math.cos(lat*Math.PI/180)));
    }
    return fraction => {
      const d = fraction * lengths[lengths.length-1];
      let lo = 0, hi = lengths.length-1;
      while (hi-lo > 1) {
        const mid = (lo+hi) >> 1;
        if (lengths[mid] < d) lo = mid;
        else hi = mid;
      }
      const t = (d-lengths[lo]) / (lengths[hi]-lengths[lo] || 1);
      return points[lo].map((x,i) => x + t*(points[hi][i]-x));
    };
  }

  async function roads(route, signal) {
    const points = stops(route);
    const legs = [];
    for (let i=0; i<points.length-1; i+=29) {
      const batch = points.slice(i,i+30);
      const coords = batch.map(([lat,lng]) => lng.toFixed(6)+','+lat.toFixed(6)).join(';');
      const response = await fetch(document.body.dataset.osrm + '/route/v1/driving/' + coords +
        '?steps=true&geometries=geojson&overview=false', {signal});
      if (!response.ok) throw Error('Road geometry unavailable');
      const result = (await response.json()).routes?.[0]?.legs;
      if (result?.length !== batch.length-1) throw Error('Incomplete route');
      result.forEach((leg,j) => {
        const line = leg.steps.flatMap(step => step.geometry.coordinates.map(([x,y]) => [y,x]));
        if (!line.length || line.some(p => !p.every(Number.isFinite))) throw Error('Invalid geometry');
        legs.push([batch[j], ...line, batch[j+1]]);
      });
    }
    return {paths: legs.map(track), line: legs.flat()};
  }

  function snapshot(route, paths, now) {
    let from = route.starts_at, picked = 0, delivered = 0;
    const at = (point, label) => ({point, label, picked, delivered});
    if (now < from) return at(route.depot, 'Scheduled');
    for (let i=0; i<=route.visits.length; i++) {
      const stop = route.visits[i];
      const time = stop ? stop.time : route.ends_at;
      const travel = Math.min(time-from, route.leg_minutes?.[i] ?? time-from);
      const next = stop ? stop.order : 'depot';
      if (now < from + travel) return at(paths[i]((now-from)/travel), 'Driving to ' + next);
      if (!stop) return at(route.depot, 'Returned');
      if (now < time) return at(stop.point, 'Waiting · ' + next);
      from = time + 5;
      if (now < from) return at(stop.point, (stop.kind === 'pickup' ? 'Picking up · ' : 'Delivering · ') + next);
      if (stop.kind === 'pickup') picked++;
      else delivered++;
    }
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = {snapshot, track};

  function open(routes, ready, demo = null) {
    const dialog = document.getElementById('playback');
    if (dialog.open) return;
    const start = Math.min(...routes.map(r => r.starts_at));
    const end = Math.max(...routes.map(r => r.ends_at));
    const deliveries = routes.flatMap(r => r.visits.filter(v => v.kind==='delivery').map(v => v.time+5)).sort((a,b)=>a-b);
    const controller = new AbortController();
    const slider = get('time');
    slider.min = start;
    slider.max = end;
    get('speed').value = 'demo';
    let map, frame, last, playing = false, now = start, focus = -1, loaded = 0;
    const items = routes.map((route,i) => {
      const points = stops(route);
      const hue = colors[i%colors.length];
      const button = document.createElement('button');
      const name = document.createElement('span');
      const icon = document.createElement('img');
      icon.src = vehicleIcon(route.type,hue);
      icon.alt = route.type;
      name.append(icon, (i+1) + ' · ' + route.vehicle);
      const label = document.createElement('small');
      const progress = document.createElement('progress');
      progress.max = route.visits.length/2;
      progress.setAttribute('aria-label', 'Deliveries by '+route.vehicle);
      button.append(name, label, progress);
      button.onclick = () => { focus = focus===i ? -1 : i; draw(); };
      const geometry = demo ? {paths: route.roads.map(track), line: route.roads.flat()} : cache.get(route);
      if (geometry) loaded++;
      const paths = points.slice(1).map((p,j) => track([points[j],p]));
      return {button, label, progress, hue, route, points, geometry, paths, pin: vehicleIcon(route.type,hue,i+1)};
    });
    get('list').replaceChildren(...items.map(item=>item.button));
    get('note').textContent = 'Simulated positions only. No GPS updates or delivery confirmations are sent. ' +
      (routes.every(r=>r.leg_minutes) ? 'Includes planned travel, waiting and five minutes per stop.' :
        'Travel between scheduled stops is interpolated for this older plan.');
    function paint() {
      demo?.update(now);
      let picked = 0, delivered = 0, active = 0;
      for (const item of items) {
        const {route,geometry,paths,move,label,progress} = item;
        const snap = snapshot(route,geometry?.paths || paths,now);
        picked += snap.picked;
        delivered += snap.delivered;
        if (now >= route.starts_at && now < route.ends_at) active++;
        if (move) move(snap.point);
        const text = snap.delivered + '/' + progress.max + ' · ' + snap.label;
        if (label.textContent !== text) {
          label.textContent = text;
          progress.value = snap.delivered;
        }
      }
      slider.value = now;
      const clock = scheduleTime(Math.floor(now), routes[0]);
      slider.setAttribute('aria-valuetext',clock);
      get('clock').textContent = clock;
      get('active').textContent = active + ' / ' + items.length;
      get('pickups').textContent = picked + ' / ' + deliveries.length;
      get('drops').textContent = delivered + ' / ' + deliveries.length;
      get('next').disabled = now >= end;
      get('play').textContent = playing ? 'Pause' : now >= end ? 'Replay' : 'Play';
    }
    function draw() {
      map?.clear();
      const bounds = [];
      items.forEach((item,i) => {
        item.button.setAttribute('aria-pressed',String(focus===i));
        item.move = null;
        if (!map || (focus>=0 && focus!==i)) return;
        const {points,geometry,hue,route} = item;
        bounds.push(...points);
        item.removeLine = map.path(geometry?.line || points,hue,!geometry);
        if (focus===i) route.visits.forEach((v,j)=>map.pin(v.point,j+1,v.kind+' · '+v.order,hue));
        item.move = map.movingPin(route.depot,item.pin,route.vehicle);
      });
      if (map) {
        map.pin(routes[0].depot,'D','Depot',null,true);
        if (demo) map.landmark(demo.campus, 'HUE');
        map.fit(bounds);
      }
      paint();
    }
    function pause() {
      playing = false;
      cancelAnimationFrame(frame);
    }
    function tick(t) {
      if (!playing) return;
      const speed = get('speed').value;
      const rate = speed==='demo' ? end-start : Number(speed);
      now = Math.min(end,now + Math.max(0,t-last)*rate/60000);
      last = t;
      if (now >= end) pause();
      paint();
      if (playing) frame = requestAnimationFrame(tick);
    }
    get('play').onclick = () => {
      if (playing) pause();
      else {
        if (now >= end) now = start;
        playing = true;
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
      paint();
    };
    get('reset').onclick = () => { pause(); now=start; paint(); };
    get('next').onclick = () => { pause(); now=deliveries.find(t=>t>now) ?? end; paint(); };
    slider.oninput = () => { now = slider.valueAsNumber; last=performance.now(); paint(); };
    get('all').onclick = () => { focus=-1; draw(); };
    if (demo) {
      demo.bind((i, time) => {
        pause();
        now = time;
        focus = i;
        draw();
      });
    } else get('close').onclick = () => dialog.close();
    dialog.onclose = () => {
      pause();
      controller.abort();
      map?.clear();
    };
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { pause(); paint(); }
    }, {signal:controller.signal});
    get('status').textContent = 'Preparing map…';
    if (!demo) dialog.showModal();
    dialog.scrollTop = 0;
    draw();

    async function load() {
      await ready;
      if (controller.signal.aborted) return;
      const container = get('map');
      if (!demo) container.dataset.googleMapsKey = document.getElementById('egypt-map').dataset.mapProvider === 'google'
        ? document.getElementById('egypt-map').dataset.googleMapsKey : '';
      mapPromise ??= createWorkspaceMap(container,get('credit'),()=>{});
      map = await mapPromise;
      if (controller.signal.aborted) return;
      draw();
      if (demo) {
        get('status').textContent = 'OSRM road paths · © OpenStreetMap contributors';
        return;
      }
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(18000)]);
      const status = (pending = true) => {
        get('status').textContent = (pending && loaded < items.length ? 'Loading · ' : '') + loaded + '/' + items.length + ' road routes · OSRM' +
          (loaded < items.length ? ' · Dashed paths are estimates' : '');
      };
      status();
      let next = 0;
      async function worker() {
        while (next<items.length && !signal.aborted) {
          const i = next++, item = items[i];
          if (item.geometry) continue;
          let geometry;
          try { geometry = await roads(item.route,signal); }
          catch { continue; }
          if (controller.signal.aborted) return;
          cache.set(item.route,geometry);
          item.geometry = geometry;
          loaded++;
          status();
          if (focus===-1 || focus===i) {
            item.removeLine?.();
            item.removeLine = map.path(geometry.line,item.hue,false);
          }
        }
      }
      await Promise.all([worker(),worker()]);
      if (!controller.signal.aborted) { status(false); paint(); }
    }
    load().catch(() => {
      if (!controller.signal.aborted) get('status').textContent='Map unavailable. Timeline and vehicle progress still work.';
    });
  };
  return Object.assign(open, {snapshot, track});
})();

// Render once per route. Both map engines move the same local SVG.
function vehicleIcon(type, hue, number) {
  const shapes = {
    motorcycle: 'M6 23H18L21 27H29L34 21H39L35 15H31V12H38L47 31L43 33L39 25L31 36H20L14 30H6Z M4 11H18V22H4Z',
    van: 'M3 34V15Q3 10 8 10H33Q36 10 38 13L45 23L50 26V34Z',
    pickup: 'M2 34V21H22V13H35L42 23L51 25V34Z',
    truck: 'M2 34V6H32V34Z M34 34V14H44L52 25V34Z',
    car: 'M3 34V25L10 22L17 14H33L42 23L51 26V34Z',
  };
  const details = {
    motorcycle: '<path d="M7 15h8v3H7zM15 35l9-5h6" fill="white" stroke="white" stroke-width="2"/>',
    van: '<path d="M29 14h6l6 9H29zM8 15h16v8H8z" fill="#dbf4ff"/><path d="M6 27h18" stroke="white" stroke-width="2"/>',
    pickup: '<path d="M26 16h7l5 7H26z" fill="#dbf4ff"/><path d="M5 25h14" stroke="white" stroke-width="2"/>',
    truck: '<path d="M37 17h5l5 8H37z" fill="#dbf4ff"/><path d="M8 12v12m8-12v12m8-12v12" stroke="white" opacity=".6" stroke-width="2"/>',
    car: '<path d="M19 17h5v6H13zM27 17h5l6 6H27z" fill="#dbf4ff"/>',
  };
  const key = Object.hasOwn(shapes,type) ? type : 'car';
  const wheels = key === 'truck' ? [10,23,43] : key === 'motorcycle' ? [12,45] : [12,41];
  const radius = key === 'motorcycle' ? 8 : 6;
  const body = '<path d="'+shapes[key]+'"/>';
  const tires = wheels.map(x=>'<circle cx="'+x+'" cy="34" r="'+radius+'"/>').join('');
  const hubs = wheels.map(x=>'<circle cx="'+x+'" cy="34" r="'+(radius-3)+'"/>').join('');
  const badge = number ? `<rect x="38" y="0.9" width="25" height="18" rx="8" fill="#101923" stroke="white" stroke-width="1.8"/>
    <text x="50.5" y="14" text-anchor="middle" font-family="Arial,sans-serif" font-size="${number>99?10:13}" font-weight="700" fill="white">${Number(number)}</text>` : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="52" height="39" viewBox="0 0 64 48" stroke-linejoin="round">
    <g transform="translate(2 2)">
      <ellipse cx="26" cy="40" rx="24" ry="4" fill="#101923" opacity=".18"/>
      <g stroke="white" stroke-width="6" fill="white">${body}${tires}</g>
      <g fill="${hue}" stroke="#101923" stroke-width="1.8">${body}</g>
      ${details[key]}
      <g fill="#101923">${tires}</g><g fill="white">${hubs}</g>
    </g>${badge}</svg>`;
  return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);
}
