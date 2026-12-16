export const KEY_HEADER = "x-proxyflare-key";

// Connection-specific fields and message framing belong to each HTTP connection.
const transport = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-authentication-info",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"http2-settings",
	"content-length",
]);

const requestOnly = new Set([
	"host",
	"origin",
	"referer",
	"forwarded",
	"via",
	"expect",
	"max-forwards",
	"cdn-loop",
	"true-client-ip",
	"x-real-ip",
	"x-client-ip",
	"x-original-url",
	"x-rewrite-url",
	"x-http-method",
	"x-http-method-override",
	"x-method-override",
	"upgrade-insecure-requests",
	"set-cookie",
]);

const responseOnly = new Set([
	"clear-site-data",
	"alt-svc",
	// Do not install persistent transport policy on the proxy's origin.
	"strict-transport-security",
]);

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;

function headerList(value: string) {
	return value.split(",").map((item) => item.trim().toLowerCase());
}

function connectionFields(headers: Headers) {
	const value = headers.get("Connection");
	return new Set(value ? headerList(value) : []);
}

function isAllowedRequestHeader(name: string, connection: Set<string>) {
	return (
		name !== "*" &&
		!transport.has(name) &&
		!connection.has(name) &&
		!requestOnly.has(name) &&
		!/^(?:cf-|x-forwarded-|sec-|access-control-|proxy-)/.test(name)
	);
}

export function requestHeaders(incoming: Headers) {
	const result = new Headers();
	const connection = connectionFields(incoming);
	for (const [name, value] of incoming) {
		const field = name.toLowerCase();
		if (field !== KEY_HEADER && isAllowedRequestHeader(field, connection))
			result.append(name, value);
	}
	return result;
}

export function preflightHeaders(incoming: Headers) {
	const raw = incoming.get("Access-Control-Request-Headers");
	if (raw === null) return [];
	const names = headerList(raw);
	const connection = connectionFields(incoming);
	return names.every((name) => HEADER_NAME.test(name) && isAllowedRequestHeader(name, connection))
		? names
		: null;
}

export function responseHeaders(incoming: Headers, local: Headers) {
	const result = new Headers(local);
	const connection = connectionFields(incoming);
	for (const [field, value] of incoming) {
		const name = field.toLowerCase();
		if (
			transport.has(name) ||
			connection.has(name) ||
			responseOnly.has(name) ||
			name.startsWith("access-control-") ||
			name === "proxyflare"
		)
			continue;
		if (name !== "vary") {
			result.append(name, value);
			continue;
		}
		const names = headerList(value);
		if (names.includes("*")) result.set(name, "*");
		else if (value) result.set(name, names.includes("origin") ? value : `${value}, Origin`);
	}
	return result;
}
