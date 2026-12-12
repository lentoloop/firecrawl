import { ProxySelectionError } from "../../error";

const config = vi.hoisted(() => ({
  PLAYWRIGHT_STEALTH: true,
  PLAYWRIGHT_MICROSERVICE_URL: "http://playwright.test/scrape",
}));
vi.mock("../../../../config", () => ({ config }));

const robustFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/fetch", () => ({ robustFetch }));

import { scrapeURLWithPlaywright } from ".";

function meta(proxy: "stealth" | "basic") {
  return {
    url: "https://example.com/",
    options: { proxy, waitFor: 0 },
    featureFlags: new Set(proxy === "stealth" ? ["stealthProxy"] : []),
    logger: { child: () => ({}) },
    abort: { scrapeTimeout: () => 10_000, asSignal: () => undefined },
    mock: null,
  } as any;
}

describe("scrapeURLWithPlaywright stealth support check", () => {
  beforeEach(() => {
    robustFetch.mockReset();
    vi.unstubAllGlobals();
  });

  it("rejects stealth before scraping when the service lacks /capabilities", async () => {
    // An older service answers 404 and would ignore the stealth field.
    config.PLAYWRIGHT_MICROSERVICE_URL = "http://old-service.test/scrape";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Not Found", { status: 404 })),
    );
    await expect(scrapeURLWithPlaywright(meta("stealth"))).rejects.toThrow(
      ProxySelectionError,
    );
    expect(robustFetch).not.toHaveBeenCalled();
  });

  it("rejects a stealth scrape the service reports as basic", async () => {
    config.PLAYWRIGHT_MICROSERVICE_URL = "http://new-service.test/scrape";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ stealth: true })),
    );
    robustFetch.mockResolvedValue({
      content: "<p>ok</p>",
      pageStatusCode: 200,
      proxyUsed: "basic",
    });
    await expect(scrapeURLWithPlaywright(meta("stealth"))).rejects.toThrow(
      ProxySelectionError,
    );
  });

  it("does not check capabilities for basic scrapes", async () => {
    config.PLAYWRIGHT_MICROSERVICE_URL = "http://basic-service.test/scrape";
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    robustFetch.mockResolvedValue({
      content: "<p>ok</p>",
      pageStatusCode: 200,
    });
    const result = await scrapeURLWithPlaywright(meta("basic"));
    expect(result.proxyUsed).toBe("basic");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
