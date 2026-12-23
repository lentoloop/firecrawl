import { EventEmitter, once } from "node:events";
import { createServer, request, type Server } from "node:http";
import { config } from "../../../config";
import {
  HAS_FIRE_ENGINE,
  HAS_PLAYWRIGHT,
  HAS_PROXY,
  TEST_SELF_HOST,
  describeIf,
  testIf,
} from "../lib";
import { type Identity, idmux, scrape, scrapeRaw, scrapeTimeout } from "./lib";

const STEALTH = !!config.PLAYWRIGHT_STEALTH;
// For the failure run, start Playwright with STEALTH_PROXY_SERVERS pointing at
// a closed loopback port and set TEST_UNREACHABLE_STEALTH_PROXY=true.
const UNREACHABLE = process.env.TEST_UNREACHABLE_STEALTH_PROXY === "true";
// For the proxy-auth run, point STEALTH_PROXY_SERVERS at
// http://127.0.0.1:<port> and set TEST_AUTH_FAILING_STEALTH_PROXY_PORT=<port>.
// The test serves a proxy there that rejects every request with 407.
const AUTH_PROXY_PORT = Number(
  process.env.TEST_AUTH_FAILING_STEALTH_PROXY_PORT ?? 0,
);
// For the mismatch run, set PLAYWRIGHT_STEALTH=true on the API only and
// TEST_STEALTH_SERVICE_DISABLED=true.
const SERVICE_OFF = process.env.TEST_STEALTH_SERVICE_DISABLED === "true";
const NORMAL = !UNREACHABLE && !AUTH_PROXY_PORT && !SERVICE_OFF;
const LOCAL = process.env.ALLOW_LOCAL_WEBHOOKS === "true" && !HAS_PROXY;
const queueProxyPorts = (process.env.TEST_STEALTH_QUEUE_PROXY_PORTS ?? "")
  .split(",")
  .map(Number);

testIf(
  TEST_SELF_HOST &&
    HAS_PLAYWRIGHT &&
    STEALTH &&
    LOCAL &&
    process.env.MAX_CONCURRENT_PAGES === "1" &&
    queueProxyPorts.length === 2 &&
    queueProxyPorts.every(port => port > 0) &&
    process.env.STEALTH_PROXY_SERVERS ===
      queueProxyPorts.map(port => `http://127.0.0.1:${port}`).join(","),
)(
  "keeps the first stealth proxy available when a queued request disconnects",
  async () => {
    const holderEvents = new EventEmitter();
    const holdingPage = once(holderEvents, "holding");
    const releasePage = once(holderEvents, "release");
    const hits: string[] = [];
    const servers = queueProxyPorts.map((port, index) => {
      const server = createServer(async (req, res) => {
        res.setHeader("Content-Type", "text/html");
        if (req.url === "/hold") {
          holderEvents.emit("holding");
          await releasePage;
        } else {
          hits.push(`${index}:${new URL(req.url!, "http://test").pathname}`);
        }
        res.end(`<p>Proxy ${index}</p>`);
      });
      return server.listen(port, "127.0.0.1");
    });

    const serviceUrl = config.PLAYWRIGHT_MICROSERVICE_URL!;
    const target = `http://127.0.0.1:${queueProxyPorts[0]}`;
    const serviceRequest = async (path: string, stealth = false) => {
      const response = await fetch(serviceUrl + (stealth ? "/stealth" : ""), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: target + path }),
        signal: AbortSignal.timeout(scrapeTimeout),
      });
      return response.json();
    };
    const checkBusy = async () => {
      const response = await fetch(new URL("/health", serviceUrl), {
        signal: AbortSignal.timeout(scrapeTimeout),
      });
      expect(await response.json()).toMatchObject({ activePages: 1 });
    };

    await Promise.all(servers.map(server => once(server, "listening")));
    const holder = serviceRequest("/hold");
    try {
      await Promise.race([
        holdingPage,
        holder.then(() => {
          throw new Error(
            "The holding scrape ended before reaching the fixture",
          );
        }),
      ]);
      const cancelled = request(serviceUrl + "/stealth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      cancelled.on("error", () => {});
      const closed = new Promise<void>(resolve =>
        cancelled.once("close", resolve),
      );
      const sent = once(cancelled, "finish");
      cancelled.end(JSON.stringify({ url: target + "/cancelled" }));
      try {
        await sent;
        await checkBusy();
      } finally {
        cancelled.destroy();
        await closed;
      }
      await checkBusy();
      holderEvents.emit("release");
      expect(await holder).toMatchObject({ pageStatusCode: 200 });

      expect(await serviceRequest("/first", true)).toMatchObject({
        pageStatusCode: 200,
        proxySelection: "stealth",
      });
      expect(await serviceRequest("/second", true)).toMatchObject({
        pageStatusCode: 200,
        proxySelection: "stealth",
      });
      expect(hits.filter(hit => !hit.endsWith("/favicon.ico"))).toEqual([
        "0:/first",
        "1:/second",
      ]);
    } finally {
      holderEvents.emit("release");
      await Promise.all(servers.map(server => server[Symbol.asyncDispose]()));
    }
  },
  scrapeTimeout,
);

