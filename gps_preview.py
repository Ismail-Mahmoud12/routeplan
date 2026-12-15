"""Isolated preview receiver. No tables, location history or user sessions."""
import base64
import datetime
import hashlib
import hmac
import json
import os
import time
import urllib.request
from urllib.parse import quote
from secrets import token_bytes, token_urlsafe

import segno
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from flask import Blueprint, abort, g, render_template, request
from workspace_routes import api, body, store
from workspace_store import StoreError
from itsdangerous import BadSignature, URLSafeTimedSerializer, URLSafeSerializer

app = Blueprint("gps", __name__)


@app.before_request
def preview_only():
    if os.getenv('VERCEL_ENV') != 'preview':
        abort(404)


@app.after_request
def headers(response):
    response.headers.update({'Cache-Control': 'private, no-store', 'X-Frame-Options': 'DENY',
                             'Referrer-Policy': 'strict-origin-when-cross-origin'})
    return response


def signer():
    return URLSafeTimedSerializer(os.environ['ROUTEPLAN_SECRET_KEY'], salt="gps-manual:"+os.environ["VERCEL_URL"])


def channel(token):
    key = hmac.digest(os.environ['ROUTEPLAN_SECRET_KEY'].encode(), ('view:'+token).encode(), 'sha256')
    return 'trial-'+hashlib.sha256(key).hexdigest(), key


def encode(data):
    return base64.b64encode(data).decode()


@app.get('/gps-test')
def index():
    return render_template('gps-test.html')


@app.post('/gps-test/pair')
def pair():
    if request.headers.get('X-Routeplan') != 'trial':
        abort(403)
    token = signer().dumps(token_urlsafe(18))
    topic, key = channel(token)
    url = 'https://' + os.environ['VERCEL_URL'] + '/gps/' + token
    return dict(qr=segno.make(url).svg_data_uri(scale=5), topic=topic, key=encode(key),
                endpoint=os.environ['SUPABASE_URL'].rstrip('/').replace('https:', 'wss:'),
                publishable=os.environ['SUPABASE_PUBLISHABLE_KEY'])


def parse_fix(data, start):
    loc = data.get('location', data)
    coords = loc.get('coords', loc)
    lat = float(coords.get('latitude', coords.get('lat')))
    lon = float(coords.get('longitude', coords.get('lon')))
    raw = loc['timestamp']
    try:
        stamp = float(raw)
        if stamp > 1e11:
            stamp /= 1000
    except ValueError:
        stamp = datetime.datetime.fromisoformat(raw.replace('Z','+00:00')).timestamp()
    if not (-90 <= lat <= 90 and -180 <= lon <= 180) or str(data.get('valid')).lower() in ('0','false'):
        raise ValueError
    if max(start, time.time()-90) <= stamp <= time.time()+10:
        return [lat, lon, stamp]


def broadcast(topic, payload):
    body = dict(messages=[dict(topic=topic, event='fix', payload=payload, private=False)])
    url = os.environ['SUPABASE_URL'].rstrip('/')+'/realtime/v1/api/broadcast'
    req = urllib.request.Request(url, json.dumps(body).encode(),
                                 {'apikey': os.environ['SUPABASE_PUBLISHABLE_KEY'],
                                  'Content-Type':'application/json'})
    with urllib.request.urlopen(req, timeout=5) as response:
        return response.status


@app.route('/gps/<token>', methods=['GET','POST'])
def receive(token):
    request.max_content_length = 65536
    try:
        claim, issued = signer().loads(token, return_timestamp=True)
    except BadSignature:
        abort(410)
    try:
        data = request.get_json(force=True, silent=True)
        fix = parse_fix(request.values if data is None else data, issued.timestamp())
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError, OSError):
        abort(400)
    if fix:
        topic, key = channel(claim["route"] if isinstance(claim, dict) else token)
        if isinstance(claim, dict) and claim.get("nonce"):
            fix.append(claim["nonce"])
        iv = token_bytes(12)
        encrypted = AESGCM(key).encrypt(iv, json.dumps(fix).encode(), None)
        try:
            broadcast(topic, {'box': encode(iv+encrypted)})
        except OSError:
            abort(503)
    return {}


