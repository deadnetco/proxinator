/**
 * DNS resolver factory with random server selection and rate limiting.
 * Creates a fresh Resolver per query, picking 4 random servers from the list.
 * Returns a new RandomResolver instance on each call.
 * @module utils/dns
 */
const dns = require("dns");
const ipaddr = require("ipaddr.js");
const wrapper = require("queue-promised").wrapper;

/** @type {string[]} ipaddr.js range names considered bogus for DNS responses */
const DEFAULT_BOGUS_RANGES = [
	"unspecified", "loopback", "private", "linkLocal",
	"carrierGradeNat", "multicast", "broadcast", "uniqueLocal"
];

/**
 * Sinkhole IPs that censoring resolvers hand out instead of the real answer.
 * The Great Firewall of China, Russian ISPs (enforcing the national
 * blocklist) and resolvers behind web filters such as FortiGuard answer
 * blocked domains - VPN and proxy hosts among them - with a block page or
 * blackhole address that refuses or drops every connection, or serves a
 * self-signed certificate.
 * Treating these answers as bogus makes the resolver retry on another random
 * server, so lookups keep working even when the picked server sits behind a
 * DNS block in one of those countries.
 * @type {string[]}
 */
const DEFAULT_BOGUS_IPS = [
	// site-bl.cpx.ru (RU blocklist page)
	"81.200.2.238",
	// JSC Teleport Telecom (RU blocklist page)
	"109.71.197.10",
	// Akamai addresses filtering resolvers answer for *.proxy.nordvpn.com
	"104.77.161.196",
	"2.18.188.209",
	// FortiGuard web filter block page (resolvers behind FortiGate DNS filtering)
	"208.91.112.55"
];

/** @type {string[]} Resolve methods that return IP addresses and should be filtered */
const IP_METHODS = ["resolve4", "resolve6"];

/**
 * Check if an IP address is a known sinkhole or falls within any of the bogus ranges.
 * @param {string} ip - IP address string
 * @param {string[]} bogusRanges - Array of ipaddr.js range name strings
 * @param {string[]} [bogusIPs] - Exact IP addresses to treat as bogus (default: none)
 * @returns {boolean} True if the IP is bogus
 */
function isBogusIP(ip, bogusRanges, bogusIPs) {
	if (Array.isArray(bogusIPs) && bogusIPs.indexOf(ip) !== -1) {
		return true;
	}

	try {
		const parsed = ipaddr.parse(ip);
		return bogusRanges.indexOf(parsed.range()) !== -1;
	} catch (err) { // eslint-disable-line no-unused-vars
		return false;
	}
}

/**
 * Get the IP address of a resolve result entry.
 * Plain calls return strings; `{ ttl: true }` calls (as cacheable-lookup makes) return `{ address, ttl }`.
 * @param {string|{address: string}} entry - Resolve result entry
 * @returns {string} IP address
 */
function addressOf(entry) {
	if (typeof entry === "string") {
		return entry;
	}

	return entry.address;
}

/**
 * Check if any IP in a result array is bogus.
 * @param {Array<string|{address: string}>} results - IP address strings, or `{ address, ttl }` entries
 * @param {string[]} bogusRanges - Array of ipaddr.js range name strings
 * @param {string[]} [bogusIPs] - Exact IP addresses to treat as bogus (default: none)
 * @returns {boolean} True if any result IP is bogus
 */
function hasBogusIPs(results, bogusRanges, bogusIPs) {
	return results.some((entry) => isBogusIP(addressOf(entry), bogusRanges, bogusIPs));
}

/**
 * Drop bogus IPs from a result array.
 * @param {Array<string|{address: string}>} results - IP address strings, or `{ address, ttl }` entries
 * @param {string[]} bogusRanges - Array of ipaddr.js range name strings
 * @param {string[]} [bogusIPs] - Exact IP addresses to treat as bogus (default: none)
 * @returns {Array<string|{address: string}>} Results without bogus entries
 */
function withoutBogusIPs(results, bogusRanges, bogusIPs) {
	return results.filter((entry) => !isBogusIP(addressOf(entry), bogusRanges, bogusIPs));
}

/**
 * Determine if a resolve method + args should be filtered for bogus IPs.
 * @param {string} method - Resolver method name
 * @param {Array} args - Arguments passed to the method
 * @returns {boolean} True if results should be checked for bogus IPs
 */
function shouldFilterResolve(method, args) {
	if (IP_METHODS.indexOf(method) !== -1) {
		return true;
	}

	if (method === "resolve") {
		const rrtype = args[1];
		return !rrtype || rrtype === "A" || rrtype === "AAAA";
	}

	return false;
}

/**
 * Determine if a resolve method + args queries AAAA records.
 * @param {string} method - Resolver method name
 * @param {Array} args - Arguments passed to the method
 * @returns {boolean} True for resolve6 and resolve(host, "AAAA")
 */
function isIPv6Query(method, args) {
	return method === "resolve6" || (method === "resolve" && args[1] === "AAAA");
}

