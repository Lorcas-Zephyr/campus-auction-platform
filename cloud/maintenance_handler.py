"""FunctionGraph daily/manual entry. Only the configured HTTPS application may be called."""
import json
import os
import uuid
import urllib.request
from urllib.parse import urlsplit

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def handler(event, context):
    # FunctionGraph exposes custom (including encrypted) settings through context.
    getter = getattr(context, 'getUserData', None)
    def setting(name):
        return (getter(name) if callable(getter) else None) or os.environ.get(name, '')
    endpoint = setting('C_MAINTENANCE_URL')
    secret = setting('C_TASK_SECRET')
    url = urlsplit(endpoint)
    if url.scheme != 'https' or not url.hostname or url.username or len(secret) < 24:
        raise RuntimeError('Configure HTTPS callback and task secret')
    opener = urllib.request.build_opener(NoRedirect)
    trigger_id = 'functiongraph:' + str(uuid.uuid4())
    batches = []
    for index in range(20):
        body = json.dumps({'triggerId': trigger_id + ':' + str(index), 'limit': 100}).encode()
        request = urllib.request.Request(endpoint, body, {'Content-Type': 'application/json', 'X-Internal-Token': secret}, method='POST')
        with opener.open(request, timeout=20) as response:
            raw = response.read(1048577)
        if len(raw) > 1048576:
            raise RuntimeError('Response too large')
        envelope = json.loads(raw)
        if envelope.get('code') != 'OK':
            raise RuntimeError('Maintenance failed')
        result = envelope['data']
        for name in ('fixed_orders', 'auctions'):
            if result[name].get('failed') or result[name].get('errors'):
                raise RuntimeError('Partial failure; inspect backend job_runs')
        batches.append(result)
        if not any(result[name].get('hasMore') for name in ('fixed_orders', 'auctions')):
            return {'triggerId': trigger_id, 'batches': batches}
    raise RuntimeError('Batch limit reached; invoke again to finish')
