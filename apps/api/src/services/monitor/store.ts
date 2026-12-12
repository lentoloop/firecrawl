import type { PoolClient } from "pg";
import { v7 as uuid } from "uuid";
import { nuqPool } from "../worker/nuq";
import { pageCount } from "./definition";
import type { Definition } from "./definition";
import { nextRun } from "./schedule";

export const emptySummary = {
  totalPages: 0,
  same: 0,
  new: 0,
  changed: 0,
  removed: 0,
  error: 0,
};
type Summary = typeof emptySummary;

export type Monitor = {
  id: string;
  team_id: string;
  definition: Definition;
  status: "active" | "paused";
  next_run_at: Date | null;
  last_run_at: Date | null;
  current_check_id: string | null;
  last_check_summary: Summary | null;
  created_at: Date;
  updated_at: Date;
};

export type Run = Monitor & {
  check_id: string;
  lease_id: string;
  webhook: Definition["webhook"];
};

export type Check = {
  id: string;
  monitor_id: string;
  trigger: "scheduled" | "manual";
  scheduled_for: Date | null;
  status:
    | "queued"
    | "running"
    | "completed"
    | "partial"
    | "failed"
    | "skipped_overlap";
  summary: Summary;
  estimated_credits: number;
  error: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export function publicMonitor(row: Monitor) {
  return {
    ...row.definition,
    id: row.id,
    status: row.status,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    currentCheckId: row.current_check_id,
    lastCheckSummary: row.last_check_summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function publicCheck(row: Check) {
  return {
    id: row.id,
    monitorId: row.monitor_id,
    trigger: row.trigger,
    scheduledFor: row.scheduled_for,
    status: row.status,
    summary: row.summary,
    estimatedCredits: row.estimated_credits,
    error: row.error ?? null,
    actualCredits: row.finished_at ? 0 : null,
    reservedCredits: null,
    billingStatus: "not_applicable",
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function transaction<T>(fn: (client: PoolClient) => Promise<T>) {
  const db = await nuqPool.connect();
  try {
    await db.query("BEGIN");
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

export async function findMonitor(id: string, team: string, db?: PoolClient) {
  const { rows } = await (db ?? nuqPool).query<Monitor>(
    "SELECT * FROM nuq.monitors WHERE id=$1 AND team_id=$2" +
      (db ? " FOR UPDATE" : ""),
    [id, team],
  );
  return rows[0];
}

// Call only while holding the monitor row lock. Manual and scheduled runs
// both pass through this gate, so a second request cannot start a second job.
export async function enqueue(
  db: PoolClient,
  monitor: Monitor,
  trigger: Check["trigger"],
) {
  const overlap = !!monitor.current_check_id;
  const next =
    trigger === "scheduled"
      ? nextRun(monitor.definition.schedule)
      : monitor.next_run_at;
  const {
    rows: [check],
  } = await db.query<Check>(
    `INSERT INTO nuq.monitor_checks
      (id, monitor_id, trigger, scheduled_for, status, summary, estimated_credits, finished_at, lease_until, webhook)
      VALUES ($1,$2,$3,$4,$5,$6,$7,CASE WHEN $8 THEN now() END,now(),$9) RETURNING *`,
    [
      uuid(),
      monitor.id,
      trigger,
      trigger === "scheduled" ? monitor.next_run_at : null,
      overlap ? "skipped_overlap" : "queued",
      emptySummary,
      pageCount(monitor.definition) *
        (monitor.definition.goal && monitor.definition.judgeEnabled ? 2 : 1),
      overlap,
      overlap ? null : JSON.stringify(monitor.definition.webhook),
    ],
  );
  await db.query(
    `UPDATE nuq.monitors SET current_check_id=COALESCE(current_check_id,$2),
       next_run_at=$3, updated_at=now() WHERE id=$1`,
    [monitor.id, check.id, next],
  );
  return check;
}

export async function scheduleDue() {
  return transaction(async db => {
    const { rows } = await db.query<Monitor>(
      `SELECT * FROM nuq.monitors WHERE status='active' AND next_run_at<=now()
       ORDER BY next_run_at LIMIT 20 FOR UPDATE SKIP LOCKED`,
    );
    for (const monitor of rows) {
      await enqueue(db, monitor, "scheduled");
    }
  });
}

// No connection or row lock is held while waiting for NuQ. A worker that
// loses its lease cannot publish pages or complete a re-claimed check.
export async function claimCheck() {
  const { rows } = await nuqPool.query<Run>(
    `WITH ready AS (
      SELECT id FROM nuq.monitor_checks
      WHERE status IN ('queued','running') AND lease_until<=now()
      ORDER BY lease_until LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE nuq.monitor_checks c SET status='running', lease_id=gen_random_uuid(),
      lease_until=now()+interval '2 minutes', started_at=COALESCE(started_at,now()), updated_at=now()
    FROM ready, nuq.monitors m
    WHERE c.id=ready.id AND m.current_check_id=c.id AND c.monitor_id=m.id
    RETURNING m.*, c.id AS check_id, c.lease_id, c.webhook`,
  );
  return rows[0];
}
