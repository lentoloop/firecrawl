import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import express from "express";
import request from "supertest";
import { config } from "../../../config";
import { coreParts, defaultModules, openAuth } from "../../../service";
import { testService, withService } from "../../../service/testing";
import {
  HAS_PLAYWRIGHT,
  TEST_SELF_HOST,
  TEST_SUITE_WEBSITE,
  itIf,
} from "../lib";
import { idmux, scrape, scrapeTimeout } from "./lib";

// Only start and stop our own Playwright child on an assigned fixture port.
const port = process.env.TEST_ACTIONS_PORT;
const endpoint = `http://127.0.0.1:${port}`;
async function withBrowser(allowLocal: boolean, fn: () => Promise<void>) {
  const child = spawn(process.execPath, ["--import", "tsx", "api.ts"], {
    cwd: "../playwright-service-ts",
    env: {
      ...process.env,
      PORT: port,
      ALLOW_LOCAL_WEBHOOKS: String(allowLocal),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    let ready = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (chunk.includes("Server is running")) {
        ready = true;
      }
    });
    for (let i = 0; i < 200 && !ready && child.exitCode === null; i++) {
      await sleep(50);
    }
    if (!ready) {
      throw new Error("Fixture browser did not start");
    }
    await fn();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGINT");
      await exited;
    }
  }
}

itIf(TEST_SELF_HOST && HAS_PLAYWRIGHT && !!port)(
  "returns 404 after a real Playwright restart and enforces private navigation without the override",
  async () => {
    const identity = await idmux({ name: "interact-restart", credits: 10 });
    const create = async () => {
      const doc = await scrape({ url: TEST_SUITE_WEBSITE }, identity);
      return "/v2/scrape/" + doc.metadata.scrapeId + "/interact";
    };
    const path = await create();
    const original = config.PLAYWRIGHT_MICROSERVICE_URL;
    const service = testService(defaultModules(), coreParts(), {
      auth: openAuth(identity.teamId),
    });
    try {
      config.PLAYWRIGHT_MICROSERVICE_URL = endpoint + "/scrape";
      await withService(service, async () => {
        const { v2Router } = await import("../../../routes/v2.js");
        const app = express().use(express.json()).use("/v2", v2Router);
        const run = () =>
          request(app).post(path).send({ code: "page.title()" });
        await withBrowser(true, async () => {
          expect((await run()).status).toBe(200);
        });
        await withBrowser(false, async () => {
          const lost = await run();
          expect(lost.status).toBe(404);
          expect(lost.body).toEqual({
            success: false,
            error: "Session not found.",
          });
          expect((await request(app).delete(path)).status).toBe(404);
          const other = await create();
          const blocked = await request(app)
            .post(other)
            .send({ code: `page.goto("${TEST_SUITE_WEBSITE}/private")` });
          expect(blocked.status).toBe(400);
          expect(blocked.body.error).toMatch(/blocked.*page.goto/i);
          expect(
            await (await fetch(endpoint + "/health")).json(),
          ).toMatchObject({ activeSessions: 0, browserContexts: 0 });
        });
      });
    } finally {
      config.PLAYWRIGHT_MICROSERVICE_URL = original;
    }
  },
  scrapeTimeout,
);
