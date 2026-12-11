import {
	allowedOrigins,
	type Bindings,
	configuration,
} from "./config";

function headerList(value: string) {
	return value.toLowerCase().split(",").map(trimHeader);
}

function trimHeader(name: string) {
	return name.trim();
}

function allowsRequestedHeaders(value: string | null, allowed: string[]) {
	if (value === null) return true;
	for (const name of headerList(value)) {
		if (!allowed.includes(name)) return false;
	}
	return true;
}

function validateTarget(requestUrl: string, allowedHosts: readonly string[]):
	| { ok: true; url: URL }
	| { ok: false; status: 400 | 403; code: string; message: string } {
	let target: URL;
	try {
		const values = new URL(requestUrl).searchParams.getAll("url");
		const value = values[0] ?? "";
		target = new URL(value);
		if (
			values.length !== 1 ||
			(["https:", "http:"].includes(target.protocol) &&
				!/^https?:\/\/[^/?#]/i.test(value)) ||
			/[\s\\\p{Cc}]/u.test(value)
		)
			throw new Error("Invalid URL");
	} catch {
		return { ok: false, status: 400, code: "INVALID_TARGET", message: "Provide one absolute target URL." };
	}
	if (
		target.protocol !== "https:" ||
		target.port ||
		target.username ||
		target.password ||
		!allowedHosts.includes(target.hostname)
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
	const body = method === "HEAD" ? null : JSON.stringify({ error: { code, message } });
	return new Response(body, { status, headers });
}

function upstreamResponse(
	upstream: Response,
	headers: Headers,
	method: string,
) {
	const hop = headerList(upstream.headers.get("Connection") ?? "");
	if (upstream.status === 206 || upstream.status === 416) {
		const range = upstream.headers.get("Content-Range");
		if (range && !hop.includes("content-range")) {
			headers.set("Content-Range", range);
			headers.set("Access-Control-Expose-Headers", "Content-Range");
		}
	}

	const type = hop.includes("content-type")
		? ""
		: upstream.headers.get("Content-Type")?.split(";")[0]?.trim();
	// Preserve data formats, but never let a response execute as a document, script or stylesheet.
	headers.set(
		"Content-Type",
		type && /^(?:application\/(?:json|[\w.+-]+\+json)|text\/plain)$/i.test(type)
			? type
			: "application/octet-stream",
	);
	headers.set("Content-Disposition", "attachment");
	return new Response(method === "HEAD" ? null : upstream.body, {
		status: upstream.status,
		headers,
	});
}

async function handleRequest(request: Request, env: Bindings): Promise<Response> {
	const preflight = request.method === "OPTIONS";
	const headers = new Headers({
		"Cache-Control": "no-store",
		"Content-Security-Policy":
			"sandbox; default-src 'none'; frame-ancestors 'none'",
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
		"Cross-Origin-Resource-Policy": "same-origin",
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
			request.method, headers,
			500,
			"INVALID_CONFIG",
			"The proxy configuration is invalid.",
		);
	}
	if (!headers.has("Access-Control-Allow-Origin"))
		return errorResponse(
			request.method, headers,
			403,
			"ORIGIN_NOT_ALLOWED",
			"The requesting origin is not allowed.",
		);

	const target = validateTarget(request.url, config.hosts);
	if (!target.ok)
		return errorResponse(request.method, headers, target.status, target.code, target.message);

	if (preflight) {
		const method = request.headers.get("Access-Control-Request-Method") ?? "";
		const names = request.headers.get("Access-Control-Request-Headers");
		if (
			!config.methods.includes(method) ||
			!allowsRequestedHeaders(names, config.headers)
		)
			return errorResponse(
				request.method, headers,
				403,
				"INVALID_PREFLIGHT",
				"The requested method or headers are not allowed.",
			);
		headers.set("Access-Control-Allow-Methods", config.methods.join(", "));
		headers.set("Access-Control-Allow-Headers", config.headers.join(", "));
		headers.set("Access-Control-Max-Age", String(config.maxAge));
		return new Response(null, { status: 204, headers });
	}
	if (!config.methods.includes(request.method)) {
		headers.set("Allow", [...config.methods, "OPTIONS"].join(", "));
		return errorResponse(
			request.method, headers,
			405,
			"METHOD_NOT_ALLOWED",
			"The request method is not allowed.",
		);
	}
	if (request.body && (request.method === "GET" || request.method === "HEAD"))
		return errorResponse(request.method, headers, 400, "INVALID_BODY", "This method does not accept a body.");

	const outgoing = new Headers();
	const connection = headerList(request.headers.get("Connection") ?? "");
	for (const name of config.headers) {
		const value = request.headers.get(name);
		if (value !== null && !connection.includes(name))
			outgoing.set(name, value);
	}
	const deadline = AbortSignal.timeout(config.timeout);
	const signal = AbortSignal.any([request.signal, deadline]);
	try {
		const upstream = await fetch(target.url.href, {
			method: request.method,
			headers: outgoing,
			body: request.body,
			redirect: "manual",
			signal,
			cache: "no-store",
		});
		if (
			(upstream.status >= 300 &&
				upstream.status < 400 &&
				upstream.status !== 304) ||
			upstream.status === 101
		) {
			await upstream.body?.cancel();
			return errorResponse(
				request.method, headers,
				502,
				"UNSUPPORTED_RESPONSE",
				"Upstream redirects and upgrades are not supported.",
			);
		}
		return upstreamResponse(upstream, headers, request.method);
	} catch {
		if (request.signal.aborted)
			return errorResponse(
				request.method, headers,
				400,
				"REQUEST_ABORTED",
				"The client canceled the request.",
			);
		if (deadline.aborted)
			return errorResponse(
				request.method, headers,
				504,
				"UPSTREAM_TIMEOUT",
				"The upstream request timed out.",
			);
		return errorResponse(request.method, headers, 502, "UPSTREAM_FAILURE", "The upstream request failed.");
	}
}

export default { fetch: handleRequest } satisfies ExportedHandler<Bindings>;
