import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { baseEnv, ORIGIN, proxyRequest, stubFetch, TARGET } from "./helpers";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("credentialed CORS", () => {
	it("answers a preflight for an allowed origin with exact origin and credentials", async () => {
		const upstream = stubFetch();
		const response = await worker.fetch(
			proxyRequest(TARGET, {
				method: "OPTIONS",
				headers: { "Access-Control-Request-Method": "GET" },
			}),
			baseEnv,
		);

		expect(response.status).toBe(204);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBe("true");
		expect(upstream).not.toHaveBeenCalled();
	});

	it("sets exact origin and credentials on an actual allowed response", async () => {
		stubFetch(async () => new Response("ok"));
		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.status).toBe(200);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBe("true");
	});

	it("keeps the error-path origin grant without credentials for allowed origins", async () => {
		const upstream = stubFetch();
		const response = await worker.fetch(proxyRequest(), {
			...baseEnv,
			TIMEOUT_MS: "soon",
		});

		expect(response.status).toBe(500);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		expect(upstream).not.toHaveBeenCalled();
	});

	it("rejects a disallowed origin without allowing credentials", async () => {
		const upstream = stubFetch();
		for (const init of [
			{},
			{ method: "OPTIONS", headers: { "Access-Control-Request-Method": "GET" } },
		] as RequestInit[]) {
			const response = await worker.fetch(
				proxyRequest(TARGET, init, "https://evil.example"),
				baseEnv,
			);
			expect(response.status).toBe(403);
			expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
			expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		}
		expect(upstream).not.toHaveBeenCalled();
	});

	it("adds credentials on the admin-key bypass path", async () => {
		const upstream = stubFetch();
		const env = { PROXYFLARE_KEY: "unit-test-secret" };
		const response = await worker.fetch(
			proxyRequest(
				"https://unlisted.example/products",
				{ headers: { "X-Proxyflare-Key": env.PROXYFLARE_KEY } },
				"https://other.example",
			),
			env,
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://other.example");
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBe("true");
		expect(upstream).toHaveBeenCalledTimes(1);
	});

	it("adds credentials on admin-key preflight responses", async () => {
		const upstream = stubFetch();
		const env = { PROXYFLARE_KEY: "unit-test-secret" };
		const response = await worker.fetch(
			proxyRequest(
				"https://unlisted.example/products",
				{
					method: "OPTIONS",
					headers: {
						"Access-Control-Request-Method": "GET",
						"Access-Control-Request-Headers": "x-proxyflare-key",
					},
				},
				"https://other.example",
			),
			env,
		);

		expect(response.status).toBe(204);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://other.example");
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBe("true");
		expect(upstream).not.toHaveBeenCalled();
	});

	it("round-trips multiple Set-Cookie fields verbatim including Domain", async () => {
		const upstreamHeaders = new Headers();
		upstreamHeaders.append(
			"Set-Cookie",
			"session=abc; Domain=.example.com; Path=/; HttpOnly; Secure",
		);
		upstreamHeaders.append("Set-Cookie", "prefs=dark; Domain=proxy.example.com; Path=/api");
		stubFetch(async () => new Response("ok", { headers: upstreamHeaders }));

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.getSetCookie()).toEqual([
			"session=abc; Domain=.example.com; Path=/; HttpOnly; Secure",
			"prefs=dark; Domain=proxy.example.com; Path=/api",
		]);
	});

	it("forwards request cookies unchanged", async () => {
		let forwarded: Headers | undefined;
		stubFetch(async (_input, init) => {
			forwarded = new Headers(init?.headers);
			return new Response("ok");
		});

		await worker.fetch(
			proxyRequest(TARGET, { headers: { Cookie: "session=abc; other=1" } }),
			baseEnv,
		);

		expect(forwarded?.get("cookie")).toBe("session=abc; other=1");
	});

	it("keeps cached paths working for non-cookie requests", async () => {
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
			async () =>
				new Response("shared", {
					headers: { "Cache-Control": "public, max-age=60" },
				}),
		);

		const first = await worker.fetch(proxyRequest(), baseEnv, ctx);
		await Promise.all(pending);
		const second = await worker.fetch(proxyRequest(), baseEnv, ctx);

		expect(first.headers.get("X-Proxyflare-Cache")).toBe("MISS");
		expect(second.headers.get("X-Proxyflare-Cache")).toBe("HIT");
		expect(await second.text()).toBe("shared");
		expect(second.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(second.headers.get("Access-Control-Allow-Credentials")).toBe("true");
		expect(upstream).toHaveBeenCalledTimes(1);
		expect(cache.match).toHaveBeenCalledTimes(2);
		expect(cache.put).toHaveBeenCalledTimes(1);
	});
});
