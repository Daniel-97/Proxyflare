# Proxyflare

A small CORS proxy for Cloudflare Workers. It lets a static frontend read an API that does not send CORS headers, through a single Worker with no runtime dependencies. Proxyflare validates the origin, the destination and the method, answers `OPTIONS` preflights locally, and streams the request and response bodies.

It is inspired by Cloudflare's official [CORS header proxy](https://developers.cloudflare.com/workers/examples/cors-header-proxy/) example, with allowlists and header filtering added so it can be exposed publicly without becoming an open proxy. See [Cloudflare's CORS proxy documentation](https://developers.cloudflare.com/workers/examples/cors-header-proxy/) for the minimal version.

## Quick start

Install Node.js 22.19 or newer and npm, then start the Worker locally:

```sh
npm ci
npm run dev -- --var ALLOWED_ORIGINS:http://localhost:4321 --var ALLOWED_HOSTS:api.example.com
```

Wrangler serves the proxy at `http://localhost:8787`. Try a preflight:

```sh
curl -iG 'http://localhost:8787/' \
  --data-urlencode 'url=https://api.example.com/products?page=2' \
  -X OPTIONS -H 'Origin: http://localhost:4321' \
  -H 'Access-Control-Request-Method: GET'
```

Expect `204` and `Access-Control-Allow-Origin: http://localhost:4321`. The example domains are placeholders.

## Calling the proxy

Pass the full HTTP or HTTPS destination in the `url` query parameter. Encode the whole URL so its own query string stays intact. From an allowed origin:

```js
const proxy = new URL("https://proxy.example.com/");
proxy.searchParams.set("url", "https://api.example.com/products?page=2&sort=name");
const response = await fetch(proxy, { credentials: "omit" });
if (!response.ok) throw new Error(`Request failed: ${response.status}`);
const products = await response.json();
```

`POST` is enabled by default, so JSON APIs that accept writes work as well:

```sh
curl -i 'https://proxy.example.com/?url=https%3A%2F%2Fapi.example.com%2Fproducts' \
  -H 'Origin: http://localhost:4321' -H 'Content-Type: application/json' \
  --data '{"name":"example"}'
```

## Configuration

Settings are string bindings. Lists are comma-separated; spaces around entries are ignored. Invalid settings make the proxy return `500 INVALID_CONFIG`.

| Binding | Default | Accepted values |
| --- | --- | --- |
| `ALLOWED_ORIGINS` | Empty list | HTTP(S) origins, e.g. `https://frontend.example.com,http://localhost:4321`. Only scheme, host and port are kept. |
| `ALLOWED_HOSTS` | Empty list | Exact upstream hostnames, e.g. `api.example.com`. No scheme, port or subdomains. |
| `ALLOWED_METHODS` | `GET,HEAD,POST` | Uppercase methods from `GET,HEAD,POST,PUT,PATCH,DELETE`. `OPTIONS` is always answered locally. |
| `ALLOW_CREDENTIALS` | Disabled | Set to the exact string `true` to enable credentialed cookie mode. Any other value leaves it disabled. |
| `TIMEOUT_MS` | `30000` | Positive upstream deadline in milliseconds, including the response body. |
| `PROXYFLARE_KEY` | Disabled | Optional secret for local testing. A matching `X-Proxyflare-Key` header bypasses the origin and host allowlists. |

No instance-specific values belong in `wrangler.jsonc`.

### Optional key

Generate a random secret (for example with `openssl rand -hex 32`) and enable it with `--var PROXYFLARE_KEY:<value>` locally or a repository secret on GitHub. Requests can then send:

```sh
curl -G 'https://proxy.example.com/' \
  --data-urlencode 'url=https://another-api.example.org/products' \
  -H "X-Proxyflare-Key: $PROXYFLARE_KEY"
```

With the key, a request can target any HTTP(S) destination and does not need an allowed `Origin`. Anyone holding the key gets that power, so never embed it in a published frontend or put it in a URL. Without the header, normal allowlist rules apply. An incorrect key returns `403`. The key is stripped before forwarding, keyed responses are marked `no-store`, and methods, timeout and redirect rules still apply. Remove `PROXYFLARE_KEY` to disable the feature.

### Credentialed cookie mode (opt-in)

Leave `ALLOW_CREDENTIALS` unset (or set to any value other than the exact string `true`) for the default behavior. When `ALLOW_CREDENTIALS` is `true`, Proxyflare enables a constrained credentialed mode:

- Exactly one `ALLOWED_ORIGINS` entry and one `ALLOWED_HOSTS` entry are required, and `PROXYFLARE_KEY` must be unset. Otherwise configuration is rejected with `500 INVALID_CONFIG`.
- Only HTTPS targets on the default HTTPS port are accepted, and there is no admin-key or preflight bypass. Requests with a missing, `null` or unlisted `Origin` are rejected.
- Preflights and actual responses send `Access-Control-Allow-Origin` set to that exact allowed origin and `Access-Control-Allow-Credentials: true`.
- All request cookies are forwarded unchanged; there is no cookie-name allowlist or parsing. All upstream `Set-Cookie` fields are forwarded as separate `Set-Cookie` fields: any `Domain` attribute is removed so cookies stay host-only, `Secure` is added when missing, and `Path` and other attributes such as `HttpOnly`, `SameSite`, `Max-Age` and `Expires` are preserved unchanged. `Set-Cookie2` is dropped.
- The shared Worker cache is bypassed and credentialed responses are marked `Cache-Control: no-store` (with CDN cache controls set to `no-store`). Redirects are still refused and bodies are streamed without parsing.

Prerequisites for reliable browser support and isolation:

- Use a dedicated, isolated HTTPS proxy hostname (for example `https://proxy.example.com`) that does not serve the app or any other unrelated sessions, on the same site as the app (for example `app.example.com` calling `proxy.example.com`). Same-site is required for browser cookie and `SameSite` behavior to work reliably.
- Because `Path` is preserved unchanged, the upstream cookie's `Path` must match the path where the proxy is called (typically `/`); otherwise the browser will not send the cookie to the proxy endpoint. Host the proxy at a matching path or adjust the upstream cookie path, and do not broaden it here.
- **Parent-domain cookie leakage:** browsers send cookies scoped to the parent domain (for example `Domain=.example.com`) to every subdomain, including the proxy hostname. Because credentialed mode forwards all request cookies unchanged, any parent-domain cookies on the site are also sent to the allowed upstream. A dedicated isolated hostname is a prerequisite, and the site must not hold sensitive parent-domain cookies that the upstream must not receive; do not host unrelated apps or sessions on the proxy hostname. Conversely, upstream `Set-Cookie` fields lose their `Domain` attribute and remain host-only on the proxy hostname.
- Proxyflare keeps no session state and stores no secrets; `ALLOW_CREDENTIALS` is a boolean flag only and no cookie names or values are configured.

Local example:

```sh
npm run dev -- \
  --var ALLOWED_ORIGINS:http://localhost:4321 \
  --var ALLOWED_HOSTS:api.example.com \
  --var ALLOW_CREDENTIALS:true
```

The repository's GitHub Actions workflow is unchanged and does not pass `ALLOW_CREDENTIALS`; set it through the Cloudflare dashboard or your own deployment configuration if you enable this mode.

Remaining host-wide scope: cookies forwarded or set on the proxy hostname are host-wide on that hostname (subject to any `Path` attribute from the upstream), so every path on the proxy hostname receives them in requests. Likewise, host allowlisting authorizes the whole upstream hostname, including all paths and query strings. Keep the proxy on a dedicated hostname and restrict what the upstream API allows.

## Deployment

### GitHub Actions

In the repository's **Settings → Secrets and variables → Actions**:

- **Variables:** `ALLOWED_ORIGINS`, `ALLOWED_HOSTS`
- **Secrets:** `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` (deploy credentials)
- **Optional secrets:** `PROXYFLARE_KEY`, `ALLOWED_METHODS`, `TIMEOUT_MS`

Every push to `main` runs the checks and deploys the Worker with these values. Missing settings use the defaults above. Pull requests only run the checks.

### Manual deployment

```sh
npx wrangler login
npm run deploy
```

Check the Worker name in `wrangler.jsonc` first. Then set the bindings in **Workers & Pages → your Worker → Settings → Variables and Secrets** and deploy the configuration change.

See Cloudflare's [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/) and [secrets guide](https://developers.cloudflare.com/workers/configuration/secrets/).

## Behavior

- **Requests:** method, body and application headers are forwarded (including `Authorization`, API keys, `Range` and conditional headers). `Host`, `Origin`, `Referer`, hop-by-hop headers, fields named by `Connection`, `CF-*`, `X-Forwarded-*`, `Sec-*` and `Access-Control-*` are removed.
- **Preflight:** `OPTIONS` is answered locally with `204` and `Access-Control-Max-Age: 86400`. It validates origin, destination, requested method and requested headers using the same exclusions, then lists the requested header names in `Access-Control-Allow-Headers`. Credentialed CORS is disabled unless `ALLOW_CREDENTIALS` is `true`.
- **Responses:** upstream status, body and application headers are preserved, including cache directives and `Content-Type`. Upstream `Access-Control-*` headers are replaced, `Origin` is merged into `Vary`, and `Proxyflare: 1` is set. `Set-Cookie` is preserved. In credentialed cookie mode, all upstream `Set-Cookie` fields are forwarded as separate fields with `Domain` removed, `Secure` added when missing, `Path` preserved and `Set-Cookie2` dropped, and `Access-Control-Allow-Credentials: true` is set for the exact allowed origin. `Clear-Site-Data`, `Alt-Svc` and HSTS are not forwarded. Bodies stream without parsing or rebuilding; for example, multipart uploads, compressed responses and byte ranges keep their framing.
- **Cache:** only GET requests may use the shared Worker cache, and only after access checks. Requests with credentials, cookies, token/key-like headers or query parameters, range/conditional headers, or client no-cache directives bypass it. A response is stored only for `200` with `Cache-Control: public` and positive `max-age`/`s-maxage`, and without `Set-Cookie` or `Vary: *`. CORS headers are rebuilt per request. POST and all ineligible requests continue to the upstream normally; upstream cache directives determine freshness. Credentialed cookie mode always bypasses the cache and marks responses `no-store`.
- **Errors:** JSON `{"error":{"code":"…","message":"…"}}`. Invalid target `400`; disallowed origin, destination or preflight `403`; method `405`; upstream failures and redirects `502`; timeout `504`; invalid configuration `500`. Redirects are not followed.

`X-Proxyflare-Cache` reports the Worker’s cache lookup for this request: `HIT` means the cached response was served; `MISS` means no entry was found (the upstream response might not be stored); `BYPASS` means the lookup was skipped or unavailable.

## Security notes

- **Origin is not authentication.** Non-browser clients can forge `Origin` and reach any path and query of an allowed host. Expose only APIs and operations you intend to allow, and use rate limiting if abuse matters.
- **Host allowlisting does not prevent credential leakage between allowed upstreams.** A bearer token meant for one allowed API will be sent to another if the caller picks it. Scope credentials to their audience.
- **Do not expose session cookies on the proxy origin.** A forwarded upstream `Set-Cookie` belongs to the proxy domain in the browser. Credentialed mode forwards all upstream `Set-Cookie` fields (removing `Domain` and adding `Secure`) and all request cookies without a name allowlist, so parent-domain cookies on the shared site can leak to the allowed upstream. Use a dedicated isolated HTTPS hostname on the same site as the app, and keep sensitive parent-domain cookies off that site.
- **Host-wide scope remains.** All cookies apply host-wide on the proxy hostname (subject to `Path`), and host allowlisting applies to every path and query on the allowed upstream hostname. Restrict the upstream API and keep the proxy on its own hostname.
- **The target URL is in the query string.** Proxyflare rejects embedded usernames and passwords (`400 INVALID_TARGET`) and non-HTTP(S) protocols (`400 INVALID_PROTOCOL`), even with an admin key. Keep secrets out of query parameters too: URLs can appear in logs.
- Proxyflare is an application-level HTTP proxy: no WebSockets, tunnels or automatic redirect following. It authorizes hostnames, not ports or paths (credentialed cookie mode additionally requires the default HTTPS port), and does not resolve DNS itself.

## Development

```sh
npm run check
npm run test:watch
```

`npm run check` runs TypeScript type checking and the test suite through [Cloudflare's Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/). Upstream requests are mocked; no API or account is needed.

## License

[MIT](LICENSE).
