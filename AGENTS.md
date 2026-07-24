# CRM Make PDF — Agent Guide

## Quick start

```bash
npm start          # node server.js
npm run dev        # nodemon server.js (auto-restart on changes)
```

Server runs on **port 3007** (set in `.env`, overridable via `PORT` env).

## Architecture

Single-file Express app (`server.js`) — no build step, no bundler.

- **`GET /`** — serves `index.html` (listing UI with filters, pagination, PDF buttons)
- **`GET /api/listings`** — fetches all items from Bitrix24 (`crm.item.list`, entityTypeId=1032), returns JSON
- **`GET /api/pdf/:id`** — fetches a single item from Bitrix24, renders the PDF template in Puppeteer (headless Chromium), returns the generated PDF as a download
- **`/asset/*`** — static images (icons, backgrounds, logo)

Frontend uses **React 18 via `https://esm.sh/react@18`** CDN (no npm install for frontend).

## PDF generation

PDFs are generated **server-side** using **Puppeteer** (headless Chromium). The flow:
1. `/api/pdf/:id` fetches property data from Bitrix24
2. Injects data into the `PDF_TEMPLATE` (React-based HTML page, lines 200+ in `server.js`)
3. Adds a `<base>` tag so asset URLs resolve correctly
4. Puppeteer renders the HTML, waits for network idle + 1s for font loading
5. Exports as A4 landscape PDF with `preferCSSPageSize: true`
6. Returns the PDF with `Content-Disposition: attachment`

Puppeteer browser is launched lazily on first PDF request and reused (singleton). Disconnect handling is built in.

## PDF template

The entire React PDF template is embedded as a string inside `server.js` (`PDF_TEMPLATE` constant). To edit the PDF layout, edit that string directly. Placeholder data is replaced at runtime via regex (`__PROPERTY_DATA_START__`/`__PROPERTY_DATA_END__` and `__GALLERY_DATA_START__`/`__GALLERY_DATA_END__`).

## Env

Requires `.env` file (not committed):
```
API_URL_ENDPOINT="https://your-domain.bitrix24.com/rest/USER_ID/WEBHOOK/"
PORT=3007
```

## Docker

```bash
docker compose up -d   # builds & runs on port 3007 with healthcheck
```

Uses `node:20-alpine` + chromium (installed via Puppeteer), runs via PM2 (`ecosystem.config.js`).

## Important conventions

- ES modules (`"type": "module"` in package.json) — use `import`/`export`, not `require`
- No lint, no typecheck, no tests — no commands exist for these
- Bitrix24 field IDs are hardcoded (e.g., `ufCrm9_1755521860`, `ufCrm6_1724863930215`) — changing CRM field mapping requires updating both `fetchBxPage` and `fetchAllItems` in `server.js`
- Property type, bedroom, and sale/rent mappings are hardcoded as lookup objects in `server.js`
- The Backup/ directory contains the old browser-based PDF version — not relevant for development
- Puppeteer is installed via the `puppeteer` npm package (downloads Chromium on first launch)
