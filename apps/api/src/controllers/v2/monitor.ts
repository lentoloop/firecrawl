import { Router } from "express";
import type { Response } from "express";
import { v7 as uuid } from "uuid";
import { z } from "zod";
import type { RequestWithAuth } from "./types";
import { wrap } from "../../routes/shared";
import { nuqPool } from "../../services/worker/nuq";
import {
  createSchema,
  definition,
  patchSchema,
} from "../../services/monitor/definition";
import type { Page } from "../../services/monitor/check";
import { nextRun } from "../../services/monitor/schedule";
import {
  enqueue,
  findMonitor,
  publicCheck,
  publicMonitor,
  transaction,
} from "../../services/monitor/store";
import type { Monitor, Check } from "../../services/monitor/store";

const list = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().nonnegative().default(0),
});
const checks = list.extend({
  status: z
    .enum([
      "queued",
      "running",
      "completed",
      "partial",
      "failed",
      "skipped_overlap",
      "skipped_no_credits",
    ])
    .optional(),
});
const detail = list.omit({ offset: true }).extend({
  skip: z.coerce.number().int().nonnegative().default(0),
  status: z.enum(["same", "new", "changed", "removed", "error"]).optional(),
});

function missing(res: Response, entity = "Monitor") {
  return res.status(404).json({ success: false, error: entity + " not found" });
}

export const monitorRouter = Router();

monitorRouter.post(
  "/",
  wrap(async (req: RequestWithAuth, res) => {
    const id = uuid();
    const settings = definition(createSchema(id).parse(req.body));
    const { rows } = await nuqPool.query<Monitor>(
      `INSERT INTO nuq.monitors (id, team_id, definition, status, next_run_at)
      VALUES ($1,$2,$3,'active',$4) RETURNING *`,
      [id, req.auth.team_id, settings, nextRun(settings.schedule)],
    );
    return res.json({ success: true, data: publicMonitor(rows[0]) });
  }),
);

