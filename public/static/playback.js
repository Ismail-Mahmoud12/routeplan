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

  return function open(routes, ready) {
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
      const dot = document.createElement('i');
      dot.className = 'vehicle-dot';
      dot.style.background = hue;
      name.append(dot, (i+1) + ' · ' + route.vehicle);
      const label = document.createElement('small');
      const progress = document.createElement('progress');
      progress.max = route.visits.length/2;
      progress.setAttribute('aria-label', 'Deliveries by '+route.vehicle);
      button.append(name, label, progress);
      button.onclick = () => { focus = focus===i ? -1 : i; draw(); };
      const geometry = cache.get(route);
      if (geometry) loaded++;
      const paths = points.slice(1).map((p,j) => track([points[j],p]));
      return {button, label, progress, hue, route, points, geometry, paths};
    });
    get('list').replaceChildren(...items.map(item=>item.button));
    get('note').textContent = 'Simulated positions only. No GPS updates or delivery confirmations are sent. ' +
      (routes.every(r=>r.leg_minutes) ? 'Includes planned travel, waiting and five minutes per stop.' :
        'Travel between scheduled stops is interpolated for this older plan.');
    function paint() {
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
        item.move = map.movingPin(route.depot,i+1,route.vehicle,hue);
      });
      if (map) {
        map.pin(routes[0].depot,'D','Depot',null,true);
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
    get('close').onclick = () => dialog.close();
    dialog.onclose = () => {
      pause();
      controller.abort();
      map?.clear();
    };
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { pause(); paint(); }
    }, {signal:controller.signal});
    get('status').textContent = 'Preparing map…';
    dialog.showModal();
    dialog.scrollTop = 0;
    draw();

    async function load() {
      await ready;
      if (controller.signal.aborted) return;
      const container = get('map');
      container.dataset.googleMapsKey = document.getElementById('egypt-map').dataset.mapProvider === 'google'
        ? document.getElementById('egypt-map').dataset.googleMapsKey : '';
      mapPromise ??= createWorkspaceMap(container,get('credit'),()=>{});
      map = await mapPromise;
      if (controller.signal.aborted) return;
      draw();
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
})();
