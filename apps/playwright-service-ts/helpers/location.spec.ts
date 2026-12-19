import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveLocation, selectProxy } from './location';

test('country alone supplies a locale and matching coordinates and time zone', () => {
  const { country, options } = resolveLocation({ country: 'jp' });
  assert.equal(country, 'JP');
  assert.equal(options.locale, 'ja-JP');
  assert.equal(options.extraHTTPHeaders?.['Accept-Language'], 'ja-JP');
  assert.equal(options.timezoneId, 'Asia/Tokyo');
  assert.deepEqual(options.permissions, ['geolocation']);
  assert.equal(Math.round(options.geolocation!.latitude), 36);
  assert.equal(Math.round(options.geolocation!.longitude), 140);
});

test('language preference does not change the country or allow malformed headers', () => {
  const { country, options } = resolveLocation({
    country: 'DE',
    languages: ['bad\r\nheader', 'hu-hu', 'de-DE'],
  });
  assert.equal(country, 'DE');
  assert.equal(options.locale, 'hu-HU');
  assert.equal(options.extraHTTPHeaders?.['Accept-Language'], 'hu-HU,de-DE');
  assert.equal(options.timezoneId, 'Europe/Berlin');
});

test('only explicit location requests use the API default or US aliases', () => {
  assert.deepEqual(resolveLocation(undefined), { options: {} });
  for (const country of [undefined, 'us-generic', 'us-whitelist']) {
    const resolved = resolveLocation({ country, languages: [] });
    assert.equal(resolved.country, 'US');
    assert.equal(resolved.options.locale, 'en-US');
  }
});

test('proxy selection reports only the upstream class and selected country', () => {
  const ports = new Map([['JP', 12345]]);
  const fallback = 'http://user:password@proxy.example:8080';

  assert.deepEqual(selectProxy('DE', ports, null).metadata, {
    proxySelection: 'none',
  });
  assert.deepEqual(selectProxy(undefined, ports, fallback).metadata, {
    proxySelection: 'default',
  });
  const jp = selectProxy('JP', ports, fallback);
  assert.equal(jp.port, 12345);
  assert.deepEqual(jp.metadata, {
    proxySelection: 'country',
    proxyCountry: 'JP',
  });
});
