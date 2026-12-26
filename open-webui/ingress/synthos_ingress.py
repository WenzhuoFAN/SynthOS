"""Restrict the local listener to SynthOS and its configured tunnel origins."""

from functools import lru_cache
from ipaddress import ip_address
import os
from pathlib import Path
import re
from urllib.parse import urlencode

import httpx
from fastapi.routing import APIRoute
from starlette.background import BackgroundTask
from starlette.datastructures import Headers, QueryParams
from starlette.requests import ClientDisconnect, Request
from starlette.responses import JSONResponse, PlainTextResponse, StreamingResponse
from starlette.routing import Match


LOCAL_ORIGINS = {
    'localhost:3000': 'http://localhost:3000',
    '127.0.0.1:3000': 'http://127.0.0.1:3000',
}
INTERNAL_HOST = 'open-webui:8080'
INTERNAL_PATH = '/api/v1/synthos/internal'
PRIVATE_PREFIXES = (
    INTERNAL_PATH, '/internal', '/approve', '/admin', '/api/v1/admin', '/api/v1/auths/admin',
    '/openai/config', '/ollama/config', '/api/v1/analytics', '/api/v1/scim/v2',
    '/docs', '/redoc', '/openapi.json',
    '/health/db', '/ready', '/synthos-developer', '/synthos-claude',
)
DEVELOPER_PATHS = {
    ('GET', '/v1/models'): '/v1/models',
    ('POST', '/v1/chat/completions'): '/v1/chat/completions',
    ('POST', '/v1/responses'): '/v1/responses',
    ('POST', '/responses'): '/v1/responses',
    ('GET', '/v1/desktop/status'): '/v1/desktop/status',
}
DEVELOPER_BEARER = re.compile(r'(?i:bearer) (?:sk-[A-Za-z0-9_-]{1,252}|sdt-[A-Za-z0-9_-]{43})')
DEVELOPER_REQUEST_HEADERS = ('accept', 'content-type', 'idempotency-key', 'openai-beta', 'originator',
                             'user-agent', 'session_id', 'x-codex-turn-state', 'x-codex-beta-features')
DEVELOPER_RESPONSE_HEADERS = {'content-type', 'content-encoding', 'retry-after', 'www-authenticate',
                              'x-request-id', 'x-client-request-id', 'x-codex-turn-state',
                              'x-synthos-claude-fallback', 'x-synthos-claude-effective-model'}
DEVELOPER_UPSTREAM = 'http://key-router:8000/internal/synthos/developer'
CONFIG_PATH = '/api/v1/configs'
PUBLIC_CONFIG_READS = {CONFIG_PATH + '/banners', CONFIG_PATH + '/models/defaults'}
# These handlers check the administrator role in their body instead of using a dependency.
PRIVATE_OPERATIONS = {
    ('POST', '/api/v1/knowledge/reindex'),
    ('GET', '/openai/models/{url_idx}'),
    ('GET', '/ollama/api/tags/{url_idx}'),
    ('GET', '/ollama/api/version/{url_idx}'),
    ('GET', '/ollama/v1/models/{url_idx}'),
}
WORKFLOW_POSTS = {'/api/v1/synthos/requests', '/api/v1/synthos/session', '/api/v1/synthos/desktop/authorize'}
QUICK_ORIGIN = os.environ.get('SYNTHOS_QUICK_TUNNEL_ORIGIN', '')
NAMED_ORIGIN = os.environ.get('SYNTHOS_NAMED_TUNNEL_ORIGIN', '')
QUICK_PROXY = os.environ.get('SYNTHOS_TUNNEL_PROXY_IP', '')
NAMED_PROXY = os.environ.get('SYNTHOS_NAMED_TUNNEL_PROXY_IP', '') or QUICK_PROXY
PUBLIC_ORIGINS = {}

if QUICK_ORIGIN:
    if not re.fullmatch(r'https://[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com', QUICK_ORIGIN):
        raise RuntimeError('Invalid SynthOS Quick Tunnel origin')
    PUBLIC_ORIGINS[QUICK_ORIGIN.removeprefix('https://')] = (QUICK_ORIGIN, str(ip_address(QUICK_PROXY)))

if NAMED_ORIGIN:
    named_host = NAMED_ORIGIN.removeprefix('https://')
    label = r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
    if len(named_host) > 253 or not re.fullmatch(rf'https://(?:{label}\.)+[a-z][a-z0-9-]{{0,62}}', NAMED_ORIGIN):
        raise RuntimeError('Invalid SynthOS Named Tunnel origin')
    if named_host in PUBLIC_ORIGINS:
        raise RuntimeError('Duplicate SynthOS tunnel hostname')
    PUBLIC_ORIGINS[named_host] = (NAMED_ORIGIN, str(ip_address(NAMED_PROXY)))

