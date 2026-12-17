import { z } from "zod";
import { config } from "../../../../config";
import { calculateTotalWaitTime } from "../../../../controllers/v2/types";
import { hasFormatOfType } from "../../../../lib/format-utils";
import type { EngineScrapeResult } from "..";
import type { Meta } from "../..";
import { ActionError } from "../../error";
import { robustFetch } from "../../lib/fetch";
import { getInnerJson } from "@mendable/firecrawl-rs";
import {
  isDirectMarkdownContentType,
  withMarkdownNegotiationHeaders,
} from "../../lib/markdownOptions";

const playwrightResponse = z.union([
  z.object({ actionError: z.string() }),
  z.object({
    content: z.string(),
    pageStatusCode: z.number(),
    pageError: z.string().optional(),
    contentType: z.string().optional(),
    etag: z.string().optional(),
    screenshot: z.string().min(1).optional(),
    // Optional: older playwright-service builds don't send it.
    url: z.string().optional(),
    actions: z
      .object({
        screenshots: z.array(z.string()),
        scrapes: z.array(z.object({ url: z.string(), html: z.string() })),
        javascriptReturns: z.array(
          z.object({ type: z.string(), value: z.unknown() }),
        ),
        pdfs: z.array(z.string()),
      })
      .optional(),
  }),
]);

export async function scrapeURLWithPlaywright(
  meta: Meta,
): Promise<EngineScrapeResult> {
  const microserviceUrl = config.PLAYWRIGHT_MICROSERVICE_URL;
  if (!microserviceUrl) {
    throw new Error("PLAYWRIGHT_MICROSERVICE_URL is not configured");
  }

  const waitAfterLoad =
    typeof meta.options.waitFor === "number" ? meta.options.waitFor : 0;
  const checkSelector =
    typeof meta.options.waitFor === "string" ? meta.options.waitFor : undefined;

  const response = await robustFetch({
    url: microserviceUrl,
    headers: {
      "Content-Type": "application/json",
    },
    body: {
      url: meta.rewrittenUrl ?? meta.url,
      actions: meta.options.actions,
      wait_after_load: waitAfterLoad,
      check_selector: checkSelector,
      // The service's default 15s deadline can be shorter than a valid wait.
      timeout:
        meta.abort.scrapeTimeout() ??
        (meta.options.actions?.length
          ? playwrightMaxReasonableTime(meta)
          : undefined),
      headers: withMarkdownNegotiationHeaders(
        meta.options.headers,
        meta.options.formats,
      ),
      skip_tls_verification: meta.options.skipTlsVerification,
      screenshot: hasFormatOfType(meta.options.formats, "screenshot"),
    },
    method: "POST",
    logger: meta.logger.child("scrapeURLWithPlaywright/robustFetch"),
    schema: playwrightResponse,
    mock: meta.mock,
    abort: meta.abort.asSignal(),
  });

  if ("actionError" in response) {
    throw new ActionError(response.actionError);
  }
  if (
    meta.options.actions?.length &&
    !response.actions &&
    !response.pageError
  ) {
    throw new ActionError(
      "The Playwright service did not run the requested actions. Update the service to a version with action support.",
    );
  }

  const isDirectMarkdown = isDirectMarkdownContentType(response.contentType);
  if (response.contentType?.includes("application/json")) {
    response.content = await getInnerJson(response.content);
  } else if (
    isDirectMarkdown &&
    looksLikeChromiumPreWrapper(response.content)
  ) {
    response.content = await getInnerJson(response.content);
  }

  return {
    // The landed URL reported by the service. Redirect threat and blocklist
    // re-checks compare it against the requested URL. Falls back to the
    // requested URL for older services or a non-http(s) value (about:blank).
    url: landedHttpUrl(response.url) ?? meta.rewrittenUrl ?? meta.url,
    html: response.content,
    markdown: isDirectMarkdown ? response.content : undefined,
    statusCode: response.pageStatusCode,
    error: response.pageError,
    actions: response.actions,
    contentType: response.contentType,
    etag: response.etag?.trim() || undefined,
    screenshot: response.screenshot,
    proxyUsed: "basic",
  };
}

function looksLikeChromiumPreWrapper(content: string): boolean {
  const trimmed = content.trim();
  const head = trimmed.slice(0, 512).toLowerCase();
  const tail = trimmed.slice(-256).toLowerCase();
  return (
    head.startsWith("<html") &&
    head.includes('<meta name="color-scheme" content="light dark">') &&
    head.includes("<body") &&
    head.includes("<pre") &&
    tail.includes("</pre>") &&
    tail.endsWith("</html>")
  );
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
  return (
    calculateTotalWaitTime(meta.options.actions, meta.options.waitFor) + 30_000
  );
}
