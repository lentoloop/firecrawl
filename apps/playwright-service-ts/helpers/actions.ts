import { randomUUID } from 'node:crypto';
import { parse } from 'acorn';
import { make, simple } from 'acorn-walk';
import { errors, type CDPSession, type Page } from 'playwright';
import {
  captureScreenshot,
  type ScreenshotOptions,
  validScreenshotOptions,
} from './screenshots';

// The API validates and defaults these fields with its v2 action schema.
export type BrowserAction =
  | { type: 'goto'; url: string }
  | { type: 'wait'; milliseconds: number }
  | { type: 'wait'; selector: string }
  | { type: 'click'; selector: string; all?: boolean }
  | { type: 'write'; text: string; selector?: string; fill?: boolean }
  | { type: 'press'; key: string; selector?: string }
  | {
      type: 'scroll';
      direction?: 'up' | 'down' | 'left' | 'right';
      selector?: string;
      amount?: number | 'viewport' | 'max';
      maxScrolls?: number;
    }
  | ({ type: 'screenshot' } & ScreenshotOptions)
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
export class BrowserActionTimeout extends BrowserActionError {}

const selectorTimeout = 5_000;

// A return or await in a nested function doesn't affect the enclosing script.
const topLevel = make({ Function() {} });

// Whether a script parses as a classic script that binds `await` as a name,
// such as `const await = 40; await + 2`. Such scripts keep classic semantics.
function bindsAwaitIdentifier(script: string): boolean {
  let program;
  try {
    program = parse(script, { ecmaVersion: 'latest' });
  } catch {
    return false;
  }
  let binds = false;
  const check = (node: { type: string; name?: string } | null | undefined) => {
    if (node?.type === 'Identifier' && node.name === 'await') binds = true;
  };
  const checkFunction = (node: any) => {
    check(node.id);
    node.params.forEach(check);
  };
  simple(program, {
    VariableDeclarator(node: any) { check(node.id); },
    FunctionDeclaration: checkFunction,
    FunctionExpression: checkFunction,
    ArrowFunctionExpression: checkFunction,
    ClassDeclaration(node: any) { check(node.id); },
    CatchClause(node: any) { check(node.param); },
  });
  return binds;
}

function scriptMode(script: string) {
  if (bindsAwaitIdentifier(script)) return 'script';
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
    // completion in the page, then read it back through page.evaluate so
    // objects such as Date and URL serialize exactly like other scripts.
    if (!evaluation.exceptionDetails && evaluation.result.objectId) {
      const slot = `__firecrawlActionResult${randomUUID().replace(/-/g, '')}`;
      evaluation = await session.send('Runtime.callFunctionOn', {
        objectId: evaluation.result.objectId,
        functionDeclaration: `async function () { globalThis[${JSON.stringify(slot)}] = await this; }`,
        awaitPromise: true,
      });
      if (!evaluation.exceptionDetails) {
        return page.evaluate((key) => {
          const value = (globalThis as any)[key];
          delete (globalThis as any)[key];
          return value;
        }, slot);
      }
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
  navigate?: (url: string) => Promise<void>,
) {
  switch (action.type) {
    case 'goto':
      if (!navigate) throw new BrowserActionError('Navigation is unavailable');
      await navigate(action.url);
      break;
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
      if (action.selector !== undefined) {
        const target = page.locator(action.selector).first();
        if (action.type === 'write' && action.fill) {
          await target.fill(action.text, { timeout: selectorTimeout });
          break;
        }
        await target.focus({ timeout: selectorTimeout });
      }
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
      const { direction = 'down', amount = 'viewport', maxScrolls = 1 } = action;
      if (!Number.isInteger(maxScrolls) || maxScrolls < 1 || maxScrolls > 50) {
        throw new BrowserActionError('Scroll maxScrolls must be an integer from 1 to 50');
      }
      await page.locator(action.selector ?? ':root').first().evaluate(
        async (element, { documentScroll, direction, amount, maxScrolls }) => {
          const target = documentScroll
            ? (document.scrollingElement ?? element)
            : element;
          const horizontal = direction === 'left' || direction === 'right';
          const sign = direction === 'up' || direction === 'left' ? -1 : 1;
          for (let step = 0; step < maxScrolls; step++) {
            const { scrollLeft, scrollTop, scrollWidth, scrollHeight } = target;
            const viewportWidth = documentScroll ? innerWidth : target.clientWidth;
            const viewportHeight = documentScroll ? innerHeight : target.clientHeight;
            const viewport = horizontal ? viewportWidth : viewportHeight;
            const extent = horizontal ? scrollWidth : scrollHeight;
            const distance =
              typeof amount === 'number' ? amount : amount === 'max' ? extent : viewport;
            const scroll = {
              left: horizontal ? sign * distance : 0,
              top: horizontal ? 0 : sign * distance,
              behavior: 'instant' as const,
            };
            (documentScroll ? window : target).scrollBy(scroll);
            if (step + 1 === maxScrolls) break;
            // Give scroll listeners and layout a frame to expose new content.
            await new Promise<void>(resolve =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            );
            if (
              target.scrollLeft === scrollLeft &&
              target.scrollTop === scrollTop &&
              target.scrollWidth === scrollWidth &&
              target.scrollHeight === scrollHeight
            ) {
              break;
            }
          }
        },
        {
          documentScroll: action.selector === undefined,
          direction,
          amount,
          maxScrolls,
        },
        { timeout: selectorTimeout },
      );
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
      if (!validScreenshotOptions(action)) {
        throw new BrowserActionError('Invalid screenshot action options');
      }
      const previous = page.viewportSize();
      try {
        if (action.viewport) await page.setViewportSize(action.viewport);
        results.screenshots.push(
          await captureScreenshot(
            page,
            action,
            action.quality === undefined ? 'png' : 'jpeg',
          ),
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
  navigate?: (url: string) => Promise<void>,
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
        runAction(page, session, action, results, navigate),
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
      const label = `Action ${index + 1} (${action.type})`;
      if (error instanceof errors.TimeoutError) {
        throw new BrowserActionTimeout(`${label} timed out`);
      }
      throw new BrowserActionError(`${label} failed`);
    } finally {
      clearTimeout(timer);
    }
  }
  return results;
}
