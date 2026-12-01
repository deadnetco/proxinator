const assert = require("assert");
const dgram = require("dgram");
const createResolver = require("../../src/utils/dns");
const isBogusIP = createResolver.isBogusIP;
const hasBogusIPs = createResolver.hasBogusIPs;
const withoutBogusIPs = createResolver.withoutBogusIPs;
const createCache = require("../../src/utils/dns-cache");
const shouldFilterResolve = createResolver.shouldFilterResolve;
const DEFAULT_BOGUS_RANGES = createResolver.DEFAULT_BOGUS_RANGES;
const DEFAULT_BOGUS_IPS = createResolver.DEFAULT_BOGUS_IPS;

/**
 * Build a minimal DNS response buffer for an A record query.
 * @param {Buffer} query - The original DNS query packet
 * @param {string|string[]} ipOrIps - IPv4 address(es) to return
 * @returns {Buffer} DNS response buffer
 */
function buildDnsResponse(query, ipOrIps) {
	const ips = Array.isArray(ipOrIps) ? ipOrIps : [ipOrIps];
	const id = query.slice(0, 2);
	const questionSection = query.slice(12);

	// Find end of question section (after QNAME + QTYPE + QCLASS)
	let offset = 0;
	while (questionSection[offset] !== 0) {
		offset += questionSection[offset] + 1;
	}
	offset += 5; // null byte + QTYPE (2) + QCLASS (2)

	const question = questionSection.slice(0, offset);

	// Header: ID, flags (response+noerror), 1 question, N answers, 0 auth, 0 additional
	const header = Buffer.from([
		id[0], id[1],
		0x81, 0x80,
		0x00, 0x01,
		0x00, ips.length,
		0x00, 0x00,
		0x00, 0x00
	]);

	// Answer: pointer to name in question (0xC00C), type A, class IN, TTL 60, rdlength 4, IP
	const answers = ips.map((ip) => {
		const parts = ip.split(".").map((p) => parseInt(p, 10));

		return Buffer.from([
			0xC0, 0x0C,
			0x00, 0x01,
			0x00, 0x01,
			0x00, 0x00, 0x00, 0x3C,
			0x00, 0x04,
			parts[0], parts[1], parts[2], parts[3]
		]);
	});

	return Buffer.concat([header, question].concat(answers));
}

/**
 * Create a mock UDP DNS server that returns controlled IP responses.
 * @param {Array<string|string[]>} responses - IPv4 address(es) to return per query, in order (repeats the last one)
 * @param {Function} callback - Called with (server, port) when ready
 * @returns {void}
 */
function createMockDnsServer(responses, callback) {
	const server = dgram.createSocket("udp4");
	let queryCount = 0;

	server.on("message", (msg, rinfo) => {
		const ip = responses[Math.min(queryCount, responses.length - 1)];
		queryCount++;

		const response = buildDnsResponse(msg, ip);
		server.send(response, rinfo.port, rinfo.address);
	});

	server.bind(0, "127.0.0.1", () => {
		const port = server.address().port;
		callback(server, port);
	});

	server.getQueryCount = () => queryCount;

	return server;
}

