import { createHash } from "node:crypto";
import { parseExpression } from "cron-parser";
import { z } from "zod";

type Schedule = { cron: string; timezone: string };
const minimum = "Monitor checks must be at least 5 minutes apart";

function textCron(text: string, id: string) {
  const seed = createHash("sha256").update(id).digest();
  const minute = seed[0] % 60;
  const hour = seed[1] % 24;
  if (text === "hourly") {
    return `${minute} * * * *`;
  }
  if (text === "daily") {
    return `${minute} ${hour} * * *`;
  }
  if (text === "weekly") {
    return `${minute} ${hour} * * ${seed[2] % 7}`;
  }
  const daily = /^daily at (\d{1,2})(?::([0-5]\d))?\s*(am|pm)?$/.exec(text);
  if (daily) {
    const h = Number(daily[1]);
    const suffix = daily[3];
    if (suffix ? h >= 1 && h <= 12 : h < 24) {
      const localHour = suffix ? (h % 12) + (suffix === "pm" ? 12 : 0) : h;
      return `${Number(daily[2] ?? 0)} ${localHour} * * *`;
    }
  }
  const interval =
    /^every (\d{1,2}) (minute|hour)s?(?: starting at :([0-5]\d))?$/.exec(text);
  if (interval) {
    const step = Number(interval[1]);
    const hours = interval[2] === "hour";
    const period = hours ? 24 : 60;
    if (!hours && step < 5) {
      throw new Error(minimum);
    }
    // Cron restarts the minute field hourly and the hour field daily.
    if (step === 0 || period % step !== 0) {
      throw new Error(
        hours
          ? "Hour intervals must divide 24 evenly to repeat across midnight"
          : "Minute intervals must divide 60 evenly to repeat across hours",
      );
    }
    const offset = hours ? hour : Number(interval[3] ?? minute);
    const times: Array<number> = [];
    for (let n = offset % step; n < period; n += step) {
      times.push(n);
    }
    return hours
      ? `${Number(interval[3] ?? minute)} ${times.join(",")} * * *`
      : `${times.join(",")} * * * *`;
  }
  throw new Error("Unsupported monitor schedule text");
}

export function nextRun(schedule: Schedule, currentDate = new Date()) {
  return parseExpression(schedule.cron, { tz: schedule.timezone, currentDate })
    .next()
    .toDate();
}

function hasConsecutiveDays(cron: string) {
  const [, , day, month, weekday] = cron.split(/\s+/);
  const dayMs = 86_400_000;
  // Project the local calendar onto UTC so DST cannot change the date gap.
  const days = parseExpression(`0 0 ${day} ${month} ${weekday}`, {
    utc: true,
    currentDate: Date.UTC(2000, 0, 1) - 1,
  });
  let previous = days.next().getTime();
  // Ordinary weekdays repeat within the first eligible month. For dates,
  // 2000–01 cover leap and common years, and 2000–27 cover every possible
  // weekday alignment of both year types when the two fields interact.
  const end =
    day === "*" && !/[L#]/.test(weekday)
      ? previous + 7 * dayMs
      : Date.UTC(weekday === "*" ? 2002 : 2028, 0, 1);
  while (previous < end) {
    // Skip the hours and minutes of the day we already matched.
    days.reset(previous + dayMs - 1);
    const next = days.next().getTime();
    if (next - previous === dayMs) {
      return true;
    }
    previous = next;
  }
  return false;
}

export function scheduleSchema(id: string) {
  return z
    .strictObject({
      cron: z.string().trim().min(1).max(256).optional(),
      text: z.string().trim().min(1).max(256).optional(),
      timezone: z.string().trim().min(1).max(128).default("UTC"),
    })
    .transform(({ cron, text, timezone }, ctx) => {
      try {
        if (!!cron === !!text) {
          throw new Error("Provide exactly one of cron or text");
        }
        const expression = cron ?? textCron((text ?? "").toLowerCase(), id);
        if (expression.split(/\s+/).length !== 5) {
          throw new Error("Expected a five-field cron expression");
        }
        const parsed = parseExpression(expression, { tz: timezone });
        parsed.next(); // Also rejects impossible dates and invalid time zones.
        const times = parsed.fields.hour.flatMap(h =>
          parsed.fields.minute.map(m => h * 60 + m),
        );
        const overnight = 1440 - (times.at(-1) ?? 0) + times[0];
        if (
          times.some((time, i) => i > 0 && time - times[i - 1] < 5) ||
          (overnight < 5 && hasConsecutiveDays(expression))
        ) {
          throw new Error(minimum);
        }
        return { cron: expression, timezone };
      } catch (error) {
        ctx.addIssue({
          code: "custom",
          message: error instanceof Error ? error.message : "Invalid schedule",
        });
        return z.NEVER;
      }
    });
}

export function monthlyRuns({ cron, timezone }: Schedule) {
  const { minute, hour } = parseExpression(cron).fields;
  const calendar = cron.split(/\s+/).slice(2).join(" ");
  if (calendar === "* * *") {
    return 30 * minute.length * hour.length;
  }
  // Count eligible days only, even for frequent checks.
  const days = parseExpression("0 12 " + calendar, { tz: timezone });
  const end = Date.now() + 30 * 86_400_000;
  let count = 0;
  while (days.next().getTime() <= end) {
    count++;
  }
  return count * minute.length * hour.length;
}
