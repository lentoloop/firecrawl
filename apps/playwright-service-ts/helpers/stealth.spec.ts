import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ProxyRotation,
  parseProxyList,
  selectRequestProxy,
  stealthEnabled,
} from './stealth';

test('parseProxyList trims entries and defaults to http', () => {
  assert.deepEqual(
    parseProxyList(' proxy-1:8000 , http://user:pass@proxy-2:9000 ,,'),
    ['http://proxy-1:8000/', 'http://user:pass@proxy-2:9000/'],
  );
  assert.deepEqual(parseProxyList(undefined), []);
});

test('a malformed proxy list is ignored with one warning when stealth is off', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  assert.deepEqual(parseProxyList('http://:', false), []);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /ignoring.*STEALTH_PROXY_SERVERS/i);
});

test('a malformed active list fails startup without logging proxy credentials', () => {
  assert.throws(
    () => parseProxyList('http://user:secret@:', true),
    (error: Error) => {
      assert.match(error.message, /Invalid STEALTH_PROXY_SERVERS/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    },
  );
});

test('ProxyRotation cycles through every proxy in order', () => {
  const rotation = new ProxyRotation(['a', 'b', 'c']);
  assert.deepEqual(
    Array.from({ length: 5 }, () => rotation.pick()),
    ['a', 'b', 'c', 'a', 'b'],
  );
});

test('ProxyRotation returns undefined when empty', () => {
  assert.equal(new ProxyRotation([]).pick(), undefined);
});

test('the missing-proxy warning follows the upstream selected for each request', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const proxies = new ProxyRotation(['http://proxy-1', 'http://proxy-2']);
  for (const stealthUpstream of ['http://proxy-1', 'http://proxy-2']) {
    assert.deepEqual(selectRequestProxy(null, proxies), {
      stealthUpstream,
      usesUpstreamProxy: true,
    });
  }
  selectRequestProxy('http://basic', new ProxyRotation([]));
  assert.equal(warn.mock.callCount(), 0);

  selectRequestProxy(null);
  selectRequestProxy(null, new ProxyRotation([]));
  assert.equal(warn.mock.callCount(), 2);
  assert.match(warn.mock.calls[0].arguments[0], /No proxy server provided/);
});

test('stealthEnabled reads STEALTH_MODE set after import, as dotenv does', () => {
  const previous = process.env.STEALTH_MODE;
  try {
    delete process.env.STEALTH_MODE;
    assert.equal(stealthEnabled(), false);
    process.env.STEALTH_MODE = 'true';
    assert.equal(stealthEnabled(), true);
  } finally {
    if (previous === undefined) delete process.env.STEALTH_MODE;
    else process.env.STEALTH_MODE = previous;
  }
});
