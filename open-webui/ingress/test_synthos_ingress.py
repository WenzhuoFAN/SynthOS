"""Run against the ingress image with an isolated Open WebUI data directory."""

import unittest
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import httpx
from starlette.responses import PlainTextResponse

from open_webui import synthos_ingress


class PublicIngressTests(unittest.IsolatedAsyncioTestCase):
    async def request(self, method, path, *, public=True, extra=None, peer='192.0.2.10', upstream=None):
        origin = 'https://synthos.example' if public else 'http://localhost:3000'
        headers = {'Origin': origin, **(extra or {})}
        if public:
            headers.update({'X-Forwarded-Proto': 'https', 'CF-Connecting-IP': '192.0.2.11'})
        async with httpx.AsyncClient(transport=httpx.MockTransport(upstream or self.unexpected_upstream)) as relay:
            async def scoped_app(scope, receive, send):
                scope['state'] = {'synthos_developer_client': relay}
                await synthos_ingress.app(scope, receive, send)
            transport = httpx.ASGITransport(app=scoped_app, client=(peer, 1234))
            with patch.object(synthos_ingress, 'webui_app', PlainTextResponse('forwarded')):
                async with httpx.AsyncClient(transport=transport, base_url=origin) as client:
                    return await client.request(method, path, headers=headers)

    def unexpected_upstream(self, _):
        self.fail('unexpected upstream dispatch')

    async def test_public_admin_routes_are_blocked_before_dispatch(self):
        for method, path in (
            ('GET', '/api/v1/configs'),
            ('GET', '/api/v1/configs/export'),
            ('GET', '/api/v1/configs/export/'),
            ('GET', '/api/v1/configs/connections'),
            ('POST', '/api/v1/configs/banners'),
            ('GET', '/api/v1/users/all'),
            ('GET', '/api/v1/users/default/permissions'),
            ('GET', '/openai/config'),
            ('OPTIONS', '/openai/config'),
            ('GET', '/api/models/base'),
            ('GET', '/api/v1/analytics/summary'),
            ('GET', '/api/v1/users/example-user'),
            ('POST', '/api/v1/knowledge/reindex'),
            ('GET', '/openai/models/0'),
            ('GET', '/api/v1/synthos/internal/session'),
        ):
            with self.subTest(method=method, path=path):
                response = await self.request(method, path)
                self.assertEqual((response.status_code, response.text), (404, 'Not found'))

    async def test_public_customer_routes_keep_dispatch_precedence(self):
        for method, path in (
            ('GET', '/'),
            ('GET', '/health'),
            ('GET', '/api/config'),
            ('GET', '/api/v1/configs/banners'),
            ('GET', '/api/v1/configs/models/defaults'),
            ('GET', '/api/v1/users/groups'),
            ('GET', '/api/v1/users/search'),
            ('POST', '/api/v1/auths/signin'),
            ('POST', '/api/v1/auths/signup'),
            ('GET', '/api/v1/synthos/claude-offer'),
            ('POST', '/api/v1/synthos/requests'),
            ('GET', '/api/models'),
            ('POST', '/api/chat/completions'),
        ):
            with self.subTest(method=method, path=path):
                response = await self.request(method, path)
                self.assertEqual((response.status_code, response.text), (200, 'forwarded'))

    async def test_loopback_administration_keeps_dispatch(self):
        response = await self.request('GET', '/openai/config', public=False)
        self.assertEqual((response.status_code, response.text), (200, 'forwarded'))

    async def test_only_exact_public_developer_methods_are_dispatched(self):
        for method, path in (
            ('POST', '/v1/models'),
            ('GET', '/responses'),
            ('POST', '/responses/compact'),
            ('POST', '/v1/responses/'),
            ('GET', '/v1/models/other'),
            ('POST', '/v1/%72esponses'),
            ('GET', '/synthos-developer/v1/models'),
        ):
            with self.subTest(method=method, path=path):
                response = await self.request(method, path)
                self.assertEqual(response.status_code, 404)
        response = await self.request('GET', '/v1/models', peer='192.0.2.99')
        self.assertEqual(response.status_code, 403)
        response = await self.request('GET', '/v1/models')
        self.assertEqual(response.status_code, 401)

    async def test_responses_alias_relays_only_approved_headers_and_streams(self):
        def upstream(request):
            self.assertEqual(str(request.url), 'http://key-router:8000/internal/synthos/developer/v1/responses')
            self.assertEqual(request.headers['x-synthos-service'], 'synthetic-bridge-token')
            self.assertEqual(request.headers['x-synthos-client-ip'], '192.0.2.11')
            self.assertEqual(request.headers['authorization'], 'Bearer sk-synthetic-user-key')
            self.assertEqual(request.headers['content-type'], 'application/json')
            self.assertEqual(request.headers['user-agent'], 'codex-test/1')
            self.assertEqual(request.headers['originator'], 'codex-test')
            self.assertNotIn('cookie', request.headers)
            self.assertNotIn('x-openwebui-user-role', request.headers)
            return httpx.Response(200, headers={'content-type': 'text/event-stream', 'set-cookie': 'must-not-pass=1',
                                               'x-codex-turn-state': 'synthetic-turn-state'},
                                  stream=httpx.ByteStream(b'data: {"type":"response.completed"}\n\n'))

        with TemporaryDirectory() as directory:
            token_file = Path(directory) / 'bridge-token'
            token_file.write_text('synthetic-bridge-token')
            with patch.dict(os.environ, {'SYNTHOS_WEBUI_TOKEN_FILE': str(token_file)}):
                response = await self.request('POST', '/responses?key=discard', extra={
                    'Authorization': 'Bearer sk-synthetic-user-key', 'X-SynthOS-Service': 'should-be-discarded',
                    'X-SynthOS-Client-IP': '192.0.2.99',
                    'User-Agent': 'codex-test/1', 'Originator': 'codex-test',
                    'Content-Type': 'application/json', 'Cookie': 'ui=private', 'X-OpenWebUI-User-Role': 'admin',
                }, upstream=upstream)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.text, 'data: {"type":"response.completed"}\n\n')
        self.assertEqual(response.headers['content-type'], 'text/event-stream')
        self.assertEqual(response.headers['cache-control'], 'no-store')
        self.assertEqual(response.headers['x-codex-turn-state'], 'synthetic-turn-state')
        self.assertNotIn('set-cookie', response.headers)


    async def test_desktop_token_status_is_relayed_and_malformed_tokens_are_rejected(self):
        token = 'sdt-' + 'A' * 43

        def upstream(request):
            self.assertEqual(str(request.url), 'http://key-router:8000/internal/synthos/developer/v1/desktop/status')
            self.assertEqual(request.method, 'GET')
            self.assertEqual(request.headers['authorization'], 'Bearer ' + token)
            return httpx.Response(200, headers={'content-type': 'application/json'},
                                  stream=httpx.ByteStream(b'{"email": "user@example.com", "balance_usd": 1.5}'))

        with TemporaryDirectory() as directory:
            token_file = Path(directory) / 'bridge-token'
            token_file.write_text('synthetic-bridge-token')
            with patch.dict(os.environ, {'SYNTHOS_WEBUI_TOKEN_FILE': str(token_file)}):
                response = await self.request('GET', '/v1/desktop/status', extra={'Authorization': 'Bearer ' + token},
                                              upstream=upstream)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()['balance_usd'], 1.5)
                for bad in ('sdt-' + 'A' * 42, 'sdt-' + 'A' * 44, 'sdr-' + 'A' * 43, 'sdt-' + 'A' * 42 + '='):
                    with self.subTest(token=bad):
                        response = await self.request('GET', '/v1/desktop/status', extra={'Authorization': 'Bearer ' + bad})
                        self.assertEqual(response.status_code, 401)
                for method, path in (('POST', '/v1/desktop/status'), ('GET', '/v1/desktop/other')):
                    with self.subTest(method=method, path=path):
                        response = await self.request(method, path, extra={'Authorization': 'Bearer ' + token})
                        self.assertEqual(response.status_code, 404)

    async def test_desktop_authorize_requires_same_origin_but_token_exchange_does_not(self):
        response = await self.request('POST', '/api/v1/synthos/desktop/authorize', extra={'Origin': 'https://evil.example'})
        self.assertEqual(response.status_code, 403)
        response = await self.request('POST', '/api/v1/synthos/desktop/authorize')
        self.assertEqual((response.status_code, response.text), (200, 'forwarded'))
        for path in ('/api/v1/synthos/desktop/token', '/api/v1/synthos/desktop/logout'):
            with self.subTest(path=path):
                response = await self.request('POST', path)
                self.assertEqual((response.status_code, response.text), (200, 'forwarded'))

if __name__ == '__main__':
    unittest.main()
