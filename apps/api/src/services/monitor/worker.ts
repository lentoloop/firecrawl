import { setTimeout as delay } from "node:timers/promises";
import { config } from "../../config";
import { logger } from "../../lib/logger";
import { createWebhookSender, WebhookEvent } from "../webhook";
import type { WebhookEventDataMap } from "../webhook/types";
import { nuqPool } from "../worker/nuq";
import { executeCheck, finishCheck } from "./check";
import { claimCheck, scheduleDue } from "./store";
import type { Monitor, Check } from "./store";

type Delivery = {
  delivery_id: string;
  attempts: number;
  team_id: string;
  webhook: Monitor["definition"]["webhook"];
  check_id: string;
  monitor_id: string;
  summary: Check["summary"];
  status: Check["status"];
  check_error: string | null;
  url: string | null;
  result: WebhookEventDataMap[WebhookEvent.MONITOR_PAGE]["data"][number] | null;
};

async function deliver() {
  // Claim one delivery with a lease longer than the sender's 10 second timeout.
  const {
    rows: [event],
  } = await nuqPool.query<Delivery>(
    `WITH ready AS (
       SELECT id FROM nuq.monitor_deliveries WHERE deliver_at<=now()
       ORDER BY deliver_at, page_id NULLS LAST LIMIT 1 FOR UPDATE SKIP LOCKED
     ), claimed AS (
       UPDATE nuq.monitor_deliveries d SET deliver_at=now()+interval '1 minute'
       FROM ready WHERE d.id=ready.id RETURNING d.*
     )
     SELECT d.id AS delivery_id,d.attempts,d.check_id,c.monitor_id,c.summary,c.status,c.error AS check_error,
       m.team_id,c.webhook,p.url,p.result
     FROM claimed d JOIN nuq.monitor_checks c ON c.id=d.check_id
       JOIN nuq.monitors m ON m.id=c.monitor_id LEFT JOIN nuq.monitor_pages p ON p.id=d.page_id`,
  );
  if (!event) {
    return false;
  }
  try {
    if (event.webhook) {
      const sender = await createWebhookSender({
        teamId: event.team_id,
        jobId: event.check_id,
        webhook: event.webhook,
        v0: false,
      });
      const ids = { monitorId: event.monitor_id, checkId: event.check_id };
      if (event.result && event.url) {
        const {
          status,
          previousScrapeId,
          currentScrapeId,
          error,
          diff,
          judgment,
        } = event.result;
        await sender?.send(
          WebhookEvent.MONITOR_PAGE,
          {
            success: status !== "error",
            awaitWebhook: true,
            error: error ?? undefined,
            data: [
              {
                ...ids,
                url: event.url,
                status,
                previousScrapeId,
                currentScrapeId,
                error,
                diff,
                judgment,
                isMeaningful: judgment?.meaningful ?? null,
              },
            ],
          },
          event.delivery_id,
        );
      } else {
        await sender?.send(
          WebhookEvent.MONITOR_CHECK_COMPLETED,
          {
            success: event.status === "completed",
            awaitWebhook: true,
            error: event.check_error ?? undefined,
            data: [
              {
                ...ids,
                status: event.status,
                summary: event.summary,
                error: event.check_error ?? null,
              },
            ],
          },
          event.delivery_id,
        );
      }
    }
    await nuqPool.query("DELETE FROM nuq.monitor_deliveries WHERE id=$1", [
      event.delivery_id,
    ]);
  } catch (error: unknown) {
    const minutes = [1, 5, 15][event.attempts] ?? null;
    await nuqPool.query(
      `UPDATE nuq.monitor_deliveries SET attempts=attempts+1,deliver_at=now()+$2::int*interval '1 minute'
       WHERE id=$1`,
      [event.delivery_id, minutes],
    );
    logger.warn("Monitor webhook delivery failed", {
      webhookId: event.delivery_id,
      minutes,
      error,
    });
  }
  return true;
}

async function performCheck() {
  const run = await claimCheck();
  if (!run) {
    return false;
  }
  try {
    await executeCheck(run);
  } catch (error) {
    // Only the current lease holder can finish the check and release the monitor.
    await finishCheck(
      run,
      error instanceof Error ? error.message : "The check failed",
    );
    throw error;
  }
  return true;
}

export async function runMonitorWorker(stopping: () => boolean) {
  if (config.NUQ_BACKEND === "fdb") {
    return;
  }
  const { rows } = await nuqPool.query<{ installed: boolean }>(
    "SELECT to_regclass('nuq.monitors') IS NOT NULL AS installed",
  );
  if (!rows[0].installed) {
    logger.warn(
      "To enable page monitors, apply apps/nuq-postgres/monitor.sql and restart the worker",
    );
    return;
  }

  async function poll(task: () => Promise<boolean>, interval: number) {
    while (!stopping()) {
      try {
        if (await task()) {
          continue;
        }
      } catch (error: unknown) {
        logger.error("Monitor worker failed", { error });
      }
      await delay(interval);
    }
  }

  await Promise.all([
    poll(async () => {
      await scheduleDue();
      return false;
    }, 2000),
    poll(performCheck, 1000),
    poll(deliver, 1000),
  ]);
}