describe("DNS", () => {
	describe("isBogusIP", () => {
		it("should detect 0.0.0.0 as bogus (unspecified)", () => {
			assert.strictEqual(isBogusIP("0.0.0.0", DEFAULT_BOGUS_RANGES), true);
		});

		it("should detect 127.0.0.1 as bogus (loopback)", () => {
			assert.strictEqual(isBogusIP("127.0.0.1", DEFAULT_BOGUS_RANGES), true);
		});

		it("should detect 192.168.1.1 as bogus (private)", () => {
			assert.strictEqual(isBogusIP("192.168.1.1", DEFAULT_BOGUS_RANGES), true);
		});

		it("should detect 10.0.0.1 as bogus (private)", () => {
			assert.strictEqual(isBogusIP("10.0.0.1", DEFAULT_BOGUS_RANGES), true);
		});

		it("should detect 172.16.0.1 as bogus (private)", () => {
			assert.strictEqual(isBogusIP("172.16.0.1", DEFAULT_BOGUS_RANGES), true);
		});

		it("should detect 169.254.1.1 as bogus (linkLocal)", () => {
			assert.strictEqual(isBogusIP("169.254.1.1", DEFAULT_BOGUS_RANGES), true);
		});

		it("should detect 100.64.0.1 as bogus (carrierGradeNat)", () => {
			assert.strictEqual(isBogusIP("100.64.0.1", DEFAULT_BOGUS_RANGES), true);
		});

		it("should detect 224.0.0.1 as bogus (multicast)", () => {
			assert.strictEqual(isBogusIP("224.0.0.1", DEFAULT_BOGUS_RANGES), true);
		});

		it("should detect 255.255.255.255 as bogus (broadcast)", () => {
			assert.strictEqual(isBogusIP("255.255.255.255", DEFAULT_BOGUS_RANGES), true);
		});

		it("should detect ::1 as bogus (loopback IPv6)", () => {
			assert.strictEqual(isBogusIP("::1", DEFAULT_BOGUS_RANGES), true);
		});

		it("should detect fc00::1 as bogus (uniqueLocal IPv6)", () => {
			assert.strictEqual(isBogusIP("fc00::1", DEFAULT_BOGUS_RANGES), true);
		});

		it("should detect fe80::1 as bogus (linkLocal IPv6)", () => {
			assert.strictEqual(isBogusIP("fe80::1", DEFAULT_BOGUS_RANGES), true);
		});

		it("should not detect 8.8.8.8 as bogus", () => {
			assert.strictEqual(isBogusIP("8.8.8.8", DEFAULT_BOGUS_RANGES), false);
		});

		it("should not detect 1.1.1.1 as bogus", () => {
			assert.strictEqual(isBogusIP("1.1.1.1", DEFAULT_BOGUS_RANGES), false);
		});

		it("should not detect 93.184.216.34 as bogus", () => {
			assert.strictEqual(isBogusIP("93.184.216.34", DEFAULT_BOGUS_RANGES), false);
		});

		it("should return false for invalid IP", () => {
			assert.strictEqual(isBogusIP("not-an-ip", DEFAULT_BOGUS_RANGES), false);
		});

		it("should respect custom bogus ranges", () => {
			assert.strictEqual(isBogusIP("127.0.0.1", ["loopback"]), true);
			assert.strictEqual(isBogusIP("192.168.1.1", ["loopback"]), false);
		});

		it("should return false with empty bogus ranges", () => {
			assert.strictEqual(isBogusIP("127.0.0.1", []), false);
			assert.strictEqual(isBogusIP("0.0.0.0", []), false);
		});

		it("should detect censorship sinkhole IPs", () => {
			DEFAULT_BOGUS_IPS.forEach((ip) => {
				assert.strictEqual(isBogusIP(ip, DEFAULT_BOGUS_RANGES, DEFAULT_BOGUS_IPS), true);
			});
		});

		it("should not treat sinkhole IPs as bogus without the IP list", () => {
			assert.strictEqual(isBogusIP("81.200.2.238", DEFAULT_BOGUS_RANGES), false);
		});

		it("should not flag public IPs missing from the IP list", () => {
			assert.strictEqual(isBogusIP("8.8.8.8", [], DEFAULT_BOGUS_IPS), false);
		});
	});

	describe("hasBogusIPs", () => {
		it("should return true if any IP is bogus", () => {
			assert.strictEqual(hasBogusIPs(["8.8.8.8", "127.0.0.1"], DEFAULT_BOGUS_RANGES), true);
		});

		it("should return true if all IPs are bogus", () => {
			assert.strictEqual(hasBogusIPs(["127.0.0.1", "0.0.0.0"], DEFAULT_BOGUS_RANGES), true);
		});

		it("should return false if all IPs are clean", () => {
			assert.strictEqual(hasBogusIPs(["8.8.8.8", "1.1.1.1"], DEFAULT_BOGUS_RANGES), false);
		});

		it("should return false for empty array", () => {
			assert.strictEqual(hasBogusIPs([], DEFAULT_BOGUS_RANGES), false);
		});

		it("should return false for single clean IP", () => {
			assert.strictEqual(hasBogusIPs(["93.184.216.34"], DEFAULT_BOGUS_RANGES), false);
		});

		it("should return true if any IP is a sinkhole", () => {
			assert.strictEqual(hasBogusIPs(["8.8.8.8", "109.71.197.10"], DEFAULT_BOGUS_RANGES, DEFAULT_BOGUS_IPS), true);
		});
	});

	describe("hasBogusIPs with { address, ttl } entries", () => {
		it("should detect a bogus address in ttl entries", () => {
			assert.strictEqual(hasBogusIPs([{ address: "8.8.8.8", ttl: 60 }, { address: "81.200.2.238", ttl: 60 }], DEFAULT_BOGUS_RANGES, DEFAULT_BOGUS_IPS), true);
		});

		it("should return false for clean ttl entries", () => {
			assert.strictEqual(hasBogusIPs([{ address: "8.8.8.8", ttl: 60 }], DEFAULT_BOGUS_RANGES, DEFAULT_BOGUS_IPS), false);
		});
	});

	describe("withoutBogusIPs", () => {
		it("should drop bogus strings and ttl entries", () => {
			assert.deepStrictEqual(withoutBogusIPs(["127.0.0.1", "8.8.8.8"], DEFAULT_BOGUS_RANGES, DEFAULT_BOGUS_IPS), ["8.8.8.8"]);
			assert.deepStrictEqual(withoutBogusIPs([{ address: "81.200.2.238", ttl: 1 }, { address: "1.1.1.1", ttl: 1 }], DEFAULT_BOGUS_RANGES, DEFAULT_BOGUS_IPS), [{ address: "1.1.1.1", ttl: 1 }]);
		});
	});

	describe("shouldFilterResolve", () => {
		it("should return true for resolve4", () => {
			assert.strictEqual(shouldFilterResolve("resolve4", ["example.com"]), true);
		});

		it("should return true for resolve6", () => {
			assert.strictEqual(shouldFilterResolve("resolve6", ["example.com"]), true);
		});

		it("should return true for resolve with no rrtype", () => {
			assert.strictEqual(shouldFilterResolve("resolve", ["example.com"]), true);
		});

		it("should return true for resolve with rrtype A", () => {
			assert.strictEqual(shouldFilterResolve("resolve", ["example.com", "A"]), true);
		});

		it("should return true for resolve with rrtype AAAA", () => {
			assert.strictEqual(shouldFilterResolve("resolve", ["example.com", "AAAA"]), true);
		});

		it("should return false for resolve with rrtype MX", () => {
			assert.strictEqual(shouldFilterResolve("resolve", ["example.com", "MX"]), false);
		});

		it("should return false for resolve with rrtype TXT", () => {
			assert.strictEqual(shouldFilterResolve("resolve", ["example.com", "TXT"]), false);
		});

		it("should return false for resolve with rrtype CNAME", () => {
			assert.strictEqual(shouldFilterResolve("resolve", ["example.com", "CNAME"]), false);
		});

		it("should return false for resolveMx", () => {
			assert.strictEqual(shouldFilterResolve("resolveMx", ["example.com"]), false);
		});

		it("should return false for resolveTxt", () => {
			assert.strictEqual(shouldFilterResolve("resolveTxt", ["example.com"]), false);
		});

		it("should return false for resolveCname", () => {
			assert.strictEqual(shouldFilterResolve("resolveCname", ["example.com"]), false);
		});

		it("should return false for reverse", () => {
			assert.strictEqual(shouldFilterResolve("reverse", ["8.8.8.8"]), false);
		});

		it("should return false for resolveNs", () => {
			assert.strictEqual(shouldFilterResolve("resolveNs", ["example.com"]), false);
		});
	});

	describe("resolver bogus filtering integration", () => {
		let mockServer;

		afterEach((done) => {
			if (mockServer) {
				mockServer.close(done);
				mockServer = null;
			} else {
				done();
			}
		});

		it("should return clean results without retrying", (done) => {
			createMockDnsServer(["93.184.216.34"], (server, port) => {
				mockServer = server;
				const resolver = createResolver(["127.0.0.1:" + port]);

				resolver.resolve4("example.com")
					.then((results) => {
						assert.deepStrictEqual(results, ["93.184.216.34"]);
						assert.strictEqual(server.getQueryCount(), 1);
						done();
					})
					.catch(done);
			});
		});

		it("should retry when result contains bogus IP and return clean result", (done) => {
			// First query returns bogus, second returns clean
			createMockDnsServer(["127.0.0.1", "93.184.216.34"], (server, port) => {
				mockServer = server;
				const resolver = createResolver(["127.0.0.1:" + port], {
					maxBogusRetries: 3
				});

				resolver.resolve4("example.com")
					.then((results) => {
						assert.deepStrictEqual(results, ["93.184.216.34"]);
						assert.strictEqual(server.getQueryCount(), 2);
						done();
					})
					.catch(done);
			});
		});

		it("should exhaust retries and fail when every answer is bogus", (done) => {
			// All queries return bogus
			createMockDnsServer(["0.0.0.0"], (server, port) => {
				mockServer = server;
				const resolver = createResolver(["127.0.0.1:" + port], {
					maxBogusRetries: 2
				});

				resolver.resolve4("example.com")
					.then(() => {
						done(new Error("Should have rejected"));
					})
					.catch((error) => {
						// 1 initial + 2 retries = 3 total queries
						assert.ok(error.message.includes("only bogus IPs for example.com"));
						assert.strictEqual(error.code, undefined);
						assert.strictEqual(server.getQueryCount(), 3);
						done();
					})
					.catch(done);
			});
		});

		it("should drop bogus IPs that are still mixed in after the last retry", (done) => {
			createMockDnsServer([["81.200.2.238", "93.184.216.34"]], (server, port) => {
				mockServer = server;
				const resolver = createResolver(["127.0.0.1:" + port], {
					maxBogusRetries: 1
				});

				resolver.resolve4("example.com")
					.then((results) => {
						assert.deepStrictEqual(results, ["93.184.216.34"]);
						assert.strictEqual(server.getQueryCount(), 2);
						done();
					})
					.catch(done);
			});
		});

		it("should filter { ttl: true } results, as cacheable-lookup requests them", (done) => {
			createMockDnsServer(["81.200.2.238", "93.184.216.34"], (server, port) => {
				mockServer = server;
				const resolver = createResolver(["127.0.0.1:" + port]);

				resolver.resolve4("example.com", { ttl: true })
					.then((results) => {
						assert.deepStrictEqual(results, [{ address: "93.184.216.34", ttl: 60 }]);
						assert.strictEqual(server.getQueryCount(), 2);
						done();
					})
					.catch(done);
			});
		});

		it("should never hand a sinkhole to cacheable-lookup", (done) => {
			createMockDnsServer(["81.200.2.238", "93.184.216.34"], (server, port) => {
				mockServer = server;
				const resolver = createResolver(["127.0.0.1:" + port], { ipv6: false });
				const cache = createCache(resolver);

				cache.lookupAsync("example.com")
					.then((result) => {
						assert.strictEqual(result.address, "93.184.216.34");
						assert.strictEqual(result.family, 4);
						done();
					})
					.catch(done);
			});
		});

		it("should not query AAAA records when ipv6 is false", (done) => {
			createMockDnsServer(["93.184.216.34"], (server, port) => {
				mockServer = server;
				const resolver = createResolver(["127.0.0.1:" + port], { ipv6: false });

				Promise.all([
					resolver.resolve6("example.com"),
					resolver.resolve("example.com", "AAAA")
				])
					.then((results) => {
						assert.deepStrictEqual(results, [[], []]);
						assert.strictEqual(server.getQueryCount(), 0);
						done();
					})
					.catch(done);
			});
		});

		it("should not filter when bogusRanges is empty", (done) => {
			createMockDnsServer(["127.0.0.1"], (server, port) => {
				mockServer = server;
				const resolver = createResolver(["127.0.0.1:" + port], {
					bogusRanges: []
				});

				resolver.resolve4("example.com")
					.then((results) => {
						assert.deepStrictEqual(results, ["127.0.0.1"]);
						assert.strictEqual(server.getQueryCount(), 1);
						done();
					})
					.catch(done);
			});
		});

		it("should retry when result is a censorship sinkhole by default", (done) => {
			// First query returns a RU blocklist page, second returns clean
			createMockDnsServer(["81.200.2.238", "93.184.216.34"], (server, port) => {
				mockServer = server;
				const resolver = createResolver(["127.0.0.1:" + port]);

				resolver.resolve4("example.com")
					.then((results) => {
						assert.deepStrictEqual(results, ["93.184.216.34"]);
						assert.strictEqual(server.getQueryCount(), 2);
						done();
					})
					.catch(done);
			});
		});

		it("should not filter sinkholes when bogusIPs is empty", (done) => {
			createMockDnsServer(["81.200.2.238"], (server, port) => {
				mockServer = server;
				const resolver = createResolver(["127.0.0.1:" + port], {
					bogusRanges: [],
					bogusIPs: []
				});

				resolver.resolve4("example.com")
					.then((results) => {
						assert.deepStrictEqual(results, ["81.200.2.238"]);
						assert.strictEqual(server.getQueryCount(), 1);
						done();
					})
					.catch(done);
			});
		});

		it("should respect custom bogusRanges", (done) => {
			// Only filter loopback, not private
			createMockDnsServer(["192.168.1.1"], (server, port) => {
				mockServer = server;
				const resolver = createResolver(["127.0.0.1:" + port], {
					bogusRanges: ["loopback"]
				});

				resolver.resolve4("example.com")
					.then((results) => {
						// 192.168.1.1 is private but not loopback, should pass through
						assert.deepStrictEqual(results, ["192.168.1.1"]);
						assert.strictEqual(server.getQueryCount(), 1);
						done();
					})
					.catch(done);
			});
		});

		it("should pass through options to factory without error", () => {
			const resolver = createResolver(["8.8.8.8"], {
				bogusRanges: ["loopback"],
				maxBogusRetries: 1
			});

			assert.ok(resolver);
			assert.ok(typeof resolver.resolve4 === "function");
			assert.ok(typeof resolver.resolveMx === "function");
		});
	});
});
