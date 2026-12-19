import { v7 as uuid } from "uuid";
import { z } from "zod";
import {
  getV2RequestSchemas,
  scrapeOptionsAcceptsMaxAge,
  URL,
} from "../../controllers/v2/types";
import { jsonObjectSchema } from "../../lib/json-types";
import { monitorWebhookSchema } from "../webhook/schema";
import { monthlyRuns, scheduleSchema } from "./schedule";

const trackingFormat = z
  .strictObject({
    type: z.literal("changeTracking"),
    modes: z
      .array(z.enum(["git-diff", "json"]))
      .min(1)
      .default(["git-diff"]),
    schema: jsonObjectSchema.optional(),
    prompt: z.string().max(10_000).optional(),
  })
  .refine(
    x => !x.modes.includes("json") || x.schema || x.prompt,
    "JSON change tracking requires a schema or prompt",
  );

export const monitorTimeout = z.int().min(1000).max(300_000);

const rawOptions = z.looseObject({
  timeout: monitorTimeout.optional(),
  maxAge: z.number().int().nonnegative().optional(),
  formats: z.array(z.union([z.string(), jsonObjectSchema])).optional(),
});

export function scrapePlan(input: z.infer<typeof rawOptions> = {}) {
  const { formats = [], maxAge = 0, ...options } = input;
  const requested: Array<z.output<typeof jsonObjectSchema>> = [];
  let tracking: z.output<typeof trackingFormat> | undefined;
  for (const format of formats) {
    const f = typeof format === "string" ? { type: format } : format;
    if (f.type === "changeTracking") {
      tracking = trackingFormat.parse(f);
    } else if (f.type !== "markdown") {
      requested.push(f);
    }
  }
  const json = tracking?.modes.includes("json") ?? false;
  if (json && tracking) {
    const format: z.output<typeof jsonObjectSchema> = { type: "json" };
    if (tracking.schema) {
      format.schema = tracking.schema;
    }
    if (tracking.prompt) {
      format.prompt = tracking.prompt;
    }
    requested.push(format);
  }
  const schema = getV2RequestSchemas().scrapeOptions;
  if (scrapeOptionsAcceptsMaxAge(schema)) {
    options.maxAge = maxAge;
  }
  const scrapeOptions = schema.parse({
    ...options,
    formats: ["markdown", ...requested],
  });
  return {
    scrapeOptions,
    json,
    markdown: tracking?.modes.includes("git-diff") ?? true,
  };
}

const target = z
  .strictObject({
    // Postgres stores UUIDs case-insensitively, so compare them in one case.
    id: z
      .uuid()
      .default(uuid)
      .transform(id => id.toLowerCase()),
    type: z.literal("scrape"),
    urls: z
      .array(URL)
      .min(1)
      .transform(urls => [...new Set(urls)]),
    scrapeOptions: rawOptions.optional(),
  })
  .superRefine((value, ctx) => {
    try {
      scrapePlan(value.scrapeOptions);
    } catch (error) {
      if (!(error instanceof z.ZodError)) {
        throw error;
      }
      for (const issue of error.issues) {
        ctx.addIssue({
          code: "custom",
          path: ["scrapeOptions", ...issue.path],
          message: issue.message,
        });
      }
    }
  });

function fields(id: string) {
  return z.strictObject({
    name: z.string().trim().min(1).max(256),
    schedule: scheduleSchema(id),
    targets: z
      .array(target)
      .min(1)
      .max(50)
      .refine(
        targets => new Set(targets.map(t => t.id)).size === targets.length,
        "Duplicate target ID",
      ),
    webhook: monitorWebhookSchema.nullable(),
    notification: z
      .strictObject({
        email: z
          .strictObject({
            enabled: z.literal(false).optional(),
            recipients: z.array(z.email()).max(25).optional(),
            includeDiffs: z.boolean().optional(),
          })
          .optional(),
      })
      .nullable(),
    retentionDays: z.number().int().min(1).max(365),
    goal: z.string().trim().max(2000).nullable(),
    judgeEnabled: z.boolean().optional(),
    origin: z.string().optional(),
  });
}

export function createSchema(id: string) {
  const schema = fields(id);
  return schema.extend({
    webhook: schema.shape.webhook.default(null),
    notification: schema.shape.notification.default(null),
    goal: schema.shape.goal.default(null),
    retentionDays: schema.shape.retentionDays.default(30),
  });
}

export function patchSchema(id: string) {
  return fields(id)
    .omit({ origin: true })
    .partial()
    .extend({
      status: z.enum(["active", "paused"]).optional(),
    })
    .refine(body => Object.keys(body).length > 0, "Provide at least one field");
}

type Settings = z.output<ReturnType<typeof createSchema>>;
export type Definition = ReturnType<typeof definition>;

export function pageCount(settings: Settings) {
  return settings.targets.reduce((n, target) => n + target.urls.length, 0);
}

export function definition({ origin, ...settings }: Settings) {
  const judgeEnabled = settings.judgeEnabled ?? Boolean(settings.goal);
  const credits = pageCount(settings) * (judgeEnabled && settings.goal ? 2 : 1);
  return {
    ...settings,
    judgeEnabled,
    estimatedCreditsPerMonth: monthlyRuns(settings.schedule) * credits,
  };
}
