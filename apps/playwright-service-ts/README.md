# Playwright Scrape API

This is a simple web scraping service built with Express and Playwright.

## Features

- Scrapes HTML content from specified URLs.
- Blocks requests to known ad-serving domains.
- Blocks media files to reduce bandwidth usage.
- Uses random user-agent strings to avoid detection.
- Strategy to ensure the page is fully rendered.

## Install
```bash
npm install
npx playwright install
```

## RUN
```bash
npm run build
npm start
```
OR
```bash
npm run dev
```

## USE

```bash
curl -X POST http://localhost:3000/scrape \
-H "Content-Type: application/json" \
-d '{
  "url": "https://example.com",
  "wait_after_load": 1000,
  "timeout": 15000,
  "headers": {
    "Custom-Header": "value"
  },
  "check_selector": "#content"
}'
```

## USING WITH FIRECRAWL

Add `PLAYWRIGHT_MICROSERVICE_URL=http://localhost:3003/scrape` to `/apps/api/.env` to configure the API to use this Playwright microservice for scraping operations.

### Screenshots

Request a screenshot through Firecrawl's `POST /v2/scrape` endpoint.

```json
{
  "url": "https://example.com",
  "formats": [
    {
      "type": "screenshot",
      "fullPage": true,
      "quality": 85,
      "viewport": { "width": 1280, "height": 800 }
    }
  ]
}
```

The API returns an image data URL in `data.screenshot`. The default capture
covers the 1280 × 800 viewport in JPEG. Set `format` to `png`, `jpeg` or
`webp`. JPEG and WebP accept `quality` from 1 to 100. Viewport dimensions
are positive integers up to 7680 × 4320.

Choose at most one of `fullPage`, `selector` or `clip`. A selector must
match one visible element. A clip uses `{ x, y, width, height }` measured
from the document origin. Animations settle by default. Set
`settleAnimations: false` to keep them running during capture. These
options also work with screenshot actions, which default to PNG when
neither `format` nor `quality` is set.

Direct callers of this service's `POST /scrape` can pass the same options in
a `screenshot` object. Use `"screenshot": {}` for the defaults. Omit the object
to skip capture.
