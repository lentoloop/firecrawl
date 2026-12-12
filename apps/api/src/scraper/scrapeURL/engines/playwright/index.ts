import { z } from "zod";
import { config } from "../../../../config";
import type { EngineScrapeResult } from "..";
import type { Meta } from "../..";
import { ProxySelectionError } from "../../error";
import { robustFetch } from "../../lib/fetch";
import { getInnerJson } from "@mendable/firecrawl-rs";

const STEALTH_DISABLED_ON_SERVICE =
  "Stealth mode is not enabled on the Playwright service. Set STEALTH_MODE=true on the Playwright service and make sure it runs a version with stealth support.";

let capabilityCache: { url: string; stealth: boolean; at: number } | undefined;

// An older Playwright service ignores the stealth field and would scrape
// directly, so confirm support before any request reaches the target.
async function serviceSupportsStealth(microserviceUrl: string) {
  const now = Date.now();
  if (
    capabilityCache?.url === microserviceUrl &&
    now - capabilityCache.at < 30_000
  ) {
    return capabilityCache.stealth;
  }
  let stealth = false;
  try {
    const res = await fetch(new URL("/capabilities", microserviceUrl), {
      signal: AbortSignal.timeout(3_000),
    });
    if (res.ok) {
      const body = (await res.json()) as { stealth?: unknown };
      stealth = body.stealth === true;
    }
  } catch {
    stealth = false;
  }
  capabilityCache = { url: microserviceUrl, stealth, at: now };
  return stealth;
}

export async function scrapeURLWithPlaywright(
  meta: Meta,
): Promise<EngineScrapeResult> {
  const explicitStealth =
    meta.options.proxy === "stealth" || meta.options.proxy === "enhanced";
  if (explicitStealth && !config.PLAYWRIGHT_STEALTH) {
    throw new ProxySelectionError(
      "Stealth proxy mode is not enabled on this server. Set PLAYWRIGHT_STEALTH=true on the API and STEALTH_MODE=true on the Playwright service, or use proxy basic or auto.",
    );
  }
  // An auto retry asks for stealth too; without it the retry stays basic.
  const stealth =
    config.PLAYWRIGHT_STEALTH && meta.featureFlags.has("stealthProxy");

  const microserviceUrl = config.PLAYWRIGHT_MICROSERVICE_URL;
  if (!microserviceUrl) {
    throw new Error("PLAYWRIGHT_MICROSERVICE_URL is not configured");
  }
  if (stealth && !(await serviceSupportsStealth(microserviceUrl))) {
    throw new ProxySelectionError(STEALTH_DISABLED_ON_SERVICE);
  }

  const response = await robustFetch({
    url: microserviceUrl,
    headers: {
      "Content-Type": "application/json",
    },
    body: {
      url: meta.rewrittenUrl ?? meta.url,
      wait_after_load: meta.options.waitFor,
      timeout: meta.abort.scrapeTimeout(),
      headers: meta.options.headers,
      skip_tls_verification: meta.options.skipTlsVerification,
      stealth,
    },
    method: "POST",
    logger: meta.logger.child("scrapeURLWithPlaywright/robustFetch"),
    schema: z.object({
      content: z.string(),
      pageStatusCode: z.number(),
      pageError: z.string().optional(),
      proxyError: z.enum(["connection_failed", "stealth_disabled"]).optional(),
      // Optional: older playwright-service builds don't send it.
      proxyUsed: z.enum(["basic", "stealth"]).optional(),
      contentType: z.string().optional(),
      // Optional: older playwright-service builds don't send it.
      url: z.string().optional(),
    }),
    mock: meta.mock,
    abort: meta.abort.asSignal(),
  });

  if (response.proxyError === "stealth_disabled") {
    throw new ProxySelectionError(STEALTH_DISABLED_ON_SERVICE);
  }

  if (response.proxyError === "connection_failed") {
    throw new ProxySelectionError(
      "Could not connect through the configured proxy.",
    );
  }

  if (stealth && response.proxyUsed !== "stealth") {
    throw new ProxySelectionError(STEALTH_DISABLED_ON_SERVICE);
  }

  if (response.contentType?.includes("application/json")) {
    response.content = await getInnerJson(response.content);
  }

  return {
    // The landed URL reported by the service. Redirect threat and blocklist
    // re-checks compare it against the requested URL. Falls back to the
    // requested URL for older services or a non-http(s) value (about:blank).
    url: landedHttpUrl(response.url) ?? meta.rewrittenUrl ?? meta.url,
    html: response.content,
    statusCode: response.pageStatusCode,
    error: response.pageError,
    contentType: response.contentType,

    proxyUsed: response.proxyUsed ?? "basic",
  };
}

function landedHttpUrl(url: string | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

export function playwrightMaxReasonableTime(meta: Meta): number {
  return (meta.options.waitFor ?? 0) + 30_000;
}
