# CRM Make PDF — Agent Guide

## Quick start

```bash
npm start       # node server.js
npm run dev     # nodemon server.js (auto-restart)
```

Port resolution: `.env` → `PORT` (currently `3008`) → code fallback `4000`. Docker port `3007`.

Also runnable via PM2: `ecosystem.config.js` at root (fork mode, 1 instance).

## Routes

| Method | Path | Description |
|--------|------|-------------|
| GET | `/` | Listing UI (`index.html`) — React 18 via unpkg.com CDN, filters, pagination, "PDF" button opens `/property/:id` |
| GET | `/api/listings` | Fetch all items from Bitrix24 (`crm.item.list`, entityTypeId=1032), returns JSON |
| GET | `/api/pdf/:id` | Fetch from BX24, generate PDF via Puppeteer, download |
| POST | `/api/pdf` | Accept JSON with client-side edits, generate PDF via Puppeteer, download |
| GET | `/property/:id` | Edit/preview page with inline editing, gallery, feature management |
| GET | `/pdf/new?type=sale\|rent` | Blank editor for "Create PDF from Scratch" — no Bitrix24 call; price label from `type` query param |
| GET | `/api/config` | Returns Bitrix domain from `API_URL_ENDPOINT` |
| GET | `/asset/*` | Static images (hero backgrounds, icons, logo) |

## Architecture

Single-file Express app (`server.js` — ~1460 lines). Uses **Express 5** (`express ^5.2.1`). Two templates embedded as string constants:
- **`DETAIL_TEMPLATE`** — edit/preview page served at `/property/:id` and `/pdf/new` (vanilla JS, uses Montserrat from Google Fonts)
- **`PDF_TEMPLATE`** — Puppeteer-rendered PDF output (plain HTML+CSS, `<base>` tag injected at runtime)

## Create PDF from Scratch

- **`GET /pdf/new?type=sale|rent`** serves `DETAIL_TEMPLATE` with blank data and **no Bitrix24 call** — works while the CRM API is down
- Price label: `type=rent` → `RENTAL PRICE:`, else `SELLING PRICE:` (replaces `__PRICE_LABEL__`); `saleOrRent` defaults to `'Sale'` in `POST /api/pdf` when absent
- `__ITEM_ID__` is replaced with the string `'new'` (**quoted** — the unquoted form is a JS syntax error since `new` is a reserved word); save/restore key becomes `crm_pdf_edit_new`
- Fields start blank; title input gets placeholder `Write the title here` when `itemId === 'new'` (see `.edit-title-input::placeholder` style)
- Triggered from the **+ New PDF** header button on `index.html` (modal with For Sale / For Rent, reuses `filter-modal-overlay`). Header buttons sit in a flex wrapper with `gap: 8px` so the mobile `margin-left: auto !important` rule doesn't collapse spacing

`index.html` (listing) uses **React 18 via `https://unpkg.com/react@18`** — no bundler, no npm frontend build.

`/api/*` routes have rate limiting: 30 req/min. `express.json({ limit: '500mb' })` configured for large base64 image payloads (increased from 50mb in v1.3.0).

`postinstall` script stubs Puppeteer Chromium download — Chromium is actually downloaded by Puppeteer on first `require` during `npm install`.

## Bitrix24 integration

- Entity type ID `1032` (property custom item). Field IDs in `LISTING_SELECT_FIELDS` (used by both `buildListCmd` and `fetchRawPage`) + `/property/:id` handler
- Price format: `AMOUNT|CURRENCY` pipe-separated string (constant `PRICE_SEPARATOR`)
- Property type, bedroom, sale/rent mappings are hardcoded lookup objects
- User names fetched from `user.get` and cached in-memory; missing users resolved individually via `resolveUserName`
- Community and subcommunity resolved from parent entities (`parentId1052`, `parentId1056`) via `resolveParentEntity` — uses batched `crm.item.list` (filter by ID) instead of individual `crm.item.get` calls, improving listing load speed
- Listings cached in-memory for 10 min (`LISTINGS_CACHE_TTL`) with **stale-while-revalidate**: expired cache is returned immediately while a single background refresh (`listingsRefreshPromise` guards concurrency) rebuilds it
- All `crm.item.list` pages fetched in **one `batch` call** (`fetchAllPagesBatch`, up to 50 commands, `halt: 0`), with sequential fallback (`fetchAllPagesSequential` → `fetchRawPage`) if batch fails
- Raw items enriched once via `enrichItems` — user, community, and subcommunity resolution run in parallel via `Promise.all` (user resolution loop is also parallelized)
- `getUsers()` paginates `user.get` 50/page with `filter: { ACTIVE: true }`, cached 1 hour (`USERS_CACHE_TTL`), never throws (falls back to `{}` on failure)
- Constants extracted to top of file (`ENTITY_TYPE_ID`, `CATEGORY_RENT`, `PDF_PAGE_SIZE`, `API_TIMEOUT`, `API_LONG_TIMEOUT`, `MAX_BODY_SIZE`, `DEFAULT_FEATURES`, etc.)

