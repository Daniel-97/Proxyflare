export interface Bindings {
	ALLOWED_ORIGINS?: string;
	ALLOWED_HOSTS?: string;
	ALLOWED_METHODS?: string;
	ALLOWED_HEADERS?: string;
	MAX_AGE?: string;
	TIMEOUT_MS?: string;
}

const allowedHeaderName = /^[!#$%&'+.^_`|~0-9A-Za-z-]+$/;
const reservedHeaders = new Set([
	"connection",
	"keep-alive",
	"transfer-encoding",
	"te",
	"trailer",
	"upgrade",
	"host",
	"content-length",
	"expect",
	"via",
	"forwarded",
	"origin",
	"referer",
	"accept-encoding",
	"cookie",
	"cookie2",
	"set-cookie",
	"upgrade-insecure-requests",
	"true-client-ip",
	"cdn-loop",
	"max-forwards",
	"x-real-ip",
	"x-original-url",
	"x-rewrite-url",
	"x-http-method",
	"x-http-method-override",
	"x-method-override",
]);

function list(value: string) {
	const items: string[] = [];
	for (const entry of value.split(",")) {
		const item = entry.trim();
		if (!item) throw new Error("Empty list entry");
		items.push(item);
	}
	return items;
}

export function allowedOrigins(env: Bindings) {
	const origins = list(env.ALLOWED_ORIGINS ?? "");
	for (const origin of origins) {
		const parsed = new URL(origin);
		if (
			!["https:", "http:"].includes(parsed.protocol) ||
			parsed.origin !== origin ||
			origin.includes("*")
		)
			throw new Error("Invalid origin");
	}
	return origins;
}

function isHostname(host: string) {
	if (host.length > 253 || /^[\d.]+$/.test(host)) return false;
	for (const label of host.split(".")) {
		if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false;
	}
	return true;
}

function integer(value: string, min: number) {
	if (
		typeof value !== "string" ||
		!/^\d+$/.test(value) ||
		Number(value) < min ||
		Number(value) > 2_147_483_647
	)
		throw new Error("Invalid integer");
	return Number(value);
}

export function configuration({
	ALLOWED_HOSTS,
	ALLOWED_METHODS = "GET,HEAD",
	ALLOWED_HEADERS = "Accept,Content-Type",
	MAX_AGE = "86400",
	TIMEOUT_MS = "15000",
}: Bindings) {
	const hosts = list((ALLOWED_HOSTS ?? "").toLowerCase());
	for (const host of hosts) {
		if (!isHostname(host) || new URL(`https://${host}`).hostname !== host)
			throw new Error("Invalid hostname");
	}
	const methods = list(ALLOWED_METHODS);
	for (const method of methods) {
		if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(method))
			throw new Error("Invalid method");
	}
	const headers = list(ALLOWED_HEADERS.toLowerCase());
	for (const name of headers) {
		if (
			!allowedHeaderName.test(name) ||
			reservedHeaders.has(name) ||
			/^(?:cf-|sec-|proxy-|x-forwarded-|access-control-)/.test(name)
		)
			throw new Error("Invalid request header");
	}
	return {
		hosts,
		methods,
		headers,
		maxAge: integer(MAX_AGE, 0),
		timeout: integer(TIMEOUT_MS, 1),
	};
}
