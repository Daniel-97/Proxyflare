export interface Bindings {
	PROXYFLARE_KEY?: string;
	ALLOWED_ORIGINS?: string;
	ALLOWED_HOSTS?: string;
	ALLOWED_METHODS?: string;
	TIMEOUT_MS?: string;
}

function list(value: string) {
	const items: string[] = [];
	for (const entry of value.split(",")) {
		const item = entry.trim();
		if (!item) throw new Error("Empty list entry");
		items.push(item);
	}
	return items;
}

function allowlist(value?: string) {
	return value === undefined || value.trim() === "" ? [] : list(value);
}

export function allowedOrigins(env: Bindings) {
	const origins: string[] = [];
	for (const origin of allowlist(env.ALLOWED_ORIGINS)) {
		const parsed = new URL(origin);
		if (!["https:", "http:"].includes(parsed.protocol)) throw new Error("Invalid origin");
		origins.push(parsed.origin);
	}
	return origins;
}

function integer(value: string, min: number) {
	const number = Number(value);
	if (
		typeof value !== "string" ||
		!Number.isInteger(number) ||
		number < min ||
		number > 2_147_483_647
	)
		throw new Error("Invalid integer");
	return number;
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
	return {
		hosts,
		methods,
		timeout: integer(TIMEOUT_MS, 1),
	};
}
