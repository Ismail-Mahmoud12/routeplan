"""Isolated preview receiver. No tables, location history or user sessions."""
import base64
import datetime
import hashlib
import hmac
import json
import os
import time
import urllib.request
from secrets import token_bytes, token_urlsafe

import segno
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from flask import Blueprint, abort, render_template, request
from itsdangerous import BadSignature, URLSafeTimedSerializer

app = Blueprint("gps", __name__)
TTL = 900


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
    return URLSafeTimedSerializer(os.environ['ROUTEPLAN_SECRET_KEY'], salt='gps-v1')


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
                publishable=os.environ['SUPABASE_PUBLISHABLE_KEY'], ttl=TTL)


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
        _, issued = signer().loads(token, max_age=TTL, return_timestamp=True)
    except BadSignature:
        abort(410)
    try:
        data = request.get_json(force=True, silent=True)
        fix = parse_fix(request.values if data is None else data, issued.timestamp())
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError, OSError):
        abort(400)
    if fix:
        topic, key = channel(token)
        iv = token_bytes(12)
        encrypted = AESGCM(key).encrypt(iv, json.dumps(fix).encode(), None)
        try:
            broadcast(topic, {'box': encode(iv+encrypted)})
        except OSError:
            abort(503)
    return {}
