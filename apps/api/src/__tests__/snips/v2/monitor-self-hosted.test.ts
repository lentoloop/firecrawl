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
  const events: Array<{ id: string; type: string; path: string }> = [];
  let url: string;
  let headline = "Initial headline";
  let visits = 0;
  let pageGate = Promise.resolve();
  const server = createServer((req, res) => {
    if (
      req.method === "POST" &&
      ["/hook", "/original", "/replacement"].includes(req.url ?? "")
    ) {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        events.push({ ...JSON.parse(body), path: req.url });
        res.writeHead(204).end();
      });
    } else if (req.url === "/page") {
      visits++;
      void pageGate.then(() => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<html><body><main><h1>${headline}</h1></main></body></html>`);
      });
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

  it.each([
    ["0,59 0,23 * * 1", 200],
    ["0,59 0,23 * * *", 400],
    ["0,59 0,23 1,15 * *", 200],
    ["0,59 0,23 28,29 2 *", 400],
    ["0,59 0,23 1,15 1 1", 400],
  ] as const)("checks the overnight interval for %s", async (cron, status) => {
    const response = await monitorCreateRaw(
      {
        name: "overnight",
        schedule: { cron, timezone: "UTC" },
        targets: [{ type: "scrape", urls: [url + "/page"] }],
      },
      identity,
    );
    try {
      expect(response.statusCode).toBe(status);
      if (status === 400) {
        expect(response.body).toMatchObject({
          code: "BAD_REQUEST",
          error: expect.stringContaining(
            "Monitor checks must be at least 5 minutes apart",
          ),
        });
      } else {
        expect(response.body.data.schedule.cron).toBe(cron);
      }
    } finally {
      if (response.body.data?.id) {
        await monitorDeleteRaw(response.body.data.id, identity);
      }
    }
  });

  const scrapeTarget = (timeout: number) => ({
    type: "scrape" as const,
    urls: [url + "/page"],
    scrapeOptions: { timeout },
  });

  async function expectDeliveries(
    checkId: string,
    path: string,
    version: string,
    types = ["monitor.page", "monitor.check.completed"],
  ) {
    const received = () => events.filter(event => event.id === checkId);
    await expect
      .poll(received, { timeout: scrapeTimeout })
      .toHaveLength(types.length);
    expect(
      received()
        .map(event => event.type)
        .sort(),
    ).toEqual([...types].sort());
    for (const event of received()) {
      expect(event.path).toBe(path);
      expect(event).toMatchObject({ metadata: { version } });
    }
  }

  it.each([
    ["create", 2_592_000_000],
    ["update", 2_592_000_000],
    ["create", 300_001],
  ] as const)("rejects %s with a %i ms timeout", async (action, timeout) => {
    const targets = [scrapeTarget(timeout)];
    const created = await monitorCreateRaw(
      {
        name: "timeout limit",
        schedule,
        targets: action === "create" ? targets : [scrapeTarget(300_000)],
      },
      identity,
    );
    const id = created.body.data?.id;
    try {
      if (action === "update") {
        expect(created.statusCode).toBe(200);
      }
      const response =
        action === "create"
          ? created
          : await monitorPatchRaw(id, { targets }, identity);
      expect(response.statusCode).toBe(400);
      expect(response.body).toMatchObject({
        success: false,
        code: "BAD_REQUEST",
        details: [{ path: ["targets", 0, "scrapeOptions", "timeout"] }],
      });
      if (id) {
        expect(
          (await monitorGetRaw(id, identity)).body.data.targets,
        ).toMatchObject([scrapeTarget(300_000)]);
      }
    } finally {
      if (id) {
        await monitorDeleteRaw(id, identity);
      }
    }
  });

  it("rejects target IDs that differ only in letter case", async () => {
    const id = "0b119ca3-a51a-4440-affe-8757ff9daabb";
    const response = await monitorCreateRaw(
      {
        name: "case-insensitive target IDs",
        schedule,
        targets: [
          { ...scrapeTarget(scrapeTimeout), id },
          { ...scrapeTarget(scrapeTimeout), id: id.toUpperCase() },
        ],
      },
      identity,
    );
    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({
      success: false,
      code: "BAD_REQUEST",
    });
  });

  function expectFailureReason(checkId: string, error: string) {
    expect(error).toContain(url + "/missing");
    expect(events.find(event => event.id === checkId)).toMatchObject({
      type: "monitor.check.completed",
      success: false,
      error,
      data: [{ error }],
    });
  }

  it(
    "reports why a check failed in the API and the completion webhook",
    async () => {
      const created = await monitorCreateRaw(
        {
          name: "failure reason",
          schedule,
          targets: [{ type: "scrape", urls: [url + "/missing"] }],
          webhook: { url: url + "/hook", events: ["monitor.check.completed"] },
        },
        identity,
      );
      expect(created.statusCode).toBe(200);
      const id = created.body.data.id;
      try {
        const checkId = (await monitorRunRaw(id, identity)).body.id;
        await expect
          .poll(() => events.find(event => event.id === checkId), {
            timeout: scrapeTimeout,
          })
          .toBeDefined();
        const check = (await monitorCheckRaw(id, checkId, identity)).body.data;
        expect(check.status).toBe("failed");
        expect(check.error).toMatch(/All 1 page\(s\) failed/);
        expectFailureReason(checkId, check.error);
      } finally {
        await monitorDeleteRaw(id, identity);
      }
    },
    2 * scrapeTimeout,
  );

  it.skipIf(!process.env.NUQ_DATABASE_URL)(
    "fails a legacy 2592000000 ms check and releases the monitor for a new run",
    async () => {
      const targets = [scrapeTarget(scrapeTimeout)];
      const created = await monitorCreateRaw(
        { name: "legacy timeout", schedule, targets },
        identity,
      );
      expect(created.statusCode).toBe(200);
      const id = created.body.data.id;
      const status = async (checkId: string) => {
        const response = await monitorCheckRaw(id, checkId, identity);
        return checkSchema.parse(response.body.data).status;
      };
      const db = new Client({ connectionString: process.env.NUQ_DATABASE_URL });
      try {
        await db.connect();
        // Simulate a definition persisted before timeout validation was added.
        await db.query(
          `UPDATE nuq.monitors SET definition=jsonb_set(definition,
            '{targets,0,scrapeOptions,timeout}', '2592000000') WHERE id=$1`,
          [id],
        );
        const before = visits;
        const check = await monitorRunRaw(id, identity);
        const checkId = check.body.id;
        await expect
          .poll(() => status(checkId), { timeout: 10_000 })
          .toBe("failed");
        expect(
          (await monitorCheckRaw(id, checkId, identity)).body.data.error,
        ).toMatch(/scrapeOptions\.timeout/);
        expect(visits).toBe(before);
        expect(
          (await monitorGetRaw(id, identity)).body.data.currentCheckId,
        ).toBeNull();
        const { rows } = await db.query(
          "SELECT lease_id,lease_until,finished_at FROM nuq.monitor_checks WHERE id=$1",
          [checkId],
        );
        expect(rows[0]).toEqual({
          lease_id: null,
          lease_until: null,
          finished_at: expect.any(Date),
        });
        expect(
          (await monitorPatchRaw(id, { targets }, identity)).statusCode,
        ).toBe(200);
        const next = await monitorRunRaw(id, identity);
        expect(next.body.data.status).toBe("queued");
        await expect
          .poll(() => status(next.body.id), { timeout: scrapeTimeout })
          .toBe("completed");
      } finally {
        await db.end();
        await monitorDeleteRaw(id, identity);
      }
    },
    2 * scrapeTimeout,
  );

  it.each([
    "every 40 minutes starting at :00",
    "every 7 minutes starting at :00",
    "every 7 minutes starting at :05",
    "every 5 hours",
  ])("explains why cron cannot evenly repeat %s", async text => {
    const response = await monitorCreateRaw(
      {
        name: "uneven",
        schedule: { text },
        targets: [scrapeTarget(scrapeTimeout)],
      },
      identity,
    );
    if (response.body.data?.id) {
      await monitorDeleteRaw(response.body.data.id, identity);
    }
    expect(response.statusCode).toBe(400);
    expect(response.body).toMatchObject({
      success: false,
      code: "BAD_REQUEST",
      error: expect.stringMatching(/divide (60|24) evenly/),
    });
  });

  it.each([
    { subscriptions: "both events", events: undefined },
    { subscriptions: "completion only", events: ["monitor.check.completed"] },
  ])(
    "keeps the original webhook in flight when PATCH requests $subscriptions",
    async ({ events: replacementEvents }) => {
      const created = await monitorCreateRaw(
        {
          name: "webhook snapshot",
          schedule,
          targets: [scrapeTarget(scrapeTimeout)],
          webhook: { url: url + "/original", metadata: { version: "first" } },
        },
        identity,
      );
      const id = created.body.data.id;
      let resume!: () => void;
      pageGate = new Promise(resolve => {
        resume = resolve;
      });
      try {
        const before = visits;
        const check = await monitorRunRaw(id, identity);
        const checkId = check.body.id;
        await expect
          .poll(() => visits, { timeout: scrapeTimeout })
          .toBeGreaterThan(before);
        const webhook = {
          url: url + "/replacement",
          events: replacementEvents,
          metadata: { version: "second" },
        };
        const patched = await monitorPatchRaw(id, { webhook }, identity);
        expect(patched.statusCode).toBe(200);
        expect(patched.body.data.currentCheckId).toBe(checkId);
        resume();
        await expectDeliveries(checkId, "/original", "first");
        const next = await monitorRunRaw(id, identity);
        await expectDeliveries(
          next.body.id,
          "/replacement",
          "second",
          replacementEvents,
        );
      } finally {
        resume();
        pageGate = Promise.resolve();
        await monitorDeleteRaw(id, identity);
      }
    },
    3 * scrapeTimeout,
  );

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
          {
            url: url + "/missing",
            status: "error",
            error: expect.stringMatching(/\S/),
          },
        ]);
        expectFailureReason(checkId, first.data.error);
        expect(first.data.error).toContain(last.body.data.pages[0].error);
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
                data: [{ ...ids, status: "completed", summary, error: null }],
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
