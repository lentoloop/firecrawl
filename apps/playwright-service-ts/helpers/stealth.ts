import { chromium as baseChromium, type Browser, type LaunchOptions } from 'playwright';
import { addExtra } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';

// Opt-in only: operators enable stealth with STEALTH_MODE=true and are
// responsible for following the target sites' terms and robots.txt.
// Read on each request so a value from the service's .env file, loaded after
// this module is imported, still applies.
export const stealthEnabled = (): boolean =>
  (process.env.STEALTH_MODE || 'False').toUpperCase() === 'TRUE';

export const parseProxyList = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
    .map(entry =>
      new URL(entry.includes('://') ? entry : `http://${entry}`).toString(),
    );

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

let stealthBrowser: Promise<Browser> | null = null;

export const getStealthBrowser = (options: LaunchOptions): Promise<Browser> => {
  if (!stealthBrowser) {
    const chromium = addExtra(baseChromium);
    chromium.use(StealthPlugin());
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
