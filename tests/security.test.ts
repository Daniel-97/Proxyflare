import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { baseEnv, ORIGIN, proxyRequest, stubFetch, TARGET } from "./helpers";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("configuration", () => {
	it.each([{}, { ...baseEnv, ALLOWED_HOSTS: "" }, { ...baseEnv, ALLOWED_ORIGINS: " " }])(
		"returns forbidden without a key when an allowlist is missing or blank",
		async (env) => {
			const upstream = stubFetch();
			const response = await worker.fetch(proxyRequest(), env);
			expect(response.status).toBe(403);
			expect(upstream).not.toHaveBeenCalled();
		},
	);

	it.each([
		["an empty hostname entry", { ...baseEnv, ALLOWED_HOSTS: "api.example.com," }],
		["a wildcard origin", { ...baseEnv, ALLOWED_ORIGINS: "*" }],
		["a non-numeric timeout", { ...baseEnv, TIMEOUT_MS: "soon" }],
		["a zero timeout", { ...baseEnv, TIMEOUT_MS: "0" }],
		["a timeout above the maximum", { ...baseEnv, TIMEOUT_MS: "2147483648" }],
		["an unsupported method", { ...baseEnv, ALLOWED_METHODS: "GET,TRACE" }],
	])("rejects malformed configuration: %s", async (_case, env) => {
		const upstream = stubFetch();

		const response = await worker.fetch(proxyRequest(), env);

		expect(response.status).toBe(500);
		expect(upstream).not.toHaveBeenCalled();
	});

	it("adds CORS headers to configuration errors when the origin is known", async () => {
		const upstream = stubFetch();
		const response = await worker.fetch(proxyRequest(), {
			...baseEnv,
			TIMEOUT_MS: "soon",
		});

		expect(response.status).toBe(500);
		expect(upstream).not.toHaveBeenCalled();
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
	});
});

describe("origin validation", () => {
	it("rejects a request without an Origin header", async () => {
		const upstream = stubFetch();

		const response = await worker.fetch(proxyRequest(TARGET, {}, null), baseEnv);

		expect(response.status).toBe(403);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(upstream).not.toHaveBeenCalled();
	});

	it("rejects an unauthorized Origin", async () => {
		const upstream = stubFetch();

		const response = await worker.fetch(
			proxyRequest(TARGET, {}, "https://evil.example"),
			baseEnv,
		);

		expect(response.status).toBe(403);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(upstream).not.toHaveBeenCalled();
	});

	it("rejects the null Origin", async () => {
		const upstream = stubFetch();

		const response = await worker.fetch(proxyRequest(TARGET, {}, "null"), baseEnv);

		expect(response.status).toBe(403);
		expect(upstream).not.toHaveBeenCalled();
	});
});

describe("destination validation", () => {
	it("rejects a missing target URL", async () => {
		const upstream = stubFetch();

		const response = await worker.fetch(proxyRequest(null), baseEnv);

		expect(response.status).toBe(400);
		expect(upstream).not.toHaveBeenCalled();
	});

	it("rejects a malformed target URL", async () => {
		const upstream = stubFetch();

		const response = await worker.fetch(proxyRequest("not-a-url"), baseEnv);

		expect(response.status).toBe(400);
		expect(upstream).not.toHaveBeenCalled();
	});

	it("uses the first url parameter when repeated", async () => {
		const upstream = stubFetch();
		const request = new Request(
			`https://proxy.example.com/?url=${encodeURIComponent(TARGET)}&url=https://other.example/`,
			{ headers: { Origin: ORIGIN } },
		);

		const response = await worker.fetch(request, baseEnv);

		expect(response.status).toBe(200);
		expect(upstream).toHaveBeenCalledTimes(1);
		expect(upstream.mock.calls[0]?.[0]).toBe(TARGET);
	});

	it.each([
		"http://api.example.com/data",
		"https://api.example.com:8443/data",
	])("passes the permitted URL to fetch: %s", async (target) => {
		const upstream = stubFetch();
		const response = await worker.fetch(proxyRequest(target), baseEnv);
		expect(response.status).toBe(200);
		expect(upstream.mock.calls[0]?.[0]).toBe(target);
	});

	it("passes an explicitly configured IP literal to fetch", async () => {
		const target = "http://127.0.0.1:8080/data";
		const upstream = stubFetch();
		const response = await worker.fetch(proxyRequest(target), {
			...baseEnv,
			ALLOWED_HOSTS: "127.0.0.1",
		});
		expect(response.status).toBe(200);
		expect(upstream.mock.calls[0]?.[0]).toBe(target);
	});

	it.each([
		["ftp://api.example.com/data", "INVALID_PROTOCOL"],
		["data:text/plain,ok", "INVALID_PROTOCOL"],
		["https://user@api.example.com/", "INVALID_TARGET"],
		["http://:password@api.example.com:8080/data", "INVALID_TARGET"],
	])("rejects %s before forwarding, even with an admin key", async (target, code) => {
		const upstream = stubFetch();
		const env = { ...baseEnv, PROXYFLARE_KEY: "unit-test-secret" };
		const requests: RequestInit[] = [
			{},
			{ headers: { "X-Proxyflare-Key": env.PROXYFLARE_KEY } },
			{
				method: "OPTIONS",
				headers: {
					"Access-Control-Request-Method": "POST",
					"Access-Control-Request-Headers": "x-proxyflare-key",
				},
			},
		];
		for (const init of requests) {
			const response = await worker.fetch(proxyRequest(target, init), env);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: { code } });
		}
		expect(upstream).not.toHaveBeenCalled();
	});

	it.each([
		["an unlisted host", "http://other.example:8080/data"],
		["an IPv4 literal", "https://127.0.0.1/data"],
		["an IPv6 literal", "https://[::1]/data"],
		["an unlisted hostname", "https://other.example.com/data"],
		["a suffix lookalike", "https://api.example.com.evil.example/data"],
		["a subdomain", "https://sub.api.example.com/data"],
		["a prefix lookalike", "https://evilapi.example.com/data"],
	])("rejects %s", async (_case, target) => {
		const upstream = stubFetch();

		const response = await worker.fetch(proxyRequest(target), baseEnv);

		expect(response.status).toBe(403);
		expect(upstream).not.toHaveBeenCalled();
	});
});

