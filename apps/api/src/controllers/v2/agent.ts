import type { Response } from "express";
import { v7 as uuidv7 } from "uuid";
import { compileAgentSchema } from "../../lib/agent-schema";
import { service } from "../../service";
import {
  createAgent,
  finishAgent,
  readAgent,
} from "../../services/agent-store";
import { addScrapeJob } from "../../services/queue-jobs";
import { agentRequestSchema } from "./types";
import type {
  CrawlStatusParams,
  DefaultRequestParams,
  RequestWithAuth,
} from "./types";

export async function agentController(
  req: RequestWithAuth<DefaultRequestParams, unknown>,
  res: Response,
) {
  const parsed = agentRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: "Invalid request body",
      details: parsed.error.issues,
    });
  }
  const request = parsed.data;
  if (request.schema) {
    try {
      compileAgentSchema(request.schema);
    } catch {
      return res.status(400).json({
        success: false,
        error: "Invalid JSON schema or unsupported schema feature",
      });
    }
  }
  if (req.ctx?.zeroDataRetention) {
    return res.status(400).json({
      success: false,
      error: "Self-hosted Agent requires result storage",
    });
  }
  if (!service.llmProviders.enabled().length) {
    return res.status(503).json({
      success: false,
      code: "AGENT_NOT_CONFIGURED",
      error: "Agent is not configured. Set OPENAI_API_KEY or OLLAMA_BASE_URL.",
    });
  }

  const team = req.auth.team_id;
  const id = uuidv7();
  const { threadId, deadline } = await createAgent(team, id, request);
  try {
    await addScrapeJob(
      {
        mode: "agent",
        deadline,
        team_id: team,
        request,
        ctx: req.ctx,
        origin: request.origin ?? "api",
        apiKeyId: req.ctx?.apiKeyId ?? null,
        zeroDataRetention: false,
        backlogTimeoutMs: Math.max(1, deadline - Date.now()),
      },
      id,
    );
  } catch (error) {
    await finishAgent(team, id, {
      status: "failed",
      error: "Agent could not be queued",
    });
    throw error;
  }
  return res.status(200).json({ success: true, id, threadId, threadTurn: 1 });
}

export async function agentStatusController(
  req: RequestWithAuth<CrawlStatusParams>,
  res: Response,
) {
  const job = await readAgent(req.auth.team_id, req.params.jobId);
  if (!job) {
    return res
      .status(404)
      .json({ success: false, error: "Agent job not found" });
  }
  const { deadline: _deadline, safe, ...status } = job;
  if (status.status === "failed") {
    status.creditsUsed = 0;
  }
  // Typed SDKs expose message even when they discard additional fields.
  const message =
    status.status === "completed"
      ? ["Sources", ...status.sources].join("\n")
      : undefined;
  return res.status(200).json({
    success: true,
    threadTurn: 1,
    mode: "extract",
    ...status,
    safe: safe || undefined,
    message,
  });
}

export async function agentCancelController(
  req: RequestWithAuth<CrawlStatusParams>,
  res: Response,
) {
  const cancelled = await finishAgent(req.auth.team_id, req.params.jobId, {
    status: "failed",
    error: "Agent job cancelled",
  });
  if (cancelled === -1) {
    return res
      .status(404)
      .json({ success: false, error: "Agent job not found" });
  }
  if (cancelled === 0) {
    return res
      .status(409)
      .json({ success: false, error: "Agent already finished" });
  }
  return res.status(200).json({ success: true });
}
