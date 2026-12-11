import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { baseEnv, ORIGIN, proxyRequest, stubFetch, TARGET } from "./helpers";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("configuration", () => {
	it("fails closed when the required configuration is missing", async () => {
		const upstream = stubFetch();

		const response = await worker.fetch(proxyRequest(), {});

		expect(response.status).toBe(500);
		expect(upstream).not.toHaveBeenCalled();
	});

	it.each([
		["an empty allowed-hosts list", { ...baseEnv, ALLOWED_HOSTS: "" }],
		["an IP in the host list", { ...baseEnv, ALLOWED_HOSTS: "api.example.com,127.0.0.1" }],
		["a wildcard header name", { ...baseEnv, ALLOWED_HEADERS: "X-*" }],
		["a wildcard origin", { ...baseEnv, ALLOWED_ORIGINS: "*" }],
		["a non-numeric timeout", { ...baseEnv, TIMEOUT_MS: "soon" }],
		["an unsupported method", { ...baseEnv, ALLOWED_METHODS: "GET,TRACE" }],
		[
			"a reserved allowed header",
			{ ...baseEnv, ALLOWED_HEADERS: "Accept,Host" },
		],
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

		const response = await worker.fetch(
			proxyRequest(TARGET, {}, null),
			baseEnv,
		);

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

		const response = await worker.fetch(
			proxyRequest(TARGET, {}, "null"),
			baseEnv,
		);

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

	it("rejects multiple target URLs", async () => {
		const upstream = stubFetch();
		const request = new Request(
			`https://proxy.example.com/?url=${encodeURIComponent(TARGET)}&url=${encodeURIComponent(TARGET)}`,
			{ headers: { Origin: ORIGIN } },
		);

		const response = await worker.fetch(request, baseEnv);

		expect(response.status).toBe(400);
		expect(upstream).not.toHaveBeenCalled();
	});

	it.each([
		["a non-HTTPS URL", "http://api.example.com/data"],
		["a non-standard port", "https://api.example.com:8443/data"],
		["embedded credentials", "https://user:password@api.example.com/data"],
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
			baseEnv,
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
						reject(
							new DOMException("The operation was aborted.", "AbortError"),
						);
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
	it("adds CORS and hardening headers to proxy errors for authorized origins", async () => {
		const upstream = stubFetch();
		const response = await worker.fetch(proxyRequest("not-a-url"), baseEnv);

		expect(response.status).toBe(400);
		expect(upstream).not.toHaveBeenCalled();
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Vary")?.toLowerCase()).toContain("origin");
		expect(response.headers.get("Content-Security-Policy")).toContain(
			"sandbox",
		);
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		const body = (await response.json()) as { error?: unknown };
		expect(body.error).toBeTruthy();
	});
});
