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
export type AgentOutcome = z.infer<typeof outcome>;
const timeout: AgentOutcome = {
  status: "failed",
  error: "Agent time limit reached",
};

export async function createAgent(
  team: string,
  id: string,
  request: AgentRequest,
) {
  const meta = {
    deadline: Date.now() + config.AGENT_TIMEOUT_MS,
    threadId: crypto.randomUUID(),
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
  result: AgentOutcome,
  redis = getRedisConnection(),
  deadline?: number,
) {
  const expiresAt = new Date(Date.now() + retention * 1000).toISOString();
  const record = (outcome: AgentOutcome) =>
    JSON.stringify({ expiresAt, outcome });
  // DELETE may be the first request after expiry. Record the timeout atomically
  // and report an already-finished job to the caller in that case.
  return await redis.eval(
    `local meta = redis.call('HGET', KEYS[1], 'meta')
     if not meta then return -1 end
     local now = redis.call('TIME')
     local nowMs = now[1] * 1000 + math.floor(now[2] / 1000)
     if ARGV[3] ~= '' and nowMs >= tonumber(ARGV[3]) then return 0 end
     local expired = nowMs >= cjson.decode(meta).deadline
     local result = expired and ARGV[4] or ARGV[1]
     if redis.call('HSETNX', KEYS[1], 'result', result) == 0 then return 0 end
     redis.call('EXPIRE', KEYS[1], ARGV[2])
     return expired and 0 or 1`,
    1,
    key(team, id),
    record(result),
    retention,
    deadline ?? "",
    record(timeout),
  );
}

export async function readAgent(
  team: string,
  id: string,
  redis = getRedisConnection(),
) {
  const name = key(team, id);
  const [rawMeta, rawResult] = await redis.hmget(name, "meta", "result");
  if (!rawMeta) {
    return null;
  }
  const meta = metadata.parse(JSON.parse(rawMeta));
  let result = rawResult;
  if (!result && Date.now() >= meta.deadline) {
    // Also bound time spent backlogged or waiting for a worker.
    await finishAgent(team, id, timeout, redis);
    result = await redis.hget(name, "result");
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
