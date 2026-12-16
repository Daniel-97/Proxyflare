# Proxyflare

**Simple proxy. Zero infrastructure.**

Proxyflare is a small HTTP application proxy for Cloudflare Workers. A static frontend can read an external API through Proxyflare even when that API does not send suitable CORS headers. One Worker handles validation, CORS preflight and streaming HTTP requests; there is no backend service, cache, storage or runtime package dependency.

## Quick start

Install Node.js 22.19 or newer and npm, then run:

```sh
npm ci
npm run dev -- --var ALLOWED_ORIGINS:http://localhost:4321 --var ALLOWED_HOSTS:api.example.com
```

Wrangler serves the Worker locally at `http://localhost:8787`. With these bindings, this preflight works without a live upstream:

```sh
curl -iG 'http://localhost:8787/' \
  --data-urlencode 'url=https://api.example.com/products?page=2' \
  -X OPTIONS -H 'Origin: http://localhost:4321' \
  -H 'Access-Control-Request-Method: GET'
```

Expect `204` and `Access-Control-Allow-Origin: http://localhost:4321`. For an actual GET, substitute your configured API hostname and omit `-X OPTIONS` and `Access-Control-Request-Method`. The example domains are placeholders.

## Calling the proxy

Pass the absolute HTTP or HTTPS destination in the `url` query parameter. If repeated, only the first value is used. Encode the **whole** destination so its own query parameters remain intact. Example from a browser page on an allowed origin:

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
| `ALLOWED_ORIGINS` | Empty list            | HTTP(S) URLs, e.g. `https://frontend.example.com,http://localhost:4321`. Only their serialized origin (scheme, host and port) is retained. |
| `ALLOWED_HOSTS`   | Empty list            | Exact host strings parsed by `URL`, e.g. `api.example.com`. No scheme, port, or implicit subdomains. Use ASCII/Punycode; IP literals are allowed only if explicitly listed. |
| `ALLOWED_METHODS` | `GET,HEAD,POST`       | Uppercase methods chosen from `GET,HEAD,POST,PUT,PATCH,DELETE`. `OPTIONS` is always local.                                                |
| `TIMEOUT_MS`      | `30000`               | Positive upstream deadline in milliseconds, including the response stream.                                                                |
| `PROXYFLARE_KEY`  | Disabled              | Optional secret for local testing. Requests with a matching `X-Proxyflare-Key` bypass the origin and destination allowlists. |

The numeric timeout setting accepts integers up to `2147483647`. No instance-specific bindings belong in `wrangler.jsonc`.

### Test from localhost without allowlisting it

Generate a random secret (for example with `openssl rand -hex 32`). For local Wrangler, pass it with `--var PROXYFLARE_KEY:<value>`; for GitHub deployments, set the repository secret of the same name. For key-only access, leave both allowlists unset. From a shell with the same secret in `PROXYFLARE_KEY`:

```sh
curl -G 'https://proxyflare.example.com/' \
  --data-urlencode 'url=https://another-api.example.org/products' \
  -H "X-Proxyflare-Key: $PROXYFLARE_KEY"
```

In a local browser client, send the same header with `fetch`; do not embed the key in a published frontend or put it in a URL. Anyone with the key can reach arbitrary HTTP(S) destinations through the Worker. A matching key also works without `Origin`, as in the curl example. A supplied but incorrect key returns `403`, even for normally allowed requests. Without the header, the normal rules apply.

The browser sends only the header **name** on preflight. Proxyflare answers locally, then checks the key value on the actual request. It strips the key before forwarding, disables caching for keyed responses, and still enforces the configured methods, timeout and redirect rules. Remove the secret to disable this feature.

## Deployment

For GitHub deployments, open **Settings → Secrets and variables → Actions**. Under **Variables**, set `ALLOWED_ORIGINS` and `ALLOWED_HOSTS` as repository variables. Under **Secrets**, set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for deployment. Optional `PROXYFLARE_KEY`, `ALLOWED_METHODS`, and `TIMEOUT_MS` are also read from repository secrets. For key-only access, only `PROXYFLARE_KEY` is needed in addition to the deployment credentials.

On a push to `main`, GitHub Actions runs checks and deploys the code and the five Worker settings together. Missing settings use the defaults above, replacing any previous dashboard values for those names. Removing `PROXYFLARE_KEY` from GitHub disables key access on the next deployment. Pull requests run checks only.

For manual deployment from your checkout:

1. Authenticate with `npx wrangler login`. Check the Worker name in `wrangler.jsonc` before deploying to an account with existing Workers.
2. Run `npm run deploy`. A fresh deployment returns `403` for proxy requests until you configure both allowlists or supply a matching configured key.
3. In **Workers & Pages → your Worker → Settings → Variables and Secrets**, add the bindings above as text (or secret bindings for sensitive values) and deploy the configuration change.
4. Point your frontend at the deployed HTTPS Worker URL and run the preflight example against it using your configured origin and target.

