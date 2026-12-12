import { parse } from 'acorn';
import { make, simple } from 'acorn-walk';
import { errors, type CDPSession, type Page } from 'playwright';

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

// A return or await in a nested function doesn't affect the enclosing script.
const topLevel = make({ Function() {} });

function scriptMode(script: string) {
  let program;
  try {
    program = parse(script, {
      ecmaVersion: 'latest',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    });
  } catch (error) {
    // Let the browser parse ordinary scripts that use await as an identifier.
    if (error instanceof SyntaxError) return 'script';
    throw error;
  }
  let hasReturn = false;
  let hasAwait = false;
  simple(program, {
    ReturnStatement() { hasReturn = true; },
    AwaitExpression() { hasAwait = true; },
    ForOfStatement(node) { hasAwait ||= node.await; },
  }, topLevel);
  return hasReturn ? 'body' : hasAwait ? 'await' : 'script';
}

async function executeJavascript(
  page: Page,
  session: CDPSession,
  script: string,
): Promise<unknown> {
  // Classify before execution. A runtime SyntaxError must never cause a retry.
  const mode = scriptMode(script);
  if (mode === 'script') {
    // Pass the script as data so Playwright doesn't wrap a leading function
    // declaration as an expression and lose the script's completion value.
    return page.evaluate((source) => globalThis.eval(source), script);
  }

  if (mode === 'await') {
    // Chromium's REPL preserves the completion value of the whole script,
    // including top-level await, statement lists and trailing comments.
    let evaluation = await session.send('Runtime.evaluate', {
      expression: script,
      replMode: true,
      awaitPromise: true,
    });
    // REPL mode wraps the completion in its own promise. Resolve an object
    // completion before serializing it in case it is itself a promise.
    if (!evaluation.exceptionDetails && evaluation.result.objectId) {
      evaluation = await session.send('Runtime.callFunctionOn', {
        objectId: evaluation.result.objectId,
        functionDeclaration: 'function () { return this; }',
        awaitPromise: true,
        returnByValue: true,
      });
    }
    const { result, exceptionDetails } = evaluation;
    if (exceptionDetails || result.type === 'bigint') {
      throw new Error('JavaScript evaluation failed');
    }
    if (result.type === 'number' && result.unserializableValue) {
      return Number(result.unserializableValue);
    }
    return result.value;
  }

  // An explicit top-level return needs a function body.
  return page.evaluate(
    (source) => globalThis.eval(`(async () => {\n${source}\n})()`),
    script,
  );
}

async function runAction(
  page: Page,
  session: CDPSession,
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
      const value = await executeJavascript(page, session, action.script);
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
  session: CDPSession,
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
        runAction(page, session, action, results),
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
