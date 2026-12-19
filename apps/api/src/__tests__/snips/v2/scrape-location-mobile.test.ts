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

  describeIf(canScrapeLocal)("local echo page", () => {
    const server = createServer((req, res) => {
      res.setHeader("Content-Type", "text/html");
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

    // A forwarding proxy can deliver the same echo as a direct request.
    // Ask Playwright itself, since it can have a different environment.
    async function requireDirectEcho({ skip }: TestContext, country?: string) {
      const response = await fetch(config.PLAYWRIGHT_MICROSERVICE_URL!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url,
          location: country ? { country } : undefined,
        }),
        signal: AbortSignal.timeout(scrapeTimeout),
      });
      const { proxySelection, proxyCountry } = await response.json();
      if (proxySelection === "country") {
        expect(proxyCountry).toBe(country);
      }
      skip(
        proxySelection === "country" || proxySelection === "default",
        `Local echo requires a direct connection. Playwright selected the ${proxySelection} proxy for ${country ?? "a request without location"}.`,
      );
      expect(response.status).toBe(200);
      expect(proxySelection).toBe("none");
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
        expect(result).not.toHaveProperty("proxySelection");
        expect(result).not.toHaveProperty("proxyCountry");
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
      async context => {
        await requireDirectEcho(context);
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
  const canTestCountryProxy =
    canScrapeLocal &&
    ALLOW_TEST_SUITE_WEBSITE &&
    proxyPort > 0 &&
    process.env.PROXY_SERVER_JP === `http://127.0.0.1:${proxyPort}`;
  const stealthPort = Number(process.env.TEST_COUNTRY_STEALTH_UPSTREAM_PORT);
  const hasAlternativeStealthProxy =
    config.PLAYWRIGHT_STEALTH &&
    process.env.STEALTH_MODE === "true" &&
    stealthPort > 0 &&
    stealthPort !== proxyPort &&
    process.env.STEALTH_PROXY_SERVERS === `http://127.0.0.1:${stealthPort}`;

  for (const mode of ["auto", "stealth"] as const) {
    itIf(
      canTestCountryProxy && (mode === "auto" || hasAlternativeStealthProxy),
    )(
      `routes Japanese requests through the country proxy with proxy ${mode}`,
      async () => {
        const url = new URL("/jp-proxy", TEST_SUITE_WEBSITE).href;
        const proxy = createServer((req, res) => {
          res.setHeader("Content-Type", "text/html");
          res.end(`<!doctype html>
            <main>JP proxy: ${req.url}</main>
            <p id="headers">${req.headers["accept-language"]}|${req.headers["user-agent"]}</p>
            <p id="browser"></p>
            <script>
              document.getElementById("browser").textContent = [
                navigator.language,
                Intl.DateTimeFormat().resolvedOptions().locale,
                navigator.userAgent
              ].join("|");
            </script>`);
        });
        proxy.listen(proxyPort, "127.0.0.1");
        await once(proxy, "listening");
        try {
          const result = await scrape(
            {
              url,
              location: { country: "JP" },
              mobile: true,
              formats: ["rawHtml"],
              proxy: mode,
            },
            identity,
          );
          expect(result.rawHtml).toContain(`JP proxy: ${url}`);
          expect(result.rawHtml).toMatch(
            /id="headers">ja-JP\|[^<]*Android[^<]*Pixel 7[^<]*Mobile/,
          );
          expect(result.rawHtml).toMatch(
            /id="browser">ja-JP\|ja-JP\|[^<]*Android[^<]*Pixel 7[^<]*Mobile/,
          );
          expect(result.metadata.proxyUsed).toBe(
            mode === "stealth" ? "stealth" : "basic",
          );
          expect(result.warning).toBeUndefined();
          expect(result).not.toHaveProperty("proxySelection");
          expect(result).not.toHaveProperty("proxyCountry");
        } finally {
          proxy.close();
          await once(proxy, "close");
        }
      },
      scrapeTimeout,
    );
  }
});
