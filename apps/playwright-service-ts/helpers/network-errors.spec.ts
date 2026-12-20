import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

const listen = async (server: Server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
};

const closedPort = async () => {
  const server = createServer();
  const port = await listen(server);
  const closed = once(server, 'close');
  server.close();
  await closed;
  return port;
};

test(
  'the scrape service distinguishes origin responses from network failures',
  { timeout: 30000 },
  async t => {
    const target = createServer((req, res) => {
      if (req.url === '/stall') return;
      if (req.url === '/reset') {
        req.socket.destroy();
        return;
      }
      if (req.url === '/check-cookie') {
        res.end(String(req.headers.cookie?.includes('firecrawl-proxy-failure') ?? false));
        return;
      }
      if (req.url === '/check-marker') {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end(`
        <main></main>
        <script>
          (async () => {
            const failure = await fetch('/reset');
            const cookie = await fetch('/check-cookie');
            const result = document.querySelector('main');
            result.textContent = [failure.status, failure.headers.has('set-cookie2'), await cookie.text()].join('|');
            result.id = 'complete';
          })();
        </script>
      `);
        return;
      }
      res
        .writeHead(594, 'Connection Refused', {
          'Content-Type': 'text/plain; charset=utf-8',
          'Set-Cookie2': 'firecrawl-proxy-failure=origin-value',
        })
        .end('Connection Refused');
    });
    const targetPort = await listen(target);
    t.after(() => {
      target.closeAllConnections();
      target.close();
    });

    const servicePort = await closedPort();
    const service = spawn(process.execPath, ['--import', 'tsx', 'api.ts'], {
      env: {
        ...process.env,
        PORT: String(servicePort),
        ALLOW_LOCAL_WEBHOOKS: 'true',
        PROXY_SERVER: '',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = once(service, 'exit');
    t.after(async () => {
      service.kill('SIGINT');
      await exited;
    });
    const output = createInterface({ input: service.stdout });
    let ready = false;
    for await (const line of output) {
      if (line === `Server is running on port ${servicePort}`) {
        ready = true;
        break;
      }
    }
    service.stdout.resume();
    assert.ok(ready, 'Playwright service exited before listening');

    const scrape = async (
      url: string,
      { timeout = 5000, check_selector }: { timeout?: number; check_selector?: string } = {},
    ) => {
      const response = await fetch(`http://127.0.0.1:${servicePort}/scrape`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, timeout, check_selector }),
        signal: AbortSignal.timeout(10000),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body;
    };

    const origin = `http://127.0.0.1:${targetPort}`;
    await t.test('preserves an origin response with status 594', async () => {
      const result = await scrape(origin);
      assert.equal(result.pageStatusCode, 594, JSON.stringify(result));
      assert.match(result.content, /Connection Refused/);
      assert.equal(result.targetNetworkError, undefined);
    });
    await t.test('reports a refused connection', async () => {
      const result = await scrape(`http://127.0.0.1:${await closedPort()}`);
      assert.equal(result.targetNetworkError, 'connection refused');
    });
    await t.test('reports a reset connection', async () => {
      const result = await scrape(origin + '/reset');
      assert.equal(result.targetNetworkError, 'connection reset');
    });
    await t.test('reports a DNS failure', async () => {
      const result = await scrape('http://firecrawl-test-nonexistent.invalid');
      assert.equal(result.targetNetworkError, 'DNS resolution failed');
    });
    await t.test('reports a response timeout', async () => {
      const result = await scrape(origin + '/stall', { timeout: 2000 });
      assert.equal(result.targetNetworkError, 'response timeout');
    });
    await t.test('keeps the marker out of page scripts and cookies', async () => {
      const result = await scrape(origin + '/check-marker', { check_selector: '#complete' });
      assert.match(result.content, /<main id="complete">595\|false\|false<\/main>/);
    });
  },
);
