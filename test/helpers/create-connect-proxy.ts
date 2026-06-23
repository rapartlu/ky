import http from 'node:http';
import net, {type AddressInfo} from 'node:net';
import {promisify} from 'node:util';
import type {ExecutionContext} from 'ava';

export type ExtendedConnectProxy = {
	server: http.Server;
	url: string;
	port: number;
	/** The `host:port` of the most recent CONNECT tunnel, or undefined if none. */
	lastConnectTarget: () => string | undefined;
	/** Number of CONNECT tunnels opened. */
	connectCount: () => number;
	close: () => Promise<void>;
};

/**
 * Creates an HTTP CONNECT proxy for integration testing.
 *
 * The proxy tunnels raw TCP between the client and the requested target, which is
 * what an undici `ProxyAgent` uses to reach an HTTPS origin. It does not inspect or
 * modify the tunnelled bytes, so the inner TLS (and any HTTP/2 negotiation) happens
 * end-to-end between the client and the origin.
 *
 * If `t` is provided, teardown is registered automatically.
 */
export async function createConnectProxy(t?: ExecutionContext): Promise<ExtendedConnectProxy> {
	let connectTarget: string | undefined;
	let connects = 0;

	const server = http.createServer((_request, response) => {
		// Non-CONNECT requests are not supported by this proxy.
		response.writeHead(405);
		response.end('This proxy only supports CONNECT');
	});

	server.on('connect', (request, clientSocket, head) => {
		connects++;
		connectTarget = request.url;
		const [host, port] = (request.url ?? '').split(':');

		const upstream = net.connect(Number(port), host, () => {
			clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
			if (head.length > 0) {
				upstream.write(head);
			}

			upstream.pipe(clientSocket);
			clientSocket.pipe(upstream);
		});

		upstream.on('error', () => clientSocket.destroy());
		clientSocket.on('error', () => upstream.destroy());
	});

	server.on('error', () => {
		// Suppress proxy-level errors - tests assert on the client-side outcome.
	});

	await promisify(server.listen.bind(server) as (callback: () => void) => void)();

	const {port} = server.address() as AddressInfo;
	const url = `http://localhost:${port}`;

	const close = async () => {
		server.closeAllConnections?.();
		await promisify(server.close.bind(server))();
	};

	if (t) {
		t.teardown(close);
	}

	return {
		server,
		url,
		port,
		lastConnectTarget: () => connectTarget,
		connectCount: () => connects,
		close,
	};
}
