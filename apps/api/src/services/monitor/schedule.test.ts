import { scheduleSchema, nextRun } from "./schedule";

describe("monitor schedules", () => {
  const from = new Date("2026-01-10T13:00:00Z");
  it.each([
    ["every 15 minutes starting at :07", "2026-01-10T13:07:00Z"],
    ["daily at 9am", "2026-01-10T14:00:00Z"],
    ["daily at 5:30 PM", "2026-01-10T22:30:00Z"],
    ["daily at 9:00", "2026-01-10T14:00:00Z"],
  ])("normalizes %s in local time", (text, expected) => {
    const schedule = scheduleSchema("abc").parse({
      text,
      timezone: "America/New_York",
    });
    expect(nextRun(schedule, from)).toEqual(new Date(expected));
  });
  it.each(["every 5 minutes", "every 2 hours", "hourly", "daily", "weekly"])(
    "spreads %s deterministically",
    text => {
      const schema = scheduleSchema("abc");
      const schedule = schema.parse({ text });
      expect(schedule).toEqual(schema.parse({ text }));
      expect(schedule.timezone).toBe("UTC");
      expect(nextRun(schedule, from).getTime()).toBeGreaterThan(from.getTime());
    },
  );
  it.each([
    { cron: "*/3 * * * *" },
    { cron: "0,15,16 * * * *" },
    { cron: "0,59 * * * *" },
    { cron: "0 * * * * *" },
    { cron: "0 * * * *", text: "hourly" },
    { text: "daily at 25:99" },
    { text: "every 2 minutes" },
    { text: "hourly", timezone: "Invalid/Timezone" },
    {},
  ])("rejects %j", input => {
    expect(scheduleSchema("abc").safeParse(input).success).toBe(false);
  });
});
