import { vi } from "vitest";

export const ORIGIN = "https://app.example.com";
export const TARGET = "https://api.example.com/data";

export const baseEnv = {
	ALLOWED_ORIGINS: ORIGIN,
	ALLOWED_HOSTS: "api.example.com",
};

export function stubFetch(
	handler: (
		input: RequestInfo | URL,
		init?: RequestInit,
	) => Promise<Response> = async () => new Response("ok"),
) {
	const mock = vi.fn(handler);
	vi.stubGlobal("fetch", mock);
	return mock;
}

export function proxyRequest(
	target: string | null = TARGET,
	init: RequestInit = {},
	origin: string | null = ORIGIN,
) {
	const url = new URL("https://proxy.example.com/");
	if (target !== null) url.searchParams.set("url", target);
	const headers = new Headers(init.headers);
	if (origin !== null) headers.set("Origin", origin);
	return new Request(url, { ...init, headers });
}
