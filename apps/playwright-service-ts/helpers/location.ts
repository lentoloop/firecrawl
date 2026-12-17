import type { BrowserContextOptions } from 'playwright';
import { countryLocations } from './countryLocations';

export interface ScrapeLocation {
  country?: string;
  languages?: string[];
}

export function selectProxy(
  country: string | undefined,
  countryProxyPorts: ReadonlyMap<string, number>,
  defaultProxy: string | null,
): {
  port?: number;
  metadata:
    | { proxySelection: 'none' | 'default' }
    | { proxySelection: 'country'; proxyCountry: string };
} {
  const port = country ? countryProxyPorts.get(country) : undefined;
  if (country && port !== undefined) {
    return {
      port,
      metadata: { proxySelection: 'country', proxyCountry: country },
    };
  }
  // An omitted port uses the shared listener, with or without an upstream.
  return { metadata: { proxySelection: defaultProxy ? 'default' : 'none' } };
}

export function resolveLocation(location?: ScrapeLocation): {
  country?: string;
  options: BrowserContextOptions;
} {
  if (!location) return { options: {} };

  // The API normalizes omitted countries to us-generic and accepts both aliases.
  if (location.country !== undefined && typeof location.country !== 'string') {
    return { options: {} };
  }
  const code = (location.country || 'US').toUpperCase();
  const country =
    code === 'US-GENERIC' || code === 'US-WHITELIST' ? 'US' : code;
  const profile = countryLocations[country];
  if (!profile) return { options: {} };
  const [timezoneId, latitude, longitude] = profile;

  // Only put valid language tags on the wire. Preserve preference order.
  const languages = new Set<string>();
  const requested = Array.isArray(location.languages) ? location.languages : [];
  for (const tag of requested) {
    try {
      languages.add(new Intl.Locale(tag).toString());
    } catch {
      // A malformed tag should not discard the other preferences.
    }
  }
  if (!languages.size) {
    const { language } = new Intl.Locale(`und-${country}`).maximize();
    languages.add(`${language}-${country}`);
  }

  const tags = [...languages];
  return {
    country,
    options: {
      locale: tags[0],
      extraHTTPHeaders: { 'Accept-Language': tags.join(',') },
      timezoneId,
      geolocation: { latitude, longitude },
      permissions: ['geolocation'],
    },
  };
}
