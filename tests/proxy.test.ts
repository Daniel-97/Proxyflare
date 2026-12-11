import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { baseEnv, ORIGIN, proxyRequest, stubFetch, TARGET } from "./helpers";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("proxying", () => {
	it("keeps the byte range associated with a partial response", async () => {
		stubFetch(
			async () =>
				new Response("abc", {
					status: 206,
					headers: { "Content-Range": "bytes 0-2/10" },
				}),
		);
		const response = await worker.fetch(proxyRequest(), baseEnv);
		expect(response.status).toBe(206);
		expect(response.headers.get("Content-Range")).toBe("bytes 0-2/10");
		expect(response.headers.get("Access-Control-Expose-Headers")).toBe(
			"Content-Range",
		);
	});
	it("returns an upstream API error without replacing it with a proxy error", async () => {
		stubFetch(
			async () =>
				new Response('{"reason":"invalid product"}', {
					status: 422,
					headers: { "Content-Type": "application/json" },
				}),
		);
		const response = await worker.fetch(proxyRequest(), baseEnv);
		expect(response.status).toBe(422);
		expect(await response.json()).toEqual({ reason: "invalid product" });
	});
	it("proxies a GET request and preserves the upstream status and body", async () => {
		const upstream = stubFetch(
			async () =>
				new Response("hello", {
					status: 200,
					headers: { "Content-Type": "text/plain" },
				}),
		);

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("hello");
		expect(upstream).toHaveBeenCalledTimes(1);
		const [input, init] = upstream.mock.calls[0] ?? [];
		expect(String(input)).toBe(TARGET);
		expect(init?.method).toBe("GET");
		expect(init?.redirect).toBe("manual");
		expect(init?.cache).toBe("no-store");
		expect(init?.signal).toBeInstanceOf(AbortSignal);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Vary")?.toLowerCase()).toContain("origin");
	});

	it("forwards a POST body and allowed request headers", async () => {
		let forwardedBody = "";
		let forwardedHeaders: Headers | undefined;
		stubFetch(async (_input, init) => {
			forwardedBody = await new Response(init?.body ?? null).text();
			forwardedHeaders = new Headers(init?.headers);
			return new Response("created", { status: 201 });
		});

		const response = await worker.fetch(
			proxyRequest(TARGET, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "test" }),
			}),
			{ ...baseEnv, ALLOWED_METHODS: "GET,HEAD,POST" },
		);

		expect(response.status).toBe(201);
		expect(await response.text()).toBe("created");
		expect(forwardedBody).toBe(JSON.stringify({ name: "test" }));
		expect(forwardedHeaders?.get("content-type")).toBe("application/json");
	});

	it("does not return a body for HEAD requests", async () => {
		stubFetch(async () => new Response(null, { status: 204 }));

		const response = await worker.fetch(
			proxyRequest(TARGET, { method: "HEAD" }),
			baseEnv,
		);

		expect(response.status).toBe(204);
		expect(await response.text()).toBe("");
	});

	it("preserves target query parameters", async () => {
		const target = "https://api.example.com/search?q=two%20words&tag=a&tag=b";
		const upstream = stubFetch(async () => new Response("ok"));

		await worker.fetch(proxyRequest(target), baseEnv);

		expect(String(upstream.mock.calls[0]?.[0])).toBe(target);
	});

	it("forwards only the configured request headers", async () => {
		let forwarded: Headers | undefined;
		stubFetch(async (_input, init) => {
			forwarded = new Headers(init?.headers);
			return new Response("ok");
		});

		await worker.fetch(
			proxyRequest(TARGET, {
				headers: {
					Accept: "application/json",
					"Content-Type": "text/plain",
					Authorization: "Bearer secret",
					Cookie: "session=secret",
					Connection: "Upgrade",
					Upgrade: "websocket",
					"X-Custom": "secret",
				},
			}),
			baseEnv,
		);

		expect(forwarded?.get("accept")).toBe("application/json");
		expect(forwarded?.get("content-type")).toBe("text/plain");
		expect(forwarded?.has("origin")).toBe(false);
		expect(forwarded?.has("authorization")).toBe(false);
		expect(forwarded?.has("cookie")).toBe(false);
		expect(forwarded?.has("connection")).toBe(false);
		expect(forwarded?.has("upgrade")).toBe(false);
		expect(forwarded?.has("x-custom")).toBe(false);
	});

	it("forwards additionally configured headers case-insensitively", async () => {
		let forwarded: Headers | undefined;
		stubFetch(async (_input, init) => {
			forwarded = new Headers(init?.headers);
			return new Response("ok");
		});

		await worker.fetch(
			proxyRequest(TARGET, { headers: { "X-Api-Key": "secret" } }),
			{ ...baseEnv, ALLOWED_HEADERS: "Accept,X-Api-Key" },
		);

		expect(forwarded?.get("x-api-key")).toBe("secret");
	});

	it("does not forward headers nominated by Connection", async () => {
		let forwarded: Headers | undefined;
		stubFetch(async (_input, init) => {
			forwarded = new Headers(init?.headers);
			return new Response("ok");
		});

		await worker.fetch(
			proxyRequest(TARGET, {
				headers: { "X-Api-Key": "secret", Connection: "X-Api-Key" },
			}),
			{ ...baseEnv, ALLOWED_HEADERS: "Accept,X-Api-Key" },
		);

		expect(forwarded?.has("x-api-key")).toBe(false);
	});

	it("does not copy Set-Cookie or upstream CORS headers", async () => {
		stubFetch(
			async () =>
				new Response("ok", {
					headers: {
						"Access-Control-Allow-Origin": "https://evil.example",
						"Access-Control-Allow-Credentials": "true",
						"Set-Cookie": "session=secret; HttpOnly",
						"X-Upstream": "secret",
					},
				}),
		);

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		expect(response.headers.get("Set-Cookie")).toBeNull();
		expect(response.headers.get("X-Upstream")).toBeNull();
	});

	it("preserves upstream Vary semantics", async () => {
		stubFetch(
			async () => new Response("ok", { headers: { Vary: "Accept-Encoding" } }),
		);

		const response = await worker.fetch(proxyRequest(), baseEnv);

		const vary = response.headers.get("Vary")?.toLowerCase() ?? "";
		expect(vary).toContain("accept-encoding");
		expect(vary).toContain("origin");
	});

	it("preserves a wildcard Vary", async () => {
		stubFetch(async () => new Response("ok", { headers: { Vary: "*" } }));

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.get("Vary")).toBe("*");
	});

	it("drops upstream headers nominated by Connection", async () => {
		stubFetch(
			async () =>
				new Response("ok", {
					headers: {
						"Content-Type": "application/json",
						Connection: "Content-Type, Vary",
						Vary: "Accept-Encoding",
					},
				}),
		);

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.get("Content-Type")).toBe(
			"application/octet-stream",
		);
		expect(response.headers.get("Vary")).toBe("Origin");
	});

	it.each([
		["application/json; charset=utf-8", "application/json"],
		["text/plain; charset=utf-8", "text/plain"],
		["text/html; charset=utf-8", "application/octet-stream"],
		["application/javascript", "application/octet-stream"],
		["image/svg+xml", "application/octet-stream"],
		["application/json, text/html", "application/octet-stream"],
	])("serves %s as %s", async (upstreamType, expectedType) => {
		stubFetch(
			async () =>
				new Response("<content>", {
					headers: { "Content-Type": upstreamType },
				}),
		);

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.get("Content-Type")).toBe(expectedType);
	});

	it("serves every response with the hardening headers", async () => {
		stubFetch(
			async () =>
				new Response("<html></html>", {
					headers: { "Content-Type": "text/html" },
				}),
		);

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.get("Content-Security-Policy")).toContain(
			"sandbox",
		);
		expect(response.headers.get("Content-Disposition")).toBe("attachment");
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});

	it("allows an explicit standard HTTPS port", async () => {
		stubFetch(async () => new Response("ok"));

		const response = await worker.fetch(
			proxyRequest("https://api.example.com:443/data"),
			baseEnv,
		);

		expect(response.status).toBe(200);
	});

	it("matches allowed hostnames case-insensitively", async () => {
		stubFetch(async () => new Response("ok"));

		const response = await worker.fetch(
			proxyRequest("https://API.EXAMPLE.COM/data"),
			baseEnv,
		);

		expect(response.status).toBe(200);
	});
});

