/**
 * Forward proxy client - connects to a target through an upstream HTTP CONNECT proxy.
 * Supports both HTTP and HTTPS proxies with Basic auth.
 */
const http = require("http");
const https = require("https");
const net = require("net");

const protocol = {
	http,
	https
};

/** @type {number} Default CONNECT handshake timeout in ms */
const CONNECT_TIMEOUT = 30000;

/**
 * Connect to a target through an upstream proxy
 * @param {URL} proxy - Proxy URL (supports http:// and https://, with optional username/password)
 * @param {URL} host - Target URL (uses host property for CONNECT path, e.g. tcp://example.com:443)
 * @param {Object} [options] - Optional settings
 * @param {Function} [options.lookup] - DNS lookup function (e.g. cache.lookup from cacheable-lookup). Uses system DNS when omitted.
 * @param {net.Socket} [options.socket] - Pre-existing socket to send CONNECT through (for proxy chaining). Skips lookup when provided.
 * @param {number} [options.family] - IP address family (4 or 6). Restricts DNS resolution to IPv4 or IPv6 only.
 * @param {number} [options.timeout] - CONNECT handshake timeout in ms (default: 30000)
 * @returns {Promise<net.Socket>} Connected socket tunneled through the proxy
 */
module.exports = (proxy, host, options) => {
	const opts = options || {};
	const timeout = opts.timeout > 0 ? opts.timeout : CONNECT_TIMEOUT;

	return new Promise((resolve, reject) => {
		const protocolName = proxy.protocol.split(":")[0];

		const requestOptions = {
			port: proxy.port,
			host: proxy.hostname,
			method: "CONNECT",
			path: host.host,
			headers: {
				host: host.host,
				connection: "keep-alive",
				"keep-alive": "timeout=3600"
			}
		};

		if (opts.socket) {
			requestOptions.createConnection = () => opts.socket;
		} else if (opts.lookup) {
			requestOptions.lookup = opts.lookup;
		}

		if (opts.family) {
			requestOptions.family = opts.family;
		}

		if(protocolName === "https") {
			requestOptions.agent = new https.Agent({
				servername: proxy.hostname
			});
		}

		if(proxy.username) {
			requestOptions.headers["Proxy-Authorization"] = `Basic ${Buffer.from(
				decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)
			).toString("base64")}`;
		}

		// Handshake progress and the resolved proxy address, so a timeout tells
		// a dead TCP dial apart from a slow TLS handshake or a proxy that never
		// answers the CONNECT - and a bad DNS answer from all of them.
		let phase = "pre-socket";
		let address = net.isIP(proxy.hostname) ? proxy.hostname : "unresolved";

		const req = protocol[protocolName].request(requestOptions);

		req.on("socket", (socket) => {
			// A pre-existing socket (proxy chaining) is already connected, so
			// "connect" never fires on it
			phase = socket.connecting === false ? "tcp-connected" : "tcp-pending";

			if(socket.remoteAddress) {
				address = socket.remoteAddress;
			}

			socket.once("lookup", (error, resolved) => {
				if(!error) {
					address = resolved;
				}
			});

			socket.once("connect", () => {
				phase = "tcp-connected";
			});

			socket.once("secureConnect", () => {
				phase = "tls-connected";
			});
		});

		req.setTimeout(timeout, () => {
			const error = new Error(`CONNECT timeout after ${timeout}ms at ${phase} to ${address} (${proxy.toString()}) (${host})`);
			error.code = "ETIMEDOUT";
			error.phase = phase;
			error.address = address;

			req.destroy(error);
		});

		req.end();

		req.on("connect", (res, socket, head) => {
			if(res.statusCode !== 200) {
				socket.destroy();

				const error = new Error(`Proxy server returned ${res.statusCode} (${res.statusMessage}) (${proxy.toString()}) (${host})`);
				error.response = res;

				return reject(error);
			}

			// Any bytes the upstream sent right after the 200 (a server-first
			// banner coalesced into the same segment) were already read off the
			// socket and handed to us here. Put them back so the caller does not
			// lose them when it starts reading/piping.
			if(head && head.length > 0) {
				socket.unshift(head);
			}

			resolve(socket);
		});

		req.on("error", (error) => {
			req.destroy();

			if(req.socket) {
				req.socket.destroy();
			}

			reject(error);
		});
	});
};
