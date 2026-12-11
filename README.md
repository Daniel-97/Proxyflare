# Proxyflare

**Simple proxy. Zero infrastructure.**

Proxyflare is a small HTTP application proxy for Cloudflare Workers. A static frontend can read an external API through Proxyflare even when that API does not send suitable CORS headers. One Worker handles validation, CORS preflight and streaming HTTP requests; there is no backend service, cache, storage or runtime package dependency.

## Quick start

Install Node.js 22.19 or newer and npm, then run:

```sh
npm ci
cp .dev.vars.example .dev.vars
npm run dev
```

Edit `.dev.vars` for your frontend and API. Wrangler serves the Worker locally at `http://localhost:8787`. With the example bindings, this preflight works without a live upstream:

```sh
curl -iG 'http://localhost:8787/' \
  --data-urlencode 'url=https://api.example.com/products?page=2' \
  -X OPTIONS -H 'Origin: http://localhost:4321' \
  -H 'Access-Control-Request-Method: GET'
```

Expect `204` and `Access-Control-Allow-Origin: http://localhost:4321`. For an actual GET, substitute your configured API hostname and omit `-X OPTIONS` and `Access-Control-Request-Method`. The example domains are placeholders.

## Calling the proxy

Pass one absolute HTTPS URL in the `url` query parameter. Encode the **whole** destination so its own query parameters remain intact. Example from a browser page on an allowed origin:

```js
const proxy = new URL("http://localhost:8787/");
proxy.searchParams.set(
	"url",
	"https://api.example.com/products?page=2&sort=name",
);
const response = await fetch(proxy, { credentials: "omit" });
if (!response.ok) throw new Error(`Request failed: ${response.status}`);
const products = await response.json();
```

For a JSON API that accepts writes, explicitly enable `POST`:

```sh
curl -i 'http://localhost:8787/?url=https%3A%2F%2Fapi.example.com%2Fproducts' \
  -H 'Origin: http://localhost:4321' -H 'Content-Type: application/json' \
  --data '{"name":"example"}'
```

## Configuration

Use string bindings. Lists are comma-separated; spaces around entries are ignored. Invalid settings disable forwarding.

| Binding           | Default               | Accepted values                                                                                                                           |
| ----------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `ALLOWED_ORIGINS` | Required              | Exact serialized HTTP(S) origins, e.g. `https://frontend.example.com,http://localhost:4321`. No trailing slash, path, wildcard or `null`. |
| `ALLOWED_HOSTS`   | Required              | Exact DNS hostnames, e.g. `api.example.com`. No scheme, IP address, port, wildcard, or implicit subdomains. Use ASCII/Punycode.           |
| `ALLOWED_METHODS` | `GET,HEAD`            | Uppercase methods chosen from `GET,HEAD,POST,PUT,PATCH,DELETE`. `OPTIONS` is always local.                                                |
| `ALLOWED_HEADERS` | `Accept,Content-Type` | Incoming request header names eligible for forwarding. Case-insensitive; reserved names invalidate configuration.                         |
| `MAX_AGE`         | `86400`               | Preflight cache lifetime in seconds; zero disables reuse.                                                                                 |
| `TIMEOUT_MS`      | `15000`               | Positive upstream deadline in milliseconds, including the response stream.                                                                |

Both numeric settings accept decimal integers up to `2147483647`. No instance-specific bindings belong in `wrangler.jsonc`.

## Deployment

You need a Cloudflare account with Workers access. From your checkout:

1. Authenticate with `npx wrangler login`. Check the Worker name in `wrangler.jsonc` before deploying to an account with existing Workers.
2. Run `npm run deploy`. A fresh deployment returns `500` until the required bindings are valid.
3. In **Workers & Pages → your Worker → Settings → Variables and Secrets**, add the bindings above as text (or secret bindings for sensitive values) and deploy the configuration change. `.dev.vars` is local only.
4. Point your frontend at the deployed HTTPS Worker URL and run the preflight example against it using your configured origin and target.

`keep_vars` preserves dashboard variables on subsequent Wrangler deployments. CI does not deploy. See Cloudflare's [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/) and [secrets guide](https://developers.cloudflare.com/workers/configuration/secrets/).

## Request and response behavior

`src/config.ts` validates the bindings. The entry point in `src/index.ts` checks the origin, target and method before issuing a single `fetch`. Preflights validate the same destination plus every requested header and the requested method. Valid preflights return the allow lists and max age without contacting the upstream.

Actual requests stream the body and forward only configured headers. Responses preserve the upstream status and body, including API errors. Proxyflare constructs its own response headers, merges `Origin` into upstream `Vary` (preserving `*`), and varies preflight responses by requested method and headers. Credentialed CORS is disabled.

Upstream cookies, CORS policy and routing headers are discarded. For `206` and `416`, browsers can read an upstream `Content-Range` header. Proxied bodies are served as attachments. JSON and plain text retain their media type without parameters; other formats use `application/octet-stream`. Browser `fetch` can still read the body. Responses use `no-store`, `nosniff` and a sandboxed content security policy.

Proxy-generated errors have the shape `{"error":{"code":"…","message":"…"}}` (HEAD has no body). An authorized origin can read them. Malformed target URLs return `400`; origin, destination and preflight denials return `403`; disallowed methods return `405`. Invalid configuration returns `500`. Upstream fetch failures and redirects return `502`; a deadline exceeded before response headers arrive returns `504`. Once streaming starts, a timeout or transport failure interrupts the body; it cannot change the status already sent.

## Security boundaries

- **Origin is not authentication.** Non-browser clients can forge it and use any configured method on **any path and query** of an allowed host. Only allow APIs and operations you intend to expose. Use deployment-level rate limiting when abuse or unexpected upstream costs would matter.
- Destinations must be HTTPS on port 443, with no embedded credentials or IP literals. Redirects are rejected rather than followed. Exact hostname matching limits destinations but does not prevent every SSRF scenario: DNS changes, compromised hosts and upstream endpoints that fetch other URLs are outside this check.
- Cookies are never forwarded. Authorization and custom credential headers are absent by default; enabling a header explicitly can send its value to **every allowed host**. Hop-by-hop headers, headers nominated by `Connection`, and platform-controlled routing headers are filtered. The networking platform may add its own transport headers.
- Use a dedicated proxy origin. The Worker emits no request logs. Target URLs are present in the outer query string: keep secrets out of URLs and review any platform or upstream logging separately.
- This is an application-level HTTP proxy. It does not support WebSockets, tunnels or automatic redirect following.

## Development

```sh
npm run check
npm run test:watch
```

`npm run check` runs TypeScript type checking and the test suite, just as CI does. The tests run inside the Workers runtime using [Cloudflare's Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/). Upstream requests are mocked; no external API or account is required.

## License

[MIT](LICENSE).
