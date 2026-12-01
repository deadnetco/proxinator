const assert = require("assert");
const fs = require("fs");
const path = require("path");
const https = require("https");
const net = require("net");
const proxinator = require("../../../src");

const FIXTURES = path.join(__dirname, "../../fixtures/tls");
const CERT = fs.readFileSync(path.join(FIXTURES, "cert.pem"));
const KEY = fs.readFileSync(path.join(FIXTURES, "key.pem"));

describe("HTTPS Proxy Agent", () => {
	let closers = [];

	afterEach(() => {
		closers.forEach((close) => {
			close();
		});
		closers = [];
	});

	/**
	 * TLS target answering with the SNI it saw
	 * @returns {Promise<number>} port
	 */
	const createTarget = () => {
		const server = https.createServer({ cert: CERT, key: KEY }, (req, res) => {
			res.writeHead(200);
			res.end("sni=" + req.socket.servername);
		});

		closers.push(() => {
			server.closeAllConnections();
			server.close();
		});

		return new Promise((resolve) => {
			server.listen(0, "127.0.0.1", () => {
				resolve(server.address().port);
			});
		});
	};

	/**
	 * proxinator server that dials the destination directly, recording the targets it was asked for
	 * @param {string} kind - "forward" or "socks5"
	 * @returns {Promise<{url: URL, targets: string[]}>}
	 */
	const createProxy = (kind) => {
		const server = proxinator.server[kind]();
		const listener = server.http || server.tcp;
		const targets = [];

		server.on("connection", (connection) => {
			const destination = connection.getDestination();
			targets.push(destination.host);

			// Everything is local: the test target listens on 127.0.0.1
			const local = new URL("tcp://127.0.0.1:" + destination.port);

			proxinator.client.reverse(local).then((socket) => {
				connection.bind(socket);
			});
		});

		closers.push(() => {
			server.close();
		});

		return new Promise((resolve) => {
			listener.listen(0, "127.0.0.1", () => {
				const scheme = kind === "socks5" ? "socks5" : "http";

				resolve({
					url: new URL(scheme + "://127.0.0.1:" + listener.address().port),
					targets: targets
				});
			});
		});
	};

	const get = (port, agent, extra) => {
		return new Promise((resolve, reject) => {
			const req = https.get(Object.assign({
				host: "localhost",
				port: port,
				path: "/",
				agent: agent,
				ca: CERT
			}, extra), (res) => {
				let body = "";

				res.on("data", (chunk) => {
					body += chunk;
				});

				res.on("end", () => {
					resolve({ status: res.statusCode, body: body });
				});
			});

			req.on("error", reject);
		});
	};

	["forward", "socks5"].forEach((kind) => {
		it("should run TLS to the target through a " + kind + " proxy", () => {
			return Promise.all([createTarget(), createProxy(kind)]).then((results) => {
				const port = results[0];
				const proxy = results[1];
				const agent = proxinator.client.httpsAgent([proxy.url]);

				return get(port, agent).then((response) => {
					assert.strictEqual(response.status, 200);
					assert.strictEqual(response.body, "sni=localhost");
					assert.deepStrictEqual(proxy.targets, ["localhost:" + port]);
				});
			});
		});
	});

	it("should still verify the target certificate", () => {
		return Promise.all([createTarget(), createProxy("forward")]).then((results) => {
			const agent = proxinator.client.httpsAgent([results[1].url]);

			// No `ca`: the self-signed fixture must be rejected
			return get(results[0], agent, { ca: undefined }).then(() => {
				throw new Error("Should have rejected");
			}, (error) => {
				assert.ok(/self[- ]signed/.test(error.message), error.message);
			});
		});
	});

	it("should keep the real hostname as SNI when connect obfuscates the target", () => {
		return Promise.all([createTarget(), createProxy("forward")]).then((results) => {
			const port = results[0];
			const proxy = results[1];
			const agent = proxinator.client.httpsAgent([proxy.url], {
				connect: (host, targetPort) => {
					return Promise.resolve(new URL("tcp://7f000001.nip.io:" + targetPort));
				}
			});

			return get(port, agent).then((response) => {
				assert.strictEqual(response.body, "sni=localhost");
				assert.deepStrictEqual(proxy.targets, ["7f000001.nip.io:" + port]);
			});
		});
	});

	it("should be refused by Node for http:// URLs, like any https.Agent", () => {
		const agent = proxinator.client.httpsAgent([]);

		assert.throws(() => {
			require("http").get("http://127.0.0.1:1/", { agent: agent });
		}, /Protocol "http:" not supported/);
	});

	it("should pass timeout through the chain to each hop", () => {
		// Accepts TCP, never answers the CONNECT
		const blackhole = net.createServer(() => {});

		closers.push(() => {
			blackhole.close();
		});

		return new Promise((resolve) => {
			blackhole.listen(0, "127.0.0.1", resolve);
		}).then(() => {
			const proxyUrl = new URL("http://127.0.0.1:" + blackhole.address().port);
			const agent = proxinator.client.httpsAgent([proxyUrl], { timeout: 100 });
			const start = Date.now();

			return get(443, agent).then(() => {
				throw new Error("Should have rejected");
			}, (error) => {
				assert.strictEqual(error.code, "ETIMEDOUT");
				assert.ok(Date.now() - start < 2000);
			});
		});
	});
});
