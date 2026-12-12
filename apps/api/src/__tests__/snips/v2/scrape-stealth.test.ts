import { createServer, type Server } from "node:http";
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
const LOCAL = process.env.ALLOW_LOCAL_WEBHOOKS === "true" && !HAS_PROXY;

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

describeIf(TEST_SELF_HOST && HAS_PLAYWRIGHT && !HAS_FIRE_ENGINE)(
  "Self-hosted stealth proxy mode",
  () => {
    let identity: Identity;
    let server: Server | undefined;
    let baseUrl: string;
    const gateHits = new Map<string, number>();

    beforeAll(async () => {
      identity = await idmux({ name: "v2-scrape-stealth" });
      if (!LOCAL) return;
      const fixture = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://fixture");
        res.setHeader("Content-Type", "text/html");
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
          res.end("<h1>gate-open</h1>");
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
    });

    testIf(STEALTH && LOCAL && !UNREACHABLE)(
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

    testIf(STEALTH && LOCAL && !UNREACHABLE)(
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

    testIf(STEALTH && LOCAL && !UNREACHABLE)(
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
