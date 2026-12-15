'use strict';

function routeStatus(row, now, seconds, source) {
  const {route,done,last,connected} = row;
  const deliveries = route.visits.filter(v=>v.kind==='delivery');
  const confirmed = route.visits.slice(0,done).filter(v=>v.kind==='delivery');
  const urgent = visits => visits.filter(v=>v.priority==='urgent').length;
  const age = Math.max(0,Math.floor(seconds-last));
  const online = !!(last && connected && age<=30);
  const complete = done===route.visits.length;
  const next = route.visits[done];
  const issues = [];
  let signal = 'Plan only';
  if (source==='live') {
    signal = !connected ? 'Disconnected' : !last ? 'Waiting for GPS' :
      online ? 'Live' : age<=90 ? 'Stale GPS' : 'Offline';
    if (!complete && !online && now>=route.starts_at) issues.push(signal);
    if (last) signal += ' · '+(age<60 ? age+'s' : Math.floor(age/60)+'m')+' ago';
  }
  if (source==='demo') {
    signal = row.lost ? 'GPS offline · Last known position' : row.motion;
    if (row.lost) issues.push('Simulated signal loss · Check the driver’s phone connection');
  }
  if (source!=='plan' && next) {
    const pending = route.visits.slice(done);
    const late = pending.filter(v=>now>v.closes);
    const urgentSoon = pending.find(v=>v.priority==='urgent' && v.kind==='delivery' && v.closes>=now && v.closes-now<=15);
    if (late.length) issues.push(late.length+' unconfirmed past window · '+late[0].order);
    if (urgentSoon) issues.push('Urgent due within 15 min · '+urgentSoon.order);
  }
  return {signal,online,complete,next,issues,total:deliveries.length,count:confirmed.length,
    urgent:urgent(deliveries),urgentDone:urgent(confirmed)};
}

