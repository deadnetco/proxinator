/**
 * Rotating proxy pool: one local CONNECT proxy in front of many upstreams.
 *
 * Each client tunnel goes out through a weighted-random upstream from the pool
 * (HTTP, HTTPS and SOCKS5 can be mixed). If an upstream is down, the tunnel
 * fails over to another one before the client ever sees an error.
 *
 *   UPSTREAMS="socks5://user:pass@10.0.0.1:1080#3,http://10.0.0.2:8080" node examples/rotatingPool.js
 *   curl -x http://127.0.0.1:8080 https://ifconfig.co/json
 *
 * `#3` gives an upstream weight 3 (default 1). Set PROXY_USER / PROXY_PASS to
 * require Basic auth from clients. The response to CONNECT carries an
 * X-Upstream-Proxy header naming the upstream that was used.
 */
const proxinator = require("../src");

const PORT = parseInt(process.env.PORT, 10) || 8080;
const UPSTREAMS = (process.env.UPSTREAMS || "").split(",").filter(Boolean);
const PROXY_USER = process.env.PROXY_USER;
const PROXY_PASS = process.env.PROXY_PASS;

/** @type {number} Upstreams tried per client tunnel before giving up */
const MAX_ATTEMPTS = 3;
/** @type {number} Per-upstream CONNECT / SOCKS handshake budget in ms */
const DIAL_TIMEOUT = 5000;
const IDLE_TIMEOUT = 5 * 60 * 1000;
const MAX_LIFETIME = 60 * 60 * 1000;

if(UPSTREAMS.length === 0) {
	console.error("Set UPSTREAMS to a comma-separated list of proxy URLs, e.g.");
	console.error("UPSTREAMS=\"socks5://user:pass@10.0.0.1:1080#3,http://10.0.0.2:8080\"");
	process.exit(1);
}

// "url#weight" -> { url, weight }
const upstreams = UPSTREAMS.map((entry) => {
	const url = new URL(entry.trim());
	const weight = parseInt(url.hash.slice(1), 10) || 1;

	url.hash = "";

	return { url: url, weight: weight };
});

// Random public resolvers + cache, with censorship sinkholes filtered out
const lookup = proxinator.utils.dnsLookup(null, { ipv6: false });

/**
 * Weighted-random pick among the upstreams this tunnel has not tried yet
 * @param {Object[]} tried - Upstreams already tried for this tunnel
 * @returns {Object|undefined} Upstream, or undefined when all were tried
 */
const pickUpstream = (tried) => {
	const untried = upstreams.filter((upstream) => {
		return tried.indexOf(upstream) === -1;
	});

	if(untried.length === 0) {
		return undefined;
	}

	const pool = proxinator.utils.balancer();

	pool.addMany(untried.map((upstream) => {
		return { candidate: upstream, weight: upstream.weight };
	}));

	return pool.getRandomCandidate();
};

const isAuthorized = (auth) => {
	if(!PROXY_USER) {
		return true;
	}

	return Boolean(auth) && auth.username === PROXY_USER && auth.password === PROXY_PASS;
};

const server = proxinator.server.forward({
	idleTimeout: IDLE_TIMEOUT,
	maxLifetime: MAX_LIFETIME
});

server.on("connection", (connection) => {
	if(!isAuthorized(connection.getAuth())) {
		return connection.error(new Error("Proxy Authentication Required"), 407, {
			"Proxy-Authenticate": "Basic realm=\"proxinator\""
		});
	}

	const destination = connection.getDestination();
	const tried = [];

	const dial = () => {
		const upstream = pickUpstream(tried);

		if(!upstream || tried.length >= MAX_ATTEMPTS) {
			return connection.error(new Error("Bad Gateway"), 502);
		}

		tried.push(upstream);

		// chain() picks the client from the URL: CONNECT for http/https,
		// SOCKS5 for socks5/socks5h
		return proxinator.client.chain([upstream.url], destination, {
			lookup: lookup,
			timeout: DIAL_TIMEOUT
		}).then((socket) => {
			console.log(destination.host, "via", upstream.url.host);

			connection.bind(socket, {
				headers: { "X-Upstream-Proxy": upstream.url.host }
			});
		}).catch((error) => {
			console.log(destination.host, "failed via", upstream.url.host + ":", error.code || error.message);

			return dial();
		});
	};

	dial();
});

server.on("error", (error) => {
	console.error("tunnel error:", error.message);
});

server.http.listen(PORT, () => {
	console.log("Rotating pool on :" + PORT + " over " + upstreams.length + " upstreams:");

	upstreams.forEach((upstream) => {
		console.log("  " + upstream.url.protocol + "//" + upstream.url.host + " (weight " + upstream.weight + ")");
	});

	console.log("Test with: curl -x http://127.0.0.1:" + PORT + " https://ifconfig.co/json");
});