monitorRouter.get(
  "/",
  wrap(async (req: RequestWithAuth, res) => {
    const { limit, offset } = list.parse(req.query);
    const { rows } = await nuqPool.query<Monitor>(
      `SELECT * FROM nuq.monitors WHERE team_id=$1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
      [req.auth.team_id, limit, offset],
    );
    return res.json({ success: true, data: rows.map(publicMonitor) });
  }),
);

monitorRouter.get(
  "/:monitorId",
  wrap(async (req: RequestWithAuth, res) => {
    const monitor = await findMonitor(
      z.uuid().parse(req.params.monitorId),
      req.auth.team_id,
    );
    return monitor
      ? res.json({ success: true, data: publicMonitor(monitor) })
      : missing(res);
  }),
);

monitorRouter.patch(
  "/:monitorId",
  wrap(async (req: RequestWithAuth, res) => {
    const id = z.uuid().parse(req.params.monitorId);
    const { status, ...patch } = patchSchema(id).parse(req.body);
    const result = await transaction(async db => {
      const current = await findMonitor(id, req.auth.team_id, db);
      if (!current) {
        return null;
      }
      if (current.current_check_id && patch.targets) {
        return "busy";
      }
      const state = status ?? current.status;
      const settings = definition({
        ...current.definition,
        ...patch,
        judgeEnabled:
          patch.judgeEnabled ??
          (patch.goal !== undefined
            ? !!patch.goal
            : current.definition.judgeEnabled),
      });
      const next =
        state === "paused"
          ? null
          : patch.schedule || !current.next_run_at
            ? nextRun(settings.schedule)
            : current.next_run_at;
      if (patch.webhook !== undefined) {
        // Pending deliveries must never be redirected to a replacement endpoint.
        await db.query(
          `DELETE FROM nuq.monitor_deliveries d USING nuq.monitor_checks c
        WHERE d.check_id=c.id AND c.monitor_id=$1`,
          [id],
        );
      }
      const { rows } = await db.query<Monitor>(
        `UPDATE nuq.monitors SET definition=$2, status=$3, next_run_at=$4, updated_at=now() WHERE id=$1 RETURNING *`,
        [id, settings, state, next],
      );
      return rows[0];
    });
    if (!result) {
      return missing(res);
    }
    if (result === "busy") {
      return res.status(409).json({
        success: false,
        error: "Cannot replace targets during a check",
      });
    }
    return res.json({ success: true, data: publicMonitor(result) });
  }),
);

monitorRouter.delete(
  "/:monitorId",
  wrap(async (req: RequestWithAuth, res) => {
    const id = z.uuid().parse(req.params.monitorId);
    const { rowCount } = await nuqPool.query(
      "DELETE FROM nuq.monitors WHERE id=$1 AND team_id=$2",
      [id, req.auth.team_id],
    );
    return rowCount ? res.json({ success: true }) : missing(res);
  }),
);

monitorRouter.post(
  "/:monitorId/run",
  wrap(async (req: RequestWithAuth, res) => {
    const id = z.uuid().parse(req.params.monitorId);
    const check = await transaction(async db => {
      const monitor = await findMonitor(id, req.auth.team_id, db);
      return monitor && enqueue(db, monitor, "manual");
    });
    if (!check) {
      return missing(res);
    }
    return res.json({ success: true, id: check.id, data: publicCheck(check) });
  }),
);

monitorRouter.get(
  "/:monitorId/checks",
  wrap(async (req: RequestWithAuth, res) => {
    const id = z.uuid().parse(req.params.monitorId);
    const { limit, offset, status } = checks.parse(req.query);
    if (!(await findMonitor(id, req.auth.team_id))) {
      return missing(res);
    }
    const { rows } = await nuqPool.query<Check>(
      `SELECT * FROM nuq.monitor_checks WHERE monitor_id=$1 AND ($2::text IS NULL OR status=$2)
      ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
      [id, status, limit, offset],
    );
    return res.json({ success: true, data: rows.map(publicCheck) });
  }),
);

monitorRouter.get(
  "/:monitorId/checks/:checkId",
  wrap(async (req: RequestWithAuth, res) => {
    const monitorId = z.uuid().parse(req.params.monitorId);
    const checkId = z.uuid().parse(req.params.checkId);
    const { limit, skip, status } = detail.parse(req.query);
    const {
      rows: [check],
    } = await nuqPool.query<Check>(
      `SELECT c.* FROM nuq.monitor_checks c JOIN nuq.monitors m ON c.monitor_id=m.id
     WHERE c.id=$1 AND c.monitor_id=$2 AND m.team_id=$3`,
      [checkId, monitorId, req.auth.team_id],
    );
    if (!check) {
      return missing(res, "Monitor check");
    }
    const { rows } = await nuqPool.query<{
      id: string;
      target_id: string;
      url: string;
      result: Page;
      created_at: Date;
    }>(
      `SELECT id, target_id, url, result, created_at FROM nuq.monitor_pages
     WHERE check_id=$1 AND ($2::text IS NULL OR result->>'status'=$2)
     ORDER BY created_at,id LIMIT $3 OFFSET $4`,
      [checkId, status, limit + 1, skip],
    );
    const pages = rows.slice(0, limit).map(row => ({
      id: row.id,
      targetId: row.target_id,
      url: row.url,
      ...row.result,
      createdAt: row.created_at,
    }));
    const query = new URLSearchParams({
      skip: String(skip + limit),
      limit: String(limit),
    });
    if (status) {
      query.set("status", status);
    }
    const next =
      rows.length > limit
        ? `${req.protocol}://${req.host}/v2/monitor/${monitorId}/checks/${checkId}?${query}`
        : null;
    return res.json({
      success: true,
      next,
      data: { ...publicCheck(check), pages, next },
    });
  }),
);