TRUSTED_PROXIES = {proxy for _, proxy in PUBLIC_ORIGINS.values()}
os.environ['CORS_ALLOW_ORIGIN'] = ';'.join([*LOCAL_ORIGINS.values(), *(origin for origin, _ in PUBLIC_ORIGINS.values())])

from open_webui.main import app as webui_app
from open_webui.utils.auth import get_admin_user


def requires_admin(dependency):
    return dependency.call is get_admin_user or any(requires_admin(child) for child in dependency.dependencies)


ROUTE_POLICIES = tuple(
    (route, requires_admin(route.dependant) or any((method, route.path) in PRIVATE_OPERATIONS for method in route.methods))
    for route in webui_app.routes if isinstance(route, APIRoute)
)
PRIVATE_PATTERNS = tuple(route.path_regex for route, private in ROUTE_POLICIES if private)
REDIRECT_SLASHES = webui_app.router.redirect_slashes


def in_prefix(path, prefix):
    return path == prefix or path.startswith(prefix + '/')


def is_private_request(scope):
    path = scope['path']
    if any(in_prefix(path, prefix) for prefix in PRIVATE_PREFIXES):
        return True
    if scope['type'] != 'http':
        return False
    if in_prefix(path, CONFIG_PATH) and (
        scope['method'] != 'GET' or path.rstrip('/') not in PUBLIC_CONFIG_READS
    ):
        return True

    paths = (path,)
    if REDIRECT_SLASHES and path != '/':
        paths += (path.rstrip('/') if path.endswith('/') else path + '/',)
    if not any(pattern.fullmatch(candidate) for candidate in paths for pattern in PRIVATE_PATTERNS):
        return False

    # Use the same order and method precedence as FastAPI. A private parameterized
    # route can overlap public routes such as /api/v1/users/search.
    for candidate in paths:
        partial = None
        candidate_scope = {**scope, 'path': candidate}
        for route, private in ROUTE_POLICIES:
            match, _ = route.matches(candidate_scope)
            if match is Match.FULL:
                return private
            if match is Match.PARTIAL and partial is None:
                partial = private
        if partial is not None:
            return partial
    return False


async def reject(scope, receive, send, status):
    if scope['type'] == 'websocket':
        await send({'type': 'websocket.close', 'code': 1008})
        return
    await PlainTextResponse({403: 'Forbidden', 404: 'Not found', 421: 'Unrecognized host'}[status], status)(scope, receive, send)


@lru_cache(maxsize=1)
def developer_bridge_token(filename):
    return Path(filename).read_text().strip() if filename else ''


def developer_error(status, code, message):
    headers = {'Cache-Control': 'no-store'}
    if status == 401:
        headers['WWW-Authenticate'] = 'Bearer'
    return JSONResponse({'error': {'message': message, 'type': code, 'code': code}}, status, headers=headers)


async def developer_request(scope, receive, send, target, client_ip):
    params = {}
    if scope['method'] == 'GET':
        versions = QueryParams(scope.get('query_string', b'')).getlist('client_version')
        if len(versions) == 1 and re.fullmatch(r'[A-Za-z0-9.+_-]{1,64}', versions[0]):
            params['client_version'] = versions[0]
    scope['query_string'] = urlencode(params).encode('ascii')
    request = Request(scope, receive)
    credentials = request.headers.getlist('authorization')
    if len(credentials) != 1 or not DEVELOPER_BEARER.fullmatch(credentials[0]):
        response = developer_error(401, 'invalid_api_key', '请提供有效的 Developer API Key。')
        return await response(scope, receive, send)

    client = scope.get('state', {}).get('synthos_developer_client')
    try:
        token = developer_bridge_token(os.environ.get('SYNTHOS_WEBUI_TOKEN_FILE'))
    except (OSError, UnicodeError):
        token = ''
    if not token or client is None:
        response = developer_error(503, 'developer_api_unavailable', '开发者 API 暂不可用。')
        return await response(scope, receive, send)

    headers = {}
    for name in DEVELOPER_REQUEST_HEADERS:
        values = request.headers.getlist(name)
        if len(values) == 1 and len(values[0]) <= 1024 and values[0].isascii():
            headers[name] = values[0]
    headers.update({'authorization': credentials[0], 'x-synthos-service': token,
                    'x-synthos-client-ip': client_ip, 'accept-encoding': 'identity'})
    upstream_request = client.build_request(request.method, DEVELOPER_UPSTREAM + target, headers=headers,
                                            params=params, content=request.stream() if request.method == 'POST' else None)
    try:
        upstream = await client.send(upstream_request, stream=True)
    except ClientDisconnect:
        response = developer_error(400, 'client_disconnected', '客户端已取消请求。')
    except httpx.TimeoutException:
        response = developer_error(504, 'upstream_timeout', '开发者 API 响应超时。')
    except httpx.RequestError:
        response = developer_error(502, 'upstream_unavailable', '开发者 API 暂不可用。')
    else:
        safe_headers = {name: value for name, value in upstream.headers.items()
                        if name in DEVELOPER_RESPONSE_HEADERS or name.startswith('x-ratelimit-')}
        safe_headers['cache-control'] = 'no-store'
        if safe_headers.get('content-type', '').lower().startswith('text/event-stream'):
            safe_headers['x-accel-buffering'] = 'no'

        async def stream():
            try:
                async for chunk in upstream.aiter_raw():
                    yield chunk
            finally:
                await upstream.aclose()

        response = StreamingResponse(stream(), upstream.status_code, headers=safe_headers,
                                     background=BackgroundTask(upstream.aclose))
    await response(scope, receive, send)


