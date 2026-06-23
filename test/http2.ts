/**
 * HTTP/2 integration tests.
 *
 * These tests use a real TLS HTTP/2 server (via node:http2) with an undici Agent
 * configured with `allowH2: true`. This validates the full request lifecycle
 * documented in the readme: ky → dispatcher → undici H2 negotiation → server.
 *
 * The undici devDependency must match the version bundled in the Node.js runtime.
 * These tests target Node.js ≥22 with undici v7.
 */
import test from 'ava';
import {Agent, Pool, ProxyAgent} from 'undici';
import ky, {HTTPError} from '../source/index.js';
import {createHttp2TestServer} from './helpers/create-http2-test-server.js';
import {createConnectProxy} from './helpers/create-connect-proxy.js';

// Build a reusable Agent factory so tests don't duplicate connect options.
const createH2Agent = (extraOptions?: Parameters<typeof Agent>[0]) => new Agent({
	connect: {
		rejectUnauthorized: false,
		servername: 'localhost',
	},
	allowH2: true,
	...extraOptions,
});

test('GET request over HTTP/2', async t => {
	const server = await createHttp2TestServer(t);
	server.on((stream, headers) => {
		t.is(headers[':method'], 'GET');
		t.is(stream.session.alpnProtocol, 'h2');
		stream.respond({':status': 200, 'content-type': 'text/plain; charset=utf-8'});
		stream.end('hello-h2');
	});

	const agent = createH2Agent();
	t.teardown(() => agent.destroy());

	const text = await ky(server.url, {dispatcher: agent}).text();
	t.is(text, 'hello-h2');
});

test('POST request over HTTP/2', async t => {
	const server = await createHttp2TestServer(t);
	server.on((stream, headers) => {
		t.is(headers[':method'], 'POST');
		stream.respond({':status': 200, 'content-type': 'text/plain; charset=utf-8'});
		stream.end('post-ok');
	});

	const agent = createH2Agent();
	t.teardown(() => agent.destroy());

	const text = await ky.post(server.url, {dispatcher: agent}).text();
	t.is(text, 'post-ok');
});

test('JSON response over HTTP/2', async t => {
	const server = await createHttp2TestServer(t);
	server.on((stream, headers) => {
		const proto = stream.session.alpnProtocol;
		stream.respond({':status': 200, 'content-type': 'application/json; charset=utf-8'});
		stream.end(JSON.stringify({protocol: proto, method: headers[':method']}));
	});

	const agent = createH2Agent();
	t.teardown(() => agent.destroy());

	const json = await ky(server.url, {dispatcher: agent}).json<{protocol: string; method: string}>();
	t.is(json.protocol, 'h2');
	t.is(json.method, 'GET');
});

test('POST with JSON body over HTTP/2', async t => {
	const server = await createHttp2TestServer(t);
	server.on(stream => {
		const chunks: Uint8Array[] = [];
		stream.on('data', (chunk: Uint8Array) => {
			chunks.push(chunk);
		});
		stream.on('end', () => {
			const body = Buffer.concat(chunks).toString();
			stream.respond({':status': 200, 'content-type': 'application/json; charset=utf-8'});
			stream.end(JSON.stringify({received: JSON.parse(body)}));
		});
	});

	const agent = createH2Agent();
	t.teardown(() => agent.destroy());

	const payload = {foo: 'bar', num: 42};
	const json = await ky.post(server.url, {
		dispatcher: agent,
		json: payload,
	}).json<{received: typeof payload}>();

	t.deepEqual(json.received, payload);
});

test('HTTPError thrown on 4xx over HTTP/2', async t => {
	const server = await createHttp2TestServer(t);
	server.on(stream => {
		stream.respond({':status': 404, 'content-type': 'text/plain; charset=utf-8'});
		stream.end('not found');
	});

	const agent = createH2Agent();
	t.teardown(() => agent.destroy());

	await t.throwsAsync(
		ky(`${server.url}/missing`, {dispatcher: agent, retry: 0}).text(),
		{instanceOf: HTTPError},
	);
});

test('HTTPError thrown on 5xx over HTTP/2', async t => {
	const server = await createHttp2TestServer(t);
	server.on(stream => {
		stream.respond({':status': 500});
		stream.end();
	});

	const agent = createH2Agent();
	t.teardown(() => agent.destroy());

	const error = await t.throwsAsync<HTTPError>(
		ky(`${server.url}/fail`, {dispatcher: agent, retry: 0}).text(),
		{instanceOf: HTTPError},
	);
	t.is(error?.response.status, 500);
});

test('throwHttpErrors: false returns response on 4xx over HTTP/2', async t => {
	const server = await createHttp2TestServer(t);
	server.on(stream => {
		stream.respond({':status': 401, 'content-type': 'text/plain; charset=utf-8'});
		stream.end('unauthorized');
	});

	const agent = createH2Agent();
	t.teardown(() => agent.destroy());

	const response = await ky(server.url, {
		dispatcher: agent,
		throwHttpErrors: false,
	});
	t.is(response.status, 401);
	t.is(await response.text(), 'unauthorized');
});

test('retry on 503 over HTTP/2', async t => {
	let requestCount = 0;
	const server = await createHttp2TestServer(t);
	server.on(stream => {
		requestCount++;
		if (requestCount < 3) {
			stream.respond({':status': 503});
			stream.end();
		} else {
			stream.respond({':status': 200, 'content-type': 'text/plain; charset=utf-8'});
			stream.end('finally ok');
		}
	});

	const agent = createH2Agent();
	t.teardown(() => agent.destroy());

	const text = await ky(server.url, {
		dispatcher: agent,
		retry: {limit: 3, statusCodes: [503]},
	}).text();

	t.is(text, 'finally ok');
	t.is(requestCount, 3);
});

