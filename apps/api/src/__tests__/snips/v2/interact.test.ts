import { z } from "zod";
import express from "express";
import request from "supertest";
import { coreParts, defaultModules, openAuth } from "../../../service";
import { testService, withService } from "../../../service/testing";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { config } from "../../../config";
import {
  describeIf,
  HAS_PLAYWRIGHT,
  HAS_PROXY,
  TEST_SELF_HOST,
  itIf,
} from "../lib";
import {
  idmux,
  scrape,
  scrapeInteractRaw,
  scrapeStopInteractiveBrowserRaw,
  scrapeTimeout,
} from "./lib";
import type { Identity } from "./lib";

function paddedTitle(size: number, padding = "x") {
  const start = "page.title()/*";
  return start + padding.repeat(size - start.length - 2) + "*/";
}

async function counts() {
  const response = await fetch(
    new URL("health", config.PLAYWRIGHT_MICROSERVICE_URL),
  );
  return z
    .object({ browserContexts: z.number(), activeSessions: z.number() })
    .parse(await response.json());
}

// The harness uses a single open-auth team. Mount the same router with
// a different authenticated team or a local model, sharing the slot Redis.
async function asTeam(
  team: string,
  test: (app: express.Express) => Promise<void>,
) {
  // Use the providers imported by Vitest so they see this fixture's config.
  // The lazy CommonJS loader would read a separate config instance.
  const { coreLlmProviders } = await import("../../../lib/generic-ai.js");
  const parts = coreParts();
  const service = testService(
    defaultModules(),
    {
      ...parts,
      core: { ...parts.core, llmProviders: coreLlmProviders },
    },
    {
      auth: openAuth(team),
    },
  );
  await withService(service, async () => {
    const { v2Router } = await import("../../../routes/v2.js");
    await test(express().use(express.json()).use("/v2", v2Router));
  });
}

