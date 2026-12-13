import { finishCheck } from "./check";
import { createSchema, definition } from "./definition";
import type { Run } from "./store";

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));

vi.mock("../../lib/generic-ai", () => ({}));
vi.mock("../queue-jobs", () => ({}));
vi.mock("../webhook", () => import("../webhook/types.js"));
vi.mock("../worker/nuq", () => ({ nuqPool: { connect } }));

async function partialCheckError(failedUrl: string, reason: string) {
  const now = new Date();
  const run: Run = {
    id: "monitor",
    team_id: "local",
    definition: definition(
      createSchema("monitor").parse({
        name: "Partial check",
        schedule: { cron: "0 9 * * *", timezone: "UTC" },
        targets: [{ type: "scrape", urls: ["https://example.org", failedUrl] }],
      }),
    ),
    status: "active",
    next_run_at: null,
    last_run_at: null,
    current_check_id: "check",
    last_check_summary: null,
    created_at: now,
    updated_at: now,
    check_id: "check",
    lease_id: "lease",
    webhook: null,
  };
  const query = vi.fn<(sql: string, params?: unknown[]) => Promise<unknown>>();
  query
    .mockResolvedValueOnce({}) // BEGIN
    .mockResolvedValueOnce({
      rows: [
        { status: "new", count: 1 },
        { status: "error", count: 1 },
      ],
    })
    .mockResolvedValueOnce({ rows: [{ url: failedUrl, error: reason }] })
    .mockResolvedValue({ rowCount: 1 });
  connect.mockResolvedValue({ query, release: vi.fn() });

  await finishCheck(run);

  const update = query.mock.calls.find(([sql]) =>
    sql.startsWith("UPDATE nuq.monitor_checks"),
  );
  expect(update?.[1]?.[3]).toBe("partial");
  const error = update?.[1]?.[4];
  if (typeof error !== "string") {
    throw new Error("Missing check error");
  }
  return error;
}

it("bounds the URL and reason in a partial check summary", async () => {
  const failedUrl = "https://example.org/missing?q=" + "x".repeat(8192);
  const reason = "Scrape failed: " + "y".repeat(2000);

  const error = await partialCheckError(failedUrl, reason);

  expect(error.length).toBeLessThanOrEqual(450);
  expect(error).toMatch(/^1 of 2 page\(s\) failed/);
  expect(error).toContain(`(${failedUrl.slice(0, 199)}…)`);
  expect(error).toContain(`: ${reason.slice(0, 199)}…`);
});

it("keeps a truncated reason well-formed when the cut splits a surrogate pair", async () => {
  const reason = "a".repeat(198) + "😀" + " more text";

  const error = await partialCheckError("https://example.org/missing", reason);

  const truncated = error.slice(error.indexOf("): ") + 3);
  const wellFormed = (truncated as unknown as { isWellFormed(): boolean })
    .isWellFormed;
  expect(wellFormed.call(truncated)).toBe(true);
  expect(truncated.length).toBeLessThanOrEqual(200);
  expect(truncated).toBe("a".repeat(198) + "…");
});