test('beforeRequest and afterResponse hooks fire over HTTP/2', async t => {
	t.plan(2);
	const server = await createHttp2TestServer(t);
	server.on(stream => {
		stream.respond({':status': 200, 'content-type': 'text/plain; charset=utf-8'});
		stream.end('ok');
	});

	const agent = createH2Agent();
	t.teardown(() => agent.destroy());

	await ky(server.url, {
		dispatcher: agent,
		hooks: {
			beforeRequest: [
				({request}) => {
					t.is(request.url, `${server.url}/`);
				},
			],
			afterResponse: [
				({response}) => {
					t.is(response.status, 200);
					return response;
				},
			],
		},
	}).text();
});

test('Pool-based H2 dispatcher (README pattern)', async t => {
	const server = await createHttp2TestServer(t);
	server.on(stream => {
		const proto = stream.session.alpnProtocol;
		stream.respond({':status': 200, 'content-type': 'text/plain; charset=utf-8'});
		stream.end(`protocol=${proto}`);
	});

	// This mirrors the documented pattern in the readme exactly,
	// with the addition of connect options for the self-signed cert.
	const agent = new Agent({
		connect: {
			rejectUnauthorized: false,
			servername: 'localhost',
		},
		factory(origin, options) {
			return new Pool(origin, {
				...options,
				allowH2: true,
			});
		},
	});
	t.teardown(() => agent.destroy());

	const text = await ky(server.url, {dispatcher: agent}).text();
	t.is(text, 'protocol=h2');
});

test('dispatcher option is forwarded to fetch unchanged', async t => {
	// Verifies ky passes a dispatcher (here a mock shaped like a ProxyAgent) through
	// to the underlying fetch call without stripping or modifying it. This is the
	// forwarding path that makes the real ProxyAgent tests below possible, checked
	// here without a network so it stays fast and deterministic.
	t.plan(1);

	const mockDispatcher = {
		// eslint-disable-next-line @typescript-eslint/no-empty-function
		dispatch() {},
		_allowH2: true,
		_proxyUri: 'http://proxy.example.com:8080',
	};

	const customFetch: typeof fetch = async (_request, init) => {
		t.is((init as Record<string, unknown>).dispatcher, mockDispatcher);
		return new Response('proxied');
	};

	await ky('https://example.com', {
		dispatcher: mockDispatcher,
		fetch: customFetch,
	}).text();
});

test('request through a CONNECT proxy (ProxyAgent)', async t => {
	// The server accepts http/1.1 too, since undici negotiates http/1.1 over the
	// CONNECT tunnel for a plain ProxyAgent.
	const server = await createHttp2TestServer(t, {allowHttp1: true});
	server.onHttp1((request, response) => {
		response.writeHead(200, {'content-type': 'text/plain; charset=utf-8'});
		response.end(`via-proxy ${request.url ?? ''}`);
	});

	const proxy = await createConnectProxy(t);
	const agent = new ProxyAgent({
		uri: proxy.url,
		requestTls: {
			rejectUnauthorized: false,
			servername: 'localhost',
		},
	});
	t.teardown(() => agent.destroy());

	const text = await ky(`${server.url}/resource`, {dispatcher: agent}).text();

	t.is(text, 'via-proxy /resource');
	// Confirm the request actually went through the proxy tunnel to the origin.
	t.is(proxy.lastConnectTarget(), `localhost:${server.port}`);
	t.is(proxy.connectCount(), 1);
});

test('ProxyAgent with allowH2 completes a request (readme combine pattern)', async t => {
	// Mirrors the readme "Combine proxy and HTTP/2" example: a ProxyAgent created
	// with `allowH2: true`. The protocol negotiated over the tunnel depends on the
	// undici/runtime version, so this asserts the request completes end-to-end
	// rather than pinning the ALPN value.
	const server = await createHttp2TestServer(t, {allowHttp1: true});
	server.on(stream => {
		stream.respond({':status': 200, 'content-type': 'text/plain; charset=utf-8'});
		stream.end('h2-via-proxy');
	});
	server.onHttp1((_request, response) => {
		response.writeHead(200, {'content-type': 'text/plain; charset=utf-8'});
		response.end('h1-via-proxy');
	});

	const proxy = await createConnectProxy(t);
	const agent = new ProxyAgent({
		uri: proxy.url,
		allowH2: true,
		requestTls: {
			rejectUnauthorized: false,
			servername: 'localhost',
		},
	});
	t.teardown(() => agent.destroy());

	const response = await ky(`${server.url}/combined`, {dispatcher: agent});

	t.is(response.status, 200);
	t.regex(await response.text(), /via-proxy$/);
	t.is(proxy.connectCount(), 1);
});

test('HTTPError through a CONNECT proxy', async t => {
	const server = await createHttp2TestServer(t, {allowHttp1: true});
	server.onHttp1((_request, response) => {
		response.writeHead(503, {'content-type': 'text/plain; charset=utf-8'});
		response.end('unavailable');
	});

	const proxy = await createConnectProxy(t);
	const agent = new ProxyAgent({
		uri: proxy.url,
		requestTls: {
			rejectUnauthorized: false,
			servername: 'localhost',
		},
	});
	t.teardown(() => agent.destroy());

	const error = await t.throwsAsync<HTTPError>(
		ky(`${server.url}/down`, {dispatcher: agent, retry: 0}).text(),
		{instanceOf: HTTPError},
	);
	t.is(error?.response.status, 503);
	t.is(proxy.connectCount(), 1);
});
