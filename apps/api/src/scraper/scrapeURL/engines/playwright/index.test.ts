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

describe("scrapeURLWithPlaywright stealth routing", () => {
  beforeEach(() => {
    robustFetch.mockReset();
  });

  it("sends stealth scrapes to the stealth route", async () => {
    robustFetch.mockResolvedValue({
      content: "<p>ok</p>",
      pageStatusCode: 200,
      proxyUsed: "stealth",
    });
    const result = await scrapeURLWithPlaywright(meta("stealth"));
    expect(robustFetch.mock.calls[0][0].url).toBe(
      "http://playwright.test/scrape/stealth",
    );
    expect(result.proxyUsed).toBe("stealth");
  });

  it("rejects stealth when the service has no stealth route", async () => {
    // An older service answers 404 for the route and never navigates.
    robustFetch.mockRejectedValue(
      new Error("Request sent failure status", {
        cause: { response: { status: 404, body: "Cannot POST" } },
      }),
    );
    await expect(scrapeURLWithPlaywright(meta("stealth"))).rejects.toThrow(
      ProxySelectionError,
    );
  });

  it("rejects a stealth scrape the service reports as basic", async () => {
    robustFetch.mockResolvedValue({
      content: "<p>ok</p>",
      pageStatusCode: 200,
      proxyUsed: "basic",
    });
    await expect(scrapeURLWithPlaywright(meta("stealth"))).rejects.toThrow(
      ProxySelectionError,
    );
  });

  it("keeps basic scrapes on the original route", async () => {
    robustFetch.mockResolvedValue({
      content: "<p>ok</p>",
      pageStatusCode: 200,
    });
    const result = await scrapeURLWithPlaywright(meta("basic"));
    expect(robustFetch.mock.calls[0][0].url).toBe(
      "http://playwright.test/scrape",
    );
    expect(result.proxyUsed).toBe("basic");
  });
});
