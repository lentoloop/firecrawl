import { createServer } from "node:http";
import { once } from "node:events";
import {
  ALLOW_TEST_SUITE_WEBSITE,
  describeIf,
  HAS_FIRE_ENGINE,
  HAS_PLAYWRIGHT,
  TEST_SELF_HOST,
} from "../lib";
import { idmux, type Identity, scrapeRaw, scrapeTimeout } from "./lib";

describeIf(TEST_SELF_HOST && ALLOW_TEST_SUITE_WEBSITE && !HAS_FIRE_ENGINE)(
  "Scrape redirects and unreachable sites",
  () => {
    const redirectBody = "<main><h1>Redirect response</h1></main>";
    let identity: Identity;
    let origin: string;
    let targetRequests = 0;
    const server = createServer((req, res) => {
      if (req.url === "/redirect" || req.url === "/empty-redirect") {
        res
          .writeHead(302, { Location: "/target", "Content-Type": "text/html" })
          .end(req.url === "/redirect" ? redirectBody : undefined);
      } else if (req.url === "/target") {
        targetRequests++;
        res
          .writeHead(200, { "Content-Type": "text/html" })
          .end("<main><h1>Redirect target</h1></main>");
      } else if (req.url === "/empty-page") {
        res.writeHead(200, { "Content-Type": "text/html" }).end();
      } else if (req.url === "/origin-594") {
        res
          .writeHead(594, "Connection Refused", {
            "Content-Type": "text/plain; charset=utf-8",
          })
          .end("Connection Refused");
      } else {
        res.writeHead(404).end();
      }
    });

    beforeAll(async () => {
      identity = await idmux({
        name: "scrape-redirects",
        concurrency: 1,
        credits: 100,
      });
      const listening = once(server, "listening");
      server.listen(0, "127.0.0.1");
      await listening;
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Missing redirect fixture address");
      }
      origin = `http://127.0.0.1:${address.port}`;
    });

    afterAll(() => server.close());

    it.each([
      {
        path: "/redirect",
        rawHtml: redirectBody,
        markdown: expect.stringContaining("Redirect response"),
      },
      { path: "/empty-redirect", rawHtml: "", markdown: "" },
    ])(
      "returns the 302 body from $path without visiting its target",
      async ({ path, rawHtml, markdown }) => {
        const url = origin + path;
        const requestsBeforeScrape = targetRequests;
        const response = await scrapeRaw(
          { url, formats: ["rawHtml", "markdown"], followRedirects: false },
          identity,
        );

        expect(response.statusCode, JSON.stringify(response.body)).toBe(200);
        expect(response.body, JSON.stringify(response.body)).toMatchObject({
          success: true,
          data: {
            rawHtml,
            markdown,
            metadata: {
              statusCode: 302,
              url,
              redirectLocation: origin + "/target",
            },
          },
        });
        expect(targetRequests).toBe(requestsBeforeScrape);
      },
      scrapeTimeout,
    );

    it.each([{ fastMode: false }, { fastMode: true }])(
      "follows redirects by default with fastMode=$fastMode",
      async ({ fastMode }) => {
        const requestsBeforeScrape = targetRequests;
        const response = await scrapeRaw(
          { url: origin + "/redirect", formats: ["rawHtml"], fastMode },
          identity,
        );

        expect(response.statusCode, JSON.stringify(response.body)).toBe(200);
        expect(response.body.data.metadata).toMatchObject({
          statusCode: 200,
          url: origin + "/target",
        });
        expect(response.body.data.metadata).not.toHaveProperty(
          "redirectLocation",
        );
        expect(response.body.data.rawHtml).toContain("Redirect target");
        expect(targetRequests).toBeGreaterThan(requestsBeforeScrape);
      },
      scrapeTimeout,
    );

    it(
      "rejects screenshots when redirects are disabled",
      async () => {
        const response = await scrapeRaw(
          {
            url: origin + "/redirect",
            formats: ["screenshot"],
            followRedirects: false,
          },
          identity,
        );

        expect(response.statusCode).toBe(400);
        expect(response.body.error).toMatch(/followRedirects.*screenshot/i);
      },
      scrapeTimeout,
    );

    it.each(["/", "/file.pdf", "/file.docx"])(
      "reports a refused connection to %s as an unreachable site",
      async path => {
        const closedServer = createServer();
        const listening = once(closedServer, "listening");
        closedServer.listen(0, "127.0.0.1");
        await listening;
        const address = closedServer.address();
        if (!address || typeof address === "string") {
          throw new Error("Missing refused-connection fixture address");
        }
        const closed = once(closedServer, "close");
        closedServer.close();
        await closed;

        const response = await scrapeRaw(
          {
            url: `http://127.0.0.1:${address.port}${path}`,
            formats: ["rawHtml"],
          },
          identity,
        );

        expect(response.statusCode, JSON.stringify(response.body)).toBe(502);
        expect(response.body).toMatchObject({
          success: false,
          code: "SCRAPE_SITE_UNREACHABLE",
          error: expect.stringContaining("connection refused"),
        });
      },
      scrapeTimeout,
    );

    (HAS_PLAYWRIGHT ? it : it.skip)(
      "preserves a reachable origin's HTTP 594 in a browser scrape",
      async () => {
        const url = origin + "/origin-594";
        const response = await scrapeRaw(
          { url, formats: ["rawHtml", "screenshot"] },
          identity,
        );

        expect(response.statusCode, JSON.stringify(response.body)).toBe(200);
        expect(response.body).toMatchObject({
          success: true,
          data: {
            rawHtml: expect.stringContaining("Connection Refused"),
            screenshot: expect.any(String),
            metadata: { statusCode: 594, url },
          },
        });
      },
      scrapeTimeout,
    );

    it(
      "keeps the existing all-engines-failed error for a reachable empty page",
      async () => {
        const response = await scrapeRaw(
          { url: origin + "/empty-page" },
          identity,
        );

        expect(response.statusCode, JSON.stringify(response.body)).toBe(500);
        expect(response.body).toMatchObject({
          success: false,
          code: "SCRAPE_ALL_ENGINES_FAILED",
        });
      },
      scrapeTimeout,
    );
  },
);