const BOT_CHECK = `<main><h1 id="verdict">pending</h1></main>
<script>
  const signals = [
    navigator.webdriver === true,
    /HeadlessChrome/.test(navigator.userAgent),
    navigator.plugins.length === 0,
    typeof window.chrome === "undefined",
  ];
  document.getElementById("verdict").textContent =
    signals.some(Boolean) ? "verdict-bot" : "verdict-human";
</script>`;

const CHALLENGE = `<html><head><title>Just a moment...</title></head>
<body><h1>Checking your browser</h1>
<script>window._cf_chl_opt = { cType: "managed" };</script></body></html>`;

describeIf(TEST_SELF_HOST && HAS_PLAYWRIGHT && !HAS_FIRE_ENGINE)(
  "Self-hosted stealth proxy mode",
  () => {
    let identity: Identity;
    let server: Server | undefined;
    let authProxy: Server | undefined;
    let baseUrl: string;
    const gateHits = new Map<string, number>();

    beforeAll(async () => {
      identity = await idmux({ name: "v2-scrape-stealth" });
      if (AUTH_PROXY_PORT) {
        const proxy = createServer((_req, res) => {
          res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="test"' });
          res.end();
        });
        proxy.on("connect", (_req, socket) => {
          socket.end(
            'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\n\r\n',
          );
        });
        authProxy = proxy;
        await new Promise<void>((resolve, reject) => {
          proxy.once("error", reject);
          proxy.listen(AUTH_PROXY_PORT, "127.0.0.1", resolve);
        });
      }
      if (!LOCAL) return;
      const fixture = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://fixture");
        res.setHeader("Content-Type", "text/html");
        if (url.pathname === "/lang") {
          // Serves a different page for the caller's own language.
          res.end(
            req.headers["accept-language"] === "de-DE,de;q=0.8,en;q=0.4"
              ? "<h1>german-edition</h1>"
              : "<h1>default-edition</h1>",
          );
          return;
        }
        if (url.pathname === "/ua") {
          // Serves a different page for the caller's own client identifier.
          res.end(
            req.headers["user-agent"] === "FixtureClient/1.0"
              ? "<h1>fixture-client-edition</h1>"
              : "<h1>default-edition</h1>",
          );
          return;
        }
        if (url.pathname === "/count") {
          // Counts every visit that reaches the target directly.
          const id = url.searchParams.get("id") ?? "";
          gateHits.set(id, (gateHits.get(id) ?? 0) + 1);
          res.end("<h1>counted</h1>");
          return;
        }
        if (url.pathname === "/gate") {
          // Blocks the first visit for each id, like a rate-limited site.
          const id = url.searchParams.get("id") ?? "";
          const hits = (gateHits.get(id) ?? 0) + 1;
          gateHits.set(id, hits);
          if (hits === 1) {
            res.statusCode = 403;
            res.end("<h1>Access denied</h1>");
            return;
          }
          res.end(
            url.searchParams.has("render")
              ? '<h1 id="g">gate-static</h1><script>document.getElementById("g").textContent="gate-rendered"</script>'
              : "<h1>gate-open</h1>",
          );
          return;
        }
        if (url.pathname === "/fail") {
          // Fails the first `times` visits for each id in the given way.
          const id = url.searchParams.get("id") ?? "";
          const hits = (gateHits.get(id) ?? 0) + 1;
          gateHits.set(id, hits);
          if (hits > Number(url.searchParams.get("times") ?? 1)) {
            if (url.searchParams.get("how") === "503-404") {
              res.statusCode = 404;
              res.end("<h1>Not found</h1>");
              return;
            }
            res.end("<h1>recovered</h1>");
            return;
          }
          switch (url.searchParams.get("how")) {
            case "503":
            case "503-404":
              res.statusCode = 503;
              res.end("<h1>Service unavailable</h1>");
              return;
            case "challenge":
              res.end(CHALLENGE);
              return;
            case "reset":
              req.socket.resetAndDestroy();
              return;
            case "hang":
              return;
            case "slow":
              setTimeout(() => res.end("<h1>slow-basic</h1>"), 20_000);
              return;
          }
        }
        if (url.pathname === "/widget") {
          const id = url.searchParams.get("id") ?? "";
          gateHits.set(id, (gateHits.get(id) ?? 0) + 1);
          res.end(
            '<title>Contact</title><h1>contact-form</h1><div class="g-recaptcha"></div><div class="cf-turnstile"></div>',
          );
          return;
        }
        res.end(BOT_CHECK);
      });
      server = fixture;
      await new Promise<void>((resolve, reject) => {
        fixture.once("error", reject);
        fixture.listen(0, "127.0.0.1", resolve);
      });
      const address = fixture.address();
      if (!address || typeof address === "string") {
        throw new Error("Failed to start stealth test page");
      }
      baseUrl = `http://127.0.0.1:${address.port}`;
    });

    afterAll(async () => {
      if (server?.listening) await server[Symbol.asyncDispose]();
      if (authProxy?.listening) await authProxy[Symbol.asyncDispose]();
    });

    testIf(STEALTH && LOCAL && NORMAL)(
      "passes headless checks with proxy stealth and reports it",
      async () => {
        const doc = await scrape(
          { url: `${baseUrl}/check`, proxy: "stealth", waitFor: 50 },
          identity,
        );
        expect(doc.markdown).toContain("verdict-human");
        expect(doc.metadata.proxyUsed).toBe("stealth");
        expect(doc.warning ?? "").not.toMatch(/stealthProxy/);
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "keeps an explicit User-Agent in the stealth browser",
      async () => {
        const doc = await scrape(
          {
            url: `${baseUrl}/ua`,
            proxy: "stealth",
            headers: { "User-Agent": "FixtureClient/1.0" },
          },
          identity,
        );
        expect(doc.markdown).toContain("fixture-client-edition");
        expect(doc.metadata.proxyUsed).toBe("stealth");
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "keeps an explicit Accept-Language in the stealth browser",
      async () => {
        const doc = await scrape(
          {
            url: `${baseUrl}/lang`,
            proxy: "stealth",
            headers: { "accept-language": "de-DE,de;q=0.8,en;q=0.4" },
          },
          identity,
        );
        expect(doc.markdown).toContain("german-edition");
        expect(doc.metadata.proxyUsed).toBe("stealth");
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "keeps the basic browser for proxy basic",
      async () => {
        const doc = await scrape(
          { url: `${baseUrl}/check`, proxy: "basic", waitFor: 50 },
          identity,
        );
        expect(doc.markdown).toContain("verdict-bot");
        expect(doc.metadata.proxyUsed).toBe("basic");
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "retries a blocked auto scrape in stealth mode",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape(
          { url: `${baseUrl}/gate?id=${id}`, proxy: "auto" },
          identity,
        );
        expect(doc.markdown).toContain("gate-open");
        expect(doc.metadata.statusCode).toBe(200);
        expect(doc.metadata.proxyUsed).toBe("stealth");
        expect(gateHits.get(id)).toBe(2);
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "retries a blocked fast-mode auto scrape once in the stealth browser",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape(
          { url: `${baseUrl}/gate?id=${id}`, proxy: "auto", fastMode: true },
          identity,
        );
        expect(doc.markdown).toContain("gate-open");
        expect(doc.metadata.proxyUsed).toBe("stealth");
        expect(gateHits.get(id)).toBe(2);
      },
      scrapeTimeout,
    );

    const failUrl = (id: string, how: string, times = 1) =>
      `${baseUrl}/fail?id=${id}&how=${how}&times=${times}`;

    for (const how of ["503", "challenge"]) {
      testIf(STEALTH && LOCAL && NORMAL)(
        `retries an auto scrape in stealth mode after ${how}`,
        async () => {
          const id = crypto.randomUUID();
          const doc = await scrape({ url: failUrl(id, how) }, identity);
          expect(doc.markdown).toContain("recovered");
          expect(doc.metadata.statusCode).toBe(200);
          expect(doc.metadata.proxyUsed).toBe("stealth");
          expect(gateHits.get(id)).toBe(2);
        },
        scrapeTimeout,
      );

      testIf(STEALTH && LOCAL && NORMAL)(
        `returns the basic result when stealth also gets ${how}`,
        async () => {
          const id = crypto.randomUUID();
          const doc = await scrape({ url: failUrl(id, how, 99) }, identity);
          expect(doc.markdown).toMatch(
            /Service unavailable|Checking your browser/,
          );
          expect(doc.metadata.statusCode).toBe(how === "503" ? 503 : 200);
          expect(doc.metadata.proxyUsed).toBe("basic");
          expect(gateHits.get(id)).toBe(2);
        },
        scrapeTimeout,
      );

      testIf(STEALTH && LOCAL && NORMAL)(
        `keeps proxy basic to one request after ${how}`,
        async () => {
          const id = crypto.randomUUID();
          const doc = await scrape(
            { url: failUrl(id, how), proxy: "basic" },
            identity,
          );
          expect(doc.metadata.proxyUsed).toBe("basic");
          expect(gateHits.get(id)).toBe(1);
        },
        scrapeTimeout,
      );
    }

    testIf(STEALTH && LOCAL && NORMAL)(
      "retries in stealth mode after every basic engine is disconnected",
      async () => {
        // Chromium may repeat a reset request itself, so allow extra visits.
        const id = crypto.randomUUID();
        const doc = await scrape(
          { url: failUrl(id, "reset"), fastMode: true },
          identity,
        );
        expect(doc.markdown).toContain("recovered");
        expect(doc.metadata.proxyUsed).toBe("stealth");
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "keeps the unreachable error when stealth is disconnected too",
      async () => {
        const id = crypto.randomUUID();
        const res = await scrapeRaw(
          { url: failUrl(id, "reset", 99) },
          identity,
        );
        expect(res.statusCode).toBe(502);
        expect(res.body).toMatchObject({
          success: false,
          code: "SCRAPE_SITE_UNREACHABLE",
        });
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "tries stealth mode next to a basic engine that hangs",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape(
          { url: failUrl(id, "hang"), fastMode: true, timeout: 68_000 },
          identity,
        );
        expect(doc.markdown).toContain("recovered");
        expect(doc.metadata.proxyUsed).toBe("stealth");
        expect(gateHits.get(id)).toBe(2);
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "still accepts a slow basic page",
      async () => {
        // The stealth attempt starts first but hangs.
        const id = crypto.randomUUID();
        const target = createServer((req, res) => {
          const hits = (gateHits.get(id) ?? 0) + 1;
          if (req.url === "/") gateHits.set(id, hits);
          if (hits === 1) {
            setTimeout(() => res.end("<h1>slow-basic</h1>"), 20_000);
          }
        });
        target.listen(0, "127.0.0.1");
        await once(target, "listening");
        try {
          const { port } = target.address() as { port: number };
          const doc = await scrape(
            {
              url: `http://127.0.0.1:${port}/`,
              fastMode: true,
              timeout: 60_000,
            },
            identity,
          );
          expect(doc.markdown).toContain("slow-basic");
          expect(doc.metadata.proxyUsed).toBe("basic");
        } finally {
          target.closeAllConnections();
          await target[Symbol.asyncDispose]();
        }
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "starts one stealth attempt when a basic 403 arrives next to it",
      async () => {
        // Visit 1 is the basic fetch. Stealth joins after 15s, before the 403.
        let visits = 0;
        const target = createServer((req, res) => {
          if (req.url !== "/") return void res.end();
          visits += 1;
          const first = visits === 1;
          setTimeout(
            () => {
              if (first) res.statusCode = 403;
              res.end(first ? "<h1>denied</h1>" : "<h1>stealth-page</h1>");
            },
            first ? 17_000 : 6_000,
          );
        });
        target.listen(0, "127.0.0.1");
        await once(target, "listening");
        try {
          const { port } = target.address() as { port: number };
          const doc = await scrape(
            {
              url: `http://127.0.0.1:${port}/`,
              fastMode: true,
              timeout: 60_000,
            },
            identity,
          );
          expect(doc.markdown).toContain("stealth-page");
          expect(doc.metadata.proxyUsed).toBe("stealth");
          expect(doc.warning ?? "").not.toMatch(/useFastMode/);
          expect(visits).toBe(2);
        } finally {
          target.closeAllConnections();
          await target[Symbol.asyncDispose]();
        }
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "keeps the basic page when stealth gets a 404",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape({ url: failUrl(id, "503-404") }, identity);
        expect(doc.metadata.statusCode).toBe(503);
        expect(doc.metadata.proxyUsed).toBe("basic");
        expect(gateHits.get(id)).toBe(2);
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "waits for a slow basic page when there is no time for stealth",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape(
          { url: failUrl(id, "slow"), fastMode: true, timeout: 27_000 },
          identity,
        );
        expect(doc.markdown).toContain("slow-basic");
        expect(gateHits.get(id)).toBe(1);
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && SERVICE_OFF)(
      "keeps the basic page when only the API enables stealth",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape({ url: failUrl(id, "503", 99) }, identity);
        expect(doc.metadata.statusCode).toBe(503);
        expect(doc.metadata.proxyUsed).toBe("basic");
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "does not retry when too little time is left",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape(
          { url: failUrl(id, "503"), timeout: 12_000 },
          identity,
        );
        expect(doc.metadata.statusCode).toBe(503);
        expect(gateHits.get(id)).toBe(1);
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "does not retry an ordinary page that embeds captcha widgets",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape(
          { url: `${baseUrl}/widget?id=${id}` },
          identity,
        );
        expect(doc.markdown).toContain("contact-form");
        expect(doc.metadata.proxyUsed).toBe("basic");
        expect(gateHits.get(id)).toBe(1);
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "does not retry with followRedirects false",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape(
          { url: failUrl(id, "503"), followRedirects: false },
          identity,
        );
        expect(doc.metadata.statusCode).toBe(503);
        expect(gateHits.get(id)).toBe(1);
      },
      scrapeTimeout,
    );

    testIf(STEALTH && LOCAL && NORMAL)(
      "does not repeat actions after a 5xx",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape(
          {
            url: failUrl(id, "503"),
            actions: [{ type: "wait", milliseconds: 10 }],
          },
          identity,
        );
        expect(doc.metadata.statusCode).toBe(503);
        expect(gateHits.get(id)).toBe(1);
      },
      scrapeTimeout,
    );

    testIf(!STEALTH && LOCAL)(
      "does not retry a 5xx when stealth is not enabled",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape({ url: failUrl(id, "503") }, identity);
        expect(doc.metadata.statusCode).toBe(503);
        expect(gateHits.get(id)).toBe(1);
      },
      scrapeTimeout,
    );

    testIf(!STEALTH && LOCAL)(
      "keeps fast mode on a blocked auto retry when stealth is not enabled",
      async () => {
        const id = crypto.randomUUID();
        const doc = await scrape(
          {
            url: `${baseUrl}/gate?id=${id}&render=1`,
            proxy: "auto",
            fastMode: true,
          },
          identity,
        );
        // fetch returns the static markup; a browser would run the script.
        expect(doc.markdown).toContain("gate-static");
        expect(doc.markdown).not.toContain("gate-rendered");
        expect(doc.metadata.proxyUsed).toBe("basic");
        expect(gateHits.get(id)).toBe(2);
      },
      scrapeTimeout,
    );

    testIf(STEALTH && UNREACHABLE)(
      "fails a stealth scrape when the stealth proxy is unreachable",
      async () => {
        const started = Date.now();
        const res = await scrapeRaw(
          // Chromium sends loopback targets directly, so use a public host.
          // The dead proxy fails first; nothing reaches example.com.
          {
            url: "http://example.com/",
            proxy: "stealth",
            timeout: scrapeTimeout,
          },
          identity,
        );
        expect(res.statusCode).toBe(500);
        expect(res.body).toMatchObject({
          success: false,
          code: "SCRAPE_PROXY_SELECTION_ERROR",
          error: expect.stringMatching(/connect.*proxy/i),
        });
        expect(Date.now() - started).toBeLessThan(scrapeTimeout);
      },
      scrapeTimeout,
    );

    testIf(LOCAL && (!STEALTH || UNREACHABLE))(
      "never contacts the target directly for explicit stealth",
      async () => {
        for (const proxy of ["stealth", "enhanced"] as const) {
          for (const fastMode of [false, true]) {
            if (STEALTH && !fastMode) continue; // Chromium sends loopback directly.
            const id = crypto.randomUUID();
            const res = await scrapeRaw(
              {
                url: `${baseUrl}/count?id=${id}`,
                proxy,
                fastMode,
                timeout: scrapeTimeout,
              },
              identity,
            );
            expect(res.statusCode).toBe(500);
            expect(res.body).toMatchObject({
              success: false,
              code: "SCRAPE_PROXY_SELECTION_ERROR",
            });
            expect(gateHits.get(id) ?? 0).toBe(0);
          }
        }
      },
      scrapeTimeout,
    );

    testIf(STEALTH && AUTH_PROXY_PORT > 0)(
      "fails a stealth scrape when the stealth proxy rejects credentials",
      async () => {
        const res = await scrapeRaw(
          {
            url: "http://example.com/",
            proxy: "stealth",
            timeout: scrapeTimeout,
          },
          identity,
        );
        expect(res.statusCode).toBe(500);
        expect(res.body).toMatchObject({
          success: false,
          code: "SCRAPE_PROXY_SELECTION_ERROR",
          error: expect.stringMatching(/connect.*proxy/i),
        });
      },
      scrapeTimeout,
    );

    testIf(STEALTH && SERVICE_OFF)(
      "reports a proxy selection error when only the API enables stealth",
      async () => {
        for (const waitFor of [undefined, 50]) {
          const res = await scrapeRaw(
            { url: "http://example.com/", proxy: "stealth", waitFor },
            identity,
          );
          expect(res.statusCode).toBe(500);
          expect(res.body).toMatchObject({
            success: false,
            code: "SCRAPE_PROXY_SELECTION_ERROR",
            error: expect.stringMatching(/STEALTH_MODE=true/),
          });
        }
      },
      scrapeTimeout,
    );

    testIf(!STEALTH)(
      "rejects proxy stealth when the server has not enabled it",
      async () => {
        const res = await scrapeRaw(
          { url: "https://example.com/", proxy: "stealth" },
          identity,
        );
        expect(res.statusCode).toBe(500);
        expect(res.body).toMatchObject({
          success: false,
          code: "SCRAPE_PROXY_SELECTION_ERROR",
          error: expect.stringMatching(/PLAYWRIGHT_STEALTH=true/),
        });
      },
      scrapeTimeout,
    );
  },
);
