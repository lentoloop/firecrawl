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
    const plainText = "Plain destination & a_b <sample>";
    const escapedText = "Plain destination &amp; a_b &lt;sample&gt;";
    const multilineText = "First line\r\nSecond line\r\n";
    const server = http.createServer((req, res) => {
      if (req.url === "/plain" || req.url === "/multiline") {
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end(req.url === "/plain" ? plainText : multilineText);
        return;
      }
      if (req.url === "/none") {
        res.writeHead(204).end();
        return;
      }
      if (req.url === "/download") {
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Disposition", "attachment; filename=test.txt");
        res.end("Download");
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
          <h1 id="top">Welcome</h1>
          <input id="name" autofocus>
          <button id="submit">Submit</button>
          <p id="message">Waiting for input</p>
          <button class="item">One</button><button class="item">Two</button>
          <a href="/gone">Missing page</a>
          <a href="/plain">Plain text</a>
          <a id="none" href="/none">No content</a>
          <a id="download" href="/download">Download</a>
          <a id="hash" href="#top">Back</a>
          <div id="list" style="width:120px;height:40px;overflow:auto">
            <div style="width:1000px;height:400px">Scrollable content</div>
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
      "scrolls horizontally by pixels and viewport, repeats gestures and reaches the end",
      async () => {
        const position = {
          type: "executeJavascript" as const,
          script: `const list = document.querySelector("#list");
            [list.scrollLeft, list.scrollTop]`,
        };
        const result = await scrape(
          {
            url,
            actions: [
              {
                type: "scroll",
                selector: "#list",
                direction: "right",
                amount: 30,
                maxScrolls: 3,
              },
              position,
              {
                type: "scroll",
                selector: "#list",
                direction: "right",
                amount: "viewport",
              },
              position,
              {
                type: "scroll",
                selector: "#list",
                direction: "left",
                amount: "max",
              },
              position,
              {
                type: "scroll",
                selector: "#list",
                amount: "max",
                maxScrolls: 4,
              },
              position,
              {
                type: "executeJavascript",
                script: 'document.body.style.width = "4000px"',
              },
              { type: "scroll", direction: "right", amount: 50, maxScrolls: 2 },
              { type: "executeJavascript", script: "scrollX" },
            ],
          },
          identity,
        );
        const values = result.actions?.javascriptReturns?.map(
          entry => entry.value,
        );
        expect(values?.slice(0, 4)).toEqual([
          [90, 0],
          [210, 0],
          [0, 0],
          [0, 360],
        ]);
        expect(values?.at(-1)).toBe(100);
      },
      scrapeTimeout,
    );

    it(
      "captures screenshot actions with a selector, document clip and optional animation settling",
      async () => {
        const result = await scrape(
          {
            url,
            actions: [
              {
                type: "executeJavascript",
                script: `const element = document.querySelector("#list");
                  element.style.position = "absolute";
                  element.style.top = "1000px";
                  element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 3600000, fill: "forwards" });
                  null;`,
              },
              {
                type: "screenshot",
                clip: { x: 0, y: 1000, width: 80, height: 24 },
                format: "webp",
                quality: 80,
                settleAnimations: false,
              },
              {
                type: "executeJavascript",
                script: "document.getAnimations()[0]?.playState",
              },
              {
                type: "screenshot",
                selector: "#list",
                format: "png",
                quality: 80,
              },
              {
                type: "executeJavascript",
                script: "document.getAnimations()[0]?.playState",
              },
            ],
          },
          identity,
        );
        const [webp, png] = result.actions?.screenshots ?? [];
        const webpPrefix = "data:image/webp;base64,";
        const pngPrefix = "data:image/png;base64,";
        expect(webp.startsWith(webpPrefix)).toBe(true);
        const webpBytes = Buffer.from(webp.slice(webpPrefix.length), "base64");
        expect(webpBytes.toString("ascii", 8, 12)).toBe("WEBP");
        const webpChunk = webpBytes.toString("ascii", 12, 16);
        if (webpChunk === "VP8X") {
          expect(webpBytes.readUIntLE(24, 3) + 1).toBe(80);
          expect(webpBytes.readUIntLE(27, 3) + 1).toBe(24);
        } else {
          expect(webpChunk).toBe("VP8 ");
          expect(webpBytes.readUInt16LE(26) & 0x3fff).toBe(80);
          expect(webpBytes.readUInt16LE(28) & 0x3fff).toBe(24);
        }
        expect(png.startsWith(pngPrefix)).toBe(true);
        const pngBytes = Buffer.from(png.slice(pngPrefix.length), "base64");
        expect(pngBytes.readUInt32BE(16)).toBe(120);
        expect(pngBytes.readUInt32BE(20)).toBe(40);
        expect(result.actions?.javascriptReturns?.slice(1)).toEqual([
          { type: "string", value: "running" },
          { type: "string", value: "finished" },
        ]);
      },
      scrapeTimeout,
    );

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

    it.each([
      {
        name: "preserves script completion values alongside explicit async returns",
        scripts: [
          "const a=40; a+2",
          "/* return */ const b=40; b+2",
          "const c=[40].map(x=>{return x+2}); c[0]",
          "return await Promise.resolve(42)",
        ],
      },
      {
        name: "preserves awaited values with semicolons and trailing comments",
        scripts: [
          "await Promise.resolve(42)",
          "await Promise.resolve(42);",
          "await Promise.resolve(42); // ok",
          "await Promise.resolve(42); /* ok */",
          "return await Promise.resolve(42); // ok",
        ],
      },
      {
        name: "handles parenthesized await expressions and statement lists",
        scripts: [
          "await(Promise.resolve(42)); // ok",
          "const x = await Promise.resolve(40); x + 2; // ok",
          "if (true) { await Promise.resolve(42) }",
        ],
      },
      {
        name: "keeps classic semantics for a script that names a variable await",
        scripts: [
          "const await=40; await + 2;",
          "var await = 40; await * 1 + 2",
        ],
      },
      {
        name: "resolves a promise returned after top-level await",
        scripts: ["await Promise.resolve(40); Promise.resolve(42)"],
      },
      {
        name: "runs scripts on pages whose CSP forbids eval",
        path: "/csp",
        scripts: [
          "const a=40; a+2",
          "return await Promise.resolve(42)",
          "await Promise.resolve(42); // ok",
        ],
      },
    ])(
      "$name",
      async ({ scripts, path = "/" }) => {
        const result = await scrape(
          {
            url: new URL(path, url).href,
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
        html: "Missing destination",
        statusCode: 404,
        contentType: "text/html",
      },
      {
        path: "/plain",
        selector: "pre",
        text: plainText,
        html: escapedText,
        statusCode: 200,
        contentType: "text/plain",
      },
    ])(
      "reports the captured page's metadata after clicking through to $path",
      async ({ path, selector, text, html, statusCode, contentType }) => {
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
          { url: destination, html: expect.stringContaining(html) },
        ]);
        if (contentType === "text/plain") {
          expect(result.markdown).toBe(text);
        } else {
          expect(result.markdown).toContain(text);
        }
        expect(result.metadata).toMatchObject({
          url: destination,
          statusCode,
          contentType: expect.stringContaining(contentType),
        });
      },
      scrapeTimeout,
    );

    it(
      "returns the same raw plain text with and without a scrape action",
      async () => {
        const plainUrl = new URL("/plain", url).href;
        const baseline = await scrape(
          { url: plainUrl, waitFor: 100 },
          identity,
        );
        expect(baseline.markdown).toBe(plainText);

        const result = await scrape(
          { url: plainUrl, actions: [{ type: "scrape" }] },
          identity,
        );
        expect(result.actions?.scrapes).toEqual([
          { url: plainUrl, html: expect.stringContaining(escapedText) },
        ]);
        expect(result.markdown).toBe(plainText);
      },
      scrapeTimeout,
    );

    it(
      "keeps original line endings when actions leave plain text unchanged",
      async () => {
        const result = await scrape(
          {
            url: new URL("/multiline", url).href,
            actions: [{ type: "scrape" }],
          },
          identity,
        );
        expect(result.markdown).toBe(multilineText);
      },
      scrapeTimeout,
    );

    it(
      "uses the final plain text after a DOM edit and keeps the HTML snapshot",
      async () => {
        const result = await scrape(
          {
            url: new URL("/plain", url).href,
            actions: [
              {
                type: "executeJavascript",
                script:
                  'document.querySelector("pre").textContent = "New & improved"',
              },
              { type: "scrape" },
            ],
          },
          identity,
        );
        expect(result.actions?.scrapes?.[0].html).toContain(
          "New &amp; improved",
        );
        expect(result.markdown).toBe("New & improved");
      },
      scrapeTimeout,
    );

    it(
      "serializes Date and URL values the same way in every script mode",
      async () => {
        const scripts = [
          "({v:new Date(0),n:42,u:new URL('http://example.com/a')})",
          "await Promise.resolve({v:new Date(0),n:42,u:new URL('http://example.com/a')})",
          "return await Promise.resolve({v:new Date(0),n:42,u:new URL('http://example.com/a')})",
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
        const returns = result.actions?.javascriptReturns ?? [];
        expect(returns).toHaveLength(3);
        expect(returns[0]).toMatchObject({
          value: { v: "1970-01-01T00:00:00.000Z", n: 42 },
        });
        expect(returns[1]).toEqual(returns[0]);
        expect(returns[2]).toEqual(returns[0]);
      },
      scrapeTimeout,
    );

    it(
      "keeps line breaks from a multiline innerText edit on a plain-text page",
      async () => {
        const result = await scrape(
          {
            url: new URL("/plain", url).href,
            actions: [
              {
                type: "executeJavascript",
                script:
                  "const el=document.querySelector('pre'); el.innerText = 'First line\\nSecond line'; el.innerText",
              },
              { type: "scrape" },
            ],
          },
          identity,
        );
        expect(result.markdown).toBe("First line\nSecond line");
      },
      scrapeTimeout,
    );

    it.each(["#none", "#download"])(
      "retains the original document metadata after %s and a fragment click",
      async selector => {
        const result = await scrape(
          {
            url,
            actions: [
              { type: "click", selector },
              { type: "wait", milliseconds: 200 },
              { type: "click", selector: "#hash" },
              { type: "wait", milliseconds: 200 },
              { type: "scrape" },
            ],
          },
          identity,
        );
        expect(result.markdown).toContain("Welcome");
        expect(result.metadata).toMatchObject({
          url: new URL("#top", url).href,
          statusCode: 200,
          contentType: expect.stringContaining("text/html"),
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
