# CRM PDF Maker

Generate A4 landscape PDF property listings from Bitrix24 data using Puppeteer (server-side, no browser print dialog).

## Quick Start

```bash
npm install
npm start        # node server.js
npm run dev      # nodemon server.js (auto-restart)
```

Server runs on port configured in `.env`.

## Setup

Create `.env`:

```
API_URL_ENDPOINT="https://your-domain.bitrix24.com/rest/USER_ID/WEBHOOK/"
PORT=3008
```

## Routes

| Method | Route | Description |
|--------|-------|-------------|
| GET | `/` | Property listing with filters, pagination |
| GET | `/property/:id` | Detail page with inline editing + Save as PDF |
| GET | `/pdf/new?type=sale\|rent` | Blank property editor (no Bitrix24 data) with price label set by type |
| GET | `/api/listings` | JSON of all Bitrix24 items (fetched via single batch, cached 10 min) |
| GET | `/api/pdf/:id` | Fetch from BX24, generate PDF via Puppeteer |
| POST | `/api/pdf` | Accept client-side edits, generate PDF via Puppeteer |
| GET | `/api/config` | Returns Bitrix24 domain |
| GET | `/asset/*` | Static images (hero backgrounds, icons, logo) |

## Create PDF from Scratch

The **+ New PDF** button in the header opens a modal asking whether the listing is **For Sale** or **For Rent**, then opens a blank property editor (`/pdf/new?type=sale|rent`) with no Bitrix24 dependency — useful for off-CRM properties and works even if the Bitrix24 API is unavailable.

- Price label follows the choice: `SELLING PRICE:` for sale, `RENTAL PRICE:` for rent
- All fields start blank (title shows a "Write the title here" placeholder in edit mode) with the 14 default features preloaded
- Auto-save/restore uses the fixed key `crm_pdf_edit_new`
- Same editing and Save as PDF flow as `/property/:id`

## Detail Page

- Click **Edit** to toggle inline editing (title, bedroom/bathroom/size numbers, price, features list, image upload, gallery)
- Features limited to **20 total** (14 defaults + 6 custom). Add button disables at limit
- Left section scrollable in edit mode when content overflows
- Gallery: upload, reorder (drag + ◀▶), hide/show, delete
- **Session persistence**: all edits auto-save to `localStorage`. Refresh the page and click **Restore** on the banner to pick up where you left off. Cleared on successful PDF download.
- **Image compression**: images are compressed client-side (max 1600px, 75% JPEG) before storage or transmission, reducing payload size by 5-10x
- Click **Save as PDF** to generate and download the PDF via Puppeteer

## Filters

Desktop filter bar has a professional elevated design with grouped label+control pairs, uniform control heights, and rounded container. On mobile, filters open as a bottom-sheet modal.

Properties can be filtered by: Sale/Rent, Property Type, Bedroom, Bathroom, Community, Sub-Community, Responsible person (resolved to full name), and free-text Search.

A **How to Use** button opens a modal with clickable FAQ items and a video tutorial link.

## Mobile

Both the listing and detail pages are responsive with `@media (max-width: 768px)` breakpoints:
- **Listing**: table converts to card layout with data labels; filters and pagination stack vertically
- **Detail**: preview scales to screen width; layout stacks vertically; controls go full-width; pages preserve A4 aspect ratio
- **Scroll-to-top** button appears after scrolling down on the listing page

## Docker

```bash
docker compose up -d
```

## PDF Output

The generated PDF has two content pages plus gallery/contact pages:
- **Page 1**: Hero image with property title overlay
- **Page 2**: Split layout — left section shows Property Details (bedroom, bathroom, size icons with sqft for numeric values, features list, price), right section shows main image. Images use `object-fit: cover` to fill the panel

## Performance

- **Single batch fetch**: all `crm.item.list` pages are fetched in one Bitrix24 `batch` call (up to 50 commands, `halt: 0`), with a sequential fallback if batch fails
- **Caching**: listings cached 10 minutes with **stale-while-revalidate** — expired cache is served instantly while a background refresh rebuilds it; user names cached 1 hour (paginated `user.get`, active users only)
- **Enrichment in parallel**: user, community, and subcommunity resolution runs concurrently and only once per refresh
- **gzip compression**: all API responses compressed via `compression` middleware
- **Fast PDF font loading**: waits on `document.fonts.ready` (with a timeout fallback) instead of a fixed sleep, saving ~0.7s per PDF

## Tech

- Express 5 + Puppeteer
- Bitrix24 REST API (`crm.item.list`, `crm.item.get`, `batch`, `user.get`)
- React 18 via CDN (frontend listing page)
- gzip compression, helmet security headers, rate limiting (30 req/min)
