import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { baseEnv, ORIGIN, proxyRequest, stubFetch, TARGET } from "./helpers";

const local = "http://localhost:4321";
const target = "https://unlisted.example/products";
const env = { PROXYFLARE_KEY: "unit-test-secret" };

afterEach(() => vi.unstubAllGlobals());

it.each([local, null])(
	"allows a keyed request from %s without forwarding the key",
	async (origin) => {
		const upstream = stubFetch(
			async () =>
				new Response("ok", {
					headers: {
						"Cache-Control": "public",
						"CDN-Cache-Control": "public",
						"Cloudflare-CDN-Cache-Control": "public",
						"Surrogate-Control": "max-age=3600",
					},
				}),
		);
		const response = await worker.fetch(
			proxyRequest(
				target,
				{
					headers: {
						"X-Proxyflare-Key": env.PROXYFLARE_KEY,
						Authorization: "Bearer upstream",
					},
				},
				origin,
			),
			env,
		);
		expect(response.status).toBe(200);
		const [url, init] = upstream.mock.calls[0];
		expect(url).toBe(target);
		const sent = new Headers(init?.headers);
		expect(sent.has("x-proxyflare-key")).toBe(false);
		expect(sent.get("Authorization")).toBe("Bearer upstream");
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("CDN-Cache-Control")).toBe("no-store");
		expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
		expect(response.headers.has("Surrogate-Control")).toBe(false);
		expect(response.headers.get("Vary")).toBe("*");
	},
);

it.each([
	[undefined, "anything"],
	["", ""],
	["   ", ""],
	[env.PROXYFLARE_KEY, ""],
	[env.PROXYFLARE_KEY, "unit-test-wrong!"],
] as const)(
	"rejects a supplied key unless explicitly enabled and correct",
	async (secret, value) => {
		const upstream = stubFetch();
		const request = proxyRequest(
			TARGET,
			{ headers: { "X-Proxyflare-Key": value } },
			ORIGIN,
		);
		const response = await worker.fetch(request, { ...baseEnv, PROXYFLARE_KEY: secret });
		expect(response.status).toBe(403);
		expect(upstream).not.toHaveBeenCalled();
	},
);

it("answers a keyed browser preflight locally but requires the secret on the actual request", async () => {
	const upstream = stubFetch();
	const preflight = proxyRequest(
		target,
		{
			method: "OPTIONS",
			headers: {
				"Access-Control-Request-Method": "GET",
				"Access-Control-Request-Headers": "X-Proxyflare-Key, Authorization",
			},
		},
		local,
	);
	const response = await worker.fetch(preflight, env);
	expect(response.status).toBe(204);
	expect(response.headers.get("Access-Control-Allow-Origin")).toBe(local);
	expect(response.headers.get("Access-Control-Allow-Headers")).toBe(
		"x-proxyflare-key, authorization",
	);
	expect((await worker.fetch(preflight, baseEnv)).status).toBe(403);
	expect((await worker.fetch(proxyRequest(target, {}, local), env)).status).toBe(403);
	expect((await worker.fetch(proxyRequest(target, {}, ORIGIN), env)).status).toBe(403);
	expect(upstream).not.toHaveBeenCalled();
});

it("allows a JSON POST preflight with only the key name, then checks the key", async () => {
	const upstream = stubFetch();
	const preflight = proxyRequest(
		target,
		{
			method: "OPTIONS",
			headers: {
				"Access-Control-Request-Method": "POST",
				"Access-Control-Request-Headers": "content-type,x-proxyflare-key",
			},
		},
		local,
	);
	const response = await worker.fetch(preflight, env);
	expect(response.status).toBe(204);
	expect(response.headers.get("Access-Control-Allow-Methods")).toContain("POST");
	expect(response.headers.get("Access-Control-Allow-Headers")).toBe(
		"content-type, x-proxyflare-key",
	);
	const post = proxyRequest(target, { method: "POST", body: "{}" }, local);
	expect((await worker.fetch(post, env)).status).toBe(403);
	expect(upstream).not.toHaveBeenCalled();
});

it("still enforces method and target validation on keyed requests", async () => {
	const upstream = stubFetch();
	const headers = { "X-Proxyflare-Key": env.PROXYFLARE_KEY };
	expect(
		(await worker.fetch(proxyRequest(target, { method: "DELETE", headers }, local), env))
			.status,
	).toBe(405);
	expect(
		(await worker.fetch(proxyRequest("not a URL", { headers }, local), env)).status,
	).toBe(400);
	expect(upstream).not.toHaveBeenCalled();
});