describe("CORS preflight", () => {
	it.each([
		["https://unlisted.example/data", ORIGIN],
		[TARGET, "https://unlisted.example"],
	])(
		"checks both the preflight target %s and origin %s",
		async (target, origin) => {
			const upstream = stubFetch();
			const request = proxyRequest(
				target,
				{
					method: "OPTIONS",
					headers: { "Access-Control-Request-Method": "GET" },
				},
				origin,
			);
			const response = await worker.fetch(request, baseEnv);
			expect(response.status).toBe(403);
			expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
				origin === ORIGIN ? ORIGIN : null,
			);
			expect(upstream).not.toHaveBeenCalled();
		},
	);
	it("answers a valid preflight locally", async () => {
		const upstream = stubFetch();

		const response = await worker.fetch(
			proxyRequest(TARGET, {
				method: "OPTIONS",
				headers: {
					"Access-Control-Request-Method": "POST",
					"Access-Control-Request-Headers": "content-type, accept",
				},
			}),
			{ ...baseEnv, ALLOWED_METHODS: "GET,HEAD,POST" },
		);

		expect(response.status).toBe(204);
		expect(upstream).not.toHaveBeenCalled();
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Access-Control-Allow-Methods")).toContain(
			"POST",
		);
		expect(
			response.headers.get("Access-Control-Allow-Headers")?.toLowerCase(),
		).toContain("content-type");
		expect(response.headers.get("Access-Control-Max-Age")).toBe("86400");
	});

	it.each([
		[
			"an unsupported requested method",
			{ "Access-Control-Request-Method": "DELETE" },
		],
		[
			"an unrequested header",
			{
				"Access-Control-Request-Method": "GET",
				"Access-Control-Request-Headers": "x-secret",
			},
		],
		["no requested method", {}],
	])("rejects a preflight with %s", async (_case, headers) => {
		const upstream = stubFetch();

		const response = await worker.fetch(
			proxyRequest(TARGET, { method: "OPTIONS", headers }),
			baseEnv,
		);

		expect(response.status).toBe(403);
		expect(upstream).not.toHaveBeenCalled();
	});
});
