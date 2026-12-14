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
