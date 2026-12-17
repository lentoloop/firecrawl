import type { Page } from 'playwright';

type ScreenshotFormat = 'png' | 'jpeg' | 'webp';

export interface ScreenshotOptions {
  fullPage?: boolean;
  quality?: number;
  viewport?: { width: number; height: number };
  selector?: string;
  clip?: { x: number; y: number; width: number; height: number };
  format?: ScreenshotFormat;
  settleAnimations?: boolean;
}

// Direct service callers don't pass through the API's v2 schema.
export function validScreenshotOptions(options: ScreenshotOptions): boolean {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return false;
  }
  const { fullPage, quality, viewport, selector, clip, format, settleAnimations } =
    options;
  if (clip !== undefined) {
    if (!clip || typeof clip !== 'object' || fullPage || selector !== undefined) {
      return false;
    }
    const { x, y, width, height } = clip;
    const maxSize = format === 'webp' ? 16_383 : 65_000;
    if (
      !Number.isFinite(x) ||
      x < 0 ||
      x > 65_000 ||
      !Number.isFinite(y) ||
      y < 0 ||
      y > 65_000 ||
      !Number.isFinite(width) ||
      width < 1 ||
      width > maxSize ||
      !Number.isFinite(height) ||
      height < 1 ||
      height > maxSize ||
      width * height > 40_000_000
    ) {
      return false;
    }
  }
  return (
    (fullPage === undefined || typeof fullPage === 'boolean') &&
    (quality === undefined ||
      (Number.isFinite(quality) && quality >= 1 && quality <= 100)) &&
    (viewport === undefined ||
      (Number.isInteger(viewport?.width) &&
        viewport.width > 0 &&
        viewport.width <= 7680 &&
        Number.isInteger(viewport.height) &&
        viewport.height > 0 &&
        viewport.height <= 4320)) &&
    (selector === undefined ||
      (typeof selector === 'string' &&
        selector.trim().length > 0 &&
        selector.trim().length <= 2048 &&
        !fullPage)) &&
    (format === undefined ||
      format === 'png' ||
      format === 'jpeg' ||
      format === 'webp') &&
    (settleAnimations === undefined || typeof settleAnimations === 'boolean')
  );
}

export async function captureScreenshot(
  page: Page,
  options: ScreenshotOptions,
  defaultFormat: ScreenshotFormat,
  timeout?: number,
): Promise<string> {
  const { format = defaultFormat, quality, selector, clip } = options;
  const captureOptions: Parameters<Page['screenshot']>[0] = {
    type: format,
    // The API accepts fractional quality; Playwright expects a whole number.
    quality:
      format === 'png' || quality === undefined ? undefined : Math.round(quality),
    animations: options.settleAnimations === false ? 'allow' : 'disabled',
    timeout,
  };
  const image = selector === undefined
    ? await page.screenshot({
        ...captureOptions,
        // With fullPage, Playwright interprets clip relative to the document.
        fullPage: clip !== undefined || options.fullPage,
        clip,
      })
    : await page.locator(selector).screenshot(captureOptions);
  return `data:image/${format};base64,${image.toString('base64')}`;
}
