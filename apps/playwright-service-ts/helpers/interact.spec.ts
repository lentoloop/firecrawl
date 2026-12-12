import assert from 'node:assert/strict';
import { test } from 'node:test';

test('code and structured plans translate to the same browser actions', async () => {
  const { parseInteract, translatePlan } = await import('./interact');
  const code = `
    await page.fill("#q", "page.click('x')");
    page.press("#q", "Enter");
    await page.waitForSelector("main");
    page.content();
  `;
  const actions = parseInteract(code);
  assert.deepEqual(
    actions,
    translatePlan([
      { method: 'fill', args: ['#q', "page.click('x')"] },
      { method: 'press', args: ['#q', 'Enter'] },
      { method: 'waitForSelector', args: ['main'] },
      { method: 'content', args: [] },
    ]),
  );
  assert.equal(actions[3].type, 'scrape');
});

test('only page.evaluate can carry an arrow and it is sent to executeJavascript', async () => {
  const { parseInteract } = await import('./interact');
  assert.deepEqual(parseInteract('page.evaluate(() => 1 + 2)'), [
    { type: 'executeJavascript', script: '(() => 1 + 2)()' },
  ]);
  for (const code of [
    'page?.click("#q")',
    'page.click?.("#q")',
    'page.fill("#q", () => 1)',
    'page.evaluate(x => x)',
    'page.evaluate(function () {})',
    'page.url(1)',
    'page.keyboard.click("x")',
    'page.title(); other.title()',
    'page.goto(url)',
    'page.waitForTimeout(1e100)',
    'page.title();'.repeat(51),
    '// empty',
  ])
    assert.throws(() => parseInteract(code), /page\.goto.*page\.screenshot/);
});

test('checks every model action and its arguments before returning a plan', async () => {
  const { translatePlan } = await import('./interact');
  for (const invalid of [
    [],
    [{ method: 'type', args: ['#q'] }],
    [{ method: 'goto', args: [1] }],
    [{ method: 'waitForTimeout', args: [-1] }],
    [{ method: 'evaluate', args: [{}] }],
    [
      { method: 'content', args: [] },
      { method: 'constructor', args: [] },
    ],
  ])
    assert.throws(() => translatePlan(invalid), /page\.goto.*page\.screenshot/);
});

test('the executor targets fields and refuses navigation without an explicit guard', async () => {
  const { chromium } = await import('playwright');
  const { runActions } = await import('./actions');
  const { parseInteract } = await import('./interact');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const session = await page.context().newCDPSession(page);
    await page.setContent(
      '<input id="first"><input id="second" value="replace">',
    );
    const execute = (code: string) =>
      runActions(page, session, parseInteract(code), Date.now() + 5000);
    await execute(`page.fill("#second", "test"); page.press("#first", "a")`);
    assert.equal(await page.inputValue('#second'), 'test');
    assert.equal(await page.inputValue('#first'), 'a');
    await assert.rejects(execute('page.goto("about:blank")'), /navigation/i);
    assert.equal(await page.inputValue('#first'), 'a');
  } finally {
    await browser.close();
  }
});
