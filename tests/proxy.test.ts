import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { baseEnv, ORIGIN, proxyRequest, stubFetch, TARGET } from "./helpers";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("proxying", () => {
	it("streams multipart uploads with the original boundary", async () => {
		const type = 'multipart/form-data; boundary="test,boundary"';
		const body =
			'--test,boundary\r\nContent-Disposition: form-data; name="key"\r\n\r\nvalue\r\n--test,boundary--\r\n';
		const upstream = stubFetch();
		const request = proxyRequest(TARGET, {
			method: "POST",
			headers: { "Content-Type": type },
			body,
		});
		await worker.fetch(request, { ...baseEnv, ALLOWED_METHODS: "POST" });
		const init = upstream.mock.calls[0]?.[1];
		expect(init?.body).toBe(request.body);
		expect(new Headers(init?.headers).get("Content-Type")).toBe(type);
		expect(await new Response(init?.body).text()).toBe(body);
	});

	it("passes conditional headers and preserves a bodyless 304", async () => {
		const upstream = stubFetch(
			async () =>
				new Response(null, {
					status: 304,
					headers: { ETag: '"v1"', "Last-Modified": "Mon, 01 Jan 2024 00:00:00 GMT" },
				}),
		);
		const response = await worker.fetch(
			proxyRequest(TARGET, {
				headers: { "If-None-Match": '"v1"' },
			}),
			baseEnv,
		);
		expect(new Headers(upstream.mock.calls[0]?.[1]?.headers).get("If-None-Match")).toBe(
			'"v1"',
		);
		expect(response.status).toBe(304);
		expect(response.body).toBeNull();
		expect(response.headers.has("Content-Type")).toBe(false);
		expect(response.headers.get("ETag")).toBe('"v1"');
		expect(response.headers.has("Last-Modified")).toBe(true);
	});

	it("passes multi-range requests and the matching multipart representation", async () => {
		const type = 'multipart/byteranges; boundary="test,boundary"';
		const part =
			"--test,boundary\r\nContent-Range: bytes 0-1/10\r\n\r\nab\r\n" +
			"--test,boundary\r\nContent-Range: bytes 8-9/10\r\n\r\nij\r\n--test,boundary--\r\n";
		const upstream = stubFetch(
			async () => new Response(part, { status: 206, headers: { "Content-Type": type } }),
		);
		const response = await worker.fetch(
			proxyRequest(TARGET, {
				headers: { Range: "bytes=0-1,8-9", "If-Range": '"v1"' },
			}),
			baseEnv,
		);
		const outgoing = new Headers(upstream.mock.calls[0]?.[1]?.headers);
		expect(outgoing.get("Range")).toBe("bytes=0-1,8-9");
		expect(outgoing.get("If-Range")).toBe('"v1"');
		expect(response.status).toBe(206);
		expect(response.headers.get("Content-Type")).toBe(type);
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(
			new TextEncoder().encode(part),
		);
	});

	it("keeps Content-Encoding paired with the unread upstream stream", async () => {
		const stream = new Response("payload").body!.pipeThrough(
			new CompressionStream("gzip"),
		);
		const upstream = stubFetch(
			async () =>
				new Response(stream, {
					headers: { "Content-Encoding": "gzip", Vary: "Accept-Encoding" },
				}),
		);
		const response = await worker.fetch(
			proxyRequest(TARGET, { headers: { "Accept-Encoding": "gzip" } }),
			baseEnv,
		);
		expect(new Headers(upstream.mock.calls[0]?.[1]?.headers).get("Accept-Encoding")).toBe(
			"gzip",
		);
		expect(response.headers.get("Content-Encoding")).toBe("gzip");
		expect(response.headers.get("Vary")).toBe("Accept-Encoding, Origin");
		expect(
			await new Response(
				response.body!.pipeThrough(new DecompressionStream("gzip")),
			).text(),
		).toBe("payload");
	});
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
		expect(response.headers.get("Access-Control-Expose-Headers")).toBe("*");
	});
	it("preserves the size hint on a failed range request", async () => {
		stubFetch(
			async () =>
				new Response(null, {
					status: 416,
					headers: { "Content-Range": "bytes */10" },
				}),
		);
		const response = await worker.fetch(
			proxyRequest(TARGET, {
				headers: { Range: "bytes=900-" },
			}),
			baseEnv,
		);
		expect(response.status).toBe(416);
		expect(response.headers.get("Content-Range")).toBe("bytes */10");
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
	it("accepts a configured origin URL by its serialized origin", async () => {
		stubFetch();
		const response = await worker.fetch(proxyRequest(), {
			...baseEnv,
			ALLOWED_ORIGINS: `${ORIGIN}/login/`,
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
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

	it("passes application and cookie headers but strips infrastructure headers", async () => {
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
					"CF-Connecting-IP": "example",
					"X-Forwarded-For": "example",
					"Sec-Fetch-Site": "same-origin",
					"Access-Control-Request-Method": "GET",
					Referer: "https://frontend.example/",
					Forwarded: "for=example",
					Host: "untrusted.example",
					"Content-Length": "0",
					"Proxy-Authorization": "example",
				},
			}),
			baseEnv,
		);

		expect(forwarded?.get("accept")).toBe("application/json");
		expect(forwarded?.get("content-type")).toBe("text/plain");
		expect(forwarded?.has("origin")).toBe(false);
		expect(forwarded?.get("authorization")).toBe("Bearer secret");
		expect(forwarded?.get("cookie")).toBe("session=secret");
		expect(forwarded?.has("connection")).toBe(false);
		expect(forwarded?.has("upgrade")).toBe(false);
		expect(forwarded?.get("x-custom")).toBe("secret");
		for (const name of [
			"CF-Connecting-IP",
			"X-Forwarded-For",
			"Sec-Fetch-Site",
			"Access-Control-Request-Method",
			"Referer",
			"Forwarded",
			"Host",
			"Content-Length",
			"Proxy-Authorization",
		]) {
			expect(forwarded?.has(name)).toBe(false);
		}
	});

	it("passes API keys without configuration", async () => {
		let forwarded: Headers | undefined;
		stubFetch(async (_input, init) => {
			forwarded = new Headers(init?.headers);
			return new Response("ok");
		});

		await worker.fetch(
			proxyRequest(TARGET, { headers: { "X-Api-Key": "secret" } }),
			baseEnv,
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
			baseEnv,
		);

		expect(forwarded?.has("x-api-key")).toBe(false);
	});

	it("replaces upstream CORS headers but passes cookies and application headers", async () => {
		stubFetch(
			async () =>
				new Response("ok", {
					headers: {
						"Access-Control-Allow-Origin": "https://evil.example",
						"Access-Control-Allow-Credentials": "true",
						"Set-Cookie": "session=secret; HttpOnly",
						"X-Upstream": "secret",
						"Cache-Control": "public, max-age=3600",
						"CDN-Cache-Control": "public",
						"Content-Security-Policy": "default-src *",
						"Content-Disposition": 'inline; filename="report.html"',
						Proxyflare: "upstream",
						"Access-Control-Expose-Headers": "X-Upstream",
						"Set-Cookie2": "id=example",
						"Clear-Site-Data": '"*"',
						"Alt-Svc": 'h3=":443"',
						Refresh: "1",
						Location: "https://other.example/",
					},
				}),
		);

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
		expect(response.headers.get("Set-Cookie")).toBe("session=secret; HttpOnly");
		expect(response.headers.get("Set-Cookie2")).toBe("id=example");
		expect(response.headers.get("X-Upstream")).toBe("secret");
		expect(response.headers.get("Access-Control-Expose-Headers")).toBe("*");
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
		expect(response.headers.get("CDN-Cache-Control")).toBe("public");
		expect(response.headers.get("Content-Security-Policy")).toBe("default-src *");
		expect(response.headers.get("Content-Disposition")).toBe(
			'inline; filename="report.html"',
		);
		expect(response.headers.get("Location")).toBe("https://other.example/");
		expect(response.headers.get("Proxyflare")).toBe("upstream");
		for (const name of ["Clear-Site-Data", "Alt-Svc", "Refresh"]) {
			expect(response.headers.has(name)).toBe(false);
		}
	});

	it("preserves repeated upstream application headers", async () => {
		const headers = new Headers();
		headers.append("X-Repeated", "one");
		headers.append("X-Repeated", "two");
		stubFetch(async () => new Response("ok", { headers }));

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.get("X-Repeated")).toBe("one, two");
	});

	it.each([
		["Accept-Encoding", "Accept-Encoding, Origin"],
		["*", "*"],
		["ORIGIN, Accept", "ORIGIN, Accept"],
	])("merges upstream Vary: %s", async (vary, expected) => {
		stubFetch(async () => new Response("ok", { headers: { Vary: vary } }));

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.get("Vary")).toBe(expected);
	});

	it("drops upstream headers nominated by Connection", async () => {
		stubFetch(
			async () =>
				new Response("ok", {
					headers: {
						"Content-Type": "application/json",
						Connection: "Content-Type, Vary, X-Private",
						"X-Private": "only for this connection",
						"Transfer-Encoding": "chunked",
						"Content-Length": "2",
						Vary: "Accept-Encoding",
					},
				}),
		);

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.has("Content-Type")).toBe(false);
		expect(response.headers.get("Vary")).toBe("Origin");
		for (const name of [
			"X-Private",
			"Connection",
			"Transfer-Encoding",
			"Content-Length",
		]) {
			expect(response.headers.has(name)).toBe(false);
		}
	});

	it.each([
		"application/json; charset=utf-8",
		"text/html; charset=utf-8",
		"application/javascript",
		"image/svg+xml",
	])("preserves upstream Content-Type: %s", async (upstreamType) => {
		stubFetch(
			async () =>
				new Response("<content>", {
					headers: { "Content-Type": upstreamType },
				}),
		);

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.get("Content-Type")).toBe(upstreamType);
	});

	it("adds an identifier without inventing upstream policies", async () => {
		stubFetch(
			async () =>
				new Response("<html></html>", {
					headers: { "Content-Type": "text/html" },
				}),
		);

		const response = await worker.fetch(proxyRequest(), baseEnv);

		expect(response.headers.get("Proxyflare")).toBe("1");
		for (const name of [
			"Cache-Control",
			"Content-Disposition",
			"Content-Security-Policy",
			"X-Content-Type-Options",
			"Referrer-Policy",
			"Cross-Origin-Resource-Policy",
		]) {
			expect(response.headers.has(name)).toBe(false);
		}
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
	it("does not grant extra headers when none were requested", async () => {
		const upstream = stubFetch();
		const response = await worker.fetch(
			proxyRequest(TARGET, {
				method: "OPTIONS",
				headers: { "Access-Control-Request-Method": "GET" },
			}),
			baseEnv,
		);
		expect(response.status).toBe(204);
		expect(response.headers.has("Access-Control-Allow-Headers")).toBe(false);
		expect(response.headers.get("Vary")).toBe(
			"Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
		);
		expect(upstream).not.toHaveBeenCalled();
	});
	it.each([
		["https://unlisted.example/data", ORIGIN],
		[TARGET, "https://unlisted.example"],
	])("checks both the preflight target %s and origin %s", async (target, origin) => {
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
	});
	it("answers a valid preflight locally", async () => {
		const upstream = stubFetch();

		const response = await worker.fetch(
			proxyRequest(TARGET, {
				method: "OPTIONS",
				headers: {
					"Access-Control-Request-Method": "POST",
					"Access-Control-Request-Headers": "Content-Type, AUTHORIZATION, X-Api-Key",
				},
			}),
			{ ...baseEnv, ALLOWED_METHODS: "GET,HEAD,POST" },
		);

		expect(response.status).toBe(204);
		expect(upstream).not.toHaveBeenCalled();
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
		expect(response.headers.get("Access-Control-Allow-Methods")).toContain("POST");
		expect(response.headers.get("Access-Control-Allow-Headers")?.toLowerCase()).toBe(
			"content-type, authorization, x-api-key",
		);
		expect(response.headers.get("Access-Control-Max-Age")).toBe("86400");
	});

	it.each([
		["an unsupported requested method", { "Access-Control-Request-Method": "DELETE" }],
		[
			"a reserved header",
			{
				"Access-Control-Request-Method": "GET",
				"Access-Control-Request-Headers": "authorization, host",
			},
		],
		["no requested method", {}],
		[
			"a nominated field",
			{
				Connection: "X-App",
				"Access-Control-Request-Method": "GET",
				"Access-Control-Request-Headers": "x-app",
			},
		],
		[
			"an invalid field name",
			{
				"Access-Control-Request-Method": "GET",
				"Access-Control-Request-Headers": "x app",
			},
		],
		[
			"a wildcard",
			{ "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "*" },
		],
		[
			"an infrastructure field",
			{
				"Access-Control-Request-Method": "GET",
				"Access-Control-Request-Headers": "cf-ray",
			},
		],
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
