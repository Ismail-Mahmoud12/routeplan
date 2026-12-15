'use strict';

// One multiplexed Supabase connection. Only the current assignment key opens a packet.
function fleetFeed(config, rows, report, changed) {
  const decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
  const channels = new Map(rows.map(row => ['realtime:'+row.topic,row]));
  let socket, retry, heartbeat, timeout, stopped = false;
  function connect() {
    const ws = socket = new WebSocket(config.endpoint + '/realtime/v1/websocket?vsn=1.0.0&apikey=' +
      encodeURIComponent(config.publishable));
    const send = (topic,event,payload,ref) => ws.send(JSON.stringify({topic,event,payload,ref}));
    const pending = new Set(channels.keys());
    timeout = setTimeout(()=>ws.close(),20000);
    ws.onopen = () => {
      if (stopped) return ws.close();
      let ref = 0;
      for (const topic of channels.keys()) {
        send(topic,'phx_join',{config:{broadcast:{self:false,ack:false},presence:{enabled:false},
          postgres_changes:[],private:false}},String(++ref));
      }
      heartbeat = setInterval(()=>{if(ws.readyState===1) send('phoenix','heartbeat',{},String(Date.now()));},20000);
    };
    ws.onmessage = async event => {
      if (stopped || ws !== socket) return;
      try {
        const m = JSON.parse(event.data);
        const row = channels.get(m.topic);
        if (!row) return;
        if (m.event==='phx_close' || m.event==='phx_error') return ws.close();
        if (m.event==='phx_reply' && pending.has(m.topic)) {
          if (m.payload.status!=='ok') return ws.close();
          pending.delete(m.topic);
          row.connected = true;
          send(m.topic,'broadcast',{type:'broadcast',event:'sync',payload:{}},'sync-'+m.ref);
          if (!pending.size) {
            clearTimeout(timeout);
            report('Connected · Showing last known positions and confirmations received. Missing updates may require the courier to reopen their route.');
          }
          return;
        }
        if (m.event!=='broadcast' || m.payload.event!=='fix') return;
        const box = m.payload.payload.box;
        const bytes = decode(box);
        row.cryptoKey ??= await crypto.subtle.importKey('raw',decode(row.key),'AES-GCM',false,['decrypt']);
        const raw = await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(0,12)},row.cryptoKey,bytes.slice(12));
        if (stopped || ws!==socket || ws.readyState!==1) return;
        const data = JSON.parse(new TextDecoder().decode(raw));
        if (Array.isArray(data)) {
          const [lat,lon,stamp,nonce] = data;
          if (![lat,lon,stamp].every(Number.isFinite) || Math.abs(lat)>90 || Math.abs(lon)>180 ||
              stamp<=row.last || stamp>Date.now()/1000+10) return;
          row.last = stamp;
          row.pairNonce = nonce;
          row.point = [lat,lon];
        } else {
          if (!Number.isInteger(data.done) || data.done<=row.done || data.done>row.route.visits.length) return;
          row.done = data.done;
          try {localStorage.setItem('routeplan:stops:'+row.topic,JSON.stringify({progress:data,packet:box}));} catch {}
        }
        changed(row);
      } catch { /* Invalid or unrelated packet. */ }
    };
    ws.onclose = () => {
      clearInterval(heartbeat);
      clearTimeout(timeout);
      if (stopped) return;
      rows.forEach(row=>row.connected=false);
      report('Reconnecting · Positions show the last received fix.');
      retry = setTimeout(connect,4000);
    };
  }
  connect();
  return () => {
    stopped = true;
    clearInterval(heartbeat);
    clearTimeout(timeout);
    clearTimeout(retry);
    socket.close();
  };
}
