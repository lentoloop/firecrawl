import { once } from "node:events";
import { createServer } from "node:http";
import type { TestContext } from "vitest";
import { config } from "../../../config";
import {
  ALLOW_TEST_SUITE_WEBSITE,
  describeIf,
  HAS_PLAYWRIGHT,
  HAS_PROXY,
  itIf,
  TEST_SELF_HOST,
  TEST_SUITE_WEBSITE,
} from "../lib";
import { idmux, type Identity, scrape, scrapeRaw, scrapeTimeout } from "./lib";

describeIf(TEST_SELF_HOST)("V2 self-hosted browser emulation", () => {
  let identity: Identity;

  beforeAll(async () => {
    identity = await idmux({
      name: "v2-scrape-location-mobile",
      concurrency: 2,
      credits: 1000,
    });
  });

  it(
    "rejects an invalid country with the location validation error",
    async () => {
      const response = await scrapeRaw(
        { url: "https://example.com", location: { country: "ZZ" } },
        identity,
      );
      expect(response.statusCode).toBe(400);
      const message =
        "Invalid country code. Use a valid ISO 3166-1 alpha-2 country code.";
      expect(response.body).toMatchObject({
        success: false,
        code: "BAD_REQUEST",
        error: message,
        details: [{ path: ["location", "country"], message }],
      });
    },
    scrapeTimeout,
  );

  const canScrapeLocal =
    HAS_PLAYWRIGHT && !HAS_PROXY && process.env.ALLOW_LOCAL_WEBHOOKS === "true";
  const hasCountryProxy = Object.entries(process.env).some(
    ([name, address]) => /^PROXY_SERVER_[A-Z]{2}$/.test(name) && !!address,
  );

  describeIf(canScrapeLocal && !hasCountryProxy)("local echo page", () => {
    const directMarker = "Direct echo probe";
    const server = createServer((req, res) => {
      res.setHeader("Content-Type", "text/html");
      // An HTTP proxy receives an absolute URL. Only mark origin-form requests.
      if (req.url === "/probe" && !req.headers.via) {
        res.end(`<main>${directMarker}</main>`);
        return;
      }
      res.end(`<!doctype html>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <main>
          <p>Accept-Language: ${req.headers["accept-language"]}</p>
          <p id="browser"></p><p id="position"></p>
        </main>
        <script>
          document.getElementById("browser").textContent = [
            navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone,
            innerWidth, navigator.maxTouchPoints, navigator.userAgent
          ].join("|");
          navigator.geolocation.getCurrentPosition(({coords}) => {
            document.getElementById("position").textContent =
              Math.round(coords.latitude) + "," + Math.round(coords.longitude);
          });
        </script>`);
    });
    let url: string;

    beforeAll(async () => {
      server.listen(Number(process.env.TEST_ECHO_PORT ?? 0), "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No echo port");
      url = `http://127.0.0.1:${address.port}/`;
    });

    afterAll(async () => {
      server.close();
      await once(server, "close");
    });

    // Only Playwright may have PROXY_SERVER_<CC>. Probe it directly so an API
    // fallback to fetch cannot make a proxied route look direct.
    async function requireDirectEcho({ skip }: TestContext, country: string) {
      const response = await fetch(config.PLAYWRIGHT_MICROSERVICE_URL!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: new URL("/probe", url).href,
          location: { country },
        }),
        signal: AbortSignal.timeout(scrapeTimeout),
      });
      expect(response.status).toBe(200);
      const { content } = await response.json();
      skip(
        !content.includes(directMarker),
        `Playwright did not reach the echo fixture directly for ${country} (possible country proxy)`,
      );
    }

    it(
      "renders a Japanese mobile page and reports the missing country proxy",
      async context => {
        await requireDirectEcho(context, "JP");
        const result = await scrape(
          {
            url,
            location: { country: "JP", languages: ["ja-JP"] },
            mobile: true,
            formats: ["rawHtml"],
            waitFor: 500,
          },
          identity,
        );
        expect(result.rawHtml).toContain("Accept-Language: ja-JP");
        expect(result.rawHtml).toMatch(
          /ja-JP\|Asia\/Tokyo\|[34]\d{2}\|[1-9]\d*\|[^<]*Mobile/,
        );
        expect(result.rawHtml).toContain('id="position">36,140<');
        expect(result.warning).toMatch(/egress IP.*JP/);
        expect(result.warning).not.toContain("does not support");
      },
      scrapeTimeout,
    );

    it(
      "keeps desktop defaults and honors ordered languages independently of country",
      async context => {
        await requireDirectEcho(context, "DE");
        const result = await scrape(
          {
            url,
            location: { country: "DE", languages: ["hu-HU", "de-DE"] },
            formats: ["rawHtml"],
          },
          identity,
        );
        expect(result.rawHtml).toMatch(/Accept-Language: hu-HU,\s*de-DE/);
        expect(result.rawHtml).toContain("hu-HU|Europe/Berlin|1280|0|");
        expect(result.rawHtml).not.toContain(" Mobile/");
        expect(result.warning).not.toContain("does not support");
      },
      scrapeTimeout,
    );

    it(
      "applies mobile alone and keeps an explicit user agent",
      async () => {
        const result = await scrape(
          {
            url,
            mobile: true,
            headers: { "User-Agent": "CustomBrowser/1.0" },
            formats: ["rawHtml"],
          },
          identity,
        );
        expect(result.rawHtml).toMatch(
          /\|[34]\d{2}\|[1-9]\d*\|CustomBrowser\/1\.0/,
        );
        expect(result.warning).toBeUndefined();
      },
      scrapeTimeout,
    );
  });

  // Only bind an explicitly reserved test port, never an operator's proxy.
  const proxyPort = Number(process.env.TEST_COUNTRY_PROXY_PORT);
  itIf(
    canScrapeLocal &&
      ALLOW_TEST_SUITE_WEBSITE &&
      proxyPort > 0 &&
      process.env.PROXY_SERVER_JP === `http://127.0.0.1:${proxyPort}`,
  )(
    "routes Japanese requests through the local country proxy without a warning",
    async () => {
      const url = new URL("/jp-proxy", TEST_SUITE_WEBSITE).href;
      const proxy = createServer((req, res) => {
        res.setHeader("Content-Type", "text/html");
        res.end(`<main>JP proxy: ${req.url}</main>`);
      });
      proxy.listen(proxyPort, "127.0.0.1");
      await once(proxy, "listening");
      try {
        const result = await scrape(
          { url, location: { country: "JP" }, formats: ["rawHtml"] },
          identity,
        );
        expect(result.rawHtml).toContain(`JP proxy: ${url}`);
        expect(result.warning).toBeUndefined();
      } finally {
        proxy.close();
        await once(proxy, "close");
      }
    },
    scrapeTimeout,
  );
});