describeIf(TEST_SELF_HOST && HAS_PLAYWRIGHT && !HAS_PROXY)(
  "scrape Interact",
  () => {
    let identity: Identity;
    let url: string;
    const jobs = new Set<string>();
    let plan = "";
    let modelInput = "";
    let modelDelayMs = 0;
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/interact/")) {
        // A service or proxy may reject the body before returning JSON.
        res.writeHead(413, { "Content-Type": "text/html" });
        res.end("<h1>Payload Too Large</h1>");
        return;
      }
      if (req.url === "/v1/chat/completions") {
        modelInput = "";
        req
          .setEncoding("utf8")
          .on("data", chunk => {
            modelInput += chunk;
          })
          .on("end", () => {
            res.setHeader("Content-Type", "application/json");
            const respond = (body: string) => {
              const timer = setTimeout(() => res.end(body), modelDelayMs);
              res.once("close", () => clearTimeout(timer));
            };
            respond(
              JSON.stringify({
                id: "local",
                created: 1,
                model: "o3-mini",
                object: "chat.completion",
                choices: [
                  {
                    index: 0,
                    finish_reason: "stop",
                    message: {
                      role: "assistant",
                      content: plan,
                    },
                  },
                ],
                usage: {
                  prompt_tokens: 1,
                  completion_tokens: 1,
                  total_tokens: 2,
                },
              }),
            );
          });
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end(`<!doctype html><title>Order</title><main>
      <input id="item"><button id="submit">Order</button><p>Pending</p>
      <script>document.querySelector('button').onclick = () => {
        document.querySelector('p').textContent = 'Ordered ' + document.querySelector('input').value
      }</script></main>`);
    });

    beforeAll(async () => {
      identity = await idmux({ name: "interact", credits: 100 });
      await new Promise<void>(resolve => {
        server.listen(
          Number(process.env.TEST_ACTIONS_PORT ?? 0),
          "127.0.0.1",
          resolve,
        );
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Missing fixture");
      }
      url = `http://127.0.0.1:${address.port}/`;
    });
    afterAll(() => server.close());
    afterEach(async () => {
      for (const id of jobs) {
        await stop(id);
      }
      jobs.clear();
    });

    async function create() {
      const doc = await scrape({ url }, identity);
      const id = doc.metadata.scrapeId!;
      expect(id).toBeTruthy();
      jobs.add(id);
      return id;
    }
    function run(id: string, code: string, timeout = 30) {
      return scrapeInteractRaw(
        id,
        { code, language: "node", origin: "snips", timeout },
        identity,
      );
    }
    function stop(id: string) {
      return scrapeStopInteractiveBrowserRaw(id, identity);
    }
    it(
      "hides another team's scrape and active browser for both verbs",
      async () => {
        const id = await create();
        const path = `/v2/scrape/${id}/interact`;
        await asTeam("team-b", async app => {
          const hidden = await request(app)
            .post(path)
            .send({ code: "page.url()" });
          expect(hidden.status).toBe(404);
          expect(hidden.body).toEqual({
            success: false,
            error: "Session not found.",
          });
          expect((await run(id, "page.title()")).status).toBe(200);
          expect(
            (await request(app).post(path).send({ code: "page.title()" })).body,
          ).toEqual(hidden.body);
          expect((await request(app).delete(path)).body).toEqual(hidden.body);
        });
        expect((await run(id, "page.title()")).body.result).toBe("Order");
      },
      scrapeTimeout,
    );

    async function withModel(test: (app: express.Express) => Promise<void>) {
      const original = { ...config };
      try {
        Object.assign(config, {
          OPENAI_BASE_URL: url + "v1",
          OPENAI_API_KEY: "fixture",
          MODEL_NAME: "o3-mini",
          OLLAMA_BASE_URL: undefined,
        });
        await asTeam(identity.teamId, test);
      } finally {
        modelInput = "";
        modelDelayMs = 0;
        Object.assign(config, {
          OPENAI_BASE_URL: original.OPENAI_BASE_URL,
          OPENAI_API_KEY: original.OPENAI_API_KEY,
          MODEL_NAME: original.MODEL_NAME,
          OLLAMA_BASE_URL: original.OLLAMA_BASE_URL,
        });
      }
    }

    it(
      "uses structured model actions on the live page and rejects invalid plans",
      async () => {
        const id = await create();
        const path = `/v2/scrape/${id}/interact`;
        await withModel(async app => {
          plan = JSON.stringify({
            actions: [
              { method: "fill", args: ["#item", "cocoa"] },
              { method: "click", args: ["#submit"] },
              { method: "content", args: [] },
            ],
          });
          const response = await request(app)
            .post(path)
            .send({ prompt: "Order cocoa" });
          expect(response.status, response.body.error).toBe(200);
          expect(response.body.result).toContain("Ordered cocoa");
          expect(response.body.output).toBe(response.body.result);
          expect(modelInput).toContain("Order cocoa");
          expect(modelInput).toContain("submit");
          expect(JSON.parse(modelInput).response_format.type).toBe(
            "json_schema",
          );
          plan = JSON.stringify({
            actions: [
              { method: "goto", args: [url] },
              { method: "close", args: [] },
            ],
          });
          expect(
            (await request(app).post(path).send({ prompt: "Bad plan" })).status,
          ).toBe(502);
        });
        expect((await run(id, "page.content()")).body.result).toContain(
          "Ordered cocoa",
        );
      },
      scrapeTimeout,
    );

    it(
      "reuses typed state on click and frees its context on DELETE",
      async () => {
        const id = await create();
        const before = await counts();
        const typed = await run(id, 'await page.type("#item", "tea")');
        expect(typed.status).toBe(200);
        expect(typed.body).toMatchObject({
          success: true,
          exitCode: 0,
          killed: false,
          truncated: false,
          stdout: "",
          stderr: "",
        });
        const clicked = await run(
          id,
          'await page.click("#submit"); await page.content()',
        );
        expect(clicked.status).toBe(200);
        expect(clicked.body.result).toContain("<p>Ordered tea</p>");
        expect(clicked.body).not.toHaveProperty("output");
        expect(await counts()).toMatchObject({
          browserContexts: before.browserContexts + 1,
          activeSessions: 1,
        });
        const closed = await stop(id);
        expect(closed.status).toBe(200);
        expect(closed.body).toMatchObject({
          success: true,
          status: "destroyed",
          creditsBilled: 0,
          sessionDurationMs: expect.any(Number),
        });
        expect(await counts()).toMatchObject(before);
        expect((await run(id, "page.url()")).status).toBe(410);
        expect((await stop(id)).status).toBe(404);
        expect((await run(id, "page.title()")).status).toBe(410);
        expect((await run(randomUUID(), "page.title()")).status).toBe(404);
      },
      scrapeTimeout,
    );

    it.each([
      { size: 64_001, padding: "x" },
      { size: 100_000, padding: "x" },
      { size: 40_000, padding: "茶" },
      { size: 100_000, padding: "茶" },
      { size: 100_000, padding: "🍵" },
    ])(
      "runs $size characters of code padded with $padding",
      async ({ size, padding }) => {
        const id = await create();
        const response = await run(id, paddedTitle(size, padding));
        expect(response.status, response.body.error).toBe(200);
        expect(response.body.result).toBe("Order");
      },
      scrapeTimeout,
    );

    it(
      "reports the 100,000-character limit before trimming code",
      async () => {
        const id = await create();
        for (const code of [
          paddedTitle(100_001),
          paddedTitle(100_001, "🍵"),
          "page.title()".padEnd(100_001),
        ]) {
          const response = await run(id, code);
          expect.soft(response.status).toBe(400);
          expect.soft(response.body.error).toMatch(/100,?000 characters/i);
        }
      },
      scrapeTimeout,
    );

    it(
      "reports a non-JSON Playwright body-size rejection as 413",
      async () => {
        const id = await create();
        const original = config.PLAYWRIGHT_MICROSERVICE_URL;
        try {
          config.PLAYWRIGHT_MICROSERVICE_URL = url + "scrape";
          await asTeam(identity.teamId, async app => {
            const response = await request(app)
              .post(`/v2/scrape/${id}/interact`)
              .send({ code: "page.title()" });
            expect(response.status, response.body.error).toBe(413);
            expect(response.body.success).toBe(false);
            expect(response.body.error).toMatch(/too large/i);
          });
        } finally {
          config.PLAYWRIGHT_MICROSERVICE_URL = original;
        }
      },
      scrapeTimeout,
    );

    it(
      "runs literal page calls, keyboard operations and both forms of page evaluation",
      async () => {
        const id = await create();
        const result = await run(
          id,
          `
      await page.goto("${url}?new");
      await page.waitForSelector("#item");
      await page.fill("#item", "oat");
      await page.press("#item", "End");
      await page.keyboard.press("s");
      await page.waitForTimeout(10);
      await page.evaluate("document.title = 'Cart'");
      await page.evaluate(() => { return { item: document.querySelector('input').value } });
    `,
        );
        expect(result.status).toBe(200);
        expect(JSON.parse(result.body.result)).toEqual({ item: "oats" });
        expect((await run(id, "page.title()")).body.result).toBe("Cart");
        expect((await run(id, "page.url()")).body.result).toBe(url + "?new");
        expect((await run(id, "page.screenshot()")).body.result).toMatch(
          /^data:image\/png;base64,/,
        );
      },
      scrapeTimeout,
    );

    it(
      "rejects entire unsupported programs, languages and malformed SDK requests before execution",
      async () => {
        const id = await create();
        for (const code of [
          "const title = await page.title()",
          "while (true) {}",
          "require('fs')",
          "page.close()",
          "page['click']('#submit')",
          "page.click(String('#submit'))",
          "page.click(",
          "page.evaluate(() => document.title = 'Changed'); process.exit()",
        ]) {
          const response = await run(id, code);
          expect(response.status).toBe(400);
          expect(response.body.error).toMatch(
            /page\.goto.*page\.click.*page\.screenshot/,
          );
        }
        for (const language of ["python", "bash"] as const) {
          const response = await scrapeInteractRaw(
            id,
            { code: "page.title()", language },
            identity,
          );
          expect(response.status).toBe(400);
          expect(response.body.error).toContain("not supported on self-hosted");
        }
        for (const body of [
          {},
          { code: "  " },
          { code: "page.title()", prompt: "click" },
          { code: "page.title()", timeout: 301 },
        ]) {
          expect((await scrapeInteractRaw(id, body, identity)).status).toBe(
            400,
          );
        }
        expect((await counts()).activeSessions).toBe(0);
        expect((await run(id, "page.title()")).body.result).toBe("Order");
      },
      scrapeTimeout,
    );

    it(
      "rejects overlapping requests without interleaving",
      async () => {
        const id = await create();
        const code =
          'await page.waitForTimeout(400); await page.type("#item","x"); await page.evaluate(() => document.querySelector("input").value)';
        const pair = await Promise.all([run(id, code), run(id, code)]);
        expect(pair.map(r => r.status).sort((a, b) => a - b)).toEqual([
          200, 409,
        ]);
        expect(pair.find(r => r.status === 200)?.body.result).toBe("x");
      },
      scrapeTimeout,
    );

    it(
      "rejects non-HTTP navigation even with local fixtures enabled",
      async () => {
        const id = await create();
        expect((await run(id, "page.title()")).status).toBe(200);
        const blocked = await run(id, "page.goto('file:///forbidden')");
        expect(blocked.status).toBe(400);
        expect(blocked.body.error).toMatch(/blocked|insecure/i);
      },
      scrapeTimeout,
    );

    it(
      "cancels timed-out actions and releases the context",
      async () => {
        const id = await create();
        expect((await run(id, "page.title()")).status).toBe(200);
        const response = await run(id, "page.waitForTimeout(3000)", 1);
        expect(response.status).toBe(408);
        expect(await counts()).toMatchObject({
          browserContexts: 0,
          activeSessions: 0,
        });
        expect((await run(id, "page.url()")).status).toBe(410);
      },
      scrapeTimeout,
    );

    itIf(
      !config.OPENAI_API_KEY &&
        !config.OPENAI_BASE_URL &&
        !config.OLLAMA_BASE_URL,
    )(
      "explains the missing prompt provider without allocating a session",
      async () => {
        const id = await create();
        const response = await scrapeInteractRaw(
          id,
          { prompt: "Order tea" },
          identity,
        );
        expect(response.status).toBe(503);
        expect(response.body.error).toMatch(/OPENAI_API_KEY.*OLLAMA_BASE_URL/);
        expect((await counts()).activeSessions).toBe(0);
      },
      scrapeTimeout,
    );

    const cap = Number(process.env.MAX_INTERACT_SESSIONS);
    itIf(cap === 2)(
      "frees the browser slot before returning a prompt planning timeout",
      async () => {
        const a = await create();
        const b = await create();
        const c = await create();
        await withModel(async app => {
          plan = JSON.stringify({ actions: [{ method: "title", args: [] }] });
          modelDelayMs = 3000;
          expect((await run(a, "page.title()")).status).toBe(200);
          const response = await request(app)
            .post(`/v2/scrape/${b}/interact`)
            .send({ prompt: "Read the title", timeout: 1 });
          expect(response.status).toBe(408);
          expect(modelInput).toContain("Read the title");
          expect
            .soft(await counts())
            .toEqual({ activeSessions: 1, browserContexts: 1 });
          expect.soft((await run(c, "page.title()")).status).toBe(200);
          expect((await run(b, "page.title()")).status).toBe(410);
        });
      },
      scrapeTimeout,
    );

    itIf(cap > 0 && cap <= 4)(
      "enforces capacity and reuses a released slot",
      async () => {
        const ids: Array<string> = [];
        for (let i = 0; i <= cap; i++) {
          ids.push(await create());
        }
        for (const id of ids.slice(0, cap)) {
          expect((await run(id, "page.url()")).status).toBe(200);
        }
        expect((await run(ids[cap], "page.url()")).status).toBe(429);
        expect((await counts()).activeSessions).toBe(cap);
        expect((await stop(ids[0])).status).toBe(200);
        expect((await run(ids[cap], "page.url()")).status).toBe(200);
      },
      scrapeTimeout,
    );

    const idle = Number(process.env.INTERACT_IDLE_TTL_MS);
    itIf(idle > 0 && idle <= 5000).each([
      { name: "valid plan", method: "title", args: [], status: 200 },
      { name: "invalid method", method: "close", args: [], status: 502 },
      {
        name: "invalid arguments",
        method: "title",
        args: ["extra"],
        status: 502,
      },
    ])(
      "keeps the session alive during prompt planning and expires it after the call ($name)",
      async ({ method, args, status }) => {
        const id = await create();
        await withModel(async app => {
          plan = JSON.stringify({ actions: [{ method: "title", args: [] }] });
          const read = () =>
            request(app)
              .post(`/v2/scrape/${id}/interact`)
              .send({ prompt: "Read the title", timeout: 10 });
          const first = await read();
          expect(first.status).toBe(200);
          expect(first.body.result).toBe("Order");
          plan = JSON.stringify({ actions: [{ method, args }] });
          modelDelayMs = idle + 500;
          const second = await read();
          expect(second.status).toBe(status);
          if (status === 200) {
            expect(second.body.result).toBe("Order");
          }
          await sleep(idle / 2);
          expect(await counts()).toEqual({
            activeSessions: 1,
            browserContexts: 1,
          });
          await sleep(idle / 2 + 250);
          expect(await counts()).toEqual({
            activeSessions: 0,
            browserContexts: 0,
          });
          expect((await run(id, "page.title()")).status).toBe(410);
        });
      },
      scrapeTimeout,
    );

    itIf(idle > 0 && idle <= 5000)(
      "defers expiry until a long call finishes, then destroys the idle context",
      async () => {
        const id = await create();
        expect((await run(id, "page.title()")).status).toBe(200);
        const call = await run(
          id,
          `await page.waitForTimeout(${idle + 100}); page.title()`,
        );
        expect(call.status).toBe(200);
        expect(call.body.result).toBe("Order");
        expect(await counts()).toMatchObject({
          browserContexts: 1,
          activeSessions: 1,
        });
        await sleep(idle + 250);
        expect(await counts()).toMatchObject({
          browserContexts: 0,
          activeSessions: 0,
        });
        expect((await run(id, "page.url()")).status).toBe(410);
      },
      scrapeTimeout,
    );
  },
);
