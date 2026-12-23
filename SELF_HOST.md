# Self-hosting Firecrawl

Want to get Firecrawl running? Start with the
[Firecrawl self-hosting guide](https://docs.firecrawl.dev/contributing/self-host).
It takes you from checkout to a successful scrape with Docker Compose.

Use this file when you are changing the baseline. It stays with the source, so
the services and configuration match the revision you checked out.

## Pick the guide for the job

| If you need to decide or do this | Start here |
| --- | --- |
| Decide whether self-hosting fits and run the first scrape | [Public self-hosting guide](https://docs.firecrawl.dev/contributing/self-host) |
| Check which variables and services exist at this revision | [Root Compose configuration](./docker-compose.yaml) |
| Adapt a Kubernetes deployment | [Kubernetes manifests](./examples/kubernetes/cluster-install/) or [Helm chart](./examples/kubernetes/firecrawl-helm/) |
| Change Firecrawl product code | [Running Locally](https://docs.firecrawl.dev/contributing/guide), then the [contribution guide](./CONTRIBUTING.md) |
| Connect an agent or terminal client | [Local MCP](https://docs.firecrawl.dev/mcp-server/local) or [Firecrawl CLI](https://docs.firecrawl.dev/sdks/cli#connect-the-cli-to-self-hosted-firecrawl) |

## Keep the first run simple

- **Release: an exact tag.** Review the target release's Compose file before
  changing it. A checkout of `main` and floating image tags can change
  independently.
- **API authentication: `USE_DB_AUTHENTICATION=false`.** Add authentication
  after provisioning the required database schema and application
  configuration. Changing this variable alone is not a complete authenticated
  deployment.
- **Queue: NuQ PostgreSQL.** Keep it unless you intentionally set
  `NUQ_BACKEND=fdb` and are prepared to operate FoundationDB.
- **Scraping: bundled Playwright with basic fetch fallback.** Connect and
  configure a separate engine such as Fire-engine only when you need it.
- **AI-backed features: no model provider.** Connect OpenAI, an OpenAI-compatible
  endpoint, or Ollama when a feature needs it.
- **Queue administration UI: off.** Enable it only with a strong
  `BULL_AUTH_KEY` and restricted network access.

Get this baseline working before swapping backends or adding providers.

The root `.env` overrides only variables referenced by `docker-compose.yaml`.
Do not use `apps/api/.env.example` as a drop-in Compose contract.

## Emulate a location or mobile device

With the bundled Playwright service, a `POST /v2/scrape` request can set either
option independently or combine them.

```json
{
  "url": "https://example.com",
  "location": { "country": "JP", "languages": ["ja-JP", "en-US"] },
  "mobile": true
}
```

The first language sets the browser locale. Playwright sends the list in order
in `Accept-Language`. If you omit `languages`, the browser uses a default locale
for the country. Each country has one representative time zone and geolocation.
For Japan, pages see Tokyo time and coordinates. `mobile: true` uses a Pixel 7
viewport, user agent and touch input. Explicit `User-Agent` and `Accept-Language`
headers override the corresponding defaults.

To route traffic through a country-specific proxy, set `PROXY_SERVER_<CC>` on
**playwright-service** using an uppercase two-letter country code. For example,
put `PROXY_SERVER_JP=http://proxy.example.com:8080` in the root `.env` and pass
it through a `docker-compose.override.yaml` file alongside `docker-compose.yaml`.

```yaml
services:
  playwright-service:
    environment:
      PROXY_SERVER_JP: ${PROXY_SERVER_JP}
```

Recreate the service after changing its environment. The country proxy takes
precedence over the default proxy and `STEALTH_PROXY_SERVERS`. A stealth
request still uses the stealth browser. If the country proxy needs credentials,
include them in its URL. `PROXY_USERNAME` and `PROXY_PASSWORD` apply only to
the default proxy. Without a matching country proxy, Playwright follows its
usual proxy selection. The browser still emulates the location, and
`data.warning` explains that the egress IP may be outside the requested country.

## What the stack runs

At this revision, Compose runs the Firecrawl API and workers, Playwright, Redis,
RabbitMQ, NuQ PostgreSQL, and FoundationDB services for the optional queue
backend. Only the API is published to the host by default, on port `3002`.

Self-hosting gives you source and infrastructure control. You also own
security, availability, capacity, upgrades, data retention, and compliance.

## Agent

Set `OPENAI_API_KEY` for OpenAI or `OPENAI_BASE_URL` for a compatible
endpoint with an optional key. For Ollama, set `OLLAMA_BASE_URL` (including `/api`) and
`MODEL_NAME` for Ollama. Use the same settings on the API and NuQ workers.
Ollama takes precedence. Choose a model that supports JSON output.
Search uses the same SearXNG and DuckDuckGo providers as `/v2/search`.
Without a configured provider, starting a run returns HTTP 503 with
`success: false` and `code: "AGENT_NOT_CONFIGURED"`.

```sh
curl -X POST http://localhost:3002/v2/agent \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"Find the project name","urls":["https://example.com"],"schema":{"type":"object","properties":{"name":{"type":"string"}},"required":["name"]}}'
```

Use the returned `id` to poll `GET /v2/agent/{id}`. A run starts in
`processing`. A `completed` run returns the requested JSON in `data` and the
URLs of pages read in `sources` and the SDK's `message` field. The status
response includes `safe` only when the request sets `safe: true`.
Without a schema, `data` contains `result` and
`sources`. Supply `strictConstrainToURLs: true` with `urls` to disable search
and limit page selection to those URLs. Normal scrape redirects still apply.

Cancel with `DELETE /v2/agent/{id}`. A successful cancellation returns
`{"success":true}` and subsequent polls report `failed` with a cancellation
error. Cancelling a finished run returns HTTP 409. Once the deadline passes,
a timed-out run keeps its time limit error even if you haven't polled it.
Unknown or expired IDs return HTTP 404. Redis retains results for 24 hours.

| Setting | Default | What it limits |
| --- | --- | --- |
| `AGENT_MAX_STEPS` | 12 | Model decisions to search, read, or finish (1–100) |
| `AGENT_MAX_PAGES` | 6 | Page attempts, including unsuccessful scrapes (1–50) |
| `AGENT_TIMEOUT_MS` | 120000 | Total milliseconds, including queue time (1000–3600000) |

Exceeding a limit returns `status: "failed"` with a step, page, or time limit
error and no `data`. Each decision counts toward the local `maxCredits` budget.
Hitting that budget also sets `stopReason: "credit_limit_reached"`. Completed
runs report one credit per decision in `creditsUsed`. Failed runs always report
`creditsUsed: 0`. These counts do not measure provider charges.

Self-hosted Agent supports single-turn extraction. Spark model names are
accepted for client compatibility. The configured local provider runs the job.
Self-hosted Agent accepts `effort` for SDK compatibility but ignores it.
It sets no reasoning budget and omits `effort` from job status.
Follow-up turns, chat, webhooks, Alexandria, and zero data retention are
unsupported. The prompt, schema, and scraped content go to the configured
model provider.

## Browser action scripts

The Playwright service supports top-level `await` in `executeJavascript`
actions. It keeps classic script behavior for direct declarations such as
`const await = 40; await + 2;`. A script that binds `await` through
destructuring, such as `const {await} = obj`, can run in the wrong mode and
fail. Rename that binding.

`scroll` actions support `up`, `down`, `left` and `right`. Set `amount` to
a pixel distance, `"viewport"` or `"max"`. Set `maxScrolls` to repeat the
gesture up to 50 times. Scrolling stops early when the position and content
size stop changing. Use `selector` to scroll within an element.

## Screenshots

Include `{ "type": "screenshot" }` in `formats` on `POST /v2/scrape`.
The bundled Playwright service returns an image data URL in `data.screenshot`.
The default is a 1280 × 800 desktop JPEG. Choose `fullPage` for the entire
page, `selector` for one visible element, or `clip` for a rectangle relative
to the document origin. Both screenshot formats and actions accept
`format` (`png`, `jpeg` or `webp`) and `settleAnimations` (defaults to `true`).
[Playwright screenshot options](./apps/playwright-service-ts/README.md#screenshots)

## Monitors

Use `POST /v2/monitor` to create a scheduled check for scrape targets. Trigger
an immediate check with `POST /v2/monitor/{monitorId}/run`. Use
`GET /v2/monitor/{monitorId}/checks/{checkId}` to read the check and its page
results. A monitor can deliver `monitor.page` and `monitor.check.completed`
events to a configured webhook.

Monitor uses NuQ PostgreSQL. A new bundled database applies the monitor schema
during initialization. Apply [monitor.sql](./apps/nuq-postgres/monitor.sql) to
an existing NuQ PostgreSQL database before creating monitors.

## Check the scrape proxy

The v2 API accepts `proxy: "basic"`, `"auto"`, `"stealth"` and `"enhanced"`
(an alias for `stealth`). `metadata.proxyUsed` reports `basic` or `stealth`.
A value of `basic` describes the engine's proxy mode. It does not tell you
whether a forward proxy is configured.

Compose passes `PROXY_SERVER`, `PROXY_USERNAME`, and `PROXY_PASSWORD` to both
the API and Playwright. If Playwright cannot reach the configured proxy, the
API can return `SCRAPE_PROXY_SELECTION_ERROR`. Check that the proxy hostname
resolves and the port is reachable from the Playwright container. Keep proxy
credentials out of scrape requests and logs.

## Stealth mode (opt-in)

Stealth mode is off by default. To turn it on, set `PLAYWRIGHT_STEALTH=true`
on the API and `STEALTH_MODE=true` on the Playwright service. Stealth scrapes
then run in a separate browser with the open-source
`puppeteer-extra-plugin-stealth` evasions. When no matching country proxy is
configured for a request, they rotate through the proxies in
`STEALTH_PROXY_SERVERS` (comma-separated, for example
`http://user:pass@proxy-1:8000,http://proxy-2:8000`). Without that list, they
use `PROXY_SERVER` or a direct connection.

If `STEALTH_PROXY_SERVERS` contains an invalid proxy URL, the Playwright
service logs a warning and ignores the list when stealth mode is off.
With `STEALTH_MODE=true`, the service stops at startup until you correct
or remove the invalid entry.

- `proxy: "stealth"` always uses stealth mode. If stealth is not enabled, the
  API returns `SCRAPE_PROXY_SELECTION_ERROR`.
- `proxy: "auto"` starts with a basic scrape. When stealth is enabled, it
  retries once in stealth mode after an HTTP 401, 403, 429 or 5xx, a timeout, a
  dropped connection, an empty page, or an anti-bot challenge page. If the retry
  also fails, you get the basic result or error, except after a 401, 403 or 429.
  - It does not retry DNS failures, refused connections or certificate errors.
  - Except after a 401, 403 or 429, it does not retry scrapes with `actions`,
    because that would run them twice.
  - It does not retry when under about 18 seconds plus `waitFor` remain.
    To retry after a hang, `timeout` must be at least about 66 seconds. The
    last 33 seconds are then reserved for the retry.

You are responsible for following each target site's terms of service and
robots.txt. Stealth mode does not solve CAPTCHAs or bypass logins or paywalls.

## Before production

- **If the API will leave a trusted network,** add a complete authentication
  design, TLS termination, and network policy first. The default API is
  unauthenticated.
- **If data must survive service replacement,** add and test persistence,
  backups, and recovery for NuQ PostgreSQL, Redis, and RabbitMQ. The root
  Compose file defines no persistent volumes for them.
- **If you change the PostgreSQL settings,** keep the API and database values
  consistent. At this revision, the bundled `pg_cron` configuration targets
  the default `postgres` database.
- **If you publish dependency ports,** secure them explicitly. PostgreSQL,
  Redis, RabbitMQ, and worker ports should remain private by default.
- **If you have availability or scale targets,** define monitoring, resource
  limits, scaling triggers, and upgrade and rollback procedures. The checked-in
  Compose file is a source-aligned starting point, not a production
  architecture.
- **If you route scraping through an outbound proxy (`PROXY_SERVER`),** isolate
  the proxy outside your internal network and configure it to block private,
  loopback, link-local (including cloud metadata `169.254.169.254`), and
  reserved IP ranges after DNS resolution. Keep `ALLOW_LOCAL_WEBHOOKS` unset in
  production. See the
  [proxy isolation and SSRF hardening guide](https://docs.firecrawl.dev/contributing/self-host#proxy-isolation-and-ssrf-hardening).

Treat the Kubernetes and Helm examples as versioned starting points, not as
evidence that these production decisions have been made for you.

## Interact with a scrape

Use `data.metadata.scrapeId` from a successful `POST /v2/scrape`. Within
10 minutes, send the first command to `POST /v2/scrape/{jobId}/interact`.
It opens the scraped URL in a new Playwright context. Cookies, headers and
actions from the original scrape are not replayed. Scrapes with zero data
retention enabled cannot start sessions. Later commands use the same
page. Use the same authenticated team for every request. With the default open
authentication, all clients share one team.

```js
const doc = await app.scrape("https://example.org/shop");
const id = doc.metadata.scrapeId;
try {
  await app.interact(id, { code: 'await page.fill("#query", "tea")' });
  const response = await app.interact(id, {
    code: 'await page.click("#search"); await page.content()',
    language: "node",
    timeout: 30,
  });
  console.log(response.result);
} finally {
  await app.stopInteraction(id);
}
```

Send exactly one of `code` or `prompt`. Code longer than 100,000 characters
returns HTTP 400. The optional `timeout` is in seconds (1–300, default 30).
`origin` is accepted. Node code is parsed as up to 50 standalone calls, with
optional `await` and literal arguments.

| Page call | Behavior |
| --- | --- |
| `page.goto(url)` | Navigate to an absolute HTTP(S) URL through the scrape service's network checks. |
| `page.click(selector)`, `page.fill(selector, text)`, `page.type(selector, text)` | Click, replace text or type at the current cursor. |
| `page.press(selector, key)`, `page.keyboard.press(key)` | Press a key on an element or the focused page. |
| `page.waitForSelector(selector)`, `page.waitForTimeout(ms)` | Wait for visibility or a delay. |
| `page.evaluate(script)`, `page.evaluate(() => document.title)` | Evaluate a string or a zero-argument arrow in the browser page. |
| `page.content()`, `page.title()`, `page.url()`, `page.screenshot()` | Read HTML, title, URL or a PNG data URL. |

Both modes return the final call's value as a string in `result`. Only prompt
responses also include that value in `output`. Object results use JSON and
commands without a value return an empty string. Python, Bash,
variables, loops, imports, other APIs and option objects return HTTP 400.
Caller code never runs in the server process.

When upgrading Interact, deploy the API before or together with
`playwright-service-ts`. Upgrading the service alone causes an older API to
return HTTP 503 for both code and prompt Interact requests.

For `prompt`, configure OpenAI (`OPENAI_API_KEY`, optional `OPENAI_BASE_URL`)
or Ollama (`OLLAMA_BASE_URL`) with a structured-output model (`MODEL_NAME`).
The API sends the instruction and a limited description of the live page to
the configured provider. Use this only when that data may be shared. It
validates one JSON action list against the supported calls before executing it.
Without a provider, a prompt returns 503. Invalid model output returns 502.

Use `DELETE /v2/scrape/{jobId}/interact` to close a session. Idle time starts
after a call finishes. Set `INTERACT_IDLE_TTL_MS` (default 300000) and
`MAX_INTERACT_SESSIONS` (default 5) in the Playwright service environment.
For Compose, add these variables to the service in an override file. Its private
`/health` reports active sessions and browser contexts. Use a single service
instance or sticky routing. Restarting the service loses all open pages.
The API stores the pending URL in Redis and replaces it with an opaque session
record on first use. Closed and expired sessions return 410 for five minutes,
then 404 once Redis drops the record.

| HTTP status | Meaning |
| --- | --- |
| 404 | Unknown scrape, different team, missing browser after restart, or DELETE without a live session. |
| 408 | Execution timed out and the browser context was closed. |
| 409 | A call is already running on this session. Wait for it to finish. |
| 410 | The session was closed or expired. Start a new scrape. |
| 413 | The Playwright service rejected the request body as too large. |
| 429 | Browser capacity reached. Close another session or retry after one expires. |

## Admin routes

The key-protected routes on the main API port, `/admin/ops/...` and
`/admin/<key>/...`, exist only when `BULL_AUTH_KEY` is set. The
internal listener is separate: it starts whenever `ADMIN_INTERNAL_PORT` is set
and needs no key. The root Compose file passes `BULL_AUTH_KEY` alone; set the
other variables in the API container's environment.

| Variable | Default | Effect |
| --- | --- | --- |
| `BULL_AUTH_KEY` | unset | Turns on the key-protected admin routes. Routes under `/admin/ops/` accept `Authorization: Bearer <BULL_AUTH_KEY>`. |
| `BULL_AUTH_KEY_PREVIOUS` | unset | A second accepted bearer value, so callers can move to a new key without downtime. Clear it once every caller sends the new key. |
| `BULL_AUTH_KEY_PATH_ROUTES` | `false` | Set `true` to keep the old routes that take the key as a path segment, `/admin/<key>/...`, including the queue UI at `/admin/<key>/queues`, for callers not yet on `/admin/ops/` or the internal listener. |
| `ADMIN_INTERNAL_PORT` | unset | Starts a second listener on this port that serves the routes below with no key. Never publish this port. |
| `ADMIN_INTERNAL_HOST` | `localhost` | Address the internal listener binds to. Bind a wider address only behind a network policy that limits who can reach the port. |

Header-authenticated routes: `GET /admin/ops/redis-health`,
`POST /admin/ops/concurrency-queue-backfill`, `GET /admin/ops/metrics`,
`GET /admin/ops/nuq-metrics`, `GET /admin/ops/nuq-fdb-metrics`, and the queue
UI at `/admin/ops/queues`. Each `/admin/<key>/...` route serves the same
handler through the same key check.

Internal listener routes, none of which need a key: the queue UI at
`/admin/queues`; metrics at `GET /admin/metrics`, `GET /admin/nuq-metrics`,
and `GET /admin/nuq-fdb-metrics`; and `GET /admin/redis-health`. Anyone who
can reach the port can use them.

The `firecrawl_admin_path_route_requests_total` metric counts requests to the
`/admin/<key>/...` routes by `route` and `caller` (never the key), so you can
confirm nothing still uses them before turning them off.

Stuck? Open a
[self-host issue template](https://github.com/firecrawl/firecrawl/issues/new?template=self_host_issue.md)
or join the [Firecrawl Discord community](https://discord.gg/firecrawl).
