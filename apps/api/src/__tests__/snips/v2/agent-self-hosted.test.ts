import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import request from "supertest";
import { z } from "zod";
import type { JsonObject } from "../../../lib/json-types";
import {
  describeIf,
  HAS_AI,
  scrapeTimeout,
  TEST_API_URL,
  TEST_SELF_HOST,
} from "../lib";

// The API and worker use their normal provider clients. Only this test process
// hosts the loopback SearXNG, OpenAI Responses, Ollama and HTML fixtures.
const fixture = process.env.TEST_AGENT_FIXTURE;
const local = !!fixture && /^http:\/\/127\.0\.0\.1:\d+$/.test(fixture);
const auth = `Bearer ${process.env.TEST_API_KEY || "local-agent-test"}`;
const start = (body: JsonObject) =>
  request(TEST_API_URL).post("/v2/agent").set("Authorization", auth).send(body);
const status = (id: string) =>
  request(TEST_API_URL).get(`/v2/agent/${id}`).set("Authorization", auth);
const cancel = (id: string) =>
  request(TEST_API_URL).delete(`/v2/agent/${id}`).set("Authorization", auth);

async function submit(body: JsonObject) {
  const res = await start(body).expect(200);
  return z
    .object({
      success: z.literal(true),
      id: z.uuid(),
      threadId: z.uuid(),
      threadTurn: z.literal(1),
    })
    .parse(res.body);
}

async function poll(id: string) {
  const deadline = Date.now() + scrapeTimeout - 1000;
  while (Date.now() < deadline) {
    const res = await status(id).expect(200);
    expect(res.body.success).toBe(true);
    expect(Date.parse(res.body.expiresAt)).toBeGreaterThan(Date.now());
    if (res.body.status !== "processing") {
      return z
        .looseObject({
          status: z.enum(["completed", "failed"]),
          data: z.unknown().optional(),
          stopReason: z.string().optional(),
        })
        .parse(res.body);
    }
    expect(res.body).not.toHaveProperty("data");
    await sleep(100);
  }
  throw new Error("Agent did not finish");
}