## PDF generation

- Puppeteer singleton, lazily launched, reused. `browser.on('disconnected')` nulls reference
- PDF generation extracted to reusable `generatePdfBuffer(html)` helper — used by both `GET /api/pdf/:id` and `POST /api/pdf`
- Options: A4 landscape, `printBackground: true`, zero margins; waits for `document.fonts.ready` (raced against `FONT_LOAD_DELAY` fallback timeout) instead of a fixed sleep
- Responses compressed via `compression` middleware (enabled after `helmet`)
- Default features array is a module-level constant (`DEFAULT_FEATURES`, 14 items): Balcony, Barbecue Area, Built In Wardrobes, Central Ac, Covered Parking, Shared Pool, Pets Allowed, Security, Shared Spa, Shared Gym, Childrens Play Area, Lobby In Building, Childrens Pool, View Of Landmark. Prefixed `isDefault: true` — can only be hidden, not deleted
- Features capped at **20 total** (14 defaults + 6 custom max). Add button disables at limit
- Left section scrollable in edit mode (`.edit-mode .left__two { overflow-y: auto }`)
- Page 2 image: must be wrapped in absolutely-positioned `<div>` (direct `<img>` as flex child overflows in Puppeteer). Uses `object-fit: cover` on black background so image fills the panel
- Page 2 left section: equal padding (`3em 2.5em`) centers content; feature rows and list items have `0.7em` bottom margin for spacing; bullet list uses `list-style-position: outside` with `1.5em` left padding

## Mobile responsiveness

Both `index.html` and `DETAIL_TEMPLATE` have `@media (max-width: 768px)` breakpoints. On mobile:
- `index.html`: table converts to card layout (thead hidden, `tr` as cards, `td` rows with `data-label` labels). Filters and pagination stack vertically
- `DETAIL_TEMPLATE`: `.preview-wrap` fills screen width, `.container` stacks vertically (left→top, right→bottom), controls bar goes full-width at top, pages use `aspect-ratio: 297/210` to scale down while preserving layout

## FAQ modal

The "How to Use" button in the header opens a modal with clickable FAQ items (accordion-style, toggling answers on click) and a "Watch Video Tutorial" button that opens a Scribehow video in a new tab. Reuses the `filter-modal-overlay` CSS classes.

## Desktop filter bar

Desktop `.filters` has a professional elevated design:
- White background with subtle `box-shadow`, rounded corners (`border-radius: 8px`)
- Label+control pairs grouped into `.filter-group` containers with consistent spacing
- Uniform `min-height: 34px` on all selects and inputs
- Clear All button styled in app's dark `#1a1a2e` theme

Mobile uses a bottom-sheet modal (`filter-modal-overlay`) with stacked `.filter-row` layout. The mobile modal has an "Apply" header button and a "Clear All" footer action.

## Gallery features

- **Fit/cover toggle**: each gallery image has a per-image toggle between `object-fit: cover` (fills page, may crop) and `object-fit: contain` (full image visible, letterboxed). Default is `cover`.
- **Batch selection**: Ctrl+click or checkbox to select multiple images. Batch toolbar provides: Select All, Deselect All, Hide/Show Selected, Delete Selected, Set Cover, Set Contain.

## Session persistence (v1.3.0)

The property editor auto-saves all edits on every change:
- **Key**: `crm_pdf_edit_{propertyId}`
- **Saved data**: title, bed/bath/size, price, features (text + flags), main image, gallery images (all base64), fit mode per image
- **Auto-save triggers**: image upload, feature add/move/hide/edit/delete, gallery add/move/hide/delete, fit toggle, text changes (debounced 800ms), Done Editing
- **Restore**: on page reload, if saved state is found (<24h old), a banner appears with **[Restore]** / **[Discard]** buttons. Hidden on mobile.
- **Clear**: state is discarded automatically after successful PDF download, or manually via Discard button
- **Storage limit**: if `localStorage` quota (~5MB) is exceeded, images are stripped and only text/features are saved
- **Image compression**: images are compressed client-side (max 1600px, JPEG 75%) before storage or transmission, reducing payload size by 5-10x

## Important conventions

- **ES modules** (`"type": "module"`) — use `import`/`export`, not `require`
- **Express 5** — `req.query` returns `URLSearchParams`-like object, `app.listen` returns a Promise; verify middleware compatibility before adding
- **No lint, typecheck, or tests** — no commands exist
- Puppeteer downloads Chromium on first `npm install` (via `puppeteer` npm package)
- `/backup/` contains old version — not relevant for development
- Helmet CSP allows `'unsafe-inline'` scripts, `https://esm.sh` and `https://unpkg.com` for React CDN, `https:` fonts
- `server` variable exported from `app.listen` for clean shutdown in SIGINT/SIGTERM handlers