@app.post('/api/workspace/tracking')
@api(write=True)
def tracking():
    """Use database assignment identity, never a client-provided channel."""
    db = store()
    if db.mode != 'supabase':
        raise StoreError("Tracking requires Supabase.", 409)
    data = body()
    courier = g.account.role == 'courier'
    selector = 'driver_email' if courier else 'owner'
    identity = g.account.email if courier else g.account.id
    query = '/rest/v1/assignments?select=id,payload&'+selector+'=eq.'+quote(identity, safe='')
    if courier or data.get('action') == 'pair':
        assignment = data.get('id')
        if type(assignment) is not int:
            raise ValueError("Refresh assigned routes.")
        query += '&id=eq.' + str(assignment)
    rows = db.call(query, token=g.workspace_token)
    matches = [row for row in rows if row['payload'] == data.get('route')]
    if len(matches) != 1:
        raise StoreError("Dispatch changed. Refresh your routes.", 409)
    scope = 'assignment:' + os.environ['VERCEL_URL'] + ':' + str(matches[0]['id'])
    topic, key = channel(scope)
    if data.get('action') == 'confirm':
        if not courier:
            raise StoreError('Only the assigned courier can confirm a stop.', 403)
        visits = matches[0]['payload']['visits']
        receipts = URLSafeSerializer(os.environ['ROUTEPLAN_SECRET_KEY'], salt='progress:'+scope)
        previous = data.get('receipt')
        try:
            index = receipts.loads(previous) if isinstance(previous, str) else 0
        except BadSignature:
            raise StoreError('Invalid progress. Refresh your route.', 409)
        if data.get('index') != index or index >= len(visits):
            raise StoreError('Confirm the next scheduled stop first.', 409)
        progress = dict(done=index+1, receipt=receipts.dumps(index+1), at=int(time.time()))
        iv = token_bytes(12)
        packet = iv + AESGCM(key).encrypt(iv, json.dumps(progress).encode(), None)
        try:
            broadcast(topic, {'box':encode(packet)})
        except OSError:
            raise StoreError('Could not send confirmation. Please retry.', 503)
        return dict(progress=progress, packet=encode(packet))
    result = dict(topic=topic, key=encode(key),
                  endpoint=os.environ['SUPABASE_URL'].rstrip('/').replace('https:', 'wss:'),
                  publishable=os.environ['SUPABASE_PUBLISHABLE_KEY'])
    if data.get('action') == 'pair':
        if g.account.role not in ('courier', 'company'):
            raise StoreError('Assignment access required.', 403)
        nonce = token_urlsafe(16)
        token = signer().dumps({'route':scope, 'nonce':nonce})
        url = 'https://' + os.environ['VERCEL_URL'] + '/gps/' + token
        return dict(url=url, nonce=nonce, qr=segno.make(url).svg_data_uri(scale=5))
    return result


@app.get('/api/workspace/operations')
@api()
def fleet_channels():
    """Read current assignments for the signed-in owner only, never accept route IDs."""
    if g.account.role != 'company':
        raise StoreError('Company access required.', 403)
    db = store()
    if db.mode != 'supabase':
        raise StoreError('Tracking requires Supabase.', 409)
    channels = []
    offset = 0
    while True:
        rows = db.call('/rest/v1/assignments?select=id,payload,created_at&owner=eq.' +
                       quote(g.account.id, safe='') + '&order=id.asc&limit=100&offset=' + str(offset),
                       token=g.workspace_token)
        for row in rows:
            topic, key = channel('assignment:' + os.environ['VERCEL_URL'] + ':' + str(row['id']))
            channels.append(dict(id=row["id"], topic=topic, key=encode(key), route=row['payload'],
                                 created=row['created_at']))
        offset += len(rows)
        if len(rows) < 100:
            break
    return dict(channels=channels, endpoint=os.environ['SUPABASE_URL'].rstrip('/').replace('https:', 'wss:'),
                publishable=os.environ['SUPABASE_PUBLISHABLE_KEY'])
