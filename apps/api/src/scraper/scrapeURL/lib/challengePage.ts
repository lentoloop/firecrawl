// Markers of full-page anti-bot challenges served in place of the content.
// A page must carry every marker of one entry, so an ordinary page that embeds
// a captcha widget, or an article about captchas, does not match.
// Target sites control this input: runs exclude "<" to keep matching linear.
const challengePages: ReadonlyArray<ReadonlyArray<RegExp>> = [
  // Cloudflare interstitial
  [
    /<title>\s*(Just a moment\.\.\.|Attention Required! \| Cloudflare)\s*<\/title>/i,
    /<script[^<>]*>[^<]*_cf_chl_opt|<script[^<>]+src=["'][^"']*\/cdn-cgi\/challenge-platform\//i,
  ],
  // DataDome
  [
    /<script[^<>]*>\s*var dd\s*=\s*\{/i,
    /<(script|iframe)[^<>]+src=["']https:\/\/(ct|geo)\.captcha-delivery\.com\//i,
  ],
  // Imperva Incapsula
  [
    /<iframe[^<>]+src=["'][^"']*\/_Incapsula_Resource\?/i,
    /Incapsula incident ID/i,
  ],
  // AWS WAF
  [
    /<script[^<>]*>[^<]*window\.gokuProps\s*=/i,
    /<script[^<>]+src=["'][^"']*\.awswaf\.com\/[^"']*\/challenge\.js/i,
  ],
  // PerimeterX / HUMAN
  [
    /<title>\s*Access to this page has been denied\.?\s*<\/title>/i,
    /<[a-z]+[^<>]+id=["']px-captcha["']/i,
  ],
];

export function isChallengePage(html: string | undefined): boolean {
  return (
    !!html &&
    challengePages.some(markers => markers.every(marker => marker.test(html)))
  );
}
