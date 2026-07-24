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
- **`GET /api/pdf/:id`** — fetches a single item from Bitrix24, injects into the embedded React PDF template, serves as HTML (user prints to PDF via browser)
- **`/asset/*`** — static images (icons, backgrounds, logo)

Frontend uses **React 18 via `https://esm.sh/react@18`** CDN (no npm install for frontend).

## PDF template

The entire React PDF template is embedded as a string inside `server.js` (`PDF_TEMPLATE` constant, lines 223-1134). To edit the PDF layout, edit that string directly. Placeholder data is replaced at runtime via regex (`__PROPERTY_DATA_START__`/`__PROPERTY_DATA_END__` and `__GALLERY_DATA_START__`/`__GALLERY_DATA_END__`).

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

Uses `node:20-alpine` + chromium (for potential Puppeteer use), runs via PM2 (`ecosystem.config.js`).

## Important conventions

- ES modules (`"type": "module"` in package.json) — use `import`/`export`, not `require`
- No lint, no typecheck, no tests — no commands exist for these
- Bitrix24 field IDs are hardcoded (e.g., `ufCrm9_1755521860`, `ufCrm6_1724863930215`) — changing CRM field mapping requires updating both `fetchBxPage` and `fetchAllItems` in `server.js`
- Property type, bedroom, and sale/rent mappings are hardcoded as lookup objects in `server.js`
- The Backup/ directory contains ZIP archives of prototype versions — not relevant for development
