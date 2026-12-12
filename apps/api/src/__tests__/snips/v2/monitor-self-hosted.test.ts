import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import request from "supertest";
import { z } from "zod";
import { Client } from "pg";
import { describeIf, TEST_SELF_HOST } from "../lib";
import {
  monitorCheckRaw,
  monitorCreateRaw,
  monitorDeleteRaw,
  monitorGetRaw,
  monitorListRaw,
  monitorPatchRaw,
  monitorRunRaw,
  scrapeTimeout,
  TEST_API_URL,
} from "./lib";

const checkSchema = z.object({
  id: z.uuid(),
  status: z.string(),
  trigger: z.string(),
  billingStatus: z.string(),
  summary: z.record(z.string(), z.number()),
  pages: z.array(
    z.looseObject({
      status: z.string(),
      currentScrapeId: z.string().nullable(),
      diff: z
        .object({
          text: z.string(),
          json: z.object({ files: z.array(z.unknown()) }),
        })
        .nullish(),
    }),
  ),
});
const latestSchema = z.object({
  id: z.uuid(),
  trigger: z.string(),
  scheduledFor: z.string().nullable(),
});

describeIf(TEST_SELF_HOST)("self-hosted page monitors", () => {
  const identity = {
    apiKey: process.env.TEST_API_KEY || "local",
    teamId: "local",
  };
  const schedule = { cron: "*/5 * * * *", timezone: "UTC" };
  const events: Array<unknown> = [];
  let url: string;
  let headline = "Initial headline";
  let visits = 0;
  const server = createServer((req, res) => {
    if (req.url === "/hook" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        events.push(JSON.parse(body));
        res.writeHead(204).end();
      });
    } else if (req.url === "/page") {
      visits++;
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<html><body><main><h1>${headline}</h1></main></body></html>`);
    } else {
      res.writeHead(404).end();
    }
  });

  beforeAll(async () => {
    server.listen(Number(process.env.TEST_MONITOR_PORT ?? 0), "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Missing fixture port");
    }
    url = `http://127.0.0.1:${address.port}`;
  });
  afterAll(() => {
    server.close();
    server.closeAllConnections();
  });

  it.each([
    ["interval", "*/2 * * * *", "https://example.com"],
    ["URL", schedule.cron, "not a url"],
  ])("rejects an invalid %s", async (field, cron, target) => {
    const response = await monitorCreateRaw(
      {
        name: "invalid",
        schedule: { cron },
        targets: [{ type: "scrape", urls: [target] }],
      },
      identity,
    );
    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({
      success: false,
      code: "BAD_REQUEST",
      error: expect.any(String),
    });
    if (field === "interval") {
      expect(response.body.error).toContain("5 minutes");
    }
  });

  it("normalizes text schedules, lists, reads, pauses and deletes monitors", async () => {
    const created = await monitorCreateRaw(
      {
        name: "lifecycle",
        schedule: { text: "every 15 minutes starting at :07" },
        targets: [{ type: "scrape", urls: [url + "/page"] }],
      },
      identity,
    );
    expect(created.statusCode).toBe(200);
    const monitor = created.body.data;
    try {
      expect(monitor).toMatchObject({
        id: expect.any(String),
        name: "lifecycle",
        status: "active",
        retentionDays: 30,
        lastRunAt: null,
        currentCheckId: null,
        lastCheckSummary: null,
        targets: [
          { id: expect.any(String), type: "scrape", urls: [url + "/page"] },
        ],
        schedule: { cron: expect.any(String), timezone: "UTC" },
        estimatedCreditsPerMonth: 2880,
      });
      expect(new Date(monitor.nextRunAt).getUTCMinutes() % 15).toBe(7);
      expect((await monitorListRaw(identity)).body.data).toContainEqual(
        monitor,
      );
      expect((await monitorGetRaw(monitor.id, identity)).body).toEqual(
        created.body,
      );
      const paused = await monitorPatchRaw(
        monitor.id,
        { status: "paused" },
        identity,
      );
      expect(paused.body.data).toMatchObject({
        status: "paused",
        nextRunAt: null,
      });
    } finally {
      const deleted = await monitorDeleteRaw(monitor.id, identity);
      expect(deleted.statusCode).toBe(200);
      expect(deleted.body).toEqual({ success: true });
    }
    expect((await monitorGetRaw(monitor.id, identity)).statusCode).toBe(404);
    expect((await monitorRunRaw(monitor.id, identity)).statusCode).toBe(404);
  });

  it(
    "paginates partial checks and filters failure notifications",
    async () => {
      const created = await monitorCreateRaw(
        {
          name: "partial",
          schedule: { text: "daily at 9am", timezone: "America/New_York" },
          targets: [
            { type: "scrape", urls: [url + "/page", url + "/missing"] },
          ],
          webhook: { url: url + "/hook", events: ["monitor.check.completed"] },
        },
        identity,
      );
      expect(created.statusCode).toBe(200);
      const id = created.body.data.id;
      try {
        const check = await monitorRunRaw(id, identity);
        const checkId = check.body.id;
        await expect
          .poll(() => events, { timeout: 2 * scrapeTimeout })
          .toContainEqual(
            expect.objectContaining({
              success: false,
              type: "monitor.check.completed",
              id: checkId,
              data: [
                expect.objectContaining({
                  status: "partial",
                  summary: {
                    totalPages: 2,
                    new: 1,
                    changed: 0,
                    same: 0,
                    removed: 0,
                    error: 1,
                  },
                }),
              ],
            }),
          );
        expect(events).not.toContainEqual(
          expect.objectContaining({ id: checkId, type: "monitor.page" }),
        );
        const first = (
          await monitorCheckRaw(id, checkId, identity, { limit: 1 })
        ).body;
        expect(first.data.pages).toHaveLength(1);
        expect(first.next).toBe(first.data.next);
        const next = new URL(first.next);
        const last = await request(TEST_API_URL)
          .get(next.pathname + next.search)
          .set("Authorization", `Bearer ${identity.apiKey}`);
        expect(last.body.next).toBeNull();
        expect(last.body.data.pages).toMatchObject([
          { url: url + "/missing", status: "error", error: expect.any(String) },
        ]);
      } finally {
        await monitorDeleteRaw(id, identity);
      }
    },
    3 * scrapeTimeout,
  );

  it(
    "persists fresh page checks and delivers the changed page and check summary",
    async () => {
      const page = url + "/page";
      const created = await monitorCreateRaw(
        {
          name: "headline",
          schedule: {
            text: `every 5 minutes starting at :${String(new Date().getUTCMinutes()).padStart(2, "0")}`,
          },
          targets: [
            {
              type: "scrape",
              urls: [page],
              scrapeOptions: { formats: ["markdown"], maxAge: 0 },
            },
          ],
          webhook: {
            url: url + "/hook",
            metadata: { test: "headline" },
            events: ["monitor.page", "monitor.check.completed"],
          },
        },
        identity,
      );
      expect(created.statusCode).toBe(200);
      const id = created.body.data.id;
      const run = async () => {
        const check = await monitorRunRaw(id, identity);
        expect(check.statusCode).toBe(200);
        expect(check.body.data).toMatchObject({
          id: check.body.id,
          trigger: "manual",
          monitorId: id,
        });
        return waitForCheck(check.body.id);
      };
      const waitForCheck = async (checkId: string) => {
        const deadline = Date.now() + scrapeTimeout;
        while (Date.now() < deadline) {
          const response = await monitorCheckRaw(id, checkId, identity);
          expect(response.statusCode).toBe(200);
          const data = checkSchema.parse(response.body.data);
          if (!["queued", "running"].includes(data.status)) {
            expect(data, JSON.stringify(data)).toMatchObject({
              status: "completed",
              billingStatus: "not_applicable",
            });
            return data;
          }
          await delay(250);
        }
        throw new Error("Monitor check did not complete");
      };

      async function scheduledOrManualCheck() {
        // When the isolated NuQ database is available, advance only this test's
        // deadline instead of waiting five minutes or changing the production clock.
        if (!process.env.NUQ_DATABASE_URL) {
          return run();
        }
        const db = new Client({
          connectionString: process.env.NUQ_DATABASE_URL,
        });
        await db.connect();
        try {
          const due = await db.query(
            "UPDATE nuq.monitors SET next_run_at=now() WHERE id=$1 AND status='active' RETURNING next_run_at",
            [id],
          );
          expect(due.rowCount).toBe(1);
        } finally {
          await db.end();
        }
        const latest = async () => {
          const response = await request(TEST_API_URL)
            .get(`/v2/monitor/${id}/checks?limit=1`)
            .set("Authorization", `Bearer ${identity.apiKey}`);
          return latestSchema.parse(response.body.data[0]);
        };
        await expect.poll(latest, { timeout: 10_000 }).toMatchObject({
          trigger: "scheduled",
          scheduledFor: expect.any(String),
        });
        const data = await waitForCheck((await latest()).id);
        expect(data.trigger).toBe("scheduled");
        const monitor = (await monitorGetRaw(id, identity)).body.data;
        expect(Date.parse(monitor.nextRunAt)).toBeGreaterThan(Date.now());
        expect(monitor.lastCheckSummary).toEqual(data.summary);
        return data;
      }

      let scrapeId: string;
      let lastCheckId: string;
      try {
        const first = await run();
        expect(first.pages[0].status).toBe("new");
        headline = "Revised headline";
        const second = await scheduledOrManualCheck();
        const result = second.pages[0];
        scrapeId = z.uuid().parse(result.currentScrapeId);
        expect(result).toMatchObject({
          status: "changed",
          url: page,
          previousScrapeId: first.pages[0].currentScrapeId,
          currentScrapeId: expect.any(String),
          statusCode: 200,
          error: null,
        });
        expect(result.diff?.text).toMatch(/^-(?:# )?Initial headline$/m);
        expect(result.diff?.text).toMatch(/^\+(?:# )?Revised headline$/m);
        expect(result.diff?.json.files).toHaveLength(1);
        const summary = {
          totalPages: 1,
          changed: 1,
          new: 0,
          same: 0,
          removed: 0,
          error: 0,
        };
        expect(second.summary).toEqual(summary);
        const envelope = {
          success: true,
          id: second.id,
          webhookId: expect.any(String),
          metadata: { test: "headline" },
        };
        const ids = { monitorId: id, checkId: second.id };
        await expect
          .poll(() => events, { timeout: 10_000 })
          .toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                ...envelope,
                type: "monitor.page",
                data: [
                  expect.objectContaining({
                    ...ids,
                    url: page,
                    status: "changed",
                    previousScrapeId: result.previousScrapeId,
                    currentScrapeId: result.currentScrapeId,
                    error: null,
                    diff: expect.objectContaining({ text: result.diff?.text }),
                  }),
                ],
              }),
              expect.objectContaining({
                ...envelope,
                type: "monitor.check.completed",
                data: [{ ...ids, status: "completed", summary }],
              }),
            ]),
          );
        const same = await run();
        expect(same.summary.same).toBe(1);
        lastCheckId = same.id;
        const checks = await request(TEST_API_URL)
          .get(`/v2/monitor/${id}/checks?limit=1&offset=1`)
          .set("Authorization", `Bearer ${identity.apiKey}`);
        expect(checks.body.data).toMatchObject([{ id: second.id, summary }]);
        expect(
          (await monitorCheckRaw(id, second.id, identity, { status: "same" }))
            .body.data.pages,
        ).toEqual([]);
      } finally {
        await monitorDeleteRaw(id, identity);
      }
      const before = visits;
      expect((await monitorRunRaw(id, identity)).statusCode).toBe(404);
      if (process.env.NUQ_DATABASE_URL) {
        // Simulate NuQ redelivering an outstanding job after deletion. The
        // worker must acknowledge it without contacting the removed target.
        const db = new Client({
          connectionString: process.env.NUQ_DATABASE_URL,
        });
        await db.connect();
        try {
          const {
            rows: [queued],
          } = await db.query(
            "INSERT INTO nuq.queue_scrape(data,owner_id) SELECT data,owner_id FROM nuq.queue_scrape WHERE id=$1 RETURNING id",
            [scrapeId],
          );
          await expect
            .poll(
              async () => {
                const { rows } = await db.query<{ status: string }>(
                  "SELECT status FROM nuq.queue_scrape WHERE id=$1",
                  [queued.id],
                );
                return rows[0]?.status;
              },
              { timeout: scrapeTimeout },
            )
            .toBe("completed");
          const deliveries = await db.query(
            "SELECT id FROM nuq.monitor_deliveries WHERE check_id=$1",
            [lastCheckId],
          );
          expect(deliveries.rowCount).toBe(0);
        } finally {
          await db.end();
        }
      }
      expect(visits).toBe(before);
    },
    3 * scrapeTimeout,
  );
});
