'use strict';

async function loadChallenge() {
  const byId = id => document.getElementById(id);
  const response = await fetch('/static/hue.json');
  if (!response.ok) throw Error('Plan unavailable');
  const plan = await response.json();
  const routes = plan.routes;
  const stops = routes.flatMap((route,i) => route.visits.filter(v=>v.kind==='delivery')
    .map(v=>({visit:v, i, button:document.createElement('button')}))).sort((a,b)=>a.visit.time-b.visit.time);
  const campus = stops.find(s=>s.visit.order==='Horus University');
  const campusPoint = campus.visit.point;
  // Playback stops at the road access point, not the center of a building or port.
  for (const route of routes) {
    route.depot = route.roads[0][0];
    route.visits.forEach((visit,i)=>{ visit.point = route.roads[i].at(-1); });
  }
  for (const {i,visit,button} of stops) {
    const time = document.createElement('small');
    time.textContent = clock(visit.time) + ' · ' + routes[i].vehicle;
    const name = document.createElement('strong');
    name.textContent = visit.order;
    button.style.setProperty('--route', colors[i]);
    const state = document.createElement('span');
    button.append(time,name,state);
    byId('hue-stops').append(button);
  }
  byId('demo-cost').textContent = plan.distance_km + ' km · EGP ' + plan.operating_cost.toFixed(2) + ' estimated operating cost';
  byId('demo-loading').hidden = true;
  byId('playback').hidden = byId('local-itinerary').hidden = false;
  const start = byId('start-demo');
  let lastMinute;
  openPlayback(routes,Promise.resolve(),{
    campus: campusPoint,
    bind(jump) {
      function showAt(i,time) {
        jump(i,time);
        byId('sim-map').scrollIntoView({block:'center',behavior:'smooth'});
      }
      byId('campus').onclick = () => showAt(campus.i,campus.visit.time);
      byId('campus').disabled = start.disabled = false;
      start.onclick = () => {
        byId('sim-all').click();
        byId('sim-reset').click();
        byId('sim-speed').value = 'demo';
        byId('sim-play').click();
        byId('playback').scrollIntoView({block:'nearest'});
      };
      stops.forEach(({button,i,visit})=>{ button.onclick=()=>showAt(i,visit.time); });
    },
    update(now) {
      if (lastMinute === Math.floor(now)) return;
      lastMinute = Math.floor(now);
      for (const {button,visit} of stops) {
        const done = now >= visit.time+5;
        button.dataset.done = String(done);
        button.lastChild.textContent = done ? '✓ Delivered' : now >= visit.time ? 'Delivering' :
          visit.priority === 'urgent' ? 'Urgent' : 'Scheduled';
      }
    },
  });
}
loadChallenge().catch(()=>{
  document.getElementById('demo-loading').hidden=false;
  document.getElementById('demo-loading').textContent='Could not load the demo. Refresh to retry.';
});
