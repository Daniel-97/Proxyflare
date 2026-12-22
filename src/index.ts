import { allowedOrigins, type Bindings, configuration } from "./config";

const KEY_HEADER = "x-proxyflare-key";
const CACHE_HEADER = "x-proxyflare-cache";
const PREFLIGHT_MAX_AGE = 86400;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;

// Connection-specific fields and message framing belong to each HTTP connection.
const TRANSPORT_HEADERS = new Set([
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

const BLOCKED_REQUEST_HEADERS = new Set([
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

const BLOCKED_RESPONSE_HEADERS = new Set([
	"proxyflare",
	CACHE_HEADER,
	"clear-site-data",
	"alt-svc",
	// Do not install persistent transport policy on the proxy's origin.
	"strict-transport-security",
]);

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
		!TRANSPORT_HEADERS.has(name) &&
		!connection.has(name) &&
		!BLOCKED_REQUEST_HEADERS.has(name) &&
		!/^(?:cf-|x-forwarded-|sec-|access-control-|proxy-)/.test(name)
	);
}

function requestCookies(value: string, allowed: Set<string>) {
	const kept: string[] = [];
	for (const part of value.split(/[;,]/)) {
		const item = part.trim();
		const separator = item.indexOf("=");
		if (separator > 0 && allowed.has(item.slice(0, separator).trim())) kept.push(item);
	}
	return kept.join("; ");
}

function requestHeaders(incoming: Headers, allowedCookies?: Set<string>) {
	const result = new Headers();
	const connection = connectionFields(incoming);
	for (const [name, value] of incoming) {
		const field = name.toLowerCase();
		if (allowedCookies && field === "cookie") continue;
		if (field !== KEY_HEADER && isAllowedRequestHeader(field, connection))
			result.append(name, value);
	}
	if (allowedCookies && isAllowedRequestHeader("cookie", connection)) {
		const cookie = incoming.get("cookie");
		if (cookie !== null) {
			const filtered = requestCookies(cookie, allowedCookies);
			if (filtered) result.set("Cookie", filtered);
		}
	}
	return result;
}

function preflightHeaders(incoming: Headers) {
	const raw = incoming.get("Access-Control-Request-Headers");
	if (raw === null) return [];
	const names = headerList(raw);
	const connection = connectionFields(incoming);
	for (const name of names) {
		if (!HEADER_NAME.test(name) || !isAllowedRequestHeader(name, connection)) return null;
	}
	return names;
}

function responseCookies(raw: string, allowed: Set<string>) {
	const [pair = "", ...attributes] = raw.split(";");
	const separator = pair.indexOf("=");
	if (separator <= 0 || !allowed.has(pair.slice(0, separator).trim())) return null;
	let secure = false;
	const kept = attributes
		.map((attribute) => attribute.trim())
		.filter((attribute) => {
			if (!attribute) return false;
			const name = attribute.split("=")[0]?.trim().toLowerCase();
			if (name === "secure") secure = true;
			return name !== "domain";
		});
	if (!secure) kept.push("Secure");
	return [pair.trim(), ...kept].join("; ");
}

function responseHeaders(incoming: Headers, local: Headers, allowedCookies?: Set<string>) {
	const result = new Headers(local);
	const connection = connectionFields(incoming);
	for (const [field, value] of incoming) {
		const name = field.toLowerCase();
		if (
			TRANSPORT_HEADERS.has(name) ||
			connection.has(name) ||
			BLOCKED_RESPONSE_HEADERS.has(name) ||
			name.startsWith("access-control-") ||
			(allowedCookies && (name === "set-cookie" || name === "set-cookie2"))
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
	if (allowedCookies && !connection.has("set-cookie")) {
		for (const raw of incoming.getSetCookie()) {
			const cookie = responseCookies(raw, allowedCookies);
			if (cookie) result.append("Set-Cookie", cookie);
		}
	}
	return result;
}

function validKey(value: string, secret: string) {
	const encoder = new TextEncoder();
	const provided = encoder.encode(value);
	const expected = encoder.encode(secret);
	// Always compare equal-length buffers, even when the key length is wrong.
	const sameLength = provided.length === expected.length;
	const matches = crypto.subtle.timingSafeEqual(provided, sameLength ? expected : provided);
	return sameLength && matches;
}

function cacheDirectives(value: string | null) {
	return (value ?? "").split(",").map((part) => {
		const [name, ...values] = part.split("=");
		return [
			name.trim().toLowerCase(),
			values.join("=").trim().replace(/^\"|\"$/g, ""),
		] as const;
	});
}

const PRIVATE_FIELD = /(?:^|[-_])(?:authorization|auth|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|session|credential|password)(?:[-_]|$)/i;

function hasPrivateField(name: string) {
	return PRIVATE_FIELD.test(name.replace(/([a-z0-9])([A-Z])/g, "$1-$2"));
}

function cacheableRequest(headers: Headers, target: URL) {
	if (headers.has("authorization") || headers.has("cookie") || headers.has("range")) return false;
	if ([...headers.keys()].some((name) => name.startsWith("if-"))) return false;
	if ([...headers.keys()].some(hasPrivateField)) return false;
	if ([...target.searchParams.keys()].some(hasPrivateField)) return false;
	const requestDirectives = cacheDirectives(headers.get("Cache-Control"));
	return (
		!requestDirectives.some(
			([name, value]) =>
				name === "no-cache" || name === "no-store" || (name === "max-age" && value === "0"),
		) && !headerList(headers.get("Pragma") ?? "").includes("no-cache")
	);
}

// shortcut: trusts the upstream's explicit public cache contract; add trusted caller identity if that contract is unreliable.
function cacheableResponse(response: Response) {
	if (
		response.status !== 200 ||
		response.headers.has("Set-Cookie") ||
		response.headers.has("Set-Cookie2") ||
		headerList(response.headers.get("Vary") ?? "").includes("*") ||
		response.headers.has("CDN-Cache-Control") ||
		response.headers.has("Cloudflare-CDN-Cache-Control") ||
		response.headers.has("Surrogate-Control")
	)
		return false;

	const directives = cacheDirectives(response.headers.get("Cache-Control"));
	if (
		directives.some(([name]) => name === "private" || name === "no-store" || name === "no-cache") ||
		directives.some(
			([name, value]) =>
				(name === "max-age" || name === "s-maxage") && /^\d+$/.test(value) && Number(value) === 0,
		)
	)
		return false;
	return (
		directives.some(([name]) => name === "public") &&
		directives.some(([name, value]) =>
			(name === "max-age" || name === "s-maxage") && /^\d+$/.test(value) && Number(value) > 0,
		)
	);
}

async function cacheKey(request: Request, target: URL, headers: Headers) {
	const normalizedTarget = new URL(target);
	normalizedTarget.hash = "";
	const input = JSON.stringify([normalizedTarget.href, [...headers]]);
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)),
	);
	const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
	const url = new URL(request.url);
	url.pathname = `/.proxyflare/cache/v1/${hash}`;
	url.search = "";
	url.hash = "";
	return new Request(url);
}

function upstreamResponse(
	upstream: Response,
	headers: Headers,
	method: string,
	hasValidAdminKey: boolean,
	credentialed: boolean,
	allowedCookies?: Set<string>,
) {
	const result = responseHeaders(upstream.headers, headers, allowedCookies);
	if (hasValidAdminKey || credentialed) {
		// Shared caches must never serve an authenticated or credentialed response.
		result.set("Cache-Control", "no-store");
		result.set("CDN-Cache-Control", "no-store");
		result.set("Cloudflare-CDN-Cache-Control", "no-store");
		result.delete("Surrogate-Control");
		result.set("Vary", "*");
	}
	return new Response(method === "HEAD" ? null : upstream.body, {
		status: upstream.status,
		headers: result,
	});
}

async function handleRequest(
	request: Request,
	env: Bindings,
	ctx?: ExecutionContext,
): Promise<Response> {
	const { method, headers: incoming } = request;
	const isPreflight = method === "OPTIONS";
	const origin = incoming.get("Origin");
	const headers = new Headers({
		Proxyflare: "1",
		[CACHE_HEADER]: "BYPASS",
		"Access-Control-Expose-Headers": "*",
		Vary: isPreflight
			? "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
			: "Origin",
	});

	function error(status: number, code: string, message: string) {
		headers.set("Content-Type", "application/json");
		headers.set("Cache-Control", "no-store");
		const body = method === "HEAD" ? null : JSON.stringify({ error: { code, message } });
		return new Response(body, { status, headers });
	}

	let config: ReturnType<typeof configuration>;
	try {
		// Allow known origins to read errors in the remaining settings.
		const origins = allowedOrigins(env);
		if (origin && origins.includes(origin)) headers.set("Access-Control-Allow-Origin", origin);
		config = configuration(env);
	} catch {
		return error(500, "INVALID_CONFIG", "The proxy configuration is invalid.");
	}

	if (config.credentialed && headers.has("Access-Control-Allow-Origin"))
		headers.set("Access-Control-Allow-Credentials", "true");
	const allowedCookies = config.credentialed ? new Set(config.cookies) : undefined;

	const adminKey = env.PROXYFLARE_KEY;
	const keyEnabled = typeof adminKey === "string" && adminKey.trim().length > 0;
	const suppliedKey = incoming.get(KEY_HEADER);
	const hasValidAdminKey =
		keyEnabled && suppliedKey !== null && validKey(suppliedKey, adminKey);

	// Browsers announce only the key header name on OPTIONS. Never forward a preflight.
	const requestedHeaders = isPreflight ? preflightHeaders(incoming) : [];
	const isAdminPreflight =
		isPreflight && !!origin && !!requestedHeaders?.includes(KEY_HEADER);
	if ((suppliedKey !== null && !hasValidAdminKey) || (isAdminPreflight && !keyEnabled))
		return error(403, "INVALID_KEY", "Invalid proxy key.");

	const bypassAllowlist = !config.credentialed && (hasValidAdminKey || isAdminPreflight);
	if (origin && bypassAllowlist) headers.set("Access-Control-Allow-Origin", origin);
	if (!bypassAllowlist && !headers.has("Access-Control-Allow-Origin"))
		return error(403, "ORIGIN_NOT_ALLOWED", "The requesting origin is not allowed.");

	let target: URL;
	try {
		const destination = new URL(request.url).searchParams.get("url");
		target = new URL(destination ?? "");
	} catch {
		return error(400, "INVALID_TARGET", "Provide an absolute target URL.");
	}
	if (target.protocol !== "http:" && target.protocol !== "https:")
		return error(400, "INVALID_PROTOCOL", "Only HTTP and HTTPS are supported.");
	if (target.username || target.password)
		return error(400, "INVALID_TARGET", "Remove credentials from the target URL.");
	if (config.credentialed) {
		if (target.protocol !== "https:")
			return error(400, "INVALID_PROTOCOL", "Credentialed requests require HTTPS.");
		if (target.port !== "")
			return error(400, "INVALID_TARGET", "Credentialed requests require the default HTTPS port.");
	}
	if (!bypassAllowlist && !config.hosts.includes(target.hostname))
		return error(403, "TARGET_NOT_ALLOWED", "The requested destination is not allowed.");

	if (isPreflight) {
		const requestedMethod = incoming.get("Access-Control-Request-Method") ?? "";
		if (!config.methods.includes(requestedMethod) || requestedHeaders === null)
			return error(403, "INVALID_PREFLIGHT", "The requested method or headers are not allowed.");

		headers.set("Access-Control-Allow-Methods", config.methods.join(", "));
		if (requestedHeaders.length)
			headers.set("Access-Control-Allow-Headers", requestedHeaders.join(", "));
		headers.set("Access-Control-Max-Age", String(PREFLIGHT_MAX_AGE));
		if (config.credentialed) headers.set("Cache-Control", "no-store");
		return new Response(null, { status: 204, headers });
	}

	if (!config.methods.includes(method)) {
		headers.set("Allow", [...config.methods, "OPTIONS"].join(", "));
		return error(405, "METHOD_NOT_ALLOWED", "The request method is not allowed.");
	}
	if (request.body && (method === "GET" || method === "HEAD"))
		return error(400, "INVALID_BODY", "This method does not accept a body.");

	const outgoingHeaders = requestHeaders(incoming, allowedCookies);
	let responseCache: Cache | undefined;
	let key: Request | undefined;
	if (
		method === "GET" &&
		!hasValidAdminKey &&
		!config.credentialed &&
		cacheableRequest(incoming, target)
	) {
		try {
			responseCache = caches.default;
			key = await cacheKey(request, target, outgoingHeaders);
			const cached = await responseCache.match(key);
			headers.set(CACHE_HEADER, cached ? "HIT" : "MISS");
			if (cached) return upstreamResponse(cached, headers, method, false, false);
		} catch {
			headers.set(CACHE_HEADER, "BYPASS");
			key = undefined;
		}
	}

	const deadline = AbortSignal.timeout(config.timeout);
	const signal = AbortSignal.any([request.signal, deadline]);
	try {
		const upstream = await fetch(target.href, {
			method,
			headers: outgoingHeaders,
			body: request.body,
			redirect: "manual",
			signal,
			cache: "no-store",
		});
		const { status } = upstream;
		const isRedirect = status >= 300 && status < 400 && status !== 304;
		if (isRedirect || status === 101) {
			await upstream.body?.cancel();
			return error(502, "UNSUPPORTED_RESPONSE", "Upstream redirects and upgrades are not supported.");
		}
		if (responseCache && key && cacheableResponse(upstream)) {
			try {
				const write = responseCache.put(key, upstream.clone()).catch(() => undefined);
				if (ctx) ctx.waitUntil(write);
				else void write;
			} catch {
				// A cache failure must not change the proxied response.
			}
		}
		return upstreamResponse(
			upstream,
			headers,
			method,
			hasValidAdminKey,
			config.credentialed,
			allowedCookies,
		);
	} catch {
		if (request.signal.aborted)
			return error(400, "REQUEST_ABORTED", "The client canceled the request.");
		if (deadline.aborted)
			return error(504, "UPSTREAM_TIMEOUT", "The upstream request timed out.");
		return error(502, "UPSTREAM_FAILURE", "The upstream request failed.");
	}
}

export default { fetch: handleRequest } satisfies ExportedHandler<Bindings>;
