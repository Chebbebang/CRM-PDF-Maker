# CRM Make PDF — Agent Guide

## Quick start

```bash
npm start       # node server.js
npm run dev     # nodemon server.js (auto-restart)
```

Port resolution: `.env` → `PORT` (currently `3008`) → code fallback `4000`. Docker port `3007`.

## Routes

| Method | Path | Description |
|--------|------|-------------|
| GET | `/` | Listing UI (`index.html`) — React 18 via esm.sh CDN, filters, pagination, "PDF" button opens `/property/:id` |
| GET | `/api/listings` | Fetch all items from Bitrix24 (`crm.item.list`, entityTypeId=1032), returns JSON |
| GET | `/api/pdf/:id` | Fetch from BX24, generate PDF via Puppeteer, download |
| POST | `/api/pdf` | Accept JSON with client-side edits, generate PDF via Puppeteer, download |
| GET | `/property/:id` | Edit/preview page with inline editing, gallery, feature management |
| GET | `/api/config` | Returns Bitrix domain from `API_URL_ENDPOINT` |
| GET | `/asset/*` | Static images (hero backgrounds, icons, logo) |

## Architecture

Single-file Express app (`server.js` — 1008 lines). Two templates embedded as string constants:
- **`DETAIL_TEMPLATE`** — edit/preview page served at `/property/:id` (vanilla JS, uses Montserrat from Google Fonts)
- **`PDF_TEMPLATE`** — Puppeteer-rendered PDF output (plain HTML+CSS, `<base>` tag injected at runtime)

`index.html` (listing) uses **React 18 via `https://esm.sh/react@18`** — no bundler, no npm frontend build.

`/api/*` routes have rate limiting: 30 req/min. `express.json({ limit: '50mb' })` configured for large base64 image payloads.

## Bitrix24 integration

- Entity type ID `1032` (property custom item). Field IDs hardcoded in `fetchBxPage` + `/property/:id` handler
- Price format: `AMOUNT|CURRENCY` pipe-separated string
- Property type, bedroom, sale/rent mappings are hardcoded lookup objects
- User names fetched from `user.get` and cached in-memory

## PDF generation

- Puppeteer singleton, lazily launched, reused. `browser.on('disconnected')` nulls reference
- Options: A4 landscape, `printBackground: true`, zero margins, 1s font-load delay
- Default features (14 items): Balcony, Barbecue Area, Built In Wardrobes, Central Ac, Covered Parking, Shared Pool, Pets Allowed, Security, Shared Spa, Shared Gym, Childrens Play Area, Lobby In Building, Childrens Pool, View Of Landmark. Prefixed `isDefault: true` — can only be hidden, not deleted
- Features capped at **20 total** (14 defaults + 6 custom max). Add button disables at limit
- Left section scrollable in edit mode (`.edit-mode .left__two { overflow-y: auto }`)
- Page 2 image: must be wrapped in absolutely-positioned `<div>` (direct `<img>` as flex child overflows in Puppeteer). Uses `object-fit: cover` on black background

## Important conventions

- **ES modules** (`"type": "module"`) — use `import`/`export`, not `require`
- **No lint, typecheck, or tests** — no commands exist
- Puppeteer downloads Chromium on first `npm install` (via `puppeteer` npm package)
- `/backup/` contains old version — not relevant for development
- Helmet CSP allows `'unsafe-inline'` scripts, `https://esm.sh` and `https://unpkg.com` for React CDN, `https:` fonts
