import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { baseEnv, ORIGIN, proxyRequest, stubFetch, TARGET } from "./helpers";

const cookieEnv = { ...baseEnv, ALLOW_CREDENTIALS: "true" };

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("credentialed cookie mode", () => {
	it("keeps default cookie forwarding and CORS unchanged when ALLOW_CREDENTIALS is absent", async () => {
		let forwarded: Headers | undefined;
		stubFetch(async (_input, init) => {
			forwarded = new Headers(init?.headers);
			return new Response("ok", {
				headers: {
					"Set-Cookie": "session=abc; HttpOnly",
					"Access-Control-Allow-Credentials": "true",
				},
			});
		});

		const response = await worker.fetch(
			proxyRequest(TARGET, { headers: { Cookie: "session=abc; extra=1" } }),
			baseEnv,
		);

		expect(forwarded?.get("cookie")).toBe("session=abc; extra=1");
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		expect(response.headers.get("Set-Cookie")).toBe("session=abc; HttpOnly");
	});

	it("treats any ALLOW_CREDENTIALS value other than true as disabled", async () => {
		let forwarded: Headers | undefined;
		stubFetch(async (_input, init) => {
			forwarded = new Headers(init?.headers);
			return new Response("ok", { headers: { "Set-Cookie": "session=abc; HttpOnly" } });
		});

		const response = await worker.fetch(
			proxyRequest(TARGET, { headers: { Cookie: "session=abc; extra=1" } }),
			{ ...baseEnv, ALLOW_CREDENTIALS: "TRUE" },
		);

		expect(forwarded?.get("cookie")).toBe("session=abc; extra=1");
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		expect(response.headers.get("Set-Cookie")).toBe("session=abc; HttpOnly");
	});

	it.each([
		["no allowed origin", { ALLOWED_HOSTS: "api.example.com", ALLOW_CREDENTIALS: "true" }],
		["no allowed host", { ALLOWED_ORIGINS: ORIGIN, ALLOW_CREDENTIALS: "true" }],
		[
			"multiple origins",
			{
				...baseEnv,
				ALLOWED_ORIGINS: `${ORIGIN},https://other.example`,
				ALLOW_CREDENTIALS: "true",
			},
		],
		[
			"multiple hosts",
			{
				...baseEnv,
				ALLOWED_HOSTS: "api.example.com,other.example.com",
				ALLOW_CREDENTIALS: "true",
			},
		],
		[
			"an admin key",
			{ ...baseEnv, ALLOW_CREDENTIALS: "true", PROXYFLARE_KEY: "unit-test-secret" },
		],
	])("rejects credentialed configuration with %s", async (_case, env) => {
		const upstream = stubFetch();
		const response = await worker.fetch(proxyRequest(TARGET), env);

		expect(response.status).toBe(500);
		expect(await response.json()).toMatchObject({ error: { code: "INVALID_CONFIG" } });
		expect(upstream).not.toHaveBeenCalled();
	});

	it("answers a credentialed preflight with the exact origin and credentials", async () => {
		const upstream = stubFetch();
		const response = await worker.fetch(
			proxyRequest(TARGET, {
				method: "OPTIONS",
				headers: {
					"Access-Control-Request-Method": "GET",
					"Access-Control-Request-Headers": "Content-Type",
				},
			}),
			cookieEnv,
		);

		expect(response.status).toBe(204);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBe("true");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("Access-Control-Allow-Methods")).toContain("GET");
		expect(upstream).not.toHaveBeenCalled();
	});

	it.each([null, "https://evil.example", "null"])(
		"refuses credentialed requests from origin %s",
		async (origin) => {
			const upstream = stubFetch();
			const response = await worker.fetch(proxyRequest(TARGET, {}, origin), cookieEnv);

			expect(response.status).toBe(403);
			expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
			expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
			expect(upstream).not.toHaveBeenCalled();
		},
	);

	it("refuses a credentialed preflight from a disallowed origin", async () => {
		const upstream = stubFetch();
		const response = await worker.fetch(
			proxyRequest(
				TARGET,
				{
					method: "OPTIONS",
					headers: { "Access-Control-Request-Method": "GET" },
				},
				"https://evil.example",
			),
			cookieEnv,
		);

		expect(response.status).toBe(403);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		expect(upstream).not.toHaveBeenCalled();
	});

	it("forwards all request cookies including unknown names unchanged", async () => {
		let forwarded: Headers | undefined;
		stubFetch(async (_input, init) => {
			forwarded = new Headers(init?.headers);
			return new Response("ok");
		});

		await worker.fetch(
			proxyRequest(TARGET, {
				headers: {
					Cookie: "session=abc; secret=1; Session=upper; unknown_name=2; __cflb=xyz",
				},
			}),
			cookieEnv,
		);

		expect(forwarded?.get("cookie")).toBe(
			"session=abc; secret=1; Session=upper; unknown_name=2; __cflb=xyz",
		);
	});

	it("forwards all Set-Cookie fields separately with Domain removed, Secure added and Path preserved", async () => {
		const upstreamHeaders = new Headers();
		upstreamHeaders.append(
			"Set-Cookie",
			"session=abc; Path=/; HttpOnly; Secure; SameSite=None",
		);
		upstreamHeaders.append("Set-Cookie", "secret=1; Path=/; HttpOnly");
		upstreamHeaders.append(
			"Set-Cookie",
			"unknown_name=dark; Domain=.example.com; Path=/api; Secure",
		);
		upstreamHeaders.append(
			"Set-Cookie",
			"__cflb=other; Domain=proxy.example.com; HttpOnly",
		);
		upstreamHeaders.set("Set-Cookie2", "legacy=1");
		stubFetch(async () => new Response("ok", { headers: upstreamHeaders }));

		const response = await worker.fetch(
			proxyRequest(TARGET, { headers: { Cookie: "session=abc" } }),
			cookieEnv,
		);

		const cookies = response.headers.getSetCookie();
		expect(cookies).toEqual([
			"session=abc; Path=/; HttpOnly; Secure; SameSite=None",
			"secret=1; Path=/; HttpOnly; Secure",
			"unknown_name=dark; Path=/api; Secure",
			"__cflb=other; HttpOnly; Secure",
		]);
		expect(response.headers.has("Set-Cookie2")).toBe(false);
		for (const cookie of cookies) expect(cookie.toLowerCase()).not.toContain("domain=");
	});

	it("suppresses cookies nominated by Connection in credentialed mode", async () => {
		let forwarded: Headers | undefined;
		const upstreamHeaders = new Headers();
		upstreamHeaders.set("Connection", "Set-Cookie");
		upstreamHeaders.set("Set-Cookie", "session=abc; Secure");
		stubFetch(async (_input, init) => {
			forwarded = new Headers(init?.headers);
			return new Response("ok", { headers: upstreamHeaders });
		});

		const response = await worker.fetch(
			proxyRequest(TARGET, {
				headers: { Connection: "Cookie", Cookie: "session=abc" },
			}),
			cookieEnv,
		);

		expect(forwarded?.has("cookie")).toBe(false);
		expect(response.headers.getSetCookie()).toEqual([]);
	});

	it("sets exact-origin credentials on actual responses and forces no-store", async () => {
		stubFetch(
			async () =>
				new Response("ok", {
					headers: {
						"Access-Control-Allow-Origin": "https://evil.example",
						"Access-Control-Allow-Credentials": "false",
						"Cache-Control": "public, max-age=3600",
						"CDN-Cache-Control": "public",
						"Cloudflare-CDN-Cache-Control": "public",
						"Surrogate-Control": "max-age=3600",
					},
				}),
		);

		const response = await worker.fetch(
			proxyRequest(TARGET, { headers: { Cookie: "session=abc" } }),
			cookieEnv,
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBe("true");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("CDN-Cache-Control")).toBe("no-store");
		expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
		expect(response.headers.has("Surrogate-Control")).toBe(false);
		expect(response.headers.get("Vary")).toBe("*");
	});

	it("allows explicit default HTTPS port but rejects HTTP, other ports and hosts", async () => {
		stubFetch(async () => new Response("ok"));
		const allowed = await worker.fetch(
			proxyRequest("https://api.example.com:443/data"),
			cookieEnv,
		);
		expect(allowed.status).toBe(200);

		for (const [target, status, code] of [
			["http://api.example.com/data", 400, "INVALID_PROTOCOL"],
			["https://api.example.com:8443/data", 400, "INVALID_TARGET"],
			["https://other.example/data", 403, "TARGET_NOT_ALLOWED"],
			["https://sub.api.example.com/data", 403, "TARGET_NOT_ALLOWED"],
		] as const) {
			const upstream = stubFetch();
			const response = await worker.fetch(proxyRequest(target), cookieEnv);
			expect(response.status).toBe(status);
			expect(await response.json()).toMatchObject({ error: { code } });
			expect(upstream).not.toHaveBeenCalled();
		}
	});

	it("rejects admin key headers and key preflights in credentialed mode", async () => {
		const upstream = stubFetch();
		const actual = await worker.fetch(
			proxyRequest(TARGET, {
				headers: { "X-Proxyflare-Key": "unit-test-secret", Cookie: "session=abc" },
			}),
			cookieEnv,
		);
		expect(actual.status).toBe(403);
		expect(actual.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(actual.headers.get("Access-Control-Allow-Credentials")).toBe("true");

		const preflight = await worker.fetch(
			proxyRequest(TARGET, {
				method: "OPTIONS",
				headers: {
					"Access-Control-Request-Method": "GET",
					"Access-Control-Request-Headers": "x-proxyflare-key",
				},
			}),
			cookieEnv,
		);
		expect(preflight.status).toBe(403);
		expect(upstream).not.toHaveBeenCalled();
	});

	it.each(["public, max-age=60", "no-store"])(
		"bypasses the shared cache and never stores credentialed responses (%s)",
		async (cacheControl) => {
			const entries = new Map<string, Response>();
			const cache = {
				match: vi.fn(async (request: RequestInfo | URL) => {
					const key = request instanceof Request ? request.url : String(request);
					return entries.get(key)?.clone();
				}),
				put: vi.fn(async (request: RequestInfo | URL, response: Response) => {
					const key = request instanceof Request ? request.url : String(request);
					entries.set(key, response.clone());
				}),
			};
			vi.stubGlobal("caches", { default: cache });
			const pending: Promise<unknown>[] = [];
			const ctx = {
				waitUntil: (promise: Promise<unknown>) => pending.push(promise),
				passThroughOnException: () => undefined,
			} as unknown as ExecutionContext;
			const upstream = stubFetch(
				async () => new Response("private", { headers: { "Cache-Control": cacheControl } }),
			);

			const response = await worker.fetch(
				proxyRequest(TARGET, { headers: { Cookie: "session=abc" } }),
				cookieEnv,
				ctx,
			);
			await Promise.all(pending);

			expect(response.headers.get("X-Proxyflare-Cache")).toBe("BYPASS");
			expect(response.headers.get("Cache-Control")).toBe("no-store");
			expect(cache.match).not.toHaveBeenCalled();
			expect(cache.put).not.toHaveBeenCalled();
			expect(upstream).toHaveBeenCalledTimes(1);
		},
	);

	it("does not follow redirects or parse request and response bodies", async () => {
		stubFetch(
			async () =>
				new Response(null, {
					status: 302,
					headers: { Location: "https://evil.example/" },
				}),
		);
		const redirect = await worker.fetch(
			proxyRequest(TARGET, { headers: { Cookie: "session=abc" } }),
			cookieEnv,
		);
		expect(redirect.status).toBe(502);
		expect(redirect.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(redirect.headers.get("Access-Control-Allow-Credentials")).toBe("true");

		let forwardedBody = "";
		stubFetch(async (_input, init) => {
			forwardedBody = await new Response(init?.body ?? null).text();
			return new Response("created", { status: 201 });
		});
		const post = await worker.fetch(
			proxyRequest(TARGET, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: "session=abc; secret=1",
				},
				body: '{"name":"test"}',
			}),
			cookieEnv,
		);
		expect(post.status).toBe(201);
		expect(forwardedBody).toBe('{"name":"test"}');
		expect(await post.text()).toBe("created");
		expect(post.headers.get("Access-Control-Allow-Credentials")).toBe("true");
	});
});
