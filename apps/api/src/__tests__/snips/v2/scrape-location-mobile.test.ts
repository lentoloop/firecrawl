import { once } from "node:events";
import { createServer } from "node:http";
import { describeIf, HAS_PLAYWRIGHT, HAS_PROXY, TEST_SELF_HOST } from "../lib";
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
      expect(response.body).toMatchObject({
        success: false,
        details: [
          {
            path: ["location", "country"],
            message:
              "Invalid country code. Use a valid ISO 3166-1 alpha-2 country code.",
          },
        ],
      });
    },
    scrapeTimeout,
  );

  describeIf(
    HAS_PLAYWRIGHT && !HAS_PROXY && process.env.ALLOW_LOCAL_WEBHOOKS === "true",
  )("local echo page", () => {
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

    it(
      "renders a Japanese mobile page and reports the missing country proxy",
      async () => {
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
      async () => {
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
});
