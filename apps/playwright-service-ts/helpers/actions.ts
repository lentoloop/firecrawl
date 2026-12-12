import { Script } from 'node:vm';
import { errors, type Page } from 'playwright';

// The API validates and defaults these fields with its v2 action schema.
export type BrowserAction =
  | { type: 'wait'; milliseconds: number }
  | { type: 'wait'; selector: string }
  | { type: 'click'; selector: string; all?: boolean }
  | { type: 'write'; text: string }
  | { type: 'press'; key: string }
  | { type: 'scroll'; direction?: 'up' | 'down'; selector?: string }
  | {
      type: 'screenshot';
      fullPage?: boolean;
      quality?: number;
      viewport?: { width: number; height: number };
    }
  | { type: 'scrape' }
  | { type: 'executeJavascript'; script: string }
  | { type: 'pdf'; landscape?: boolean; scale?: number; format?: string };

interface ActionResults {
  screenshots: string[];
  scrapes: { url: string; html: string }[];
  javascriptReturns: { type: string; value: unknown }[];
  pdfs: string[];
}

export class BrowserActionError extends Error {}

const selectorTimeout = 5_000;

// Parse without executing. A runtime SyntaxError must never trigger a retry.
function isScript(script: string): boolean {
  try {
    new Script(script);
    return true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

async function executeJavascript(page: Page, script: string): Promise<unknown> {
  if (isScript(script)) {
    // Pass the script as data so Playwright doesn't wrap a leading function
    // declaration as an expression and lose the script's completion value.
    return page.evaluate((source) => globalThis.eval(source), script);
  }

  // Top-level await expressions and explicit returns need an async wrapper.
  return page.evaluate((source) => {
    const expression = source.trim().replace(/;$/, '');
    let run;
    try {
      run = new Function(`return (async () => (\n${expression}\n))()`);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      run = new Function(`return (async () => {\n${source}\n})()`);
    }
    return run();
  }, script);
}

async function runAction(
  page: Page,
  action: BrowserAction,
  results: ActionResults,
) {
  switch (action.type) {
    case 'wait':
      if ('milliseconds' in action) {
        await page.waitForTimeout(action.milliseconds);
      } else {
        await page.locator(action.selector).first().waitFor();
      }
      break;
    case 'click': {
      const matches = page.locator(action.selector);
      if (action.all) {
        // Snapshot the current matches. An empty set is a successful no-op.
        for (const element of await matches.elementHandles()) {
          await element.click({ timeout: selectorTimeout });
        }
      } else {
        await matches.first().click({ timeout: selectorTimeout });
      }
      break;
    }
    case 'write':
    case 'press':
      // The load event can precede the frame in which Chromium applies autofocus.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          ),
      );
      if (action.type === 'write') await page.keyboard.type(action.text);
      else await page.keyboard.press(action.key);
      break;
    case 'scroll': {
      const direction = action.direction === 'up' ? -1 : 1;
      if (action.selector !== undefined) {
        await page
          .locator(action.selector)
          .first()
          .evaluate(
            (element, sign) =>
              element.scrollBy({
                top: sign * element.clientHeight,
                behavior: 'instant',
              }),
            direction,
            { timeout: selectorTimeout },
          );
      } else {
        await page.evaluate(
          (sign) =>
            window.scrollBy({ top: sign * innerHeight, behavior: 'instant' }),
          direction,
        );
      }
      break;
    }
    case 'scrape':
      results.scrapes.push({ url: page.url(), html: await page.content() });
      break;
    case 'executeJavascript': {
      const value = await executeJavascript(page, action.script);
      // Detect non-JSON results here so they fail as actions, before res.json().
      JSON.stringify(value);
      results.javascriptReturns.push({
        type: typeof value,
        value: value ?? null,
      });
      break;
    }
    case 'screenshot': {
      const previous = page.viewportSize();
      try {
        if (action.viewport) await page.setViewportSize(action.viewport);
        const type = action.quality === undefined ? 'png' : 'jpeg';
        const image = await page.screenshot({
          type,
          quality: action.quality,
          fullPage: action.fullPage,
        });
        results.screenshots.push(
          `data:image/${type};base64,${image.toString('base64')}`,
        );
      } finally {
        if (action.viewport && previous) await page.setViewportSize(previous);
      }
      break;
    }
    case 'pdf': {
      const pdf = await page.pdf({
        format: action.format,
        scale: action.scale,
        landscape: action.landscape,
      });
      results.pdfs.push(
        `data:application/pdf;base64,${pdf.toString('base64')}`,
      );
      break;
    }
    default:
      throw new BrowserActionError('Unsupported action type');
  }
}

export async function runActions(
  page: Page,
  actions: BrowserAction[],
  deadline: number,
) {
  const results: ActionResults = {
    screenshots: [],
    scrapes: [],
    javascriptReturns: [],
    pdfs: [],
  };
  for (const [index, action] of actions.entries()) {
    let timer: NodeJS.Timeout | undefined;
    try {
      // Evaluate and PDF have no Playwright timeout. The caller closes the
      // request context on failure, cancelling any outstanding browser work.
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new errors.TimeoutError();
      await Promise.race([
        runAction(page, action, results),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new errors.TimeoutError()),
            remaining,
          );
        }),
      ]);
    } catch (error) {
      if (error instanceof BrowserActionError) throw error;
      // Playwright errors can contain typed text, scripts or page content.
      const reason =
        error instanceof errors.TimeoutError ? 'timed out' : 'failed';
      throw new BrowserActionError(
        `Action ${index + 1} (${action.type}) ${reason}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }
  return results;
}
