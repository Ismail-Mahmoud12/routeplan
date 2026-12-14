'use strict';

// Each subscription follows one selected assignment. Never cache pairing keys.
(() => {
  let release = () => {};
  const bytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  window.addEventListener('pagehide', () => release());
  window.addEventListener('pageshow', event => {
    if (event.persisted && state.account) render();
  });
  function mapsLink(point, label) {
    const link = el('a', label, 'button');
    link.href = 'https://www.google.com/maps/dir/?' + new URLSearchParams({
      api:'1', destination:point.join(','), travelmode:'driving', dir_action:'navigate',
    });
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }

  function tripCard(panel, route, courier, confirmStop) {
    const card = el('div', undefined, 'trip-card');
    panel.append(card);
    let done = 0, pending = false, storage, latest, lastPacket;
    const visits = route.visits;
    const delivering = visits.filter(v => v.kind === 'delivery').length;
    const rows = [...$('stops').rows];
    rows.forEach((row, i) => {
      if (courier) row.cells[2].append(' ', mapsLink(visits[i].point,'Maps'));
    });
    function paint() {
      if (!card.isConnected) return;
      const delivered = visits.slice(0, done).filter(v => v.kind === 'delivery').length;
      const summary = el('div', delivered + '/' + delivering + ' delivered · ' + done + '/' + visits.length + ' stops confirmed', 'trip-summary');
      const bar = el('progress');
      bar.max = visits.length || 1;
      bar.value = done;
      bar.setAttribute('aria-label','Confirmed stops');
      card.replaceChildren(summary,bar);
      rows.forEach((row,i) => {
        row.cells[0].textContent = (i < done ? '✓ ' : '') + (i+1);
        row.classList.toggle('current-stop',i === done);
      });
      const visit = visits[done];
      if (!visit) {
        card.append(el('strong','Route completed'));
        if (courier) {
          if (state.mode === 'assigned') card.append(el('p','Stop Traccar on your phone to end sharing.'));
          card.append(mapsLink(route.depot,'Return to depot'));
        }
        return;
      }
      const type = visit.kind === 'pickup' ? 'Pickup' : 'Delivery';
      card.append(el('strong','Stop ' + (done+1) + ' · ' + type + ' · ' + visit.order),
        el('p',(visit.address || visit.point.join(', ')) + ' · ' + scheduleTime(visit.time,route)));
      if (!courier) return;
      const controls = el('div',undefined,'row');
      const button = el('button','Confirm ' + type,'primary');
      const note = el('small');
      button.disabled = !storage || pending;
      button.onclick = async () => {
        if (pending || !window.confirm('Confirm ' + type.toLowerCase() + ' for ' + visit.order + '?')) return;
        pending = button.disabled = true;
        try {
          const result = await confirmStop(done,latest?.receipt);
          accept(result.progress,result.packet);
        } catch (err) {
          note.textContent = err.message;
        } finally {
          pending = button.disabled = false;
          if (latest && done) card.querySelector('button')?.removeAttribute('disabled');
        }
      };
      controls.append(mapsLink(visit.point,'Open Google Maps'),button);
      card.append(controls,note);
    }
    function accept(progress, packet) {
      if (!Number.isInteger(progress?.done) || progress.done <= done || progress.done > visits.length) return;
      latest = progress;
      done = progress.done;
      lastPacket = packet;
      paint();
      try { localStorage.setItem(storage,JSON.stringify({progress,packet})); }
      catch { card.append(el('small','Storage unavailable. Keep this tab open.')); }
    }
    paint();
    return {
      restore(topic) {
        storage = 'routeplan:stops:' + topic;
        paint();
        try {
          const saved = JSON.parse(localStorage.getItem(storage));
          if (saved) accept(saved.progress,saved.packet);
        } catch { /* Storage may be unavailable in private browsing. */ }
      },
      accept,
      packet: () => lastPacket,
    };
  }
  window.routeTracking = (route, id) => {
    release();
    const panel = $('tracking');
    panel.replaceChildren();
    const independent = isCourier() && state.mode !== 'assigned';
    panel.hidden = !route && (independent || !isCourier());
    if (!route && !panel.hidden) {
      panel.textContent = 'Pair Traccar becomes available when a company assigns you a route. Use Refresh routes to check.';
      return;
    }
    if (panel.hidden) return;
    panel.style.cssText = 'flex-wrap:wrap;background:#191e18;border-top:1px solid #343b30';
    const status = el('span', 'GPS · ' + (isCourier() ? route.vehicle : route.driver));
    const action = el('button', isCourier() ? 'Pair Traccar' : 'Track driver');
    if (isCourier()) action.className = 'primary';
    const focus = el('button', 'Locate');
    focus.hidden = true;
    const controls = el('div', undefined, 'row');
    controls.append(focus, action);
    if (!independent) panel.append(status, controls);
    let lease, closed = false, socket, tick, pulse, retry, timeout, point, last = 0;
    release = () => {
      closed = true;
      clearInterval(lease);
      clearInterval(tick);
      clearInterval(pulse);
      clearTimeout(retry);
      clearTimeout(timeout);
      socket?.close();
      state.map?.locate(null);
      panel.replaceChildren();
      [...$('stops').rows].forEach((row,i) => {
        row.cells[0].textContent = i+1;
        row.classList.remove('current-stop');
        row.cells[2].querySelector('a')?.remove();
      });
    };
    const reset = () => window.routeTracking(route, id);
    const requestAccess = (action='view', extra={}) => api('/api/workspace/tracking', 'POST', {route, id, action, ...extra});
    const courier = isCourier();
    let trip;
    function prepareTrip() {
      return tripCard(panel, route, courier, (index, receipt) => requestAccess('confirm',{index,receipt}));
    }
    focus.onclick = () => state.map.locate(point, true);
    function showPairing(data) {
      const box = el('div');
      box.style.width = '100%';
      const img = el('img');
      img.src = data.qr;
      img.alt = 'Private Traccar pairing code';
      img.style.cssText = 'width:min(260px,100%);display:block;background:white;border-radius:10px;margin:10px 0';
      const copy = el('button', 'Copy server URL');
      const input = el('input');
      input.readOnly = true;
      input.value = data.url;
      input.hidden = true;
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(data.url);
          copy.textContent = 'Copied';
        } catch {
          input.hidden = false;
          input.select();
        }
      };
      box.append(el('p','Share your location with the dispatching company for this route. Scan in Traccar or paste the server URL, then start tracking. Keep this code private.'),
        copy,input,img,el('p','Stop Traccar on your phone when finished. Hiding this code does not stop uploads.'));
      panel.append(box);
      action.textContent = 'Hide code';
      action.onclick = () => {
        box.remove();
        action.textContent = 'Pair Traccar';
        action.onclick = pairDevice;
      };
      action.disabled = false;
    }
    function connect(p, key) {
      if (closed) return;
      const topic = 'realtime:' + p.topic;
      const ws = socket = new WebSocket(p.endpoint + '/realtime/v1/websocket?vsn=1.0.0&apikey=' + encodeURIComponent(p.publishable));
      const send = (topic,event,payload,ref) => ws.send(JSON.stringify({topic,event,payload,ref}));
      timeout = setTimeout(() => ws.close(), 12000);
      ws.onopen = () => send(topic,'phx_join',{config:{broadcast:{self:false,ack:false},
        presence:{enabled:false},postgres_changes:[],private:false}},'1');
      ws.onclose = () => {
        clearTimeout(timeout);
        clearInterval(pulse);
        clearInterval(tick);
        if (closed) return;
        status.classList.remove('gps-live');
        status.textContent = 'GPS · Reconnecting…';
        state.map?.locate(null);
        focus.hidden = true;
        retry = setTimeout(() => connect(p,key),3000);
      };
      const update = () => {
        const age = Math.max(0,Math.floor(Date.now()/1000-last));
        status.textContent = (courier ? 'Traccar' : route.driver) + ' · ' + (last ?
          (age > 90 ? 'Offline' : age > 30 ? 'Stale' : 'Connected · Live') + ' · ' + age + 's ago' : 'Waiting for GPS…');
        status.classList.toggle('gps-live', !!last && age <= 30);
      };
      ws.onmessage = async e => {
        if (closed || socket !== ws) return;
        const m = JSON.parse(e.data);
        if (m.event === 'phx_reply' && m.ref === '1') {
          if (m.payload.status !== 'ok') return ws.close();
          clearTimeout(timeout);
          update();
          if (courier && trip.packet()) send(topic,'broadcast',{type:'broadcast',event:'fix',payload:{box:trip.packet()}},'2');
          if (!courier) send(topic,'broadcast',{type:'broadcast',event:'sync',payload:{}},'2');
          tick = setInterval(update,1000);
          pulse = setInterval(() => send('phoenix','heartbeat',{},String(Date.now())),20000);
        }
        if (['phx_error','phx_close'].includes(m.event)) ws.close();
        if (m.event === 'broadcast' && m.payload.event === 'sync' && courier && trip.packet()) {
          send(topic,'broadcast',{type:'broadcast',event:'fix',payload:{box:trip.packet()}},'3');
        }
        if (m.event !== 'broadcast' || m.payload.event !== 'fix') return;
        try {
          const b = bytes(m.payload.payload.box);
          const raw = await crypto.subtle.decrypt({name:'AES-GCM',iv:b.slice(0,12)},key,b.slice(12));
          if (closed || socket !== ws || ws.readyState !== 1) return;
          const value = JSON.parse(new TextDecoder().decode(raw));
          if (!Array.isArray(value)) return trip.accept(value,m.payload.payload.box);
          const [lat,lon,t] = value;
          if (closed || socket !== ws || t <= last || ws.readyState !== 1) return;
          point = [lat,lon];
          const initial = !last;
          last = t;
          update();
          focus.hidden = !state.map;
          state.map?.locate(point,initial && !courier);
        } catch { /* Ignore malformed or unauthenticated broadcasts. */ }
      };
    }
    async function pairDevice() {
      action.disabled = true;
      try {
        const data = await requestAccess('pair');
        if (!closed) showPairing(data);
      } catch (error) {
        panel.append(el('small',error.message));
      } finally { action.disabled = false; }
    }
    async function watch() {
      if (!courier) action.disabled = true;
      try {
        const p = await requestAccess();
        if (closed) return;
        trip ??= prepareTrip();
        trip.restore(p.topic);
        const key = await crypto.subtle.importKey('raw',bytes(p.key),'AES-GCM',false,['decrypt']);
        if (closed) return;
        status.textContent = 'GPS · Connecting…';
        if (!courier) {
          action.textContent = 'Stop viewing';
          action.onclick = reset;
        }
        connect(p,key);
        lease = setInterval(async () => {
          try {
            const current = await requestAccess();
            if (current.topic === p.topic) return;
          } catch { /* Stop displaying when assignment access cannot be verified. */ }
          if (!closed) { reset(); panel.prepend(el("span","Tracking paused. Refresh routes.")); }
        }, 60000);
      } catch (error) {
        status.textContent = error.message;
        if (courier) {
          const retryButton = el('button','Retry connection');
          retryButton.onclick = reset;
          panel.append(retryButton);
        }
      } finally { if (!courier) action.disabled = false; }
    }
    if (independent) {
      trip = tripCard(panel,route,true,async index => ({progress:{done:index+1}}));
      crypto.subtle.digest('SHA-256',new TextEncoder().encode(state.account.email + JSON.stringify(route)))
        .then(hash => { if (!closed) trip.restore('independent:' + btoa(String.fromCharCode(...new Uint8Array(hash)))); });
      return;
    }
    action.onclick = courier ? pairDevice : watch;
    if (courier) watch();
  };
})();
