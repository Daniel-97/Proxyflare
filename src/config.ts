export interface Bindings {
	PROXYFLARE_KEY?: string;
	ALLOWED_ORIGINS?: string;
	ALLOWED_HOSTS?: string;
	ALLOWED_METHODS?: string;
	TIMEOUT_MS?: string;
}

function list(value: string) {
	const items = value.split(",").map((entry) => entry.trim());
	if (items.includes("")) throw new Error("Empty list entry");
	return items;
}

function allowlist(value?: string) {
	return value === undefined || value.trim() === "" ? [] : list(value);
}

export function allowedOrigins(env: Bindings) {
	return allowlist(env.ALLOWED_ORIGINS).map((origin) => {
		const parsed = new URL(origin);
		if (!["https:", "http:"].includes(parsed.protocol)) throw new Error("Invalid origin");
		return parsed.origin;
	});
}

export function configuration({
	ALLOWED_HOSTS,
	ALLOWED_METHODS = "GET,HEAD,POST",
	TIMEOUT_MS = "30000",
}: Bindings) {
	const hosts = allowlist(ALLOWED_HOSTS?.toLowerCase());
	for (const host of hosts) {
		if (new URL(`https://${host}`).hostname !== host) throw new Error("Invalid hostname");
	}
	const methods = list(ALLOWED_METHODS);
	for (const method of methods) {
		if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(method))
			throw new Error("Invalid method");
	}
	const timeout = Number(TIMEOUT_MS);
	if (
		typeof TIMEOUT_MS !== "string" ||
		!Number.isInteger(timeout) ||
		timeout < 1 ||
		timeout > 2_147_483_647
	)
		throw new Error("Invalid timeout");

	return { hosts, methods, timeout };
}
