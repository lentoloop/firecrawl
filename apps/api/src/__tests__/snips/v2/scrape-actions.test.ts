import http from "node:http";
import {
  describeIf,
  HAS_FIRE_ENGINE,
  HAS_PLAYWRIGHT,
  HAS_PROXY,
  TEST_SELF_HOST,
} from "../lib";
import { idmux, type Identity, scrape, scrapeRaw, scrapeTimeout } from "./lib";

describeIf(TEST_SELF_HOST && HAS_PLAYWRIGHT && !HAS_FIRE_ENGINE && !HAS_PROXY)(
  "Playwright scrape actions",
  () => {
    let identity: Identity;
    let url: string;
    const server = http.createServer((req, res) => {
      if (req.url === "/plain") {
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("Plain destination");
        return;
      }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      if (req.url === "/csp") {
        // A strict policy without 'unsafe-eval', as many production sites use.
        res.setHeader("Content-Security-Policy", "script-src 'self'");
        res.end('<h1 id="csp">Strict CSP</h1>');
        return;
      }
      if (req.url === "/gone") {
        res.statusCode = 404;
        res.end('<h1 id="gone">Missing destination</h1>');
        return;
      }
      res.end(`<!doctype html>
        <main>
          <h1>Action test</h1>
          <input id="name" autofocus>
          <button id="submit">Submit</button>
          <p id="message">Waiting for input</p>
          <button class="item">One</button><button class="item">Two</button>
          <a href="/gone">Missing page</a>
          <a href="/plain">Plain text</a>
          <div id="list" style="height:40px;overflow:auto">
            <div style="height:400px">Scrollable content</div>
          </div>
        </main>
        <script>
          document.querySelector("#submit").onclick = () => {
            const message = document.querySelector("#message");
            setTimeout(() => {
              message.textContent = "Hello " + document.querySelector("#name").value;
              message.id = "ready";
            }, 100);
          };
          for (const item of document.querySelectorAll(".item")) {
            item.onclick = () => item.classList.add("selected");
          }
        </script>`);
    });

    beforeAll(async () => {
      identity = await idmux({
        name: "scrape-actions",
        concurrency: 1,
        credits: 100,
      });
      await new Promise<void>(resolve => {
        server.listen(
          Number(process.env.TEST_ACTIONS_PORT ?? 0),
          "127.0.0.1",
          resolve,
        );
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Missing actions fixture address");
      }
      url = `http://127.0.0.1:${address.port}/`;
    });

    afterAll(() => server.close());

    it(
      "captures intermediate HTML in order and derives markdown from the final DOM",
      async () => {
        const result = await scrape(
          {
            url,
            actions: [
              { type: "scrape" },
              { type: "write", text: "Ada" },
              { type: "click", selector: "#submit" },
              { type: "wait", selector: "#ready" },
              { type: "scrape" },
            ],
          },
          identity,
        );

        expect(result.markdown).toContain("Hello Ada");
        expect(result.actions?.scrapes).toEqual([
          { url, html: expect.stringContaining("Waiting for input") },
          { url, html: expect.stringContaining("Hello Ada") },
        ]);
      },
      scrapeTimeout,
    );

    it(
      "presses keys, clicks all matches, scrolls a container and returns JavaScript values",
      async () => {
        const result = await scrape(
          {
            url,
            actions: [
              { type: "press", key: "Tab" },
              {
                type: "executeJavascript",
                script: "document.activeElement.id",
              },
              { type: "click", selector: ".item", all: true },
              { type: "scroll", selector: "#list", direction: "down" },
              { type: "wait", milliseconds: 50 },
              {
                type: "executeJavascript",
                script: `return {
                  count: document.querySelectorAll('.selected').length,
                  scrolled: document.querySelector('#list').scrollTop > 0
                }`,
              },
              { type: "scroll", selector: "#list", direction: "up" },
              {
                type: "executeJavascript",
                script: `(async () => {
                  return document.querySelector('#list').scrollTop
                })()`,
              },
            ],
          },
          identity,
        );

        expect(result.actions?.javascriptReturns).toEqual([
          { type: "string", value: "submit" },
          { type: "object", value: { count: 2, scrolled: true } },
          { type: "number", value: 0 },
        ]);
      },
      scrapeTimeout,
    );

    it(
      "continues to scrape when click all has no matches",
      async () => {
        const result = await scrape(
          {
            url,
            actions: [
              { type: "click", selector: ".optional", all: true },
              { type: "scrape" },
            ],
          },
          identity,
        );

        expect(result.actions?.scrapes).toEqual([
          { url, html: expect.stringContaining("Waiting for input") },
        ]);
      },
      scrapeTimeout,
    );

    it(
      "preserves script completion values alongside explicit async returns",
      async () => {
        const scripts = [
          "const a=40; a+2",
          "/* return */ const b=40; b+2",
          "const c=[40].map(x=>{return x+2}); c[0]",
          "return await Promise.resolve(42)",
        ];
        const result = await scrape(
          {
            url,
            actions: scripts.map(script => ({
              type: "executeJavascript" as const,
              script,
            })),
          },
          identity,
        );

        expect(result.actions?.javascriptReturns).toEqual(
          scripts.map(() => ({ type: "number", value: 42 })),
        );
      },
      scrapeTimeout,
    );

    it(
      "runs scripts on pages whose CSP forbids eval",
      async () => {
        const scripts = [
          "const a=40; a+2",
          "return await Promise.resolve(42)",
        ];
        const result = await scrape(
          {
            url: new URL("/csp", url).href,
            actions: scripts.map(script => ({
              type: "executeJavascript" as const,
              script,
            })),
          },
          identity,
        );

        expect(result.actions?.javascriptReturns).toEqual(
          scripts.map(() => ({ type: "number", value: 42 })),
        );
      },
      scrapeTimeout,
    );

    it.each([
      {
        path: "/gone",
        selector: "#gone",
        text: "Missing destination",
        statusCode: 404,
        contentType: "text/html",
      },
      {
        path: "/plain",
        selector: "pre",
        text: "Plain destination",
        statusCode: 200,
        contentType: "text/plain",
      },
    ])(
      "reports the captured page's metadata after clicking through to $path",
      async ({ path, selector, text, statusCode, contentType }) => {
        const result = await scrape(
          {
            url,
            actions: [
              { type: "click", selector: `a[href="${path}"]` },
              { type: "wait", selector },
              { type: "scrape" },
            ],
          },
          identity,
        );

        const destination = new URL(path, url).href;
        expect(result.actions?.scrapes).toEqual([
          { url: destination, html: expect.stringContaining(text) },
        ]);
        expect(result.markdown).toContain(text);
        expect(result.metadata).toMatchObject({
          url: destination,
          statusCode,
          contentType: expect.stringContaining(contentType),
        });
      },
      scrapeTimeout,
    );

    it(
      "returns image and PDF data URLs and restores the viewport between actions",
      async () => {
        const result = await scrape(
          {
            url,
            actions: [
              { type: "executeJavascript", script: "innerWidth" },
              {
                type: "screenshot",
                viewport: { width: 480, height: 320 },
                quality: 80,
                fullPage: true,
              },
              { type: "executeJavascript", script: "innerWidth" },
              { type: "pdf", landscape: true, format: "A4", scale: 0.8 },
            ],
          },
          identity,
        );

        const actions = result.actions!;
        expect(actions.screenshots?.[0]).toMatch(
          /^data:image\/jpeg;base64,\/9j\//,
        );
        expect(actions.pdfs?.[0]).toMatch(
          /^data:application\/pdf;base64,JVBER/,
        );
        expect(actions.javascriptReturns?.[0]?.value).toBeGreaterThan(480);
        expect(actions.javascriptReturns?.[1]).toEqual(
          actions.javascriptReturns?.[0],
        );
        expect(result.screenshot).toBeUndefined();
      },
      scrapeTimeout,
    );

    it(
      "reports a missing click target as an action error",
      async () => {
        const response = await scrapeRaw(
          { url, actions: [{ type: "click", selector: "#missing" }] },
          identity,
        );

        expect(response.body).toMatchObject({
          success: false,
          code: "SCRAPE_ACTION_ERROR",
          error: expect.stringContaining("click"),
        });
      },
      scrapeTimeout,
    );
  },
);