describeIf(TEST_SELF_HOST)("Self-hosted Agent", () => {
  it(
    "rejects malformed requests and unknown IDs",
    async () => {
      await start({ prompt: " " }).expect(400);
      await start({ prompt: "find", schema: { type: "invalid" } }).expect(400);
      await start({ prompt: "find", strictConstrainToURLs: true }).expect(400);
      await start({ prompt: "find", model: "unknown" }).expect(400);
      await start({ prompt: "find", effort: "extreme" }).expect(400);
      await status("bad-id").expect(400);
      await status(crypto.randomUUID()).expect(404);
      await cancel("bad-id").expect(400);
      await cancel(crypto.randomUUID()).expect(404);
    },
    scrapeTimeout,
  );

  it.skipIf(HAS_AI || !!process.env.OPENAI_BASE_URL)(
    "returns a configuration error before enqueueing",
    async () => {
      const res = await start({ prompt: "Find a price" }).expect(503);
      expect(res.body).toMatchObject({
        success: false,
        code: "AGENT_NOT_CONFIGURED",
        error: expect.stringMatching(/not configured/i),
      });
      expect(res.body).not.toHaveProperty("id");
    },
    scrapeTimeout,
  );

  describeIf(HAS_AI && local)("with local providers", () => {
    let searches = 0;
    let reads: Array<string> = [];
    let calls = 0;
    let interrupted = false;
    async function respond(req: IncomingMessage, res: ServerResponse) {
      const url = new URL(req.url!, fixture);
      res.setHeader("Content-Type", "application/json");
      if (url.pathname === "/search") {
        searches++;
        if (url.searchParams.get("q") === "slow-search") {
          res.once("close", () => {
            interrupted = true;
          });
          return;
        }
        res.end(
          JSON.stringify({
            results: ["a", "b", "c"].map(key => ({
              title: "Store",
              url: `${fixture}/${key}`,
              content: "Prices",
            })),
          }),
        );
      } else if (
        url.pathname === "/v1/responses" ||
        url.pathname === "/api/chat"
      ) {
        calls++;
        let body = "";
        for await (const chunk of req) {
          body += chunk;
        }
        if (body.includes("stall")) {
          res.once("close", () => {
            interrupted = true;
          });
          return;
        }
        const sawPrice = body.includes("Oolong costs 37");
        let output: JsonObject;
        if (
          body.includes("loop-search") ||
          (searches === 0 && !body.includes("/a"))
        ) {
          output = {
            action: "search",
            query: body.includes("slow-search") ? "slow-search" : "tea prices",
            index: 0,
          };
        } else if (!sawPrice || body.includes("loop-read")) {
          output = { action: "read", query: "", index: 0 };
        } else if (body.includes("candidates")) {
          output = { action: "finish", query: "", index: 0 };
        } else if (body.includes("summary-only")) {
          output = { result: "Oolong costs 37" };
        } else {
          output = { price: body.includes("wrong-type") ? "invalid" : 37 };
        }
        if (url.pathname === "/api/chat") {
          res.end(
            JSON.stringify({
              model: "local",
              done: true,
              done_reason: "stop",
              created_at: new Date().toISOString(),
              message: { role: "assistant", content: JSON.stringify(output) },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            id: "resp_local",
            object: "response",
            created_at: Math.floor(Date.now() / 1000),
            status: "completed",
            model: "gpt-4o-mini",
            output: [
              {
                type: "message",
                id: "msg_local",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify(output),
                    annotations: [],
                  },
                ],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          }),
        );
      } else if (url.pathname === "/a-slow") {
        reads.push(url.pathname);
        res.once("close", () => {
          interrupted = true;
        });
        return;
      } else if (["/a", "/b", "/c"].includes(url.pathname)) {
        reads.push(url.pathname);
        res.setHeader("Content-Type", "text/html");
        res.end(
          "<html><title>Store</title><body><main>Oolong costs 37 per tin.</main></body></html>",
        );
      } else {
        res.writeHead(404).end();
      }
    }
    const server = createServer((req, res) => {
      void respond(req, res).catch(() => res.destroy());
    });

    beforeAll(async () => {
      if (process.env.OLLAMA_BASE_URL) {
        expect(process.env.OLLAMA_BASE_URL).toBe(`${fixture}/api`);
      } else {
        expect(process.env.OPENAI_BASE_URL).toBe(`${fixture}/v1`);
      }
      expect(process.env.SEARXNG_ENDPOINT).toBe(fixture);
      server.listen(Number(new URL(fixture!).port), "127.0.0.1");
      await once(server, "listening");
    }, scrapeTimeout);

    afterAll(() => {
      server.close();
      server.closeAllConnections();
    });

    beforeEach(() => {
      searches = calls = 0;
      reads = [];
      interrupted = false;
    });

    const schema = {
      type: "object",
      properties: { price: { type: "integer" } },
      required: ["price"],
      additionalProperties: false,
    };

    it(
      "searches, reads HTML and returns validated data with separate citations",
      async () => {
        const { id, threadId } = await submit({
          prompt: "Find the tea price",
          schema,
          safe: false,
        });
        const result = await poll(id);
        expect(result).toMatchObject({
          status: "completed",
          threadId,
          threadTurn: 1,
          creditsUsed: 3,
          sources: [`${fixture}/a`],
          message: expect.stringContaining(`${fixture}/a`),
        });
        expect(result.data).toEqual({ price: 37 });
        expect(result).not.toHaveProperty("safe");
        expect(searches).toBe(1);
        expect(reads).toContain("/a");
        await cancel(id).expect(409);
      },
      scrapeTimeout,
    );

    it(
      "uses only supplied URLs for a constrained free-form answer",
      async () => {
        const { id } = await submit({
          prompt: "summary-only",
          urls: [`${fixture}/a`],
          strictConstrainToURLs: true,
          safe: true,
        });
        expect(await poll(id)).toMatchObject({
          status: "completed",
          safe: true,
          data: { result: "Oolong costs 37", sources: [`${fixture}/a`] },
        });
        expect(searches).toBe(0);
      },
      scrapeTimeout,
    );

    it.each([
      {
        name: "declared with a default",
        schema: {
          ...schema,
          properties: {
            ...schema.properties,
            product: { type: "string", default: "tea" },
          },
          required: ["price", "product"],
        },
      },
      {
        name: "absent from properties",
        schema: {
          type: "object",
          properties: schema.properties,
          required: ["price", "product"],
        },
      },
    ])(
      "rejects a missing required field $name",
      async ({ schema }) => {
        const { id } = await submit({
          prompt: "Find the tea price and product",
          urls: [`${fixture}/a`],
          schema,
        });
        const result = await poll(id);
        expect(result).toMatchObject({
          status: "failed",
          error: expect.stringMatching(/schema/i),
        });
        expect(result.creditsUsed).toBe(0);
        expect(result).not.toHaveProperty("data");
      },
      scrapeTimeout,
    );

    it(
      "accepts effort without reporting a reasoning budget",
      async () => {
        const { id } = await submit({
          prompt: "Find the tea price",
          urls: [`${fixture}/a`],
          schema,
          effort: "high",
        });
        const result = await poll(id);
        expect(result).toMatchObject({
          status: "completed",
          data: { price: 37 },
        });
        expect(result).not.toHaveProperty("effort");
        expect(result).not.toHaveProperty("safe");
      },
      scrapeTimeout,
    );

    it(
      "closes the stalled page on cancellation",
      async () => {
        const { id } = await submit({
          prompt: "Find the tea price",
          urls: [`${fixture}/a-slow`],
          strictConstrainToURLs: true,
        });
        await vi.waitFor(() => expect(reads).toContain("/a-slow"), {
          timeout: scrapeTimeout / 2,
        });
        await cancel(id).expect(200, { success: true });
        await vi.waitFor(() => expect(interrupted).toBe(true), {
          timeout: 3000,
        });
        expect(await poll(id)).toMatchObject({
          status: "failed",
          error: expect.stringMatching(/cancelled/i),
        });
      },
      scrapeTimeout,
    );

    it.each([
      ["loop-search", /step limit/i],
      ["loop-read", /page limit/i],
      ["stall", /time limit/i],
      ["wrong-type", /schema/i],
      ["credit", /credit limit/i],
    ] as const)(
      "stops %s without publishing data",
      async (prompt, error) => {
        const { id } = await submit({
          prompt,
          schema,
          maxCredits: prompt === "credit" ? 1 : undefined,
        });
        const result = await poll(id);
        expect(result).toMatchObject({
          status: "failed",
          error: expect.stringMatching(error),
        });
        expect(result).not.toHaveProperty("data");
        expect(result.creditsUsed).toBe(0);
        if (prompt === "credit") {
          expect(result.stopReason).toBe("credit_limit_reached");
        }
        if (prompt === "stall") {
          await vi.waitFor(() => expect(interrupted).toBe(true), {
            timeout: 3000,
          });
        }
        if (prompt === "loop-search") {
          expect(calls).toBe(Number(process.env.AGENT_MAX_STEPS));
        }
        if (prompt === "loop-read") {
          expect(new Set(reads).size).toBe(Number(process.env.AGENT_MAX_PAGES));
        }
      },
      scrapeTimeout,
    );

    it(
      "preserves the timeout when DELETE is the first request after expiry",
      async () => {
        const { id } = await submit({ prompt: "stall" });
        await sleep(Number(process.env.AGENT_TIMEOUT_MS) + 1000);
        expect(interrupted).toBe(true);
        const cancellation = await cancel(id);
        const result = await poll(id);
        expect(result.status).toBe("failed");
        expect(result.error).toBe("Agent time limit reached");
        expect(result.creditsUsed).toBe(0);
        expect(result).not.toHaveProperty("data");
        expect(cancellation.status).toBe(409);
      },
      scrapeTimeout,
    );

    it.each(["stall", "slow-search"])(
      "cancels an active %s job exactly once",
      async prompt => {
        const { id } = await submit({ prompt });
        await vi.waitFor(
          () => expect(prompt === "stall" ? calls : searches).toBe(1),
          {
            timeout: scrapeTimeout / 2,
          },
        );
        await cancel(id).expect(200, { success: true });
        await cancel(id).expect(409);
        await vi.waitFor(() => expect(interrupted).toBe(true), {
          timeout: 3000,
        });
        expect(await poll(id)).toMatchObject({
          status: "failed",
          error: expect.stringMatching(/cancelled/i),
          creditsUsed: 0,
        });
      },
      scrapeTimeout,
    );
  });
});
