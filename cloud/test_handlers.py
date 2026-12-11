import base64
import io
import json
import os
import unittest
import urllib.error
from copy import deepcopy
from unittest.mock import patch
from types import SimpleNamespace

from bid_handler import handler
from rules import evaluate_bid
import maintenance_handler
from sdk_handler import handler as sdk_handler


def payload(now='2026-11-27T03:50:00Z', amount=11000):
    return {'auction': {'seller_id': 'seller', 'status': 'ACTIVE', 'version': 1,
                        'current_cents': 10000, 'increment_cents': 1000,
                        'ends_at': '2026-11-27T04:00:00Z'},
            'bidder_id': 'buyer', 'bidder_role': 'student',
            'amount_cents': amount, 'now': now}


class BidTests(unittest.TestCase):
    def test_iam_entry(self):
        for event in [payload(), json.dumps(payload())]:
            self.assertTrue(sdk_handler(event, None)['accepted'])
        for event in [None, [], 'broken json', {}]:
            self.assertEqual(sdk_handler(event, None)['code'], 'INVALID_RULE_INPUT')

    def test_price_and_extension_boundaries(self):
        for now, amount, accepted, extended, end in [
            ('03:50', 10500, False, False, '04:00'),
            ('03:50', 11000, True, False, '04:00'),
            ('03:55', 11000, True, True, '04:00'),
            ('03:56', 11000, True, True, '04:01'),
            ('04:00', 11000, False, False, '04:00')]:
            with self.subTest(now=now, amount=amount):
                result = evaluate_bid(payload(f'2026-11-27T{now}:00Z', amount))
                self.assertEqual(result['accepted'], accepted)
                self.assertEqual(result['extended'], extended)
                self.assertTrue(result['ends_at'].startswith(f'2026-11-27T{end}:00'))

    def test_identity_and_state(self):
        for field, value, code in [('bidder_id', 'seller', 'SELF_BID'),
                                   ('bidder_role', 'admin', 'ROLE_FORBIDDEN')]:
            body = payload()
            body[field] = value
            self.assertEqual(evaluate_bid(body)['code'], code)
        body = payload()
        body['auction']['status'] = 'SETTLED'
        self.assertEqual(evaluate_bid(body)['code'], 'AUCTION_INACTIVE')

    def test_invalid_input(self):
        cases = [None, [], {}, {'auction': None}]
        for field, value in [('amount_cents', True), ('amount_cents', 10.5),
                             ('amount_cents', -1), ('now', '2026-11-27T03:50:00')]:
            body = payload()
            body[field] = value
            cases.append(body)
        for body in cases:
            with self.subTest(body=body):
                self.assertEqual(evaluate_bid(body)['code'], 'INVALID_RULE_INPUT')

    @patch.dict(os.environ, {'C_FUNCTION_SECRET': 'unit-test-service-secret-24-plus'})
    def test_authentication_and_http_body(self):
        for event in [None, [], 'broken json', {'headers': []}, {'headers': {'x-service-key': 'wrong'}}]:
            self.assertEqual(handler(event, None)['statusCode'], 403)
        body = payload()
        before = deepcopy(body)
        for encoded in [False, True]:
            data = json.dumps(body)
            event = {'headers': {'X-Service-Key': os.environ['C_FUNCTION_SECRET']},
                     'body': base64.b64encode(data.encode()).decode() if encoded else data,
                     'isBase64Encoded': encoded}
            response = handler(event, None)
            self.assertEqual(response['statusCode'], 200)
            self.assertTrue(json.loads(response['body'])['accepted'])
        self.assertEqual(body, before)
        response = handler({'headers': event['headers'], 'body': '{invalid'}, None)
        self.assertEqual(json.loads(response['body'])['code'], 'INVALID_RULE_INPUT')


def response(has_more=False, failed=0):
    result = {'code': 'OK', 'data': {
        'fixed_orders': {'hasMore': has_more, 'failed': failed, 'errors': []},
        'auctions': {'hasMore': False, 'failed': 0, 'errors': []}}}
    return io.BytesIO(json.dumps(result).encode())


@patch.dict(os.environ, {'C_MAINTENANCE_URL': 'https://auction.example/internal/jobs/maintenance',
                        'C_TASK_SECRET': 'unit-test-maintenance-secret-24-plus'})
class MaintenanceTests(unittest.TestCase):
    @patch.dict(os.environ, {}, clear=True)
    @patch('maintenance_handler.urllib.request.build_opener')
    def test_functiongraph_context_settings(self, factory):
        values = {'C_MAINTENANCE_URL': 'https://auction.example/internal/jobs/maintenance',
                  'C_TASK_SECRET': 'context-only-maintenance-secret-24-plus'}
        factory.return_value.open.return_value = response()
        result = maintenance_handler.handler({}, SimpleNamespace(getUserData=values.get))
        self.assertEqual(len(result['batches']), 1)
        request = factory.return_value.open.call_args.args[0]
        self.assertEqual(request.get_header('X-internal-token'), values['C_TASK_SECRET'])

    @patch('maintenance_handler.urllib.request.build_opener')
    def test_multiple_batches_and_auth(self, factory):
        opener = factory.return_value
        opener.open.side_effect = [response(True), response(False)]
        result = maintenance_handler.handler({}, None)
        self.assertEqual(len(result['batches']), 2)
        self.assertEqual(opener.open.call_count, 2)
        calls = opener.open.call_args_list
        first, second = [json.loads(call.args[0].data) for call in calls]
        self.assertEqual(first['triggerId'][:-1], second['triggerId'][:-1])
        self.assertNotEqual(first['triggerId'], second['triggerId'])
        self.assertEqual(calls[0].args[0].get_header('X-internal-token'), os.environ['C_TASK_SECRET'])
        self.assertIs(factory.call_args.args[0], maintenance_handler.NoRedirect)

    @patch('maintenance_handler.urllib.request.build_opener')
    def test_partial_failure_and_limits(self, factory):
        opener = factory.return_value
        opener.open.return_value = response(failed=1)
        with self.assertRaisesRegex(RuntimeError, 'Partial failure'):
            maintenance_handler.handler({}, None)
        opener.open.side_effect = [response(True) for _ in range(20)]
        with self.assertRaisesRegex(RuntimeError, 'Batch limit reached'):
            maintenance_handler.handler({}, None)

    def test_reject_insecure_callback(self):
        with patch.dict(os.environ, {'C_MAINTENANCE_URL': 'http://auction.example/internal/jobs/maintenance'}):
            with self.assertRaisesRegex(RuntimeError, 'HTTPS'):
                maintenance_handler.handler({}, None)
        with patch.dict(os.environ, {'C_TASK_SECRET': ''}):
            with self.assertRaisesRegex(RuntimeError, 'secret'):
                maintenance_handler.handler({}, None)

    def test_no_redirect(self):
        self.assertIsNone(maintenance_handler.NoRedirect().redirect_request(None, None, 302, '', {}, 'https://other.example'))


if __name__ == '__main__':
    unittest.main()