async def app(scope, receive, send):
    if scope['type'] == 'lifespan':
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(300, connect=3, write=60, pool=5),
            limits=httpx.Limits(max_connections=64, max_keepalive_connections=16),
            follow_redirects=False, trust_env=False,
        ) as client:
            scope.setdefault('state', {})['synthos_developer_client'] = client
            return await webui_app(scope, receive, send)
    if scope['type'] not in {'http', 'websocket'}:
        return await webui_app(scope, receive, send)

    headers = Headers(scope=scope)
    hosts = headers.getlist('host')
    if len(hosts) != 1:
        return await reject(scope, receive, send, 421)
    host = hosts[0].lower()
    peer = (scope.get('client') or ('', 0))[0]
    path = scope['path']
    internal = in_prefix(path, INTERNAL_PATH)
    public = host in PUBLIC_ORIGINS

    if internal and (host != INTERNAL_HOST or peer in TRUSTED_PROXIES):
        return await reject(scope, receive, send, 404)
    if public:
        expected_origin, proxy = PUBLIC_ORIGINS[host]
        if is_private_request(scope):
            return await reject(scope, receive, send, 404)
        addresses = headers.getlist('cf-connecting-ip')
        if peer != proxy or headers.getlist('x-forwarded-proto') != ['https'] or len(addresses) != 1:
            return await reject(scope, receive, send, 403)
        try:
            client_ip = str(ip_address(addresses[0]))
        except ValueError:
            return await reject(scope, receive, send, 403)
    elif host in LOCAL_ORIGINS:
        client_ip = peer
        expected_origin = LOCAL_ORIGINS[host]
    elif (host == INTERNAL_HOST and internal) or (
        host in {'localhost:8080', '127.0.0.1:8080'} and path == '/health' and peer == '127.0.0.1'
    ):
        client_ip = peer
        expected_origin = f'http://{host}'
    else:
        return await reject(scope, receive, send, 421)

    origins = headers.getlist('origin')
    requires_origin = scope.get('method') == 'POST' and path.rstrip('/') in WORKFLOW_POSTS
    if (origins or requires_origin) and origins != [expected_origin]:
        return await reject(scope, receive, send, 403)

    if public and (in_prefix(path, '/v1') or in_prefix(path, '/responses')):
        target = DEVELOPER_PATHS.get((scope.get('method'), path))
        if scope['type'] != 'http' or target is None or scope.get('raw_path', b'').split(b'?', 1)[0] != path.encode():
            return await reject(scope, receive, send, 404)
        return await developer_request(scope, receive, send, target, client_ip)

    strip = {b'host', b'forwarded', b'cf-connecting-ip', b'cf-connecting-ipv6', b'true-client-ip', b'x-real-ip'}
    if not internal:
        strip.add(b'x-synthos-service')
    forwarded = [(key, value) for key, value in scope['headers'] if key not in strip and not key.startswith(b'x-forwarded-')]
    scheme = 'https' if public else 'http'
    forwarded.extend([
        (b'host', host.encode('ascii')),
        (b'x-forwarded-host', host.encode('ascii')),
        (b'x-forwarded-proto', scheme.encode('ascii')),
    ])
    if client_ip:
        forwarded.append((b'x-forwarded-for', client_ip.encode('ascii')))
    scope = {**scope, 'headers': forwarded}
    if public:
        scope['scheme'] = 'wss' if scope['type'] == 'websocket' else 'https'
        scope['client'] = (client_ip, 0)

    async def secure_cookies(message):
        if message['type'] == 'http.response.start':
            response_headers = []
            for key, value in message['headers']:
                if key.lower() == b'set-cookie' and b'secure' not in {part.strip().lower() for part in value.split(b';')[1:]}:
                    value += b'; Secure'
                response_headers.append((key, value))
            message = {**message, 'headers': response_headers}
        await send(message)

    await webui_app(scope, receive, secure_cookies if public else send)
