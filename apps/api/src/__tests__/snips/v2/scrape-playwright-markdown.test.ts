import { once } from "node:events";
import { createServer } from "node:http";
import { config } from "../../../config";
import {
  describeIf,
  HAS_FIRE_ENGINE,
  HAS_PLAYWRIGHT,
  HAS_PROXY,
  testIf,
  TEST_SELF_HOST,
} from "../lib";
import { idmux, type Identity, scrapeRaw, scrapeTimeout } from "./lib";

describeIf(TEST_SELF_HOST && HAS_PLAYWRIGHT && !HAS_FIRE_ENGINE && !HAS_PROXY)(
  "Playwright Markdown negotiation",
  () => {
    const markdown = "# Published Markdown\r\n\r\nOriginal source.\r\n";
    const etag = 'W/"negotiated-markdown"';
    const callerAccept = "text/x-markdown";
    const requests: {
      path: string | undefined;
      accept: string | undefined;
      acceptValues: string[] | undefined;
      fixtureHeader: string | string[] | undefined;
    }[] = [];
    const server = createServer((req, res) => {
      requests.push({
        path: req.url,
        accept: req.headers.accept,
        acceptValues: req.headersDistinct.accept,
        fixtureHeader: req.headers["x-fixture-header"],
      });
      if (req.url === "/style.css") {
        res.setHeader("Content-Type", "text/css");
        res.end("body { color: black; }");
        return;
      }
      const prefersMarkdown =
        req.headers.accept?.split(",")[0].trim() === "text/markdown";
      const acceptsCallerMarkdown =
        req.url?.startsWith("/caller-") && req.headers.accept === callerAccept;
      if (
        (req.url === "/negotiated" && prefersMarkdown) ||
        req.url === "/always-markdown" ||
        acceptsCallerMarkdown
      ) {
        res
          .writeHead(200, {
            "Content-Type": `${acceptsCallerMarkdown ? callerAccept : "text/markdown"}; charset=utf-8`,
            ETag: etag,
            Vary: "Accept",
          })
          .end(markdown);
        return;
      }
      res
        .writeHead(200, { "Content-Type": "text/html", Vary: "Accept" })
        .end(
          '<!doctype html><link rel="stylesheet" href="/style.css"><main><h1>HTML fallback</h1></main>',
        );
    });
    let identity: Identity;
    let origin: string;

    beforeAll(async () => {
      identity = await idmux({
        name: "scrape-playwright-markdown",
        concurrency: 1,
        credits: 100,
      });
      const listening = once(server, "listening");
      server.listen(Number(process.env.TEST_ACTIONS_PORT ?? 0), "127.0.0.1");
      await listening;
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Missing Markdown fixture address");
      }
      origin = `http://127.0.0.1:${address.port}`;
    });

    afterAll(() => server.close());

    it.each(["/negotiated", "/always-markdown"])(
      "returns raw Markdown and its ETag from one navigation to %s",
      async path => {
        const response = await scrapeRaw(
          {
            url: origin + path,
            waitFor: "body",
            formats: [
              { type: "markdown", sourcePreference: ["markdown-direct"] },
            ],
          },
          identity,
        );

        expect(response.statusCode, JSON.stringify(response.body)).toBe(200);
        expect(response.body.data).toMatchObject({
          markdown,
          metadata: { etag, markdownSource: "markdown-direct" },
        });
        expect(requests.filter(request => request.path === path)).toHaveLength(
          1,
        );
      },
      scrapeTimeout,
    );

    for (const proxy of ["basic", "stealth"] as const) {
      testIf(proxy === "basic" || config.PLAYWRIGHT_STEALTH)(
        `honors a mixed-case caller Accept on one ${proxy} document request`,
        async () => {
          const path = `/caller-${proxy}`;
          const response = await scrapeRaw(
            {
              url: origin + path,
              proxy,
              ...(proxy === "stealth" && {
                location: { country: "JP", languages: ["ja-JP", "en-US"] },
              }),
              headers: {
                aCcEpT: callerAccept,
                "X-Fixture-Header": "preserved",
              },
              waitFor: "body",
              formats: [
                { type: "markdown", sourcePreference: ["markdown-direct"] },
              ],
            },
            identity,
          );
          const documentRequests = requests.filter(
            request => request.path === path,
          );

          expect(
            response.statusCode,
            JSON.stringify({
              body: response.body,
              documentRequests,
            }),
          ).toBe(200);
          expect(response.body.data).toMatchObject({
            markdown,
            metadata: {
              etag,
              markdownSource: "markdown-direct",
              proxyUsed: proxy,
            },
          });
          expect(documentRequests).toMatchObject([
            { acceptValues: [callerAccept], fixtureHeader: "preserved" },
          ]);
        },
        scrapeTimeout,
      );
    }

    it(
      "returns 422 when HTML conversion is disallowed on an HTML-only page",
      async () => {
        const response = await scrapeRaw(
          {
            url: origin + "/html-only",
            waitFor: "body",
            formats: [
              { type: "markdown", sourcePreference: ["markdown-direct"] },
            ],
          },
          identity,
        );

        expect(response.statusCode).toBe(422);
        expect(response.body).toMatchObject({
          success: false,
          code: "SCRAPE_MARKDOWN_NOT_AVAILABLE",
        });
      },
      scrapeTimeout,
    );

    it.each(["generated", "caller"])(
      "keeps the browser's subresource Accept with a %s document Accept",
      async source => {
        requests.length = 0;
        const path = `/html-fallback-${source}`;
        const response = await scrapeRaw(
          {
            url: origin + path,
            ...(source === "caller" && { headers: { aCcEpT: callerAccept } }),
            waitFor: "body",
            formats: [
              {
                type: "markdown",
                sourcePreference: ["markdown-direct", "html-conversion"],
              },
            ],
          },
          identity,
        );

        expect(response.statusCode).toBe(200);
        expect(response.body.data).toMatchObject({
          markdown: expect.stringContaining("HTML fallback"),
          metadata: { markdownSource: "html-conversion" },
        });
        expect(requests.filter(request => request.path === path)).toMatchObject(
          [
            {
              path,
              accept:
                source === "caller"
                  ? callerAccept
                  : expect.stringMatching(/^text\/markdown,/),
            },
          ],
        );
        expect(
          requests.filter(request => request.path === "/style.css"),
        ).toMatchObject([
          { path: "/style.css", accept: expect.stringMatching(/^text\/css,/) },
        ]);
      },
      scrapeTimeout,
    );
  },
);
