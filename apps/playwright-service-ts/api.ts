import express, { Request, Response } from 'express';
import { Agent } from 'node:http';
import type { Socket } from 'node:net';
import {
  chromium,
  Browser,
  BrowserContext,
  type CDPSession,
  Route,
  Request as PlaywrightRequest,
  Page,
} from 'playwright';
import dotenv from 'dotenv';
import UserAgent from 'user-agents';
import { getError } from './helpers/get_error';
import {
  type BrowserAction,
  BrowserActionError,
  runActions,
} from './helpers/actions';
import { Server } from 'proxy-chain';
import { mountSessions } from './helpers/sessions';
import { isInternalHost, ssrfPrepareRequest } from './helpers/ssrf';

dotenv.config();

const app = express();
const port = process.env.PORT || 3003;

const BLOCK_MEDIA =
  (process.env.BLOCK_MEDIA || 'False').toUpperCase() === 'TRUE';
const MAX_CONCURRENT_PAGES = Math.max(
  1,
  Number.parseInt(process.env.MAX_CONCURRENT_PAGES ?? '10', 10) || 10,
);
const ALLOW_LOCAL_WEBHOOKS =
  (process.env.ALLOW_LOCAL_WEBHOOKS || 'False').toUpperCase() === 'TRUE';

const PROXY_SERVER = process.env.PROXY_SERVER || null;
const PROXY_USERNAME = process.env.PROXY_USERNAME || null;
const PROXY_PASSWORD = process.env.PROXY_PASSWORD || null;

class InsecureConnectionError extends Error {
  constructor(
    public readonly blockedUrl: string,
    reason: string,
  ) {
    super(`Blocked insecure target URL "${blockedUrl}": ${reason}`);
    this.name = 'InsecureConnectionError';
  }
}

const assertSafeTargetUrl = async (urlString: string): Promise<void> => {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlString);
  } catch {
    throw new InsecureConnectionError(urlString, 'URL is invalid');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new InsecureConnectionError(
      urlString,
      `unsupported protocol "${parsedUrl.protocol}"`,
    );
  }
  if (!ALLOW_LOCAL_WEBHOOKS && (await isInternalHost(parsedUrl.hostname))) {
    throw new InsecureConnectionError(
      urlString,
      'resolves to a private/internal address',
    );
  }
};

const buildUpstreamProxyUrl = (): string | undefined => {
  if (!PROXY_SERVER) return undefined;
  const server = PROXY_SERVER.includes('://')
    ? PROXY_SERVER
    : `http://${PROXY_SERVER}`;
  const url = new URL(server);
  if (PROXY_USERNAME) url.username = PROXY_USERNAME;
  if (PROXY_PASSWORD) url.password = PROXY_PASSWORD;
  return url.toString();
};

const startSSRFProxy = async (): Promise<number> => {
  const prepare = ssrfPrepareRequest({
    allowLocal: ALLOW_LOCAL_WEBHOOKS,
    upstreamProxyUrl: buildUpstreamProxyUrl(),
  });
  const agents = new WeakMap<Socket, Agent>();
  const server = new Server({
    port: 0,
    host: '127.0.0.1',
    prepareRequestFunction: async options => {
      const route = await prepare(options);
      if (!options.isHttp) return route;

      // A forwarded HTTP request can still be waiting for response headers
      // when Chromium disconnects. Only close sockets owned by this client.
      const { socket } = options.request;
      if (socket.destroyed) throw new Error('Browser connection closed');
      const existing = agents.get(socket);
      if (existing) return { ...route, httpAgent: existing };
      const httpAgent = new Agent({ keepAlive: true });
      agents.set(socket, httpAgent);
      socket.once('close', () => httpAgent.destroy());
      return { ...route, httpAgent };
    },
  });
  await server.listen();
  return server.port;
};

let ssrfProxyPort: number;

type ContextSecurityState = {
  blockedNavigationRequestUrl: string | null;
};
class Semaphore {
  private permits: number;
  private queue: (() => void)[] = [];

  constructor(permits: number) {
    this.permits = permits;
  }

