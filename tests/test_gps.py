import os
import time
import unittest
from unittest.mock import patch

from flask import Flask
import gps_preview as gps


class Trial(unittest.TestCase):
    def setUp(self):
        app = Flask("gps_preview")
        app.register_blueprint(gps.app)
        self.client = app.test_client()

    @patch.dict(os.environ, VERCEL_ENV="production")
    def test_no_production(self):
        self.assertEqual(self.client.get('/gps-test').status_code,404)

    @patch.dict(os.environ, VERCEL_ENV="preview", ROUTEPLAN_SECRET_KEY="test",
                VERCEL_URL="preview.example", SUPABASE_URL="https://test.example",
                SUPABASE_PUBLISHABLE_KEY="test")
    @patch.object(gps, "broadcast")
    def test_trial(self, send):
        self.assertEqual(self.client.get('/gps-test').status_code,200)
        self.assertEqual(self.client.post('/gps-test/pair').status_code,403)
        self.assertIn('qr',self.client.post('/gps-test/pair',headers={'X-Routeplan':'trial'}).json)
        url = '/gps/'+gps.signer().dumps("phone")
        self.assertEqual(self.client.post(url+'x').status_code,410)
        self.client.post(url,json={'location':{'timestamp':time.time()-100,'coords':{'latitude':30,'longitude':31}}})
        self.assertFalse(send.called)
        self.assertEqual(self.client.post(url,json={'location':{'timestamp':time.time(),'coords':{'latitude':30,'longitude':31}}}).status_code,200)
        self.client.get(url,query_string={'timestamp':time.time(),'lat':30,'lon':31})
        self.assertEqual(send.call_count,2)
        self.assertEqual(set(send.call_args.args[1]),{'box'})
        later = time.time() + 8 * 3600
        with patch('time.time', return_value=later):
            result = self.client.post(url, json={'timestamp':later,'lat':30,'lon':31})
            self.assertEqual(result.status_code, 200)
            self.assertEqual(send.call_count, 3)
        with patch.dict(os.environ, VERCEL_URL='other.example'):
            self.assertEqual(self.client.post(url).status_code, 410)

    @patch.dict(os.environ, VERCEL_ENV="preview", ROUTEPLAN_SECRET_KEY="test",
                VERCEL_URL="preview.example", SUPABASE_URL="https://test.example",
                SUPABASE_PUBLISHABLE_KEY="test")
    @patch.object(gps, 'broadcast')
    @patch('workspace_routes.make_store')
    def test_assignment(self, make_store, send):
        import base64
        import json
        from workspace_store import Account
        db = make_store.return_value
        db.mode = 'supabase'
        db.call.return_value = [{'id':57,'payload':{'vehicle':'Van','visits':[{},{}]}}]
        self.client.application.secret_key = 'local'
        with self.client.session_transaction() as session:
            session.update(csrf='trial',workspace_token='test')
        def access(role, **extra):
            db.account.return_value = Account('owner','driver@example.org',role,'Demo')
            return self.client.post('/api/workspace/tracking',headers={'X-CSRF-Token':'trial'},
                                    json={**extra,'id':57,'route':{'vehicle':'Van','visits':[{},{}]}})
        driver = access('courier',action='pair').json
        self.assertIn('driver_email=eq.driver%40example.org&id=eq.57',db.call.call_args.args[0])
        self.assertNotIn('key',driver)
        company = access('company').json
        self.assertIn('owner=eq.owner',db.call.call_args.args[0])
        self.assertNotIn('url',company)
        paired = access('company',action='pair').json
        self.assertIn('owner=eq.owner&id=eq.57',db.call.call_args.args[0])
        self.assertNotIn('key',paired)
        self.assertNotEqual(paired['nonce'],driver['nonce'])
        self.assertEqual(self.client.post(paired['url'],json={'timestamp':time.time(),'lat':30,'lon':31}).status_code,200)
        topic, payload = send.call_args.args
        self.assertEqual(topic,company['topic'])
        packet = base64.b64decode(payload['box'])
        cipher = gps.AESGCM(base64.b64decode(company['key']))
        self.assertEqual(json.loads(cipher.decrypt(packet[:12],packet[12:],None))[3],paired['nonce'])
        db.call.return_value[0]['created_at'] = '2026-12-15T07:00:00Z'
        fleet = self.client.get('/api/workspace/operations?owner=other')
        self.assertEqual(fleet.status_code, 200)
        self.assertIn('owner=eq.owner&', db.call.call_args.args[0])
        self.assertIn('no-store', fleet.headers['Cache-Control'])
        channel = fleet.json['channels'][0]
        self.assertEqual((channel['key'],channel['topic']), (company['key'],company['topic']))
        db.account.return_value = Account('driver','driver@example.org','courier','Demo')
        self.assertEqual(self.client.get('/api/workspace/operations').status_code,403)
        self.assertEqual(self.client.post(driver['url'],json={'timestamp':time.time(),'lat':30,'lon':31}).status_code,200)
        topic, payload = send.call_args.args
        self.assertEqual(topic, company['topic'])
        data = base64.b64decode(payload['box'])
        key = gps.AESGCM(base64.b64decode(company['key']))
        self.assertEqual(json.loads(key.decrypt(data[:12],data[12:],None))[:2],[30,31])
        self.assertEqual(access('courier').json['topic'], topic)
        self.assertEqual(access('company', action='confirm', index=0).status_code,403)
        self.assertEqual(access('courier', action='confirm', index=1).status_code,409)
        first = access('courier', action='confirm', index=0).json['progress']
        self.assertEqual(first['done'],1)
        self.assertEqual(access('courier', action='confirm', index=1, receipt=first['receipt']).json['progress']['done'],2)
        db.call.return_value[0]['id'] = 58
        self.assertEqual(access('courier', action='confirm', index=1, receipt=first['receipt']).status_code,409)
        self.assertNotEqual(topic,access('company').json['topic'])
        db.call.return_value = []
        self.assertEqual(access('company',action='pair').status_code,409)
        self.assertEqual(access('company').status_code,409)
        self.assertEqual(access('courier').status_code,409)