/** @type {string[]} DNS resolver methods to wrap with rate limiting */
const RESOLVE_METHODS = [
	"resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa",
	"resolveCname", "resolveMx", "resolveNaptr", "resolveNs",
	"resolvePtr", "resolveSoa", "resolveSrv", "resolveTlsa",
	"resolveTxt", "reverse"
];

/**
 * Pick 4 random server addresses from a list
 * @param {string[]} servers - Array of DNS server IP addresses
 * @returns {string[]} Array of 4 random DNS server IP addresses
 */
function pickRandomServers(servers) {
	return Array(4)
		.fill()
		.map(() => Math.floor(Math.random() * servers.length))
		.map((i) => servers[i]);
}

/**
 * DNS resolver that routes each query through random servers.
 * All standard resolve methods are overridden with rate-limited versions.
 * @extends dns.promises.Resolver
 */
class RandomResolver extends dns.promises.Resolver {
	constructor() {
		super({ timeout: 700, tries: 1 });
	}
}

/**
 * Create a RandomResolver with rate-limited methods using the given server list.
 * @param {string[]} [servers] - Array of DNS server IP addresses. Defaults to built-in valid-dns-servers.json
 * @param {Object} [options] - Configuration options
 * @param {string[]} [options.bogusRanges] - ipaddr.js range name strings to treat as bogus (default: DEFAULT_BOGUS_RANGES). Pass [] to disable
 * @param {string[]} [options.bogusIPs] - Exact sinkhole IPs to treat as bogus (default: DEFAULT_BOGUS_IPS). Pass [] to disable
 * @param {number} [options.maxBogusRetries] - Number of retries on bogus results (default: 3, so up to 4 total attempts). Bogus IPs still present after the last attempt are dropped; if none are left the lookup fails
 * @param {boolean} [options.ipv6] - Query AAAA records (default: true). false makes resolve6 return [] without a query, so lookups only ever yield IPv4 and a slow or failing AAAA query can't fail them
 * @returns {RandomResolver} Resolver instance with rate-limited random server selection
 */
module.exports = (servers, options) => {
	const opts = options || {};
	const bogusRanges = Array.isArray(opts.bogusRanges) ? opts.bogusRanges : DEFAULT_BOGUS_RANGES;
	const bogusIPs = Array.isArray(opts.bogusIPs) ? opts.bogusIPs : DEFAULT_BOGUS_IPS;
	const maxBogusRetries = typeof opts.maxBogusRetries === "number" ? opts.maxBogusRetries : 3;
	const ipv6 = opts.ipv6 !== false;

	const serverList = servers || require("../../../data/valid-dns-servers.json")
		.map((entry) => entry.ip_address);

	const rateLimitedCall = wrapper((method, args) => {
		const temp = new dns.promises.Resolver({ timeout: 700, tries: 1 });
		temp.setServers(pickRandomServers(serverList));
		return temp[method](...args);
	}, 100);

	/**
	 * Retry a resolve call if results contain bogus IPs. After the last retry
	 * the bogus IPs are dropped, so a sinkhole answer is never returned (and
	 * cached by the caller); with nothing left the call fails.
	 * @param {string} method - Resolver method name
	 * @param {Array} args - Arguments for the method
	 * @param {number} retriesLeft - Remaining retries
	 * @returns {Promise} Resolves with DNS results
	 */
	function retryOnBogus(method, args, retriesLeft) {
		return rateLimitedCall(method, args)
			.then((results) => {
				if (!hasBogusIPs(results, bogusRanges, bogusIPs)) {
					return results;
				}

				if (retriesLeft > 0) {
					return retryOnBogus(method, args, retriesLeft - 1);
				}

				const filtered = withoutBogusIPs(results, bogusRanges, bogusIPs);

				// No ENOTFOUND/ENODATA code on purpose: cacheable-lookup would read
				// those as "no records" and cache the empty answer.
				if (filtered.length === 0) {
					throw new Error("DNS returned only bogus IPs for " + args[0]);
				}

				return filtered;
			});
	}

	const resolver = new RandomResolver();

	RESOLVE_METHODS.forEach((method) => {
		resolver[method] = function (...args) {
			if (!ipv6 && isIPv6Query(method, args)) {
				return Promise.resolve([]);
			}

			if ((bogusRanges.length > 0 || bogusIPs.length > 0) && shouldFilterResolve(method, args)) {
				return retryOnBogus(method, args, maxBogusRetries);
			}

			return rateLimitedCall(method, args);
		};
	});

	return resolver;
};

module.exports.isBogusIP = isBogusIP;
module.exports.hasBogusIPs = hasBogusIPs;
module.exports.withoutBogusIPs = withoutBogusIPs;
module.exports.shouldFilterResolve = shouldFilterResolve;
module.exports.DEFAULT_BOGUS_RANGES = DEFAULT_BOGUS_RANGES;
module.exports.DEFAULT_BOGUS_IPS = DEFAULT_BOGUS_IPS;