  async acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits--;
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    this.permits++;
    if (this.queue.length > 0) {
      const nextResolve = this.queue.shift();
      if (nextResolve) {
        this.permits--;
        nextResolve();
      }
    }
  }

  getAvailablePermits(): number {
    return this.permits;
  }

  getQueueLength(): number {
    return this.queue.length;
  }
}
const pageSemaphore = new Semaphore(MAX_CONCURRENT_PAGES);

const AD_SERVING_DOMAINS = [
  'doubleclick.net',
  'adservice.google.com',
  'googlesyndication.com',
  'googletagservices.com',
  'googletagmanager.com',
  'google-analytics.com',
  'adsystem.com',
  'adservice.com',
  'adnxs.com',
  'ads-twitter.com',
  'facebook.net',
  'fbcdn.net',
  'amazon-adsystem.com',
];

interface ScreenshotOptions {
  fullPage?: boolean;
  quality?: number;
  viewport?: { width: number; height: number };
}

// Direct service callers don't pass through the API's v2 format schema.
const validScreenshotOptions = (options: ScreenshotOptions): boolean => {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return false;
  }
  const { fullPage, quality, viewport } = options;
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
        viewport.height <= 4320))
  );
};

interface UrlModel {
  url: string;
  actions?: BrowserAction[];
  wait_after_load?: number;
  timeout?: number;
  headers?: { [key: string]: string };
  check_selector?: string;
  skip_tls_verification?: boolean;
  screenshot?: ScreenshotOptions;
}

let browser: Browser;

const initializeBrowser = async () => {
  browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--disable-gpu',
    ],
  });
};

const createContext = async (
  skipTlsVerification: boolean = false,
  userAgentOverride?: string,
  viewport = { width: 1280, height: 800 },
): Promise<{
  context: BrowserContext;
  securityState: ContextSecurityState;
}> => {
  const userAgent = userAgentOverride || new UserAgent().toString();
  const securityState: ContextSecurityState = {
    blockedNavigationRequestUrl: null,
  };

  const contextOptions: any = {
    userAgent,
    viewport,
    ignoreHTTPSErrors: skipTlsVerification,
    serviceWorkers: 'block',
  };

  contextOptions.proxy = {
    server: `http://127.0.0.1:${ssrfProxyPort}`,
  };

  const newContext = await browser.newContext(contextOptions);

  if (BLOCK_MEDIA) {
    await newContext.route(
      '**/*.{png,jpg,jpeg,gif,svg,mp3,mp4,avi,flac,ogg,wav,webm}',
      async (route: Route, request: PlaywrightRequest) => {
        await route.abort();
      },
    );
  }

  // Intercept all requests to avoid loading ads
  await newContext.route(
    '**/*',
    async (route: Route, request: PlaywrightRequest) => {
      const requestUrlString = request.url();
      try {
        await assertSafeTargetUrl(requestUrlString);
      } catch (error) {
        if (error instanceof InsecureConnectionError) {
          if (request.isNavigationRequest()) {
            securityState.blockedNavigationRequestUrl = requestUrlString;
          }
          console.warn(`Blocked request: ${requestUrlString}`);
          return route.abort('blockedbyclient');
        }
        throw error;
      }

      const hostname = new URL(requestUrlString).hostname.toLowerCase();

      if (AD_SERVING_DOMAINS.some((domain) => hostname.includes(domain))) {
        console.log(hostname);
        return route.abort();
      }
      return route.continue();
    },
  );

  return { context: newContext, securityState };
};

const shutdownBrowser = async () => {
  if (browser) {
    await browser.close();
  }
};

const isValidUrl = (urlString: string): boolean => {
  try {
    new URL(urlString);
    return true;
  } catch (_) {
    return false;
  }
};

