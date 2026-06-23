import http2 from 'node:http2';
import {spawnSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {promisify} from 'node:util';
import type net from 'node:net';
import type {ExecutionContext} from 'ava';

export type Http2RequestHandler = (
	stream: http2.ServerHttp2Stream,
	headers: http2.IncomingHttpHeaders,
) => void;

export type ExtendedHttp2TestServer = {
	server: http2.Http2SecureServer;
	url: string;
	port: number;
	key: Uint8Array;
	cert: Uint8Array;
	on: (handler: Http2RequestHandler) => void;
	close: () => Promise<void>;
};

/**
 * Creates a TLS HTTP/2 (h2) server for integration testing.
 *
 * Uses a self-signed certificate generated via openssl. The caller must configure
 * their undici Agent with `connect: { rejectUnauthorized: false }` to accept it.
 *
 * If `t` is provided, teardown is registered automatically.
 */
export async function createHttp2TestServer(t?: ExecutionContext): Promise<ExtendedHttp2TestServer> {
	const temporaryDir = os.tmpdir();
	const id = Math.floor(Math.random() * 1e9).toString(36);
	const keyPath = path.join(temporaryDir, `ky-test-${id}.key`);
	const certPath = path.join(temporaryDir, `ky-test-${id}.crt`);

	const result = spawnSync('openssl', [
		'req',
		'-x509',
		'-newkey',
		'rsa:2048',
		'-nodes',
		'-keyout',
		keyPath,
		'-out',
		certPath,
		'-days',
		'1',
		'-subj',
		'/CN=localhost',
	], {stdio: 'pipe'});

	if (result.status !== 0) {
		throw new Error(`openssl failed: ${result.stderr.toString().slice(0, 200)}`);
	}

	const key = fs.readFileSync(keyPath);
	const cert = fs.readFileSync(certPath);

	// Remove temp cert files immediately - we have the buffers
	try {
		fs.unlinkSync(keyPath);
		fs.unlinkSync(certPath);
	} catch {}

	const server = http2.createSecureServer({key, cert});
	const handlers: Http2RequestHandler[] = [];

	server.on('stream', (stream, headers) => {
		for (const handler of handlers) {
			handler(stream, headers);
		}
	});

	server.on('error', () => {
		// Suppress server-level errors - individual tests handle stream errors
	});

	await promisify(server.listen.bind(server) as (callback: () => void) => void)();

	const {port} = server.address() as net.AddressInfo;
	const url = `https://localhost:${port}`;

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
		key,
		cert,
		on(handler: Http2RequestHandler) {
			handlers.push(handler);
		},
		close,
	};
}
