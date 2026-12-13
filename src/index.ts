import { allowedOrigins, type Bindings, configuration } from "./config";

import { KEY_HEADER, preflightHeaders, requestHeaders, responseHeaders } from "./headers";

const PREFLIGHT_MAX_AGE = 86400;

function validKey(value: string, secret: string) {
	const encoder = new TextEncoder();
	const provided = encoder.encode(value);
	const expected = encoder.encode(secret);
	if (provided.length !== expected.length)
		return !crypto.subtle.timingSafeEqual(provided, provided);
	return crypto.subtle.timingSafeEqual(provided, expected);
}

function validateTarget(
	requestUrl: string,
	allowedHosts: readonly string[],
	unrestricted: boolean,
):
	| { ok: true; url: URL }
	| { ok: false; status: 400 | 403; code: string; message: string } {
	let target: URL;
	try {
		target = new URL(new URL(requestUrl).searchParams.get("url") ?? "");
	} catch {
		return {
			ok: false,
			status: 400,
			code: "INVALID_TARGET",
			message: "Provide an absolute target URL.",
		};
	}
	if (
		!allowedHosts.includes(target.hostname) &&
		!(unrestricted && ["https:", "http:"].includes(target.protocol) && target.hostname)
	) {
		return {
			ok: false,
			status: 403,
			code: "TARGET_NOT_ALLOWED",
			message: "The requested destination is not allowed.",
		};
	}
	return { ok: true, url: target };
}

function errorResponse(
	method: string,
	headers: Headers,
	status: number,
	code: string,
	message: string,
) {
	headers.set("Content-Type", "application/json");
	headers.set("Cache-Control", "no-store");
	const body = method === "HEAD" ? null : JSON.stringify({ error: { code, message } });
	return new Response(body, { status, headers });
}

function upstreamResponse(
	upstream: Response,
	headers: Headers,
	method: string,
	hasValidAdminKey: boolean,
) {
	const result = responseHeaders(upstream.headers, headers);
	if (hasValidAdminKey) {
		// Shared caches must never serve an authenticated response without checking the key.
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

async function handleRequest(request: Request, env: Bindings): Promise<Response> {
	const preflight = request.method === "OPTIONS";
	const headers = new Headers({
		Proxyflare: "1",
		"Access-Control-Expose-Headers": "*",
		Vary: preflight
			? "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
			: "Origin",
	});

	const origin = request.headers.get("Origin");
	let config: ReturnType<typeof configuration>;
	try {
		const origins = allowedOrigins(env);
		if (origin && origins.includes(origin))
			headers.set("Access-Control-Allow-Origin", origin);
		config = configuration(env);
	} catch {
		return errorResponse(
			request.method,
			headers,
			500,
			"INVALID_CONFIG",
			"The proxy configuration is invalid.",
		);
	}
	const secret = env.PROXYFLARE_KEY;
	const enabled = typeof secret === "string" && secret.trim().length > 0;
	const value = request.headers.get(KEY_HEADER);
	const hasValidAdminKey = enabled && value !== null && validKey(value, secret);
	if (value !== null && !hasValidAdminKey)
		return errorResponse(
			request.method,
			headers,
			403,
			"INVALID_KEY",
			"Invalid proxy key.",
		);

	const names = preflight ? preflightHeaders(request.headers) : [];
	// Browsers send only the header name on OPTIONS. No upstream fetch runs on this path.
	const keyPreflight = preflight && !!origin && !!names?.includes(KEY_HEADER);
	if (keyPreflight && !enabled)
		return errorResponse(
			request.method,
			headers,
			403,
			"INVALID_KEY",
			"Invalid proxy key.",
		);
	const unrestricted = hasValidAdminKey || keyPreflight;
	if (origin && unrestricted) headers.set("Access-Control-Allow-Origin", origin);
	if (!unrestricted && !headers.has("Access-Control-Allow-Origin"))
		return errorResponse(
			request.method,
			headers,
			403,
			"ORIGIN_NOT_ALLOWED",
			"The requesting origin is not allowed.",
		);

	const target = validateTarget(request.url, config.hosts, unrestricted);
	if (!target.ok)
		return errorResponse(
			request.method,
			headers,
			target.status,
			target.code,
			target.message,
		);

	if (preflight) {
		const method = request.headers.get("Access-Control-Request-Method") ?? "";
		if (!config.methods.includes(method) || names === null)
			return errorResponse(
				request.method,
				headers,
				403,
				"INVALID_PREFLIGHT",
				"The requested method or headers are not allowed.",
			);
		headers.set("Access-Control-Allow-Methods", config.methods.join(", "));
		if (names.length) headers.set("Access-Control-Allow-Headers", names.join(", "));
		headers.set("Access-Control-Max-Age", String(PREFLIGHT_MAX_AGE));
		return new Response(null, { status: 204, headers });
	}
	if (!config.methods.includes(request.method)) {
		headers.set("Allow", [...config.methods, "OPTIONS"].join(", "));
		return errorResponse(
			request.method,
			headers,
			405,
			"METHOD_NOT_ALLOWED",
			"The request method is not allowed.",
		);
	}
	if (request.body && (request.method === "GET" || request.method === "HEAD"))
		return errorResponse(
			request.method,
			headers,
			400,
			"INVALID_BODY",
			"This method does not accept a body.",
		);

	const deadline = AbortSignal.timeout(config.timeout);
	const signal = AbortSignal.any([request.signal, deadline]);
	try {
		const upstream = await fetch(target.url.href, {
			method: request.method,
			headers: requestHeaders(request.headers),
			body: request.body,
			redirect: "manual",
			signal,
			cache: "no-store",
		});
		const isRedirect =
			upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304;
		const isSwitchingProtocol = upstream.status === 101;
		if (isRedirect || isSwitchingProtocol) {
			await upstream.body?.cancel();
			return errorResponse(
				request.method,
				headers,
				502,
				"UNSUPPORTED_RESPONSE",
				"Upstream redirects and upgrades are not supported.",
			);
		}
		return upstreamResponse(upstream, headers, request.method, hasValidAdminKey);
	} catch {
		if (request.signal.aborted)
			return errorResponse(
				request.method,
				headers,
				400,
				"REQUEST_ABORTED",
				"The client canceled the request.",
			);
		if (deadline.aborted)
			return errorResponse(
				request.method,
				headers,
				504,
				"UPSTREAM_TIMEOUT",
				"The upstream request timed out.",
			);
		return errorResponse(
			request.method,
			headers,
			502,
			"UPSTREAM_FAILURE",
			"The upstream request failed.",
		);
	}
}

export default { fetch: handleRequest } satisfies ExportedHandler<Bindings>;
