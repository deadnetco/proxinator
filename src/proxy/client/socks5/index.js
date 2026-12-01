/**
 * SOCKS5 proxy client - connects to a target through an upstream SOCKS5 proxy.
 * Dials the proxy itself and runs the `socks` package SocksClient handshake
 * over that socket, so failures keep their real socket error (with its code)
 * and timeouts report how far the handshake got - the same shape as the
 * forward client.
 */
const net = require("net");
const SocksClient = require("socks").SocksClient;

/** @type {number} Default connect + SOCKS handshake timeout in ms */
const CONNECT_TIMEOUT = 30000;

/** @type {number} Extra time given to the socks package's own timer, so ours (with phase and address) fires first */
const SOCKS_TIMER_SLACK = 1000;

/**
 * Connect to a target through an upstream SOCKS5 proxy
 * @param {URL} proxy - SOCKS proxy URL (socks5:// or socks5h://, with optional username:password)
 * @param {URL} target - Target URL (uses hostname and port, e.g. tcp://example.com:443)
 * @param {Object} [options] - Optional settings
 * @param {Function} [options.lookup] - DNS lookup function for the proxy's own hostname. The target hostname is always resolved by the proxy.
 * @param {number} [options.family] - IP address family (4 or 6) for reaching the proxy.
 * @param {net.Socket} [options.socket] - Pre-existing socket to send SOCKS handshake through (for proxy chaining). Skips lookup when provided.
 * @param {number} [options.timeout] - Connect + SOCKS handshake timeout in ms (default: 30000). Rejects with code ETIMEDOUT plus `phase` (tcp-pending, tcp-connected) and the proxy `address`
 * @returns {Promise<net.Socket>} Connected socket tunneled through the proxy
 */
module.exports = (proxy, target, options) => {
	const opts = options || {};
	const timeout = opts.timeout > 0 ? opts.timeout : CONNECT_TIMEOUT;
	const port = parseInt(proxy.port, 10) || 1080;

	const socksOpts = {
		command: "connect",
		proxy: {
			host: proxy.hostname,
			port: port,
			type: 5
		},
		destination: {
			host: target.hostname,
			port: parseInt(target.port, 10) || 80
		},
		timeout: timeout + SOCKS_TIMER_SLACK
	};

	if (proxy.username) {
		socksOpts.proxy.userId = decodeURIComponent(proxy.username);
		socksOpts.proxy.password = decodeURIComponent(proxy.password);
	}

	let socket = opts.socket;

	// Resolved proxy address, for timeout errors
	let address = net.isIP(proxy.hostname) ? proxy.hostname : "unresolved";

	if (!socket) {
		const connectOptions = {
			host: proxy.hostname,
			port: port
		};

		if (opts.lookup) {
			connectOptions.lookup = opts.lookup;
		}

		if (opts.family) {
			connectOptions.family = opts.family;
		}

		socket = net.connect(connectOptions);

		socket.once("lookup", (error, resolved) => {
			if (!error) {
				address = resolved;
			}
		});
	}

	socksOpts.existing_socket = socket;

	return new Promise((resolve, reject) => {
		let settled = false;

		const settle = (callback, value) => {
			if (settled) {
				return;
			}

			settled = true;
			clearTimeout(timer);
			socket.off("error", onSocketError);
			callback(value);
		};

		// The socks package rethrows socket errors as message-only
		// SocksClientErrors; reject with the original (it keeps its code).
		// Registered before the handshake starts, so it runs first.
		const onSocketError = (error) => {
			settle(reject, error);
		};

		socket.on("error", onSocketError);

		const timer = setTimeout(() => {
			// Read from the socket itself: the socks package emits a synthetic
			// "connect" on the socket it is given, so that event can't be trusted
			const phase = socket.connecting ? "tcp-pending" : "tcp-connected";
			const error = new Error(`SOCKS5 timeout after ${timeout}ms at ${phase} to ${address} (${proxy.toString()}) (${target})`);
			error.code = "ETIMEDOUT";
			error.phase = phase;
			error.address = address;

			socket.destroy(error);
		}, timeout);

		SocksClient.createConnection(socksOpts).then((info) => {
			settle(resolve, info.socket);
		}, (error) => {
			settle(reject, error);
		});
	});
};