describe("method validation", () => {
	it("rejects a method that is not configured", async () => {
		const upstream = stubFetch();

		const response = await worker.fetch(
			proxyRequest(TARGET, { method: "DELETE" }),
			baseEnv,
		);

		expect(response.status).toBe(405);
		expect(response.headers.get("Allow")).toContain("GET");
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(upstream).not.toHaveBeenCalled();
	});

	it("rejects a POST when only GET and HEAD are configured", async () => {
		const upstream = stubFetch();

		const response = await worker.fetch(
			proxyRequest(TARGET, {
				method: "POST",
				headers: { "Content-Type": "text/plain" },
				body: "payload",
			}),
			{ ...baseEnv, ALLOWED_METHODS: "GET,HEAD" },
		);

		expect(response.status).toBe(405);
		expect(upstream).not.toHaveBeenCalled();
	});
});

describe("upstream failures", () => {
	it("propagates a client cancellation to the upstream request", async () => {
		const client = new AbortController();
		const upstream = stubFetch(async () => {
			client.abort();
			throw new Error("Canceled");
		});
		const response = await worker.fetch(
			proxyRequest(TARGET, { signal: client.signal }),
			baseEnv,
		);
		expect(upstream.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { code: "REQUEST_ABORTED" },
		});
	});
	it("rejects upstream redirects without following them", async () => {
		const upstream = stubFetch(
			async () =>
				new Response(null, {
					status: 302,
					headers: { Location: "https://evil.example/" },
				}),
		);

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.status).toBe(502);
		expect(upstream.mock.calls[0]?.[1]?.redirect).toBe("manual");
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
	});

	it("returns 502 when the upstream network request fails", async () => {
		stubFetch(async () => {
			throw new TypeError("network failure");
		});

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.status).toBe(502);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
	});

	it("returns 504 when the upstream request times out", async () => {
		stubFetch(
			(_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						reject(new DOMException("The operation was aborted.", "AbortError"));
					});
				}),
		);

		const response = await worker.fetch(proxyRequest(), {
			...baseEnv,
			TIMEOUT_MS: "10",
		});

		expect(response.status).toBe(504);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
	});

	it("applies the timeout to the upstream response body", async () => {
		let signal: AbortSignal | undefined;
		stubFetch(async (_input, init) => {
			signal = init?.signal ?? undefined;
			const body = new ReadableStream({
				start(controller) {
					const abort = () => {
						controller.error(
							new DOMException("The operation was aborted.", "AbortError"),
						);
					};
					if (signal?.aborted) abort();
					else signal?.addEventListener("abort", abort);
				},
			});
			return new Response(body, {
				headers: { "Content-Type": "application/json" },
			});
		});

		const response = await worker.fetch(proxyRequest(), {
			...baseEnv,
			TIMEOUT_MS: "10",
		});

		expect(response.status).toBe(200);
		await expect(response.text()).rejects.toThrow();
		expect(signal?.aborted).toBe(true);
	});
});

describe("errors", () => {
	it("returns uncached proxy errors with CORS for authorized origins", async () => {
		const upstream = stubFetch();
		const response = await worker.fetch(proxyRequest("not-a-url"), baseEnv);

		expect(response.status).toBe(400);
		expect(upstream).not.toHaveBeenCalled();
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Vary")?.toLowerCase()).toContain("origin");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("Proxyflare")).toBe("1");
		const body = (await response.json()) as { error?: unknown };
		expect(body.error).toBeTruthy();
	});
});