async function trackDocuments(session: CDPSession) {
  const responses = new Map<
    string,
    {
      frameId: string;
      requestId: string;
      status: number;
      headers: Record<string, string>;
      url: string;
    }
  >();
  session.on(
    'Network.responseReceived',
    ({ type, frameId, loaderId, requestId, response }) => {
      if (type !== 'Document' || !frameId || !loaderId) return;
      responses.set(loaderId, {
        frameId,
        requestId,
        status: response.status,
        headers: response.headers,
        url: response.url,
      });
    },
  );
  await session.send('Network.enable');

  // Only the committed root frame selects a response. Fragment/history changes
  // keep its loader ID, even if a 204, download or aborted load intervened.
  return async () => {
    const {
      frameTree: { frame },
    } = await session.send('Page.getFrameTree');
    const response = responses.get(frame.loaderId);
    return !frame.unreachableUrl && response?.frameId === frame.id
      ? response
      : undefined;
  };
}

async function captureText(
  page: Page,
  session: CDPSession,
  requestId: string,
  hasActions: boolean,
) {
  const { body, base64Encoded } = await session.send('Network.getResponseBody', {
    requestId,
  });
  const raw = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
  if (!hasActions) return raw;

  // Chromium's HTML viewer normalizes line endings. Preserve the response
  // verbatim unless actions changed the displayed text.
  const text = await page.evaluate(() => {
    if (!document.body) return '';
    // textContent drops <br>, which innerText edits insert for newlines.
    const body = document.body.cloneNode(true) as HTMLElement;
    body.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
    return body.textContent ?? '';
  });
  return text === raw.replace(/\r\n?/g, '\n') ? raw : text;
}

const scrapePage = async (
  page: Page,
  url: string,
  waitUntil: 'load' | 'networkidle',
  waitAfterLoad: number,
  timeout: number,
  checkSelector: string | undefined,
  securityState: ContextSecurityState,
  actions: BrowserAction[] | undefined,
  deadline: number,
) => {
  console.log(
    `Navigating to ${url} with waitUntil: ${waitUntil} and timeout: ${timeout}ms`,
  );
  const session = await page.context().newCDPSession(page);
  const currentDocument = await trackDocuments(session);
  try {
    await page.goto(url, { waitUntil, timeout });
  } catch (error) {
    if (securityState.blockedNavigationRequestUrl) {
      throw new InsecureConnectionError(
        securityState.blockedNavigationRequestUrl,
        'navigation to private/internal resource is not allowed',
      );
    }
    throw error;
  }

  if (waitAfterLoad > 0) {
    await page.waitForTimeout(waitAfterLoad);
  }

  if (checkSelector) {
    try {
      await page.waitForSelector(checkSelector, { timeout });
    } catch (error) {
      throw new Error('Required selector not found');
    }
  }

  const actionResults = actions?.length
    ? await runActions(page, session, actions, deadline)
    : undefined;

  const response = await currentDocument();
  const headers = response?.headers ?? null;
  const headerEntries = Object.entries(headers ?? {});
  const contentType = headerEntries.find(
    ([key]) => key.toLowerCase() === 'content-type',
  )?.[1];
  const etag = headerEntries.find(
    ([key]) => key.toLowerCase() === 'etag',
  )?.[1].trim() || undefined;
  const mimeType = contentType?.split(';', 1)[0].trim().toLowerCase();
  const isTextResponse =
    mimeType === 'text/plain' || mimeType === 'application/json' ||
    mimeType === 'text/markdown' || mimeType === 'text/x-markdown';
  let content: string;
  let landedUrl = page.url();
  if (response && isTextResponse) {
    content = await captureText(page, session, response.requestId, !!actionResults);
    if (!actionResults) landedUrl = response.url;
  } else {
    content = await page.content();
  }
  if ((await currentDocument()) !== response) {
    throw new Error('Document changed during capture');
  }

  return {
    content,
    actions: actionResults,
    url: landedUrl,
    status: response?.status ?? null,
    headers,
    contentType,
    etag,
  };
};

// Allow 100,000 Unicode characters, JSON escapes and session metadata.
app.use('/interact', express.json({ limit: '1mb' }));
const sessionStats = mountSessions(app, createContext, assertSafeTargetUrl);

app.use(express.json());

