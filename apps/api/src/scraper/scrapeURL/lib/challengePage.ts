// Lowercase fragments of full-page anti-bot challenges served in place of the
// content. A page must contain every fragment of one entry, so an ordinary page
// that embeds a captcha widget, or an article about captchas, does not match.
// Target sites control this input, so this uses plain substring search: a
// regular expression could be made to backtrack for seconds.
const challengePages: ReadonlyArray<ReadonlyArray<string>> = [
  // Cloudflare
  ["<title>just a moment...</title>", "_cf_chl_opt"],
  ["<title>attention required! | cloudflare</title>", "/cdn-cgi/"],
  // DataDome
  [">var dd={", ".captcha-delivery.com/"],
  // Imperva Incapsula
  ['src="/_incapsula_resource?', "incapsula incident id"],
  // AWS WAF
  ["window.gokuprops", ".awswaf.com/", '/challenge.js"></script>'],
  // PerimeterX / HUMAN
  ["<title>access to this page has been denied</title>", 'id="px-captcha"'],
];

export function isChallengePage(html: string | undefined): boolean {
  if (!html) return false;
  const page = html.toLowerCase();
  return challengePages.some(fragments =>
    fragments.every(fragment => page.includes(fragment)),
  );
}
