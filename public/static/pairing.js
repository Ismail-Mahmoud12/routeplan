'use strict';

function showTraccar(data, name) {
  const dialog=document.createElement('dialog');
  dialog.className='pair-dialog';
  dialog.setAttribute('aria-label','Pair Traccar');
  dialog.innerHTML=`
    <div class="row spread"><h2>Pair Traccar</h2><button type="button">Close</button></div>
    <strong></strong>
    <p role="status">Waiting for GPS from this code…</p>
    <img alt="Private Traccar server QR code">
    <label>Server URL<input type="url" readonly dir="ltr"></label>
    <button type="button" class="primary">Copy server URL</button>
    <p>Scan in Traccar Client or paste the URL into Server URL. Allow precise location and tap Start.</p>
    <small>Only share with the assigned driver. Stop Traccar after the trip to end location sharing.</small>`;
  const [close,copy]=dialog.querySelectorAll('button');
  const input=dialog.querySelector('input');
  const status=dialog.querySelector('[role=status]');
  dialog.querySelector('strong').textContent=name;
  dialog.querySelector('img').src=data.qr;
  input.value=data.url;
  input.onclick=()=>input.select();
  copy.onclick=async()=>{
    try {
      await navigator.clipboard.writeText(data.url);
      copy.textContent='Copied ✓';
    } catch {
      input.focus();input.select();
      copy.textContent='URL selected · Copy manually';
    }
  };
  close.onclick=()=>dialog.close();
  dialog.onclose=()=>dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  return {
    close:()=>dialog.close(),
    update(nonce,live) {
      if (!dialog.open) return;
      const ok=nonce===data.nonce && live;
      status.classList.toggle('gps-live',ok);
      const message=ok ? '✓ Traccar connected · GPS live' : nonce===data.nonce ?
        'Paired · Waiting for a fresh location' : 'Waiting for GPS from this code…';
      if (message!==status.textContent) status.textContent=message;
    }
  };
}
