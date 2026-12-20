import express, { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { Agent } from 'node:http';
import type { Socket } from 'node:net';
import {
  chromium,
  Browser,
  BrowserContext,
  type BrowserContextOptions,
  type CDPSession,
  devices,
  errors,
  Route,
  Request as PlaywrightRequest,
  type Response as PlaywrightResponse,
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
import {
  resolveLocation,
  selectProxy,
  type ScrapeLocation,
} from './helpers/location';
import {
  captureScreenshot,
  type ScreenshotOptions,
  validScreenshotOptions,
} from './helpers/screenshots';
import { Server } from 'proxy-chain';
import { mountSessions } from './helpers/sessions';
import { getTargetAccess, ssrfPrepareRequest } from './helpers/ssrf';
import {
  stealthEnabled,
  ProxyRotation,
  closeStealthBrowser,
  getStealthBrowser,
  parseProxyList,
  selectRequestProxy,
} from './helpers/stealth';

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

class ProxyConnectionError extends Error {}
class TargetNetworkError extends Error {}

const navigationNetworkErrors = new Map([
  ['ERR_NAME_NOT_RESOLVED', 'DNS resolution failed'],
  ['ERR_CONNECTION_REFUSED', 'connection refused'],
  ['ERR_CONNECTION_RESET', 'connection reset'],
  ['ERR_CONNECTION_CLOSED', 'connection closed'],
  ['ERR_EMPTY_RESPONSE', 'connection closed'],
  ['ERR_ADDRESS_UNREACHABLE', 'host unreachable'],
  ['ERR_CONNECTION_TIMED_OUT', 'connect timeout'],
  ['ERR_TIMED_OUT', 'response timeout'],
  ['ERR_TUNNEL_CONNECTION_FAILED', 'tunnel connection failed'],
]);

// Chromium ignores Set-Cookie2, and Fetch hides it from page scripts.
const proxyFailureHeader = 'set-cookie2';
const proxyFailureMarker = `firecrawl-proxy-failure=${randomUUID()}`;

// proxy-chain maps ENOTFOUND to 404 when forwarding without an upstream proxy.
const directProxyNetworkErrors = new Map([
  [404, 'DNS resolution failed'],
  [504, 'connect timeout'],
  [594, 'connection refused'],
  [595, 'connection reset'],
  [596, 'connection closed'],
]);

class InsecureConnectionError extends Error {
  constructor(
    public readonly blockedUrl: string,
    reason: string,
  ) {
    super(`Blocked insecure target URL "${blockedUrl}": ${reason}`);
    this.name = 'InsecureConnectionError';
  }
}

const assertSafeTargetUrl = async (
  urlString: string,
  checkDns = !ALLOW_LOCAL_WEBHOOKS,
): Promise<void> => {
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
  if (checkDns) {
    const access = await getTargetAccess(parsedUrl.hostname);
    if (access === 'dns-error') {
      throw new TargetNetworkError('DNS resolution failed');
    }
    if (!ALLOW_LOCAL_WEBHOOKS && access === 'blocked') {
      throw new InsecureConnectionError(
        urlString,
        'resolves to a private/internal address',
      );
    }
  }
};

const buildUpstreamProxyUrl = (
  address: string | null,
  username?: string | null,
  password?: string | null,
): string | undefined => {
  if (!address) return undefined;
  const server = address.includes('://') ? address : `http://${address}`;
  const url = new URL(server);
  if (username) url.username = username;
  if (password) url.password = password;
  return url.toString();
};

const startSSRFProxy = async (upstreamProxyUrl?: string): Promise<number> => {
  const prepare = ssrfPrepareRequest({
    allowLocal: ALLOW_LOCAL_WEBHOOKS,
    upstreamProxyUrl,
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
  if (!upstreamProxyUrl) {
    server.server.prependListener('request', (_request, response) => {
      const end = response.end;
      response.end = (...args: unknown[]) => {
        // proxy-chain forwards origin headers with writeHead before streaming.
        // Its HTTP forwarding errors call end without having sent headers.
        if (
          !response.headersSent &&
          directProxyNetworkErrors.has(response.statusCode)
        ) {
          response.setHeader(proxyFailureHeader, proxyFailureMarker);
        }
        return Reflect.apply(end, response, args);
      };
    });
  }
  await server.listen();
  return server.port;
};

let ssrfProxyPort: number;
const countryProxyPorts = new Map<string, number>();

// Stealth requests rotate through operator-supplied proxies. Each upstream
// gets its own local SSRF-guarding proxy, started on first use.
const stealthProxies = new ProxyRotation(
  parseProxyList(process.env.STEALTH_PROXY_SERVERS),
);
const stealthProxyPorts = new Map<string, Promise<number>>();

const ssrfProxyPortFor = (upstream: string): Promise<number> => {
  let port = stealthProxyPorts.get(upstream);
  if (!port) {
    port = startSSRFProxy(upstream);
    stealthProxyPorts.set(upstream, port);
    port.catch(() => stealthProxyPorts.delete(upstream));
  }
  return port;
};

type ContextSecurityState = {
  blockedNavigationRequestUrl: string | null;
  navigationNetworkError?: TargetNetworkError;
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

interface UrlModel {
  url: string;
  actions?: BrowserAction[];
  location?: ScrapeLocation;
  mobile?: boolean;
  wait_after_load?: number;
  timeout?: number;
  headers?: { [key: string]: string };
  navigation_accept?: string;
  check_selector?: string;
  skip_tls_verification?: boolean;
  screenshot?: ScreenshotOptions;
  stealth?: boolean;
}

let browser: Browser;

const BROWSER_LAUNCH_OPTIONS = {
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
};

const initializeBrowser = async () => {
  browser = await chromium.launch(BROWSER_LAUNCH_OPTIONS);
};

const createContext = async (
  options: BrowserContextOptions = {},
  proxyPort = ssrfProxyPort,
  stealth = false,
  navigationAccept?: string,
): Promise<{
  context: BrowserContext;
  securityState: ContextSecurityState;
}> => {
  const securityState: ContextSecurityState = {
    blockedNavigationRequestUrl: null,
  };

  const contextBrowser = stealth
    ? await getStealthBrowser(BROWSER_LAUNCH_OPTIONS)
    : browser;
  const newContext = await contextBrowser.newContext({
    viewport: { width: 1280, height: 800 },
    ...options,
    userAgent:
      options.userAgent ||
      (stealth ? undefined : new UserAgent({ deviceCategory: 'desktop' }).toString()),
    serviceWorkers: 'block',
    proxy: { server: `http://127.0.0.1:${proxyPort}` },
  });

  if (BLOCK_MEDIA) {
    await newContext.route(
      '**/*.{png,jpg,jpeg,gif,svg,mp3,mp4,avi,flac,ogg,wav,webm}',
      async (route: Route, request: PlaywrightRequest) => {
        await route.abort();
      },
    );
  }

  let pendingNavigationAccept = navigationAccept;
  // Intercept all requests to avoid loading ads
  await newContext.route(
    '**/*',
    async (route: Route, request: PlaywrightRequest) => {
      const requestUrlString = request.url();
      try {
        await assertSafeTargetUrl(requestUrlString);
      } catch (error) {
        if (error instanceof TargetNetworkError) {
          if (request.isNavigationRequest()) {
            securityState.blockedNavigationRequestUrl = requestUrlString;
            if (!request.frame().parentFrame()) {
              securityState.navigationNetworkError = error;
            }
          }
          return route.abort('namenotresolved');
        }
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
      // Chromium's locale override replaces Accept-Language with the first
      // tag. Restore the full preference list when sending the request.
      const language = options.extraHTTPHeaders?.['Accept-Language'];
      const headerOverrides: Record<string, string> = {};
      if (language && (stealth || language !== options.locale)) {
        headerOverrides['accept-language'] = language;
      }
      // Chromium supplies its own navigation Accept. Override it on the
      // first main-frame request so resources keep their browser defaults.
      if (
        pendingNavigationAccept !== undefined &&
        request.isNavigationRequest() &&
        !request.frame().parentFrame()
      ) {
        headerOverrides.accept = pendingNavigationAccept;
        pendingNavigationAccept = undefined;
      }
      if (Object.keys(headerOverrides).length > 0) {
        return route.continue({
          headers: { ...request.headers(), ...headerOverrides },
        });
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
  await closeStealthBrowser();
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
  usesUpstreamProxy: boolean,
) => {
  console.log(
    `Navigating to ${url} with waitUntil: ${waitUntil} and timeout: ${timeout}ms`,
  );
  const session = await page.context().newCDPSession(page);
  const currentDocument = await trackDocuments(session);
  let receivedNavigationResponse = false;
  const onResponse = (response: PlaywrightResponse) => {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      receivedNavigationResponse = true;
    }
  };
  page.on('response', onResponse);
  let navigationResponse: Awaited<ReturnType<Page['goto']>>;
  try {
    navigationResponse = await page.goto(url, { waitUntil, timeout });
  } catch (error) {
    if (securityState.navigationNetworkError) {
      throw securityState.navigationNetworkError;
    }
    if (securityState.blockedNavigationRequestUrl) {
      throw new InsecureConnectionError(
        securityState.blockedNavigationRequestUrl,
        'navigation to private/internal resource is not allowed',
      );
    }
    if (
      usesUpstreamProxy &&
      error instanceof Error &&
      /^page\.goto: net::ERR_(TUNNEL|PROXY)_CONNECTION_FAILED\b/.test(error.message)
    ) {
      throw new ProxyConnectionError();
    }
    if (!usesUpstreamProxy && error instanceof Error) {
      const code = /^page\.goto: net::(ERR_[A-Z_]+)\b/.exec(error.message)?.[1];
      const reason =
        code === undefined ? undefined : navigationNetworkErrors.get(code);
      if (reason !== undefined) throw new TargetNetworkError(reason);
      if (error instanceof errors.TimeoutError && !receivedNavigationResponse) {
        throw new TargetNetworkError('response timeout');
      }
    }
    throw error;
  } finally {
    page.off('response', onResponse);
  }

  // proxy-chain reports upstream proxy failures (DNS, refused or reset
  // connections, bad credentials, timeouts) as short plain-text 590-599
  // responses, such as 597 "Invalid upstream proxy credentials". No real
  // site uses these codes, but check the shape too.
  if (
    usesUpstreamProxy &&
    navigationResponse &&
    navigationResponse.status() >= 590 &&
    navigationResponse.status() <= 599 &&
    navigationResponse.headers()['content-type'] === 'text/plain; charset=utf-8' &&
    (await navigationResponse.text()).length < 200
  ) {
    throw new ProxyConnectionError();
  }

  if (!usesUpstreamProxy && navigationResponse) {
    const reason = directProxyNetworkErrors.get(navigationResponse.status());
    if (
      reason !== undefined &&
      (await navigationResponse.headerValue(proxyFailureHeader)) ===
        proxyFailureMarker
    ) {
      throw new TargetNetworkError(reason);
    }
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

// The API sends stealth scrapes to /scrape/stealth. A service without that
// route answers 404 instead of scraping the target directly.
app.post(['/scrape', '/scrape/stealth'], async (req: Request, res: Response) => {
  const {
    url,
    actions,
    wait_after_load = 0,
    timeout = 15000,
    headers,
    navigation_accept,
    location,
    mobile = false,
    check_selector,
    skip_tls_verification = false,
    screenshot,
    stealth: requestedStealth = false,
  }: UrlModel = req.body;
  const stealth = requestedStealth || req.path === '/scrape/stealth';
  const proxyUsed = stealth ? 'stealth' : 'basic';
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

  if (stealth && !stealthEnabled()) {
    // 200 so the API can read proxyError and report a proxy selection error.
    return res.json({
      content: '',
      pageStatusCode: 0,
      pageError: 'Stealth mode is not enabled. Set STEALTH_MODE=true.',
      proxyError: 'stealth_disabled',
    });
  }

  try {
    await assertSafeTargetUrl(url);
  } catch (error) {
    if (error instanceof TargetNetworkError) {
      return res.json({ targetNetworkError: error.message });
    }
    if (error instanceof InsecureConnectionError) {
      return res.json({
        content: '',
        pageStatusCode: 403,
        pageError: error.message,
      });
    }
    throw error;
  }

  const { country, options } = resolveLocation(location);
  if (location && !country) {
    return res.status(400).json({
      error:
        'Invalid country code. Use a valid ISO 3166-1 alpha-2 country code.',
    });
  }
  const proxy = selectProxy(country, countryProxyPorts, PROXY_SERVER);
  const warning =
    country && proxy.metadata.proxySelection !== 'country'
      ? `Browser location emulated without a country proxy. The egress IP may be outside ${country}.`
      : undefined;
  let proxyMetadata: typeof proxy.metadata | { proxySelection: 'stealth' } =
    proxy.metadata;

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
    const { stealthUpstream, usesUpstreamProxy } =
      proxy.port === undefined
        ? selectRequestProxy(PROXY_SERVER, stealth ? stealthProxies : undefined)
        : { stealthUpstream: undefined, usesUpstreamProxy: true };
    if (stealthUpstream) proxyMetadata = { proxySelection: 'stealth' };
    if (ALLOW_LOCAL_WEBHOOKS && !usesUpstreamProxy) {
      // Direct HTTP proxying can turn a DNS failure into a synthetic 404.
      await assertSafeTargetUrl(url, true);
    }

    const getHeader = (name: string) =>
      Object.entries(headers ?? {}).find(
        ([key]) => key.toLowerCase() === name,
      )?.[1];
    // Apply explicit headers over the device and location defaults. Playwright
    // ignores a page-level user agent if the context already sets one (#2802).
    const device = mobile === true ? devices['Pixel 7'] : undefined;
    const userAgent = getHeader('user-agent') || device?.userAgent;
    const languageOverride = getHeader('accept-language');
    const countryLanguages = options.extraHTTPHeaders?.['Accept-Language'];
    if (languageOverride && options.extraHTTPHeaders) {
      options.extraHTTPHeaders['Accept-Language'] = languageOverride;
    }

    const contextBundle = await createContext(
      {
        ...options,
        ...device,
        ...(screenshot?.viewport && { viewport: screenshot.viewport }),
        ...(userAgent && { userAgent }),
        ignoreHTTPSErrors: skip_tls_verification,
      },
      stealthUpstream ? await ssrfProxyPortFor(stealthUpstream) : proxy.port,
      stealth,
      getHeader('accept') ?? navigation_accept,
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
      const cookieHeader = getHeader('cookie');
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

      // User-Agent is set on the context, cookies are seeded in the jar, and
      // Accept is scoped to the first main-frame navigation.
      const filteredHeaders = Object.fromEntries(
        Object.entries(headers).filter(([k]) => {
          const lower = k.toLowerCase();
          return lower !== 'user-agent' && lower !== 'cookie' && lower !== 'accept';
        }),
      );
      if (Object.keys(filteredHeaders).length > 0) {
        await page.setExtraHTTPHeaders(filteredHeaders);
      }
    }

    // Restore request-specific emulation after the stealth plugin's page hook.
    if (stealth && (userAgent || countryLanguages)) {
      const cdp = await requestContext.newCDPSession(page);
      await cdp.send('Network.setUserAgentOverride', {
        userAgent: userAgent ?? (await page.evaluate(() => navigator.userAgent)),
        acceptLanguage: countryLanguages,
      });
    }
    // Chromium rewrites the weights of an acceptLanguage override, so the
    // caller's exact value is set on each request instead.
    if (stealth && languageOverride && !countryLanguages) {
      await page.route('**/*', route =>
        route.fallback({
          headers: {
            ...route.request().headers(),
            'accept-language': languageOverride,
          },
        }),
      );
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
      usesUpstreamProxy,
    );
    const pageError =
      result.status !== 200 ? getError(result.status) : undefined;

    let screenshotUrl: string | undefined;
    if (screenshot) {
      try {
        screenshotUrl = await captureScreenshot(
          page,
          screenshot,
          'jpeg',
          Math.max(1, deadline - Date.now()),
        );
      } catch {
        throw new BrowserActionError(
          screenshot.selector
            ? 'Screenshot capture failed for the requested selector.'
            : 'Screenshot capture failed.',
        );
      }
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
      proxyUsed,
      warning,
      ...proxyMetadata,
      ...(pageError && { pageError }),
    });
  } catch (error) {
    if (res.destroyed) return;
    if (error instanceof TargetNetworkError) {
      return res.json({ targetNetworkError: error.message });
    }
    if (error instanceof BrowserActionError) {
      return res.json({ actionError: error.message, proxyUsed });
    }
    if (error instanceof ProxyConnectionError) {
      return res.json({
        content: '',
        pageStatusCode: 502,
        pageError: 'Could not connect through the configured proxy.',
        proxyError: 'connection_failed',
      });
    }
    if (error instanceof InsecureConnectionError) {
      return res.json({
        content: '',
        pageStatusCode: 403,
        pageError: error.message,
        ...proxyMetadata,
      });
    }
    console.error('Scrape error:', error);
    res.status(500).json({
      error: 'An error occurred while fetching the page.',
      ...proxyMetadata,
    });
  } finally {
    res.off('close', closeContext);
    // Closing fails if the browser disconnected; always release the permit.
    try {
      await closeContext();
    } finally {
      pageSemaphore.release();
    }
  }
});

const start = async () => {
  ssrfProxyPort = await startSSRFProxy(
    buildUpstreamProxyUrl(PROXY_SERVER, PROXY_USERNAME, PROXY_PASSWORD),
  );
  // Keep every upstream behind the same target checks. Separate listeners
  // let concurrent contexts select a country without mutating shared state.
  for (const [name, address] of Object.entries(process.env)) {
    const country = /^PROXY_SERVER_([A-Z]{2})$/.exec(name)?.[1];
    if (country && address) {
      countryProxyPorts.set(
        country,
        await startSSRFProxy(buildUpstreamProxyUrl(address)),
      );
    }
  }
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
