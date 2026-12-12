import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProxyRotation, parseProxyList, stealthEnabled } from './stealth';

test('parseProxyList trims entries and defaults to http', () => {
  assert.deepEqual(
    parseProxyList(' proxy-1:8000 , http://user:pass@proxy-2:9000 ,,'),
    ['http://proxy-1:8000/', 'http://user:pass@proxy-2:9000/'],
  );
  assert.deepEqual(parseProxyList(undefined), []);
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
