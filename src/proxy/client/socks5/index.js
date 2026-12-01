/**
 * SOCKS5 proxy client - connects to a target through an upstream SOCKS5 proxy.
 * Wraps the `socks` package SocksClient.
 */
const SocksClient = require("socks").SocksClient;

/** @type {number} Default SOCKS handshake timeout in ms */
const CONNECT_TIMEOUT = 30000;

/**
 * Connect to a target through an upstream SOCKS5 proxy
 * @param {URL} proxy - SOCKS proxy URL (supports socks5://, with optional username:password)
 * @param {URL} target - Target URL (uses hostname and port, e.g. tcp://example.com:443)
 * @param {Object} [options] - Optional settings
 * @param {Function} [options.lookup] - DNS lookup function for the proxy's own hostname. The target hostname is always resolved by the proxy.
 * @param {number} [options.family] - IP address family (4 or 6) for reaching the proxy.
 * @param {net.Socket} [options.socket] - Pre-existing socket to send SOCKS handshake through (for proxy chaining). Skips lookup when provided.
 * @param {number} [options.timeout] - Connect + SOCKS handshake timeout in ms (default: 30000)
 * @returns {Promise<net.Socket>} Connected socket tunneled through the proxy
 */
module.exports = (proxy, target, options) => {
	const opts = options || {};

	const socksOpts = {
		command: "connect",
		proxy: {
			host: proxy.hostname,
			port: parseInt(proxy.port, 10) || 1080,
			type: 5
		},
		destination: {
			host: target.hostname,
			port: parseInt(target.port, 10) || 80
		},
		timeout: opts.timeout > 0 ? opts.timeout : CONNECT_TIMEOUT
	};

	if (opts.lookup || opts.family) {
		socksOpts.socket_options = {};

		if (opts.lookup) {
			socksOpts.socket_options.lookup = opts.lookup;
		}

		if (opts.family) {
			socksOpts.socket_options.family = opts.family;
		}
	}

	if (proxy.username) {
		socksOpts.proxy.userId = decodeURIComponent(proxy.username);
		socksOpts.proxy.password = decodeURIComponent(proxy.password);
	}

	if (opts.socket) {
		socksOpts.existing_socket = opts.socket;
	}

	return SocksClient.createConnection(socksOpts).then((info) => {
		return info.socket;
	});
};
