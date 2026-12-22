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
| `ALLOWED_COOKIES` | Disabled | Comma-separated exact cookie names, e.g. `session_id,prefs`. Enables credentialed cookie mode. |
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

Leave `ALLOWED_COOKIES` unset (or blank) for the default behavior. When it lists one or more exact cookie names, Proxyflare enables a constrained cookie-forwarding mode:

- Exactly one `ALLOWED_ORIGINS` entry and one `ALLOWED_HOSTS` entry are required, and `PROXYFLARE_KEY` must be unset. Otherwise configuration is rejected with `500 INVALID_CONFIG`.
- Only HTTPS targets on the default HTTPS port are accepted, and there is no admin-key or preflight bypass. Requests with a missing, `null` or unlisted `Origin` are rejected.
- Preflights and actual responses send `Access-Control-Allow-Origin` set to that exact allowed origin and `Access-Control-Allow-Credentials: true`.
- Request `Cookie` headers keep only cookies whose names are listed in `ALLOWED_COOKIES`; all other cookies are dropped. Response `Set-Cookie` fields keep only those same allowed names, are emitted as separate `Set-Cookie` fields, preserve attributes such as `HttpOnly`, `SameSite`, `Path`, `Max-Age` and `Expires` (`Path` is forwarded unchanged so cookie scope is never broadened or stripped), add `Secure` when missing, and drop any `Domain` attribute so cookies stay host-only. `Set-Cookie2` is dropped.
- The shared Worker cache is bypassed and credentialed responses are marked `Cache-Control: no-store` (with CDN cache controls set to `no-store`). Redirects are still refused and bodies are streamed without parsing.

For reliable browser cookie support, use a dedicated, isolated HTTPS proxy hostname (for example `https://proxy.example.com`) that does not serve the app or other unrelated sessions, on the same site as the app (for example `app.example.com` calling `proxy.example.com`). Because `Path` is preserved unchanged, the upstream cookie's `Path` must match the path where the proxy is called (typically `/`); otherwise the browser will not send the cookie to the proxy endpoint. Host the proxy at a matching path or adjust the upstream cookie path, and do not broaden it here. Proxyflare keeps no session state and stores no secrets; `ALLOWED_COOKIES` contains cookie names only, never values.

Local example:

```sh
npm run dev -- \
  --var ALLOWED_ORIGINS:http://localhost:4321 \
  --var ALLOWED_HOSTS:api.example.com \
  --var ALLOWED_COOKIES:session_id,prefs
```

The repository's GitHub Actions workflow is unchanged and does not pass `ALLOWED_COOKIES`; set it through the Cloudflare dashboard or your own deployment configuration if you enable this mode.

Remaining host-wide scope: allowed cookies are host-only for the proxy hostname, but they are still host-wide on that hostname (subject to any `Path` attribute from the upstream), so every path on the proxy hostname receives them in requests. Likewise, host allowlisting authorizes the whole upstream hostname, including all paths and query strings. Keep the proxy on a dedicated hostname and restrict what the upstream API allows.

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

- **Requests:** method, body and application headers are forwarded (including `Authorization`, API keys, `Range` and conditional headers). In credentialed cookie mode, `Cookie` is filtered to `ALLOWED_COOKIES`. `Host`, `Origin`, `Referer`, hop-by-hop headers, fields named by `Connection`, `CF-*`, `X-Forwarded-*`, `Sec-*` and `Access-Control-*` are removed.
- **Preflight:** `OPTIONS` is answered locally with `204` and `Access-Control-Max-Age: 86400`. It validates origin, destination, requested method and requested headers using the same exclusions, then lists the requested header names in `Access-Control-Allow-Headers`. Credentialed CORS is disabled unless `ALLOWED_COOKIES` enables credentialed cookie mode.
- **Responses:** upstream status, body and application headers are preserved, including cache directives and `Content-Type`. Upstream `Access-Control-*` headers are replaced, `Origin` is merged into `Vary`, and `Proxyflare: 1` is set. `Set-Cookie` is preserved. In credentialed cookie mode, only listed cookie names are forwarded as separate `Set-Cookie` fields with `Domain` removed and `Set-Cookie2` dropped, and `Access-Control-Allow-Credentials: true` is set for the exact allowed origin. `Clear-Site-Data`, `Alt-Svc` and HSTS are not forwarded. Bodies stream without parsing or rebuilding; for example, multipart uploads, compressed responses and byte ranges keep their framing.
- **Cache:** only GET requests may use the shared Worker cache, and only after access checks. Requests with credentials, cookies, token/key-like headers or query parameters, range/conditional headers, or client no-cache directives bypass it. A response is stored only for `200` with `Cache-Control: public` and positive `max-age`/`s-maxage`, and without `Set-Cookie` or `Vary: *`. CORS headers are rebuilt per request. POST and all ineligible requests continue to the upstream normally; upstream cache directives determine freshness. Credentialed cookie mode always bypasses the cache and marks responses `no-store`.
- **Errors:** JSON `{"error":{"code":"…","message":"…"}}`. Invalid target `400`; disallowed origin, destination or preflight `403`; method `405`; upstream failures and redirects `502`; timeout `504`; invalid configuration `500`. Redirects are not followed.

`X-Proxyflare-Cache` reports the Worker’s cache lookup for this request: `HIT` means the cached response was served; `MISS` means no entry was found (the upstream response might not be stored); `BYPASS` means the lookup was skipped or unavailable.

## Security notes

- **Origin is not authentication.** Non-browser clients can forge `Origin` and reach any path and query of an allowed host. Expose only APIs and operations you intend to allow, and use rate limiting if abuse matters.
- **Host allowlisting does not prevent credential leakage between allowed upstreams.** A bearer token meant for one allowed API will be sent to another if the caller picks it. Scope credentials to their audience.
- **Do not expose session cookies on the proxy origin.** A forwarded upstream `Set-Cookie` belongs to the proxy domain in the browser. Credentialed cookie mode limits names, strips `Domain`, adds `Secure` and disables caching, but cookies remain scoped to the proxy hostname; for reliable browser support use a dedicated isolated HTTPS hostname on the same site as the app.
- **Host-wide scope remains.** Allowed cookies apply to every path on the proxy hostname (subject to `Path`), and host allowlisting applies to every path and query on the allowed upstream hostname. Restrict the upstream API and keep the proxy on its own hostname.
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
