import { z } from "zod";
import type { AgentRequest } from "../controllers/v2/types";
import { config } from "../config";
import { jsonValueSchema } from "../lib/json-types";
import { getRedisConnection } from "./queue-service";

// Standalone NuQ jobs expire sooner than the Agent API's 24-hour retention.
const retention = 24 * 60 * 60;
const key = (team: string, id: string) => `agent:${team}:${id}`;
const metadata = z.object({
  deadline: z.number(),
  threadId: z.string(),
  effort: z.string().optional(),
  safe: z.boolean().optional(),
});
const outcome = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("completed"),
    data: jsonValueSchema,
    sources: z.array(z.string()),
    creditsUsed: z.number(),
  }),
  z.object({
    status: z.literal("failed"),
    error: z.string(),
    stopReason: z.literal("credit_limit_reached").optional(),
    creditsUsed: z.number().optional(),
  }),
]);
const terminal = z.object({ expiresAt: z.string(), outcome });

export async function createAgent(
  team: string,
  id: string,
  request: AgentRequest,
) {
  const meta = {
    deadline: Date.now() + config.AGENT_TIMEOUT_MS,
    threadId: crypto.randomUUID(),
    effort: request.effort,
    safe: request.safe,
  };
  const redis = getRedisConnection();
  const name = key(team, id);
  await redis
    .multi()
    .hset(name, "meta", JSON.stringify(meta))
    .expire(name, retention + Math.ceil(config.AGENT_TIMEOUT_MS / 1000))
    .exec();
  return meta;
}

// Only the first terminal write wins, even when cancellation races the worker.
// An expired or missing key must never be recreated by a late worker.
export async function finishAgent(
  team: string,
  id: string,
  result: z.infer<typeof outcome>,
) {
  const record = {
    expiresAt: new Date(Date.now() + retention * 1000).toISOString(),
    outcome: result,
  };
  return await getRedisConnection().eval(
    `if redis.call('HEXISTS', KEYS[1], 'meta') == 0 then return -1 end
     if redis.call('HSETNX', KEYS[1], 'result', ARGV[1]) == 0 then return 0 end
     redis.call('EXPIRE', KEYS[1], ARGV[2])
     return 1`,
    1,
    key(team, id),
    JSON.stringify(record),
    retention,
  );
}

export async function readAgent(team: string, id: string) {
  const name = key(team, id);
  const [rawMeta, rawResult] = await getRedisConnection().hmget(
    name,
    "meta",
    "result",
  );
  if (!rawMeta) {
    return null;
  }
  const meta = metadata.parse(JSON.parse(rawMeta));
  let result = rawResult;
  if (!result && Date.now() >= meta.deadline) {
    // Also bound time spent backlogged or waiting for a worker.
    await finishAgent(team, id, {
      status: "failed",
      error: "Agent time limit reached",
    });
    result = await getRedisConnection().hget(name, "result");
  }
  if (result) {
    const { expiresAt, outcome } = terminal.parse(JSON.parse(result));
    return { ...meta, ...outcome, expiresAt };
  }
  return {
    ...meta,
    status: "processing" as const,
    expiresAt: new Date(meta.deadline + retention * 1000).toISOString(),
  };
}
