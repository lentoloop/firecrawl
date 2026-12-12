import { createLogger } from "winston";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { processAgent } from "./agent";

const { redis, generateText } = vi.hoisted(() => ({
  redis: {
    hmget: vi.fn(),
    eval: vi.fn(),
    disconnect: vi.fn(),
  },
  generateText: vi.fn(),
}));

vi.mock("../queue-service", () => ({
  getRedisConnection: () => ({ ...redis, duplicate: () => redis }),
}));
vi.mock("ai", () => ({
  generateText,
  Output: { object: vi.fn() },
}));
vi.mock("../../lib/generic-ai", () => ({ getModel: () => ({}) }));
vi.mock("../../controllers/v2/types", () => ({}));
vi.mock("../../lib/cost-tracking", () => ({}));
vi.mock("../../scraper/scrapeURL", () => ({}));
vi.mock("../../search/v2", () => ({}));
vi.mock("../../service", () => ({}));

const remaining = 1600;
const hang = () => new Promise<never>(() => {});

beforeEach(() => {
  vi.useFakeTimers();
  const meta = { threadId: "thread", deadline: Date.now() + remaining };
  redis.hmget.mockResolvedValueOnce([JSON.stringify(meta), null]);
  redis.eval.mockResolvedValue(1);
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function runToDeadline() {
  const settled = vi.fn();
  const job = processAgent(
    "job",
    { prompt: "Find the price" },
    { teamId: "team", zeroDataRetention: false },
    createLogger({ silent: true }),
    Date.now() + remaining,
  );
  void job.then(settled);
  await vi.advanceTimersByTimeAsync(remaining);
  expect(settled).toHaveBeenCalledOnce();
  expect(redis.disconnect).toHaveBeenCalledOnce();
}

it("bounds a stalled first read by the remaining queue deadline", async () => {
  redis.hmget.mockReset().mockImplementation(hang);
  await runToDeadline();
  expect(redis.hmget).toHaveBeenCalledOnce();
  expect(generateText).not.toHaveBeenCalled();
});

it("keeps only one cancellation read in flight and aborts at the deadline", async () => {
  redis.hmget.mockImplementation(hang);
  generateText.mockImplementation(hang);
  await runToDeadline();
  expect(redis.hmget).toHaveBeenCalledTimes(2);
  expect(generateText.mock.calls[0][0].abortSignal.aborted).toBe(true);
  expect(redis.eval).not.toHaveBeenCalled();
});

it("stops polling before a stalled terminal write and leaves by the deadline", async () => {
  generateText.mockRejectedValue(new Error("model failure"));
  redis.eval.mockImplementation(hang);
  await runToDeadline();
  expect(redis.eval).toHaveBeenCalledOnce();
  expect(redis.hmget).toHaveBeenCalledOnce();
});