if (typeof module!=='undefined') module.exports={routeStatus};
else (() => {
  const id = name=>document.getElementById(name);
  const source = document.body.dataset.source;
  const demo = source==='demo';
  const report = text=>id('connection').textContent=text;
  const make = (tag,text)=>{const node=document.createElement(tag);node.textContent=text;return node;};
  const cairo = new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Cairo',year:'numeric',month:'2-digit',
    day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  function local(date) {
    const p = Object.fromEntries(cairo.formatToParts(date).map(x=>[x.type,x.value]));
    return {day:Date.UTC(+p.year,p.month-1,+p.day),min:+p.hour*60 + +p.minute};
  }
  let active=0, following=false, pairing, lastPosition, shownStep;
  function follow(value) {
    following=value;
    lastPosition=null;
    id('follow').setAttribute('aria-pressed',String(value));
    id('follow').textContent=value?'Stop following':'Follow driver';
  }
  function choose(i) {
    if (source!=='live') return;
    follow(false);
    active=i;
    id('trip-choice').value=String(i);
    shownStep=null;
    pairing?.close();
    pairing=null;
  }
  function trip(row,s) {
    const r=row.route;
    const done=row.done;
    const n=r.visits.length;
    id('trip-signal').textContent=(s.online?'✓ Traccar connected · ':'GPS · ')+s.signal;
    id('trip-signal').className=s.online?'good':'warn';
    id('follow').disabled=!row.point || !map;
    pairing?.update(row.pairNonce,s.online);
    if (shownStep===done) return;
    shownStep=done;
    id('trip-progress').max=n;
    id('trip-progress').value=done;
    id('trip-summary').textContent=done+'/'+n+' stops confirmed · '+s.count+'/'+s.total+' delivered';
    id('trip-next').textContent=s.next ? 'Next · '+s.next.kind+' · '+s.next.order+' · '+scheduleTime(s.next.time,r) :
      'All stops confirmed';
    id('trip-stops').replaceChildren(...r.visits.map((v,j)=>{
      const li=make('li',(j<done?'✓ ':j===done?'Next · ':'')+v.kind+' · '+v.order+' · '+scheduleTime(v.time,r));
      li.className=j<done?'good':j===done?'warn':'';
      return li;
    }));
  }
  if (source==='live') {
    id('trip-choice').onchange=()=>select(Number(id('trip-choice').value));
    id('follow').onclick=()=>{
      follow(!following);
      if (following) {
        move();
        id('ops-map').scrollIntoView({block:'center'});
      }
    };
    id('pair').onclick=async()=>{
      const row=rows[active];
      if (!row) return;
      id('pair').disabled=true;
      id('pair').textContent='Preparing…';
      try {
        const response=await fetch('/api/workspace/tracking',{method:'POST',
          headers:{'Content-Type':'application/json','X-CSRF-Token':document.body.dataset.csrf},
          body:JSON.stringify({action:'pair',id:row.id,route:row.route}),signal:AbortSignal.timeout(12000)});
        const data=await response.json();
        if (rows[active]!==row) return;
        if (!response.ok || !data.qr) throw Error();
        pairing=showTraccar(data,row.route.vehicle+' · '+row.route.driver);
      } catch {
        if (rows[active]===row) report('Could not create the pairing code. Refresh your dispatch and retry.');
      } finally {
        id('pair').disabled=false;
        id('pair').textContent='Pair Traccar';
      }
    };
  }
  let rows=[], focus=-1, map, mapReady, controller, release, refreshTimer, session=0;
  let playing=demo, minute=505, last=performance.now(), dirty=true, lastTick=-1;
  const color = i=>colors[i%colors.length];
  function select(i) {
    if (source==='live') {
      if (i>=0) choose(i);
      else follow(false);
    }
    focus=i;
    draw();
    paint();
    if (innerWidth<850) id('ops-map').scrollIntoView({block:'center'});
  }
  function draw() {
    if (!rows.length) return;
    id('view').textContent = focus<0 ? 'Fleet overview' : rows[focus].route.vehicle+' · '+rows[focus].route.driver;
    if (!map) return;
    controller?.abort();
    controller=new AbortController();
    map.clear();
    rows.forEach(row=>row.move=null);
    const visible = focus<0 ? rows : [rows[focus]];
    const routes=visible.map(x=>x.route);
    const bounds=routes.flatMap(r=>[r.depot,...r.visits.map(v=>v.point)]);
    for (const row of visible) if (row.point) bounds.push(row.point);
    map.pin(routes[0].depot,'D','Depot',null,true);
    if (demo) {
      for (const row of visible) map.path(row.route.roads.flat(),color(row.index),false);
      map.landmark([31.448589,31.657527],'HUE');
      id('roads').textContent='Simulated fleet · OSRM road paths';
    } else {
      drawFleetPaths(map,routes,focus<0?null:routes[0],focus,id('roads'),controller)
        .catch(()=>{if(rows.length) id('roads').textContent='Street paths unavailable';});
    }
    map.fit(bounds);
    lastPosition=null;
    move();
  }
  function move() {
    if (!map) return;
    const position=rows[active]?.point;
    if (following && position && position!==lastPosition) {
      map.follow(position);
      lastPosition=position;
    }
    for (const row of rows) {
      if (!row.point || (focus>=0 && focus!==row.index)) continue;
      if (row.move) row.move(row.point);
      else row.move=map.movingPin(row.point,vehicleIcon(row.route.type,color(row.index),row.index+1),row.route.driver);
    }
  }
  function prepare(row,i) {
    const r=row.route;
    Object.assign(row,{index:i,done:0,last:0,connected:false});
    if (demo) {
      r.depot=r.roads[0][0];
      r.visits.forEach((visit,j)=>{visit.point=r.roads[j].at(-1);});
      row.paths=r.roads.map(openPlayback.track);
    }
    if (row.topic) {
      try {
        const done=JSON.parse(localStorage.getItem('routeplan:stops:'+row.topic))?.progress?.done;
        if (Number.isInteger(done) && done>0 && done<=r.visits.length) row.done=done;
      } catch {}
    }
    if (source==='live') id('trip-choice').append(new Option(r.vehicle+' · '+r.driver,String(i)));
    row.keywords=[r.driver,r.vehicle,...r.visits.map(v=>v.order)].join(' ').toLowerCase();
    row.button=make('button','');
    row.button.style.setProperty('--hue',color(i));
    row.button.onclick=()=>select(i);
    row.progress=make('progress','');
    row.progress.max=r.visits.length;
    row.progress.setAttribute('aria-label','Confirmed stops');
    row.status=make('span','');
    row.next=make('span','');
    row.button.append(make('strong',(i+1)+' · '+r.vehicle+' / '+r.driver),row.status,row.progress,row.next);
    id('roster').append(row.button);
  }
  function simulate() {
    for (const row of rows) {
      const s=openPlayback.snapshot(row.route,row.paths,minute);
      if (!row.lost) row.point=s.point;
      row.motion=s.label; row.done=s.picked+s.delivered;
    }
    id('scrub').value=minute;
    move();
  }
  function paint() {
    if (!rows.length) return;
    const current=local(new Date());
    id('time').textContent=clock(demo?Math.floor(minute):current.min)+' · '+(demo?'Simulation':'Cairo');
    const totals=[rows.length,0,0,0,0];
    let count=0, priority=0, shown=0;
    const alerts=[];
    const filter=id('filter').value;
    const query=id('search').value.trim().toLowerCase();
    for (const row of rows) {
      const r=row.route;
      const day=r.start_date ? Date.parse(r.start_date+'T00:00:00Z') : row.created ? local(new Date(row.created)).day : current.day;
      const now=demo ? minute : current.min+(current.day-day)/60000;
      const s=routeStatus(row,now,Date.now()/1000,source);
      if (source==='live' && row.index===active) trip(row,s);
      totals[1]+=Number(demo ? !row.lost && minute>=r.starts_at && minute<r.ends_at : s.online);
      totals[2]+=s.count; totals[3]+=s.urgentDone;
      count+=s.total; priority+=s.urgent;
      if (s.issues.length) {
        totals[4]++;
        alerts.push([row.index,s.issues.join(' · ')]);
      }
      row.button.hidden=!row.keywords.includes(query) || (filter==='attention' && !s.issues.length) ||
        (filter==='done' && !s.complete) || (filter==='pending' && s.complete);
      if (!row.button.hidden) shown++;
      row.button.setAttribute('aria-pressed',String(row.index===focus));
      row.status.textContent=s.signal+' · '+(source==='plan'?s.total+' planned':s.count+'/'+s.total+' delivered');
      row.status.className=s.issues.length?'warn':s.online||s.complete?'good':'';
      row.progress.hidden=source==='plan';
      row.progress.value=row.done;
      row.next.textContent=s.next ? (source==='plan'?'First':'Next')+' · '+s.next.kind+' · '+s.next.order+
        ' · '+scheduleTime(s.next.time,r) : 'All stops confirmed';
    }
    id('none').hidden=!!shown;
    totals[2]+=' / '+count; totals[3]+=' / '+priority;
    if (source==='plan') totals.fill('N/A',1);
    totals.forEach((n,i)=>id('stat'+i).textContent=n);
    id('stat4').className=alerts.length?'warn':'';
    const key=JSON.stringify(alerts);
    if (id('alerts').dataset.key!==key) {
      id('alerts').dataset.key=key;
      id('alerts').replaceChildren(...alerts.map(([i,text])=>{
        const btn=make('button',rows[i].route.vehicle+' · '+rows[i].route.driver);
        btn.append(make('span',text));btn.onclick=()=>select(i);return btn;
      }));
      if (!alerts.length) id('alerts').append(make('p',source==='plan'?'Tracking unavailable in plan view.':'No active alerts.'));
    }
  }
  function clear() {
    if (source==='live') {
      choose(0);
      id('trip-choice').replaceChildren();
      id('trip-stops').replaceChildren();
    }
    release?.(); release=null;
    controller?.abort();map?.clear();
    rows=[];focus=-1;
    id('roster').replaceChildren();id('alerts').replaceChildren();delete id('alerts').dataset.key;
    id('board').hidden=true;
  }
  async function load(force=false) {
    const token=++session;
    clearTimeout(refreshTimer);
    try {
      const url=demo?'/static/hue.json':source==='live'?'/api/workspace/operations':'/api/workspace';
      const response=await fetch(url,{cache:'no-store',signal:AbortSignal.timeout(15000)});
      if (!response.ok) throw Error();
      const data=await response.json();
      if (token!==session) return;
      if (source==='plan' && data.account.role!=='company') throw Error();
      const fresh=data.channels || (demo?data.routes:data.workspace?.plan?.routes||[]).map(route=>({route}));
      if (!force && source==='live' && rows.length && rows.length===fresh.length &&
          rows.every((r,i)=>r.topic===fresh[i].topic)) return;
      clear();
      if (!fresh.length) return report('No routes dispatched yet. Optimize and dispatch a plan in Workspace.');
      rows=fresh;
      rows.forEach(prepare);
      const none=make('p','No routes match your filters.');none.id='none';id('roster').append(none);
      id('board').hidden=false;
      if (demo) {
        id('loss').setAttribute('aria-pressed','false');
        id('loss').textContent='Simulate van GPS loss';
        report('Simulated deliveries · One minute replays the full shift. No live tracking or dispatch.');
        simulate();
      } else if (source==='live') {
        report('Connecting to drivers…');
        release=fleetFeed(data,rows,report,row=>{
          if (row===rows[active] && row.point && !row.seen) {
            row.seen=true;
            if (focus===active || rows.length===1 || pairing) follow(true);
          }
          dirty=true;move();
        });
      } else report('Saved plan only · Live signals and confirmations require the Supabase preview.');
      paint();
      mapReady ??= createWorkspaceMap(id('ops-map'),id('credit'),()=>{});
      mapReady.then(value=>{map=value;if(rows.length) draw();}).catch(()=>id('roads').textContent='Map unavailable. Route status still works.');
    } catch {
      if (token!==session) return;
      clear();report(demo?'Demo unavailable. Refresh to retry.':'Cannot verify dispatch access. Check your company sign-in and connection.');
    } finally {
      if (token===session && source==='live') refreshTimer=setTimeout(load,50000);
    }
  }
  id('search').oninput=paint;id('filter').onchange=paint;
  id('all').onclick=()=>select(-1);
  if (demo) {
    function play(value) {
      playing=value;last=performance.now();id('toggle').textContent=playing?'Pause':'Play';
    }
    function loss(value) {
      const van=rows.find(row=>row.route.type==='van');
      if (van) van.lost=value;
      id('loss').setAttribute('aria-pressed',String(value));
      id('loss').textContent=value?'Restore van GPS':'Simulate van GPS loss';
    }
    id('loss').onclick=()=>{
      if (!rows.length) return;
      loss(id('loss').getAttribute('aria-pressed')!=='true');
      simulate();paint();
    };
    id('scrub').oninput=()=>{play(false);loss(false);minute=id('scrub').valueAsNumber;simulate();paint();};
    id('restart').onclick=()=>{loss(false);minute=480;play(true);simulate();select(-1);};
    id('toggle').onclick=()=>{if(minute>=638) {loss(false);minute=480;}play(!playing);};
  } else id('refresh').onclick=()=>load(true);
  setInterval(()=>{
    const tick=performance.now();
    if (rows.length && playing && map && !document.hidden) {
      minute=Math.min(638,minute+(tick-last)*158/60000);
      simulate();
      if (minute===638) {playing=false;id('toggle').textContent='Replay';}
    }
    last=tick;
    const stamp=Math.floor(demo?minute:tick/1000);
    if (stamp!==lastTick || dirty) {lastTick=stamp;dirty=false;paint();}
  },demo?80:500);
  window.addEventListener('pagehide',()=>{session++;clearTimeout(refreshTimer);clear();});
  window.addEventListener('pageshow',e=>{if(e.persisted) load(true);});
  load();
})();
