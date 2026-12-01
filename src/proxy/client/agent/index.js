/**
 * HTTP/HTTPS agents that tunnel requests through a proxy chain.
 * Work as a drop-in for http.request/https.request options.agent (and got's
 * `agent: { http, https }`).
 */
const http = require("http");
const https = require("https");
const tls = require("tls");
const chain = require("../chain");

/**
 * Open a tunnel to the host:port an agent was asked to connect to
 * @param {URL[]} proxies - Proxy chain
 * @param {Object} connectOptions - Options Node's Agent passes to createConnection (host, port, servername, ...)
 * @param {Object} opts - Agent options (lookup, family, timeout, connect)
 * @returns {Promise<net.Socket>} Socket tunneled to the target
 */
const openTunnel = (proxies, connectOptions, opts) => {
	const host = connectOptions.host;
	const port = connectOptions.port;

	const hostPart = host.indexOf(":") !== -1 ? "[" + host + "]" : host;

	let targetPromise = Promise.resolve(new URL("tcp://" + hostPart + ":" + port));

	if (opts.connect) {
		targetPromise = opts.connect(host, port);
	}

	return targetPromise.then((target) => {
		return chain(proxies, target, {
			lookup: opts.lookup,
			family: opts.family,
			timeout: opts.timeout
		});
	});
};

/**
 * Create an HTTP agent that tunnels connections through a proxy chain.
 * For https:// URLs use `httpsAgent` - Node refuses an http.Agent there.
 * @param {URL[]} proxies - Array of proxy URLs to chain through (http, https, socks5)
 * @param {Object} [options] - Optional settings
 * @param {Function} [options.lookup] - DNS lookup function for the first hop
 * @param {number} [options.family] - IP address family (4 or 6). Restricts DNS resolution to IPv4 or IPv6 only.
 * @param {number} [options.timeout] - Tunnel setup timeout per hop in ms (passed to each client)
 * @param {Function} [options.connect] - Transform tunnel target: (host, port) => Promise<URL>. Use to obfuscate CONNECT destination (e.g. nip.io) while TLS SNI uses the real hostname.
 * @returns {http.Agent} Agent with createConnection routed through the proxy chain
 */
const createAgent = (proxies, options) => {
	const opts = options || {};

	const agent = new http.Agent({ keepAlive: false });

	agent.createConnection = (connectOptions, callback) => {
		openTunnel(proxies, connectOptions, opts)
			.then((socket) => {
				callback(null, socket);
			})
			.catch(callback);
	};

	return agent;
};

/**
 * Create an HTTPS agent that tunnels connections through a proxy chain and
 * runs TLS to the target inside the tunnel. SNI and certificate checks use the
 * requested hostname, even when `connect` obfuscates the tunnel target.
 * @param {URL[]} proxies - Array of proxy URLs to chain through (http, https, socks5)
 * @param {Object} [options] - Same options as `agent`
 * @returns {https.Agent} Agent with createConnection routed through the proxy chain
 */
const createHttpsAgent = (proxies, options) => {
	const opts = options || {};

	const agent = new https.Agent({ keepAlive: false });

	agent.createConnection = (connectOptions, callback) => {
		openTunnel(proxies, connectOptions, opts)
			.then((socket) => {
				// TLS options (servername, ca, rejectUnauthorized, ...) come from
				// the request; only the transport is replaced by the tunnel.
				const tlsSocket = tls.connect(Object.assign({}, connectOptions, {
					socket: socket
				}));

				callback(null, tlsSocket);
			})
			.catch(callback);
	};

	return agent;
};

module.exports = createAgent;
module.exports.https = createHttpsAgent;
