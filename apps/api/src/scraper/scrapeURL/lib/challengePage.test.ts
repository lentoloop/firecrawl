import { isChallengePage } from "./challengePage";

describe("isChallengePage", () => {
  it.each([
    [
      "Cloudflare",
      `<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={cType:'managed'};</script></body></html>`,
    ],
    [
      "DataDome",
      `<html><head><title>shop.example</title></head><body><script>var dd={'rt':'c'}</script><script src="https://ct.captcha-delivery.com/c.js"></script></body></html>`,
    ],
    [
      "Imperva",
      `<html><body><iframe id="main-iframe" src="/_Incapsula_Resource?SWUDNSAI=31">Request unsuccessful. Incapsula incident ID: 1-2</iframe></body></html>`,
    ],
    [
      "AWS WAF",
      `<html><head><script>window.gokuProps = {"key":"k"};</script><script src="https://a.b.token.awswaf.com/a/b/challenge.js"></script></head></html>`,
    ],
    [
      "PerimeterX",
      `<html><head><title>Access to this page has been denied</title></head><body><div id="px-captcha"></div></body></html>`,
    ],
  ])("recognizes a %s challenge page", (_vendor, html) => {
    expect(isChallengePage(html)).toBe(true);
  });

  it.each([
    [
      "a form with captcha widgets",
      `<title>Contact</title><form><div class="g-recaptcha"></div><div class="h-captcha"></div><div class="cf-turnstile"></div></form><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script><script src="https://www.google.com/recaptcha/api.js"></script>`,
    ],
    [
      "an ordinary page behind Cloudflare",
      `<title>Shop</title><h1>Products</h1><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>`,
    ],
    [
      "an article about challenge pages",
      `<title>What "Just a moment..." means</title><p>Look for _cf_chl_opt, px-captcha, gokuProps or an Incapsula incident ID.</p>`,
    ],
    [
      "a page with only the title",
      `<title>Just a moment...</title><p>Poem</p>`,
    ],
    ["an empty page", ""],
  ])("does not match %s", (_case, html) => {
    expect(isChallengePage(html)).toBe(false);
  });

  it.each([
    ["<script ", ""],
    ["<title>Access to this page has been denied</title><", "a"],
    [`<script>window.gokuProps=1</script><script src="`, ".awswaf.com/"],
  ])("stays fast on a large page that starts with %j", (start, fragment) => {
    const started = performance.now();
    const page = start + (fragment || start).repeat(1_000_000);
    expect(isChallengePage(page)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("does not match a missing body", () => {
    expect(isChallengePage(undefined)).toBe(false);
  });
});
