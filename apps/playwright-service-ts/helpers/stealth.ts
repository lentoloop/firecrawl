import { chromium as baseChromium, type Browser, type LaunchOptions } from 'playwright';
import { addExtra } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

// Opt-in only: operators enable stealth with STEALTH_MODE=true and are
// responsible for following the target sites' terms and robots.txt.
// Read on each request so a value from the service's .env file, loaded after
// this module is imported, still applies.
export const stealthEnabled = (): boolean =>
  (process.env.STEALTH_MODE || 'False').toUpperCase() === 'TRUE';

export const parseProxyList = (
  value: string | undefined,
  enabled = stealthEnabled(),
): string[] => {
  try {
    return (value ?? '')
      .split(',')
      .map(entry => entry.trim())
      .filter(entry => entry.length > 0)
      .map(entry =>
        new URL(entry.includes('://') ? entry : `http://${entry}`).toString(),
      );
  } catch {
    // URL errors can include the original input, including proxy credentials.
    if (enabled) {
      throw new Error(
        'Invalid STEALTH_PROXY_SERVERS: expected a comma-separated list of proxy URLs.',
      );
    }
    console.warn(
      'Ignoring invalid STEALTH_PROXY_SERVERS because STEALTH_MODE is disabled.',
    );
    return [];
  }
};

export class ProxyRotation {
  private next = 0;

  constructor(private readonly proxies: string[]) {}

  get size(): number {
    return this.proxies.length;
  }

  pick(): string | undefined {
    if (this.proxies.length === 0) return undefined;
    const proxy = this.proxies[this.next];
    this.next = (this.next + 1) % this.proxies.length;
    return proxy;
  }
}

export const selectRequestProxy = (
  proxyServer: string | null,
  stealthProxies?: ProxyRotation,
) => {
  const stealthUpstream = stealthProxies?.pick();
  const usesUpstreamProxy = stealthUpstream !== undefined || !!proxyServer;
  if (!usesUpstreamProxy) {
    console.warn(
      '⚠️ WARNING: No proxy server provided. Your IP address may be blocked.',
    );
  }
  return { stealthUpstream, usesUpstreamProxy };
};

let stealthBrowser: Promise<Browser> | null = null;

export const getStealthBrowser = (options: LaunchOptions): Promise<Browser> => {
  if (!stealthBrowser) {
    const chromium = addExtra(baseChromium);
    const plugin = StealthPlugin();
    // Chromium exposes the request's locale through the native language getters.
    plugin.enabledEvasions.delete('navigator.languages');
    chromium.use(plugin);
    const launching = chromium.launch(options).then(
      browser => {
        // Relaunch on the next request if Chromium exits or crashes.
        browser.on('disconnected', () => {
          if (stealthBrowser === launching) stealthBrowser = null;
        });
        return browser;
      },
      error => {
        stealthBrowser = null;
        throw error;
      },
    );
    stealthBrowser = launching;
  }
  return stealthBrowser;
};

export const closeStealthBrowser = async (): Promise<void> => {
  const pending = stealthBrowser;
  stealthBrowser = null;
  if (pending) await (await pending).close();
};
