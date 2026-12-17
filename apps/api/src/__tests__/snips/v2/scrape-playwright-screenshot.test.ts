import { decode } from "jpeg-js";
import {
  ALLOW_TEST_SUITE_WEBSITE,
  describeIf,
  HAS_PLAYWRIGHT,
  TEST_SELF_HOST,
  TEST_SUITE_WEBSITE,
} from "../lib";
import type { Identity } from "./lib";
import { idmux, scrape, scrapeRaw, scrapeTimeout } from "./lib";

function decodeScreenshot(screenshot: string | undefined) {
  const prefix = "data:image/jpeg;base64,";
  expect(screenshot?.startsWith(prefix)).toBe(true);
  const bytes = Buffer.from(screenshot!.slice(prefix.length), "base64");
  const { width, height, data } = decode(bytes, { tolerantDecoding: false });
  expect(data.length).toBe(width * height * 4);
  return { width, height, size: bytes.length };
}

describeIf(TEST_SELF_HOST && HAS_PLAYWRIGHT && ALLOW_TEST_SUITE_WEBSITE)(
  "Playwright screenshot format",
  () => {
    const url = `${TEST_SUITE_WEBSITE}/code-block/`;
    let identity: Identity;

    beforeAll(async () => {
      identity = await idmux({ name: "playwright-screenshot" });
    }, scrapeTimeout);

    it(
      "captures the default viewport and the entire long page",
      async () => {
        const viewport = await scrape(
          { url, formats: [{ type: "screenshot" }] },
          identity,
        );
        const image = decodeScreenshot(viewport.screenshot);
        expect(image).toMatchObject({ width: 1280, height: 800 });
        expect(viewport.warning ?? "").not.toContain("screenshot");

        const fullPage = await scrape(
          { url, formats: [{ type: "screenshot", fullPage: true }] },
          identity,
        );
        const fullImage = decodeScreenshot(fullPage.screenshot);
        expect(fullImage.width).toBe(image.width);
        expect(fullImage.height).toBeGreaterThan(image.height);
        expect(fullPage.warning ?? "").not.toContain("screenshot");
      },
      scrapeTimeout,
    );

    it(
      "honors a custom viewport and JPEG quality alongside markdown",
      async () => {
        const viewport = { width: 640, height: 360 };
        const capture = async (quality: number) => {
          const result = await scrape(
            {
              url,
              formats: ["markdown", { type: "screenshot", viewport, quality }],
            },
            identity,
          );
          expect(result.markdown).toContain("Inline Code Backticks Test");
          const image = decodeScreenshot(result.screenshot);
          expect(image).toMatchObject(viewport);
          return image.size;
        };
        const low = await capture(10);
        const high = await capture(95);
        expect(high).toBeGreaterThan(low);
      },
      scrapeTimeout,
    );

    it(
      "captures a clipped JPEG and an element PNG in the requested formats",
      async () => {
        const clipped = await scrape(
          {
            url,
            formats: [
              {
                type: "screenshot",
                format: "jpeg",
                clip: { x: 5, y: 15, width: 90, height: 45 },
              },
            ],
          },
          identity,
        );
        expect(decodeScreenshot(clipped.screenshot)).toMatchObject({
          width: 90,
          height: 45,
        });

        const element = await scrape(
          {
            url,
            formats: [{ type: "screenshot", selector: "h1", format: "png" }],
          },
          identity,
        );
        const prefix = "data:image/png;base64,";
        expect(element.screenshot?.startsWith(prefix)).toBe(true);
        const bytes = Buffer.from(
          element.screenshot!.slice(prefix.length),
          "base64",
        );
        expect(bytes.toString("ascii", 12, 16)).toBe("IHDR");
        expect(bytes.readUInt32BE(20)).toBeLessThan(800);
      },
      scrapeTimeout,
    );

    it(
      "returns a capture error for a missing screenshot element",
      async () => {
        const response = await scrapeRaw(
          {
            url,
            timeout: 5_000,
            formats: [
              { type: "screenshot", selector: "#missing-screenshot-element" },
            ],
          },
          identity,
        );
        expect(response.statusCode).toBeGreaterThanOrEqual(400);
        expect(response.body).toMatchObject({
          success: false,
          code: "SCRAPE_ACTION_ERROR",
          error: expect.stringContaining("Screenshot"),
        });
      },
      scrapeTimeout,
    );

    it(
      "rejects an out-of-range quality with a validation error",
      async () => {
        const response = await scrapeRaw(
          { url, formats: [{ type: "screenshot", quality: 101 }] },
          identity,
        );
        expect(response.statusCode).toBe(400);
        expect(response.body).toMatchObject({
          success: false,
          code: "BAD_REQUEST",
          error: "Bad Request",
        });
        expect(JSON.stringify(response.body.details)).toContain("quality");
      },
      scrapeTimeout,
    );
  },
);
