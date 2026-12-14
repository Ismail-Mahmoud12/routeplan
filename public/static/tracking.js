'use strict';

// Each subscription follows one selected assignment. Never cache pairing keys.
(() => {
  let release = () => {};
  const bytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  window.addEventListener('pagehide', () => release());
  window.addEventListener('pageshow', event => {
    if (event.persisted && state.account) render();
  });
  window.routeTracking = (route, id) => {
    release();
    const panel = $('tracking');
    panel.replaceChildren();
    if (isCourier()) {
      $('kpis').before(panel);
      panel.classList.add('surface');
    }
    panel.hidden = isCourier() ? state.mode !== 'assigned' : !route;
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
    panel.append(status, controls);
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
    };
    const reset = () => window.routeTracking(route, id);
    const requestAccess = () => api('/api/workspace/tracking', 'POST', {route, id});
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
      action.onclick = reset;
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
        status.textContent = 'GPS · Reconnecting…';
        state.map.locate(null);
        focus.hidden = true;
        retry = setTimeout(() => connect(p,key),3000);
      };
      const update = () => {
        const age = Math.max(0,Math.floor(Date.now()/1000-last));
        status.textContent = route.driver + ' · ' + (last ?
          (age > 90 ? 'Offline' : age > 30 ? 'Stale' : 'Live') + ' · ' + age + 's ago' : 'Waiting for GPS…');
      };
      ws.onmessage = async e => {
        if (closed || socket !== ws) return;
        const m = JSON.parse(e.data);
        if (m.event === 'phx_reply' && m.ref === '1') {
          if (m.payload.status !== 'ok') return ws.close();
          clearTimeout(timeout);
          update();
          tick = setInterval(update,1000);
          pulse = setInterval(() => send('phoenix','heartbeat',{},String(Date.now())),20000);
        }
        if (['phx_error','phx_close'].includes(m.event)) ws.close();
        if (m.event !== 'broadcast' || m.payload.event !== 'fix') return;
        try {
          const b = bytes(m.payload.payload.box);
          const raw = await crypto.subtle.decrypt({name:'AES-GCM',iv:b.slice(0,12)},key,b.slice(12));
          const [lat,lon,t] = JSON.parse(new TextDecoder().decode(raw));
          if (closed || socket !== ws || t <= last || ws.readyState !== 1) return;
          point = [lat,lon];
          state.map.locate(point,!last);
          last = t;
          focus.hidden = false;
          update();
        } catch { /* Ignore malformed or unauthenticated broadcasts. */ }
      };
    }
    action.onclick = async () => {
      action.disabled = true;
      try {
        const p = await requestAccess();
        if (closed) return;
        if (isCourier()) return showPairing(p);
        const key = await crypto.subtle.importKey('raw',bytes(p.key),'AES-GCM',false,['decrypt']);
        if (closed) return;
        status.textContent = 'GPS · Connecting…';
        action.textContent = 'Stop viewing';
        action.onclick = reset;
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
      } finally { action.disabled = false; }
    };
  };
})();