See Cloudflare's [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/) and [secrets guide](https://developers.cloudflare.com/workers/configuration/secrets/).

## Request and response behavior

`src/config.ts` validates the bindings. The entry point in `src/index.ts` checks the origin, target and method before issuing a single `fetch`. Header forwarding is always passthrough with fixed exclusions; there are no header policy bindings. When upgrading an existing deployment, review its allowed hosts before deploying: credentials and custom headers previously omitted may now be forwarded.

**Requests.** Proxyflare forwards application headers, including `Authorization`, API keys, `Cookie` when a client presents it, `Range`, and conditional headers such as `If-None-Match`. It removes transport and runtime framing headers, headers named by `Connection`, `Host`, `Origin`, `Referer`, and known infrastructure and forwarding fields (including `CF-*`, `X-Forwarded-*`, `Sec-*` and `Access-Control-*`). Matching is case-insensitive.

**Preflight.** `OPTIONS` validates the origin, destination, requested method and each requested header using the same exclusions. A valid preflight returns `204` without contacting the API, with a fixed `Access-Control-Max-Age: 86400`. `Access-Control-Allow-Headers` lists only the requested names, explicitly including `Authorization` when requested. Preflights vary by origin, requested method and requested headers. Credentialed CORS is disabled; a frontend can still send an explicit bearer token with `credentials: "omit"`.

**Responses.** Proxyflare preserves upstream status, body and application headers, including cache directives, `Content-Disposition`, content security policies, and `Location` on non-redirect responses. It replaces upstream `Access-Control-*` headers with its own CORS policy, exposes permitted headers with `Access-Control-Expose-Headers: *`, and merges `Origin` into `Vary` (preserving `*`). It adds the identifier `Proxyflare: 1` only if absent. Transport/framing fields, fields named by `Connection`, and browser controls that redirect the client or affect the proxy origin (such as `Refresh`, `Clear-Site-Data`, `Alt-Svc`, HSTS and persistent reporting settings) are not forwarded. Upstream `Set-Cookie` and `Set-Cookie2` headers are preserved.

Bodies stream without parsing or rebuilding them. In particular, multipart uploads and byte-range responses keep their boundaries, and a conditional `304` has no body. The original upstream stream and `Content-Encoding` stay together; Cloudflare handles wire compression and framing. Proxyflare preserves the upstream `Content-Type`, including HTML and JavaScript. Upstream headers determine whether browsers display, download or cache the content; configure private responses accordingly and use a dedicated proxy origin. Proxyflare does not implement a response cache. See Cloudflare's [compression passthrough](https://developers.cloudflare.com/workers/runtime-apis/fetch/#passthrough-behavior), [response framing](https://developers.cloudflare.com/workers/runtime-apis/response/#set-the-content-length-header), and [request body guidance](https://developers.cloudflare.com/workers/examples/read-post/).

Proxy-generated errors have the shape `{"error":{"code":"…","message":"…"}}` (HEAD has no body). An authorized origin can read them. Malformed target URLs return `400`; origin, destination and preflight denials return `403`; disallowed methods return `405`. Invalid configuration returns `500`. Upstream fetch failures and redirects return `502`; a deadline exceeded before response headers arrive returns `504`. Once streaming starts, a timeout or transport failure interrupts the body; it cannot change the status already sent.

## Security boundaries

- **Origin is not authentication.** Non-browser clients can forge it and use any configured method on **any path and query** of an allowed host. Only allow APIs and operations you intend to expose. Use deployment-level rate limiting when abuse or unexpected upstream costs would matter.
- Proxyflare authorizes the parsed hostname and leaves scheme and port support to the runtime. If `fetch()` rejects an unsupported scheme for an allowed host, the proxy returns `502`. Proxyflare does not reject embedded usernames or passwords or convert them into an `Authorization` header. HTTP does not encrypt headers or bodies between the Worker and the API. IP literals are reachable only when explicitly listed in `ALLOWED_HOSTS`, and redirects are never followed. Exact hostname matching does not prevent every SSRF scenario: DNS changes, compromised hosts and upstream endpoints that fetch other URLs are outside this check.
- Header passthrough can forward sensitive application credentials, including `Cookie` when a client presents it. Host allowlisting **does not prevent credential leakage between allowed upstreams**: a bearer token intended for one API will be sent to another allowed API if the caller selects it. Scope credentials to their intended audience and do not attach them indiscriminately. A forwarded upstream `Set-Cookie` is processed by the browser as a cookie for the proxy origin, subject to normal domain rules, so do not expose your own session cookies on the proxy origin.
- Cloudflare may independently add or modify infrastructure headers. Filtering known fields is **not a comprehensive defense against upstream-specific header spoofing**: an API must not trust an arbitrary custom header as proof of identity.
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
