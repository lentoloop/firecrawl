import { createServer, type Server } from "node:http";
import {
  HAS_FIRE_ENGINE,
  HAS_PLAYWRIGHT,
  HAS_PROXY,
  TEST_SELF_HOST,
  describeIf,
  testIf,
} from "../lib";
import { type Identity, idmux, scrape, scrapeRaw, scrapeTimeout } from "./lib";

describeIf(TEST_SELF_HOST && HAS_PLAYWRIGHT && !HAS_FIRE_ENGINE)(
  "Self-hosted Playwright proxy responses",
  () => {
    // For the failure run, start Playwright with PROXY_SERVER pointing at
    // a closed loopback port and set TEST_UNREACHABLE_PROXY=true on the suite.
    const unavailable = process.env.TEST_UNREACHABLE_PROXY === "true";
    const local = process.env.ALLOW_LOCAL_WEBHOOKS === "true" && !HAS_PROXY;
    let identity: Identity;
    let server: Server | undefined;
    let pageUrl: string;

    beforeAll(async () => {
      identity = await idmux({ name: "v2-self-hosted-proxy" });
      if (!local) return;
      const fixture = createServer((_req, res) => {
        res.setHeader("Content-Type", "text/html");
        res.end(`<main><h1 id="result">Pending</h1></main>
          <script>
            document.getElementById("result").textContent =
              navigator.webdriver ? "Automated browser" : "No automation flag";
          </script>`);
      });
      server = fixture;
      await new Promise<void>((resolve, reject) => {
        fixture.once("error", reject);
        fixture.listen(
          Number(process.env.TEST_PROXY_FIXTURE_PORT ?? 0),
          "127.0.0.1",
          resolve,
        );
      });
      const address = fixture.address();
      if (!address || typeof address === "string") {
        throw new Error("Failed to start proxy test page");
      }
      pageUrl = `http://127.0.0.1:${address.port}/`;
    });

    afterAll(async () => {
      if (server?.listening) await server[Symbol.asyncDispose]();
    });

    it(
      "explains unsupported proxy modes before scraping",
      async () => {
        const res = await scrapeRaw(
          { url: "https://example.invalid/", proxy: "unsupported" },
          identity,
        );
        expect(res.statusCode).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.body.error).toMatch(/proxy.*basic.*auto/i);
      },
      scrapeTimeout,
    );

    for (const proxy of ["basic", "auto"] as const) {
      testIf(!unavailable && local)(
        `reports basic for a successful local ${proxy} scrape`,
        async () => {
          const doc = await scrape(
            { url: `${pageUrl}${proxy}`, proxy, waitFor: 50 },
            identity,
          );
          expect(doc.metadata.statusCode).toBe(200);
          expect(doc.metadata.proxyUsed).toBe("basic");
          expect(doc.markdown).toContain("Automated browser");
        },
        scrapeTimeout,
      );
    }

    for (const protocol of ["http", "https"]) {
      testIf(unavailable && local)(
        `fails an ${protocol.toUpperCase()} scrape when the configured proxy is unreachable`,
        async () => {
          const url = new URL(pageUrl);
          url.protocol = protocol;
          const started = Date.now();
          const res = await scrapeRaw(
            {
              url: url.href,
              proxy: "basic",
              waitFor: 50,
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
    }
  },
);
