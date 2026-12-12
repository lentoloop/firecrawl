import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProxyRotation, parseProxyList } from './stealth';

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