app.get('/health', async (req: Request, res: Response) => {
  try {
    if (!browser) {
      await initializeBrowser();
    }

    const { context: testContext } = await createContext();
    const testPage = await testContext.newPage();
    await testPage.close();
    await testContext.close();

    res.status(200).json({
      status: 'healthy',
      ...sessionStats(),
      browserContexts: browser.contexts().length,
      maxConcurrentPages: MAX_CONCURRENT_PAGES,
      activePages: MAX_CONCURRENT_PAGES - pageSemaphore.getAvailablePermits(),
    });
  } catch (error) {
    console.error('Health check failed:', error);
    res.status(503).json({
      status: 'unhealthy',
      error: error instanceof Error ? error.message : 'Unknown error occurred',
    });
  }
});

app.post('/scrape', async (req: Request, res: Response) => {
  const {
    url,
    actions,
    wait_after_load = 0,
    timeout = 15000,
    headers,
    check_selector,
    skip_tls_verification = false,
    screenshot,
  }: UrlModel = req.body;
  // Reserve time to deliver a structured action error before the API aborts.
  const deadline = Date.now() + timeout - 500;

  console.log(`================= Scrape Request =================`);
  console.log(`URL: ${url}`);
  console.log(`Wait After Load: ${wait_after_load}`);
  console.log(`Timeout: ${timeout}`);
  console.log(`Headers: ${headers ? JSON.stringify(headers) : 'None'}`);
  console.log(`Check Selector: ${check_selector ? check_selector : 'None'}`);
  console.log(`Skip TLS Verification: ${skip_tls_verification}`);
  console.log(`==================================================`);

  if (!url) {
    return res.status(400).json({ error: 'URL is required' });
  }

  if (!isValidUrl(url)) {
    return res.status(400).json({ error: 'Invalid URL' });
  }

  if (screenshot !== undefined && !validScreenshotOptions(screenshot)) {
    return res.status(400).json({ error: 'Invalid screenshot options' });
  }

  try {
    await assertSafeTargetUrl(url);
  } catch (error) {
    if (error instanceof InsecureConnectionError) {
      return res.json({
        content: '',
        pageStatusCode: 403,
        pageError: error.message,
      });
    }
    throw error;
  }

  if (!PROXY_SERVER) {
    console.warn(
      '⚠️ WARNING: No proxy server provided. Your IP address may be blocked.',
    );
  }

  if (!browser) {
    await initializeBrowser();
  }

  await pageSemaphore.acquire();

  let requestContext: BrowserContext | null = null;
  let closing: Promise<void> | undefined;
  // Closing this request's context interrupts page.goto even during navigation.
  const closeContext = () => {
    closing ??= requestContext?.close().catch(error => {
      console.error('Failed to close browser context:', error);
    });
    return closing;
  };

  try {
    if (res.destroyed) return;
    // Extract user-agent from request headers (case-insensitive) so it can
    // be applied at the context level.  Playwright ignores user-agent in
    // setExtraHTTPHeaders when the context already defines one (#2802).
    const userAgentOverride = headers
      ? Object.entries(headers).find(
          ([k]) => k.toLowerCase() === 'user-agent',
        )?.[1]
      : undefined;

    const contextBundle = await createContext(
      skip_tls_verification,
      userAgentOverride,
      screenshot?.viewport,
    );
    requestContext = contextBundle.context;
    if (res.destroyed) return;
    res.once('close', closeContext);
    const securityState = contextBundle.securityState;
    const page = await requestContext.newPage();

    if (headers) {
      // A Cookie header passed through setExtraHTTPHeaders is sent on the first
      // request but DROPPED on any redirect hop (the browser regenerates the
      // redirected request from its cookie jar, which is empty). Authenticated
      // sites that 302 (e.g. to /signin when the session looks absent) then
      // land on the login page. Seed the cookie jar instead so Chromium re-sends
      // it on every request, including redirects — matching what a raw HTTP
      // client does.
      const cookieHeader = Object.entries(headers).find(
        ([k]) => k.toLowerCase() === 'cookie',
      )?.[1];
      if (cookieHeader) {
        // Scope cookies to the registrable domain (e.g. ".example.com"), not
        // host-only. Authenticated pages often 302 across sibling subdomains
        // (example.com -> app.example.com); a host-only cookie set for the
        // original host would not be sent to the redirect target, leaving the
        // request unauthenticated. The Cookie header carries no domain info, so
        // we apply the eTLD+1 — broad enough to follow the redirect, and these
        // are first-party cookies being returned to their own origin anyway.
        let cookieDomain: string | undefined;
        try {
          const host = new URL(url).hostname;
          const labels = host.split('.');
          cookieDomain = labels.length > 2 ? labels.slice(-2).join('.') : host;
        } catch {
          cookieDomain = undefined;
        }
        type SeedCookie = {
          name: string;
          value: string;
          url?: string;
          domain?: string;
          path?: string;
        };
        const cookies = cookieHeader
          .split(';')
          .map((pair) => pair.trim())
          .filter(Boolean)
          .map((pair): SeedCookie | null => {
            const eq = pair.indexOf('=');
            if (eq === -1) return null;
            const name = pair.slice(0, eq).trim();
            const value = pair.slice(eq + 1).trim();
            return cookieDomain
              ? { name, value, domain: `.${cookieDomain}`, path: '/' }
              : { name, value, url };
          })
          .filter((c): c is SeedCookie => c !== null);
        if (cookies.length > 0) {
          try {
            await requestContext.addCookies(cookies);
          } catch (error) {
            console.warn('Failed to seed cookies from Cookie header:', error);
          }
        }
      }

      // Remove user-agent (already applied at the context level) and cookie
      // (now seeded into the jar) before forwarding the rest verbatim.
      const filteredHeaders = Object.fromEntries(
        Object.entries(headers).filter(([k]) => {
          const lower = k.toLowerCase();
          return lower !== 'user-agent' && lower !== 'cookie';
        }),
      );
      if (Object.keys(filteredHeaders).length > 0) {
        await page.setExtraHTTPHeaders(filteredHeaders);
      }
    }

    const result = await scrapePage(
      page,
      url,
      'load',
      wait_after_load,
      timeout,
      check_selector,
      securityState,
      actions,
      deadline,
    );
    const pageError =
      result.status !== 200 ? getError(result.status) : undefined;

    let screenshotUrl: string | undefined;
    if (screenshot) {
      const image = await page.screenshot({
        type: 'jpeg',
        fullPage: screenshot.fullPage,
        // The v2 schema accepts fractional quality, Playwright needs an integer.
        quality: screenshot.quality === undefined
          ? undefined
          : Math.round(screenshot.quality),
        timeout,
      });
      screenshotUrl = `data:image/jpeg;base64,${image.toString('base64')}`;
    }

    if (!pageError) {
      console.log(`✅ Scrape successful!`);
    } else {
      console.log(
        `🚨 Scrape failed with status code: ${result.status} ${pageError}`,
      );
    }

    res.json({
      content: result.content,
      actions: result.actions,
      pageStatusCode: result.status,
      contentType: result.contentType,
      url: result.url,
      ...(result.etag && { etag: result.etag }),
      screenshot: screenshotUrl,
      ...(pageError && { pageError }),
    });
  } catch (error) {
    if (res.destroyed) return;
    if (error instanceof BrowserActionError) {
      return res.json({ actionError: error.message });
    }
    if (error instanceof InsecureConnectionError) {
      return res.json({
        content: '',
        pageStatusCode: 403,
        pageError: error.message,
      });
    }
    console.error('Scrape error:', error);
    res
      .status(500)
      .json({ error: 'An error occurred while fetching the page.' });
  } finally {
    res.off('close', closeContext);
    await closeContext();
    pageSemaphore.release();
  }
});

const start = async () => {
  ssrfProxyPort = await startSSRFProxy();
  await initializeBrowser();
  app.listen(port, () => {
    console.log(`Server is running on port ${port}`);
  });
};
start().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});

if (require.main === module) {
  process.on('SIGINT', () => {
    shutdownBrowser().then(() => {
      console.log('Browser closed');
      process.exit(0);
    });
  });
}
