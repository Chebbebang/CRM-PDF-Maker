import 'dotenv/config';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import compression from 'compression';
import axios from 'axios';
import path from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isProduction = process.env.NODE_ENV === 'production';
const API_URL = process.env.API_URL_ENDPOINT;

const ENTITY_TYPE_ID = 1032;
const CATEGORY_RENT = 57;
const PDF_PAGE_SIZE = 50;
const API_TIMEOUT = 15000;
const API_LONG_TIMEOUT = 30000;
const FONT_LOAD_DELAY = 1000;
const RATE_LIMIT_MAX = 30;
const MAX_BODY_SIZE = '500mb';
const PRICE_SEPARATOR = '|';
const USERS_CACHE_TTL = 60 * 60 * 1000;
const BATCH_CMD_LIMIT = 50;
const DEFAULT_FEATURES = [
  'Balcony', 'Barbecue Area', 'Built In Wardrobes', 'Central Ac',
  'Covered Parking', 'Shared Pool', 'Pets Allowed', 'Security',
  'Shared Spa', 'Shared Gym', 'Childrens Play Area', 'Lobby In Building',
  'Childrens Pool', 'View Of Landmark',
];

let usersCache = null;
let usersCacheTime = 0;

async function getUsers() {
  if (usersCache && (Date.now() - usersCacheTime) < USERS_CACHE_TTL) return usersCache;
  try {
    const map = {};
    let start = 0;
    for (;;) {
      const res = await axios.post(`${API_URL}user.get`, { start, filter: { ACTIVE: true } }, { timeout: API_TIMEOUT });
      const users = res.data?.result || [];
      for (const u of users) {
        const name = `${u.NAME || ''} ${u.LAST_NAME || ''}`.trim();
        if (name) map[u.ID] = name;
      }
      if (users.length < 50) break;
      start += 50;
    }
    usersCache = map;
    usersCacheTime = Date.now();
    return map;
  } catch (e) {
    console.error('Failed to fetch users:', e.message);
    if (!usersCache) usersCache = {};
    return usersCache;
  }
}

async function resolveUserName(userId) {
  if (!userId) return '';
  const map = await getUsers();
  if (map[userId]) return map[userId];
  try {
    const res = await axios.get(`${API_URL}user.get`, { params: { ID: userId }, timeout: API_LONG_TIMEOUT });
    const u = res.data?.result?.[0];
    if (u) {
      const name = `${u.NAME || ''} ${u.LAST_NAME || ''}`.trim();
      if (name) { usersCache[userId] = name; return name; }
    }
  } catch (e) {
    console.error(`Failed to resolve user ${userId}: ${e.message}`);
  }
  return `User ${userId}`;
}

const PROPERTY_TYPE_MAP = {
  10859: 'Apartment', 10861: 'Villa', 10863: 'Townhouse',
  10865: 'Penthouse', 10867: 'Duplex', 10869: 'Commercial', 10871: 'Land / Freehold',
};

const BEDROOM_MAP = {
  10741: 'Retail', 10743: 'Studio', 10745: '1', 10747: '2',
  10749: '3', 10751: '4', 10753: '5', 10755: '6', 10757: '7+',
};

const SALE_RENT_MAP = { 13605: 'Sale', 13607: 'Rent' };

let parentEntityCache = {};

async function resolveParentEntity(entityTypeId, ids) {
  const cacheKey = `e${entityTypeId}`;
  if (!parentEntityCache[cacheKey]) parentEntityCache[cacheKey] = {};
  const uncached = ids.filter(id => id && !parentEntityCache[cacheKey][id]);
  if (uncached.length > 0) {
    try {
      const res = await axios.post(`${API_URL}crm.item.list?entityTypeId=${entityTypeId}`, {
        filter: { id: uncached },
        select: ['id', 'title'],
      }, { timeout: API_TIMEOUT });
      for (const item of res.data?.result?.items || []) {
        parentEntityCache[cacheKey][item.id] = item.title || `ID ${item.id}`;
      }
      for (const id of uncached) {
        if (!parentEntityCache[cacheKey][id]) {
          parentEntityCache[cacheKey][id] = `ID ${id}`;
        }
      }
    } catch (e) {
      console.error(`Failed to batch resolve entity ${entityTypeId}: ${e.message}`);
      for (const id of uncached) {
        parentEntityCache[cacheKey][id] = `ID ${id}`;
      }
    }
  }
  return ids.map(id => parentEntityCache[cacheKey][id] || '');
}

const LISTING_SELECT_FIELDS = [
  'id', 'title', 'categoryId', 'assignedById', 'createdTime',
  'ufCrm9_1755521860', 'ufCrm9_1755522258', 'ufCrm9_1739781164039',
  'ufCrm9_1739875470040', 'ufCrm10_1725972362', 'ufCrm10_1725613911',
  'ufCrm6_1724863930215', 'ufCrm9_1774514481', 'ufCrm9_1775474470',
  'parentId1052', 'parentId1056', 'ufCrm10_1725613799',
];

async function enrichItems(items) {
  const uniqueUserIds = [...new Set(items.map(i => i.assignedById).filter(Boolean))];
  const uniqueCommunityIds = [...new Set(items.map(i => i.parentId1052).filter(Boolean))];
  const uniqueSubcommunityIds = [...new Set(items.map(i => i.parentId1056).filter(Boolean))];

  await Promise.all([
    (async () => {
      const users = await getUsers();
      await Promise.all(uniqueUserIds.filter(uid => !users[uid]).map(uid => resolveUserName(uid)));
    })(),
    resolveParentEntity(1052, uniqueCommunityIds),
    resolveParentEntity(1056, uniqueSubcommunityIds),
  ]);

  const users = usersCache || {};

  return items.map(item => ({
    id: item.id,
    title: item.title || '',
    clientName: item.ufCrm9_1755521860 || '',
    clientPhone: item.ufCrm9_1755522258 || '',
    saleOrRent: SALE_RENT_MAP[item.ufCrm9_1775474470] || (item.categoryId === CATEGORY_RENT ? 'Rent' : 'Sale'),
    bedrooms: BEDROOM_MAP[item.ufCrm6_1724863930215?.[0]] || item.ufCrm6_1724863930215?.[0] || '',
    bathrooms: item.ufCrm10_1725972362 || '',
    price: item.ufCrm9_1739781164039 || '',
    propertyType: PROPERTY_TYPE_MAP[item.ufCrm10_1725613911] || '',
    community: parentEntityCache['e1052']?.[item.parentId1052] || '',
    subcommunity: parentEntityCache['e1056']?.[item.parentId1056] || '',
    assignedToName: users[item.assignedById] || `User ${item.assignedById}`,
    assignedById: item.assignedById,
    createdTime: item.createdTime,
    categoryId: item.categoryId,
  }));
}

function buildListCmd(start) {
  const params = [`entityTypeId=${ENTITY_TYPE_ID}`, `start=${start}`];
  for (const field of LISTING_SELECT_FIELDS) params.push(`select[]=${field}`);
  params.push('order[id]=DESC');
  return `crm.item.list?${params.join('&')}`;
}

async function fetchAllPagesBatch() {
  const allItems = [];
  let batchStart = 0;
  for (;;) {
    const cmd = {};
    for (let i = 0; i < BATCH_CMD_LIMIT; i++) cmd[i] = buildListCmd(batchStart + i * PDF_PAGE_SIZE);
    const res = await axios.post(`${API_URL}batch`, { halt: 0, cmd }, { timeout: API_LONG_TIMEOUT });
    const result = res.data?.result;
    if (!result) throw new Error('Empty batch response');
    if (result.result_error && Object.keys(result.result_error).length > 0) {
      throw new Error('Batch commands failed');
    }
    const pages = result.result || {};
    let done = false;
    for (let i = 0; i < BATCH_CMD_LIMIT; i++) {
      const entry = pages[i];
      const page = (entry && entry.items) || (entry && entry.result && entry.result.items) || [];
      allItems.push(...page);
      if (page.length < PDF_PAGE_SIZE) { done = true; break; }
    }
    if (done) break;
    batchStart += BATCH_CMD_LIMIT * PDF_PAGE_SIZE;
  }
  return allItems;
}

async function fetchAllPagesSequential() {
  let allItems = [];
  let start = 0;
  for (;;) {
    const items = await fetchRawPage(start);
    allItems = allItems.concat(items);
    if (items.length < PDF_PAGE_SIZE) break;
    start += PDF_PAGE_SIZE;
  }
  return allItems;
}

async function fetchRawPage(start = 0) {
  const res = await axios.post(`${API_URL}crm.item.list?entityTypeId=${ENTITY_TYPE_ID}&start=${start}`, {
    select: LISTING_SELECT_FIELDS,
    order: { id: 'DESC' },
  }, { timeout: API_LONG_TIMEOUT });
  return res.data?.result?.items || [];
}

let listingsCache = null;
let listingsCacheTime = 0;
let listingsRefreshPromise = null;
const LISTINGS_CACHE_TTL = 10 * 60 * 1000;

async function refreshListings() {
  if (listingsRefreshPromise) return listingsRefreshPromise;
  listingsRefreshPromise = (async () => {
    let rawItems;
    try {
      rawItems = await fetchAllPagesBatch();
    } catch (batchErr) {
      console.error('Batch listings fetch failed, falling back to sequential:', batchErr.message);
      rawItems = await fetchAllPagesSequential();
    }
    const enriched = await enrichItems(rawItems);
    listingsCache = enriched;
    listingsCacheTime = Date.now();
    return enriched;
  })().finally(() => { listingsRefreshPromise = null; });
  return listingsRefreshPromise;
}

async function fetchAllItems() {
  const now = Date.now();
  if (listingsCache && (now - listingsCacheTime) < LISTINGS_CACHE_TTL) {
    return listingsCache;
  }
  if (listingsCache) {
    refreshListings().catch(err => console.error('Background listings refresh failed:', err.message));
    return listingsCache;
  }
  return refreshListings();
}

const app = express();
let server;

app.set('trust proxy', 1);

app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://esm.sh', 'https://unpkg.com'],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", 'https:', "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      fontSrc: ["'self'", 'https:', 'data:'],
      connectSrc: ["'self'"],
      frameAncestors: ["'self'"],
      baseUri: ["'self'"],
      objectSrc: ["'none'"],
    },
  },
}));

app.use(compression());
app.use(express.json({ limit: MAX_BODY_SIZE }));

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
});

app.use('/api/', apiLimiter);

const PORT = process.env.PORT || 4000;

app.use('/asset', express.static(path.join(__dirname, 'asset')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/api/config', (req, res) => {
  const match = API_URL.match(/https:\/\/([^/]+)/);
  res.json({ bitrixDomain: match ? match[1] : '' });
});

app.get('/api/listings', async (req, res) => {
  try {
    const items = await fetchAllItems();
    res.json({ listings: items, total: items.length });
  } catch (err) {
    console.error('Error fetching Bitrix24 items:', err.message);
    if (err.response) {
      console.error('API Response:', err.response.status, JSON.stringify(err.response.data).slice(0, 300));
    }
    res.status(500).json({ error: isProduction ? 'Internal server error' : err.message });
  }
});

let browser;

async function getBrowser() {
  if (browser && browser.connected) return browser;
  browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  browser.on('disconnected', () => { browser = null; });
  return browser;
}

async function shutdown() {
  if (browser) { await browser.close().catch(() => {}); browser = null; }
}

async function generatePdfBuffer(html) {
  const br = await getBrowser();
  const page = await br.newPage();
  await page.setViewport({ width: 1123, height: 794 });
  await page.setContent(html, { waitUntil: 'load', timeout: API_LONG_TIMEOUT });
  try {
    await Promise.race([
      page.evaluate(() => document.fonts.ready.then(() => true)),
      new Promise(r => setTimeout(r, FONT_LOAD_DELAY)),
    ]);
  } catch (e) {
    console.error('Font readiness check failed:', e.message);
  }

  const pdfBuffer = await page.pdf({
    format: 'A4',
    landscape: true,
    printBackground: true,
    margin: { top: 0, right: 0, bottom: 0, left: 0 },
  });

  await page.close().catch(() => {});
  return pdfBuffer;
}

process.on('SIGINT', async () => { await shutdown(); await new Promise(r => server.close(r)); process.exit(0); });
process.on('SIGTERM', async () => { await shutdown(); await new Promise(r => server.close(r)); process.exit(0); });

app.get('/api/pdf/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id || id < 1) return res.status(400).send('Invalid item ID.');

  let bxRes;
  try {
    bxRes = await axios.get(`${API_URL}crm.item.get?entityTypeId=${ENTITY_TYPE_ID}&id=${id}`, { timeout: API_TIMEOUT });
  } catch (e) {
    console.error('Bitrix24 API error:', e.message);
    return res.status(502).send('Failed to fetch property data.');
  }

  const item = bxRes.data?.result?.item;
  if (!item) return res.status(404).send('Item not found.');

  const priceRaw = item.ufCrm9_1739781164039 || '';
  const priceParts = priceRaw.split(PRICE_SEPARATOR);
  const priceDisplay = priceParts[0] ? `AED ${Number(priceParts[0]).toLocaleString()}` : 'Price Upon Request';
  const bedrooms = BEDROOM_MAP[item.ufCrm6_1724863930215?.[0]] || item.ufCrm6_1724863930215?.[0] || '';
  const bathrooms = item.ufCrm10_1725972362 || '';
  const saleOrRent = item.ufCrm9_1775474470 === 13607 ? 'Rent' : 'Sale';
  const featuresHtml = DEFAULT_FEATURES.map(f => `<li>${f}</li>`).join('');

  let html = PDF_TEMPLATE;
  html = html.replace('__TITLE__', (item.title || '').toUpperCase());
  html = html.replace('__BEDROOMS__', bedrooms === 'Retail' || bedrooms === 'Studio' ? bedrooms : `${bedrooms} ${Number(bedrooms) <= 1 ? 'Bedroom' : 'Bedrooms'}`);
  html = html.replace('__BATHROOMS__', bathrooms ? `${Number(bathrooms).toLocaleString()} ${Number(bathrooms) <= 1 ? 'Bathroom' : 'Bathrooms'}` : '');
  const sizeVal = String(item.ufCrm9_1774514481 || '');
  const cleanSize = sizeVal.replace(/,/g, '');
  const isNum = cleanSize && !isNaN(Number(cleanSize));
  html = html.replace('__SIZE__', sizeVal ? (isNum ? `${Number(cleanSize).toLocaleString()} sqft` : sizeVal) : '');
  html = html.replace('__FEATURES__', featuresHtml);
  html = html.replace('__PRICE_LABEL__', saleOrRent === 'Rent' ? 'RENTAL PRICE:' : 'SELLING PRICE:');
  html = html.replace('__PRICE__', priceDisplay);
  html = html.replace('__MAIN_IMAGE__', '');
  html = html.replace('<head>', `<head><base href="http://localhost:${PORT}">`);

  try {
    const pdfBuffer = await generatePdfBuffer(html);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="property-${id}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('Error generating PDF:', err.message);
    if (!res.headersSent) res.status(500).send(isProduction ? 'Internal server error' : err.message);
  }
});

app.post('/api/pdf', async (req, res) => {
  try {
    const data = req.body;
    if (!data) return res.status(400).send('No data provided.');

    const bedrooms = data.bedrooms || '';
    const bathrooms = data.bathrooms || '';
    const sizeNum = data.size || '';
    const priceDisplay = data.price || 'Price Upon Request';
    const saleOrRent = data.saleOrRent || 'Sale';

    const bedroomLabel = (bedrooms === 'Retail' || bedrooms === 'Studio')
      ? bedrooms
      : `${bedrooms} ${Number(bedrooms) <= 1 ? 'Bedroom' : 'Bedrooms'}`;
    const bathroomLabel = bathrooms
      ? `${Number(bathrooms).toLocaleString()} ${Number(bathrooms) <= 1 ? 'Bathroom' : 'Bathrooms'}`
      : '';
    const sizeLabel = sizeNum ? (isNaN(Number(sizeNum)) ? sizeNum : `${sizeNum} sqft`) : '';
    const featuresHtml = (data.features || [])
      .filter(f => !f.hidden)
      .map(f => '<li>' + f.text + '</li>')
      .join('');

    const mainImageHtml = data.mainImage
      ? '<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:#000;"><img src="' + data.mainImage + '" alt="" style="width:100%;height:100%;object-fit:cover;display:block;" /></div>'
      : '';

    const galleryHtml = (data.galleryImages || [])
      .filter(g => !g.hidden)
      .map(g => {
        return '<div class="page content_gallery" style="background:#000;position:relative;overflow:hidden;print-color-adjust:exact;-webkit-print-color-adjust:exact;">'
          + '<img src="' + g.src + '" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:' + (g.fit || 'cover') + ';" />'
          + '<div class="footer"><img src="/asset/logo.png" alt="" /></div>'
          + '</div>';
      })
      .join('');

    let html = PDF_TEMPLATE;
    html = html.replace('__TITLE__', (data.title || '').toUpperCase());
    html = html.replace('__BEDROOMS__', bedroomLabel);
    html = html.replace('__BATHROOMS__', bathroomLabel);
    html = html.replace('__SIZE__', sizeLabel);
    html = html.replace('__FEATURES__', featuresHtml);
    html = html.replace('__PRICE_LABEL__', data.priceLabel || 'SELLING PRICE:');
    html = html.replace('__PRICE__', priceDisplay);
    html = html.replace('__MAIN_IMAGE__', mainImageHtml);
    html = html.replace('__GALLERY__', galleryHtml);
    html = html.replace('<head>', '<head><base href="http://localhost:' + PORT + '">');

    const pdfBuffer = await generatePdfBuffer(html);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', 'attachment; filename="property.pdf"');
    res.send(pdfBuffer);
  } catch (err) {
    console.error('Error generating PDF:', err.message);
    if (!res.headersSent) res.status(500).send(isProduction ? 'Internal server error' : err.message);
  }
});

app.get('/pdf/new', (req, res) => {
  const type = req.query.type === 'rent' ? 'Rent' : 'Sale';
  const priceLabel = type === 'Rent' ? 'RENTAL PRICE:' : 'SELLING PRICE:';
  const featuresWithDefault = DEFAULT_FEATURES.map(f => ({ text: f, hidden: false, isDefault: true }));

  let html = DETAIL_TEMPLATE;
  html = html.replace('__TITLE__', '');
  html = html.replace('__BEDROOM_NUM__', '');
  html = html.replace('__BATHROOM_NUM__', '');
  html = html.replace('__SIZE_NUM__', '');
  html = html.replace('__FEATURES_JSON__', JSON.stringify(featuresWithDefault));
  html = html.replace('__PRICE_LABEL__', priceLabel);
  html = html.replace('__PRICE_DISPLAY__', '');
  html = html.replace('__ITEM_ID__', "'new'");
  html = html.replace('__GALLERY_JSON__', '[]');
  html = html.replace('<head>', `<head><base href="http://localhost:${PORT}">`);

  res.send(html);
});

app.get('/property/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id || id < 1) return res.status(400).send('Invalid item ID.');

  let bxRes;
  try {
    bxRes = await axios.get(`${API_URL}crm.item.get?entityTypeId=${ENTITY_TYPE_ID}&id=${id}`, { timeout: API_TIMEOUT });
  } catch (e) {
    console.error('Bitrix24 API error:', e.message);
    return res.status(502).send('Failed to fetch property data.');
  }

  const item = bxRes.data?.result?.item;
  if (!item) return res.status(404).send('Item not found.');

  const priceRaw = item.ufCrm9_1739781164039 || '';
  const priceParts = priceRaw.split(PRICE_SEPARATOR);
  const priceVal = priceParts[0] ? Number(priceParts[0]).toLocaleString() : 'Price Upon Request';
  const bedrooms = BEDROOM_MAP[item.ufCrm6_1724863930215?.[0]] || item.ufCrm6_1724863930215?.[0] || '0';
  const bathrooms = String(item.ufCrm10_1725972362 || '0');
  const rawSize = String(item.ufCrm9_1774514481 || '');
  const cleanSize = rawSize.replace(/,/g, '');
  const isNum = cleanSize && !isNaN(Number(cleanSize));
  const sizeNum = rawSize ? (isNum ? `${Number(cleanSize).toLocaleString()} sqft` : rawSize) : '0 sqft';
  const saleOrRent = item.ufCrm9_1775474470 === 13607 ? 'Rent' : 'Sale';
  const priceLabel = saleOrRent === 'Rent' ? 'RENTAL PRICE:' : 'SELLING PRICE:';
  const priceDisplay = priceParts[0] ? `AED ${Number(priceParts[0]).toLocaleString()}` : 'Price Upon Request';
  const featuresWithDefault = DEFAULT_FEATURES.map(f => ({ text: f, hidden: false, isDefault: true }));

  let html = DETAIL_TEMPLATE;
  html = html.replace('__TITLE__', (item.title || '').toUpperCase());
  html = html.replace('__BEDROOM_NUM__', bedrooms);
  html = html.replace('__BATHROOM_NUM__', bathrooms);
  html = html.replace('__SIZE_NUM__', sizeNum);
  html = html.replace('__FEATURES_JSON__', JSON.stringify(featuresWithDefault));
  html = html.replace('__PRICE_LABEL__', priceLabel);
  html = html.replace('__PRICE_DISPLAY__', priceDisplay);
  html = html.replace('__ITEM_ID__', String(id));
  html = html.replace('__GALLERY_JSON__', '[]');
  html = html.replace('<head>', `<head><base href="http://localhost:${PORT}">`);

  res.send(html);
});

const DETAIL_TEMPLATE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Property Detail</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@100;300;400;600&display=swap" rel="stylesheet">
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { font-family: 'Montserrat', Arial, sans-serif; background: #e5e5e5; }
.controls { position: fixed; top: 10px; right: 10px; z-index: 1000; background: #fff; padding: 14px; border-radius: 8px; box-shadow: 0 2px 12px rgba(0,0,0,0.15); min-width: 180px; display: flex; flex-direction: column; gap: 6px; }
.controls button { width: 100%; padding: 10px; border: none; border-radius: 4px; font-size: 13px; font-weight: 500; cursor: pointer; font-family: inherit; }
.controls .btn-edit { background: #1a1a2e; color: #fff; }
.controls .btn-edit:hover { background: #16213e; }
.controls .btn-pdf { background: #c0392b; color: #fff; }
.controls .btn-pdf:hover { background: #e74c3c; }
.controls .btn-pdf:disabled { opacity: 0.6; cursor: not-allowed; background: #c0392b; }
.controls .btn-cancel { background: #e74c3c; color: #fff; }
.controls .btn-cancel:hover { background: #c0392b; }
.edit-badge { position: fixed; top: 10px; left: 10px; z-index: 1000; background: #27ae60; color: #fff; padding: 8px 16px; border-radius: 4px; font-size: 12px; font-weight: 600; box-shadow: 0 2px 12px rgba(0,0,0,0.15); }
.edit-input { width: 100px; font-family: 'Montserrat', Arial, sans-serif; border: 1px dashed #aaa; padding: 4px 8px; border-radius: 4px; font-size: inherit; background: rgba(255,255,255,0.9); outline: none; }
.edit-input:focus { border-color: #27ae60; border-style: solid; }
.edit-title-input { width: 90%; max-width: 90%; font-family: 'Montserrat', Arial, sans-serif; border: 1px dashed rgba(255,255,255,0.4); padding: 8px 14px; border-radius: 4px; font-size: 14pt; font-weight: 300; background: rgba(0,0,0,0.5); outline: none; text-align: center; color: #fff; letter-spacing: 4px; text-transform: uppercase; }
.edit-title-input:focus { border-color: #27ae60; border-style: solid; background: rgba(0,0,0,0.7); }
.edit-title-input::placeholder { color: rgba(255,255,255,0.45); font-weight: 300; opacity: 1; }
.edit-full-input { width: 100%; min-width: 200px; font-family: 'Montserrat', Arial, sans-serif; border: 1px dashed #aaa; padding: 4px 8px; border-radius: 4px; font-size: 13px; background: rgba(255,255,255,0.9); outline: none; }
.edit-full-input:focus { border-color: #27ae60; border-style: solid; }
.edit-input-num { width: 60px; font-family: 'Montserrat', Arial, sans-serif; border: 1px dashed #aaa; padding: 4px 8px; border-radius: 4px; font-size: 15px; font-weight: 300; background: rgba(255,255,255,0.9); outline: none; }
.edit-input-num:focus { border-color: #27ae60; border-style: solid; }
.edit-input-price { width: 100%; font-family: 'Montserrat', Arial, sans-serif; border: 1px dashed #aaa; padding: 4px 8px; border-radius: 4px; font-size: 18pt; font-weight: 400; background: rgba(255,255,255,0.9); outline: none; }
.edit-input-price:focus { border-color: #27ae60; border-style: solid; }
.restore-banner { width: fit-content; margin: 10px auto 0; background: #fff3cd; border: 1px solid #ffc107; border-radius: 8px; padding: 6px 12px; display: flex; align-items: center; gap: 6px; font-size: 11px; color: #856404; box-shadow: 0 2px 8px rgba(0,0,0,0.1); }
.restore-banner button { padding: 3px 10px; border: none; border-radius: 4px; font-size: 11px; font-weight: 600; cursor: pointer; font-family: inherit; }
.restore-banner .btn-restore { background: #1a1a2e; color: #fff; }
.restore-banner .btn-restore:hover { background: #16213e; }
.restore-banner .btn-discard { background: #e74c3c; color: #fff; }
.restore-banner .btn-discard:hover { background: #c0392b; }
@media (max-width: 768px) {
  .restore-banner { display: none; }
}
.preview-wrap { width: 297mm; margin: 20px auto; box-shadow: 0 4px 24px rgba(0,0,0,0.2); }
.page { width: 297mm; height: 210mm; position: relative; overflow: hidden; }
.page.edit-mode { height: auto; min-height: 210mm; overflow: visible; }
.edit-mode .left__two { overflow-y: auto; justify-content: flex-start; }
.hero-page { background: #000 url('/asset/hero.png') center / cover no-repeat; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.hero-title { position: absolute; bottom: 10%; width: 100%; text-align: center; font-size: 14pt; letter-spacing: 4px; color: #fff; font-weight: 300; text-transform: uppercase; padding: 0 2em; line-height: 1.6; word-wrap: break-word; overflow-wrap: break-word; }
.container { display: flex; width: 297mm; height: 210mm; }
.left__two { width: 40%; height: 210mm; padding: 3em 2.5em 2.5em 3.5em; display: flex; flex-direction: column; justify-content: center; }
.right__two { width: 60%; height: 210mm; background: #f0f0f0; display: flex; align-items: center; justify-content: center; color: #999; font-size: 14px; font-weight: 300; font-style: italic; overflow: hidden; position: relative; }
.right__two img { width: 100%; height: 100%; object-fit: cover; }
.p__details { font-size: 14pt; letter-spacing: 8px; margin-bottom: 1.5em; text-transform: uppercase; font-weight: 400; }
.feature { display: flex; align-items: center; gap: 14px; margin-bottom: 0.15em; }
.feature img { width: 26px; height: auto; }
.feature p { font-size: 15px; font-weight: 300; }
.list__container { margin-top: 0.4em; padding-left: 24px; list-style-position: inside; }
.list__container li { font-size: 13px; font-weight: 300; margin-bottom: 0.7em; padding: 1px 0; }
.selling__price { margin: 1em 0 0.15em; font-size: 12px; font-weight: 300; letter-spacing: 1px; }
.price { font-size: 18pt; font-weight: 400; }
.price-edit-wrap { display: inline-flex; align-items: center; gap: 4px; width: 100%; }
.price-edit-wrap .edit-input { width: 100%; }
.content__fourth { background: #000 url('/asset/footer2.png') center / cover no-repeat; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.contact-page { background: #000 url('/asset/footer-main.png') center / cover no-repeat; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.footer { position: absolute; bottom: 1.5em; left: 3.5em; }
.footer img { width: 45px; }
.add-btn { display: inline-block; margin-top: 8px; padding: 3px 10px; background: #27ae60; color: #fff; border: none; border-radius: 3px; font-size: 11px; cursor: pointer; font-family: inherit; }
.remove-btn { margin-left: 6px; padding: 0 5px; background: #e74c3c; color: #fff; border: none; border-radius: 3px; font-size: 10px; cursor: pointer; }
.hide-btn { margin-left: 4px; padding: 0 5px; background: #555; color: #fff; border: none; border-radius: 3px; font-size: 10px; cursor: pointer; }
.upload-btn-wrap { position: absolute; top: 10px; left: 10px; z-index: 10; display: flex; flex-direction: row; align-items: center; gap: 10px; background: rgba(0,0,0,0.65); padding: 10px 14px; border-radius: 6px; }
.upload-btn-wrap label { display: inline-block; background: #fff; color: #000; padding: 6px 14px; border-radius: 4px; font-size: 11px; cursor: pointer; font-weight: 500; }
.upload-btn-wrap label:hover { background: #e0e0e0; }
.upload-btn-wrap .upload-text { color: rgba(255,255,255,0.85); font-size: 10px; font-weight: 300; font-style: italic; }
.edit-gallery-page { background: #fff; overflow-y: auto; padding: 2em; }
.gallery-grid { display: flex; flex-wrap: wrap; gap: 12px; }
.gallery-item { position: relative; width: 200px; height: 150px; border-radius: 4px; overflow: hidden; flex-shrink: 0; }
.gallery-item img { width: 100%; height: 100%; object-fit: cover; display: block; }
.gallery-item.selected { border-color: #3498db !important; box-shadow: 0 0 10px rgba(52,152,219,0.5); }
.gallery-item .gallery-cb { position: absolute; top: 4px; left: 4px; z-index: 3; width: 18px; height: 18px; cursor: pointer; accent-color: #3498db; }
.fit-btn { position: absolute; bottom: 4px; right: 4px; z-index: 2; font-size: 10px; padding: 2px 6px; color: #fff; background: rgba(0,0,0,0.5); border: none; border-radius: 3px; cursor: pointer; line-height: 1; font-family: inherit; }
.batch-toolbar { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; padding: 8px 12px; background: #f5f5f5; border-radius: 4px; align-items: center; }
.batch-toolbar button { padding: 4px 10px; font-size: 11px; border: 1px solid #ccc; border-radius: 3px; cursor: pointer; background: #fff; font-family: inherit; }
.batch-toolbar button:hover { background: #e8e8e8; }
.batch-toolbar .batch-count { font-size: 11px; color: #666; margin-right: 8px; font-weight: 500; }
.batch-toolbar .btn-batch-del { color: #e74c3c; border-color: #e74c3c; }
.batch-toolbar .btn-batch-del:hover { background: #fde8e8; }
.content_gallery { position: relative; overflow: hidden; background: #000; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.content_gallery img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; background: #000; }
.pdf-loader { display: none; position: fixed; inset: 0; z-index: 9999; background: rgba(0,0,0,0.5); align-items: center; justify-content: center; flex-direction: column; gap: 16px; }
.pdf-loader.show { display: flex; }
.pdf-loader .spinner { width: 48px; height: 48px; border: 4px solid rgba(255,255,255,0.3); border-top-color: #fff; border-radius: 50%; animation: spin 0.8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.pdf-loader p { color: #fff; font-size: 14px; font-weight: 400; font-family: 'Montserrat', Arial, sans-serif; }
@media (max-width: 768px) {
  .controls { top: 0; right: 0; left: 0; border-radius: 0; flex-direction: row; flex-wrap: wrap; gap: 4px; min-width: 0; padding: 8px 10px; justify-content: center; }
  .controls button { width: auto; flex: 1; min-width: 80px; font-size: 12px; padding: 8px 6px; }
  .controls .btn-pdf { display: block; }
  .edit-badge { top: 60px; left: 50%; transform: translateX(-50%); font-size: 10px; padding: 4px 12px; }
  .preview-wrap { width: 100%; margin: 60px auto 10px; box-shadow: none; }
  .page { width: 100%; height: auto; aspect-ratio: 297 / 210; }
  .page.edit-mode { height: auto; min-height: auto; aspect-ratio: unset; }
  .hero-title { font-size: 10pt; letter-spacing: 2px; padding: 0 1em; bottom: 8%; }
  .container { flex-direction: column; width: 100%; height: auto; }
  .left__two { width: 100%; height: auto; padding: 1.5em 1.2em; justify-content: flex-start; }
  .right__two { width: 100%; height: 200px; }
  .p__details { font-size: 11pt; letter-spacing: 4px; margin-bottom: 1em; }
  .feature img { width: 20px; }
  .feature p { font-size: 13px; }
  .list__container li { font-size: 12px; }
  .price { font-size: 15pt; }
  .edit-input { width: 80px; }
  .edit-input-num { width: 50px; }
  .edit-title-input { font-size: 11pt; letter-spacing: 2px; }
  .edit-gallery-page { padding: 1em; }
  .gallery-item { width: 140px; height: 105px; }
  .content__fourth, .contact-page, .content_gallery { width: 100%; aspect-ratio: 297 / 210; }
  .footer { left: 1.5em; bottom: 1em; }
  .footer img { width: 32px; }
  .upload-btn-wrap { top: 4px; left: 4px; padding: 6px 10px; }
  .upload-btn-wrap label { font-size: 10px; padding: 4px 10px; }
}
@media print {
  .pdf-loader { display: none !important; }
  @page { size: A4 landscape; margin: 0; }
  html, body { width: 297mm; height: 210mm; margin: 0; padding: 0; background: #fff; }
  .controls, .edit-badge, .upload-btn-wrap, .edit-gallery-page, .edit-input, .edit-input-num, .edit-input-price, .edit-title-input, .edit-full-input, .hide-btn, .remove-btn, .add-btn { display: none !important; }
  .page { width: 297mm; height: 210mm; min-height: 210mm; max-height: 210mm; overflow: hidden; page-break-after: always; }
  .page:last-of-type { page-break-after: auto; }
  .page.edit-mode { height: 210mm; min-height: 210mm; overflow: hidden; }
  .preview-wrap { width: 297mm; margin: 0; box-shadow: none; }
.container { display: flex; width: 297mm; height: 210mm; background: #fff; }
  .left__two { width: 40%; height: 210mm; padding: 3em 2.5em 2.5em 5.5em; }
  .right__two { width: 60%; height: 210mm; max-height: 210mm; }
  .hero-page, .content__fourth, .contact-page, .content_gallery { width: 297mm; height: 210mm; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .hero-page { background: #000 url('/asset/hero.png') center / cover no-repeat; }
  .content__fourth { background: #000 url('/asset/footer2.png') center / cover no-repeat; }
  .contact-page { background: #000 url('/asset/footer-main.png') center / cover no-repeat; }
  .content_gallery { background: #000; }
.content_gallery img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; background: #000; }

  .footer { position: absolute; bottom: 1.5em; left: 3.5em; }
  .footer img { width: 45px; }
  .hero-title { position: absolute; bottom: 10%; width: 100%; text-align: center; font-size: 14pt; letter-spacing: 4px; color: #fff; font-weight: 300; text-transform: uppercase; padding: 0 2em; line-height: 1.6; word-wrap: break-word; overflow-wrap: break-word; }
.feature { display: flex; align-items: center; gap: 14px; margin-bottom: 0.5em; }
  .feature img { width: 26px; height: auto; }
  .feature p { font-size: 15px; font-weight: 300; }
  .p__details { font-size: 14pt; letter-spacing: 8px; margin-bottom: 1.5em; text-transform: uppercase; font-weight: 400; }
  .price { font-size: 18pt; font-weight: 400; }
  .selling__price { margin: 1em 0 0.15em; font-size: 12px; font-weight: 300; letter-spacing: 1px; }
}
</style>
</head>
<body>
<div id="editBadge" class="edit-badge" style="display:none">&#9998; Edit Mode</div>
<div class="pdf-loader" id="pdfLoader">
  <div class="spinner"></div>
  <p>Generating PDF, please wait...</p>
</div>
<div class="controls">
  <button class="btn-edit" id="editBtn" onclick="toggleEdit()">Edit</button>
  <button class="btn-cancel" id="cancelBtn" style="display:none" onclick="cancelEdit()">Cancel</button>
  <button class="btn-pdf" id="pdfBtn" onclick="downloadPdf()">Save as PDF</button>
</div>
<div class="preview-wrap">
<div class="page hero-page">
  <div class="hero-title" id="heroTitle">__TITLE__</div>
</div>
<div class="page container" id="detailsPage">
  <div class="left__two">
    <p class="p__details">Property Details</p>
    <div class="feature"><img src="/asset/bedroom.png" alt="" /><p><span id="bedNum">__BEDROOM_NUM__</span> <span id="bedLabel"></span></p></div>
    <div class="feature"><img src="/asset/bathroom.png" alt="" /><p><span id="bathNum">__BATHROOM_NUM__</span> <span id="bathLabel"></span></p></div>
    <div class="feature"><img src="/asset/plotsize.png" alt="" /><p><span id="sizeNum">__SIZE_NUM__</span></p></div>
    <div class="list__container">
      <div id="featuresList"></div>
      <div id="addFeatureZone"></div>
    </div>
    <p class="selling__price">__PRICE_LABEL__</p>
    <div class="price" id="priceDisplay">__PRICE_DISPLAY__</div>
  </div>
  <div class="right__two" id="imagePanel">
    <span id="imagePlaceholder">No Image</span>
    <img id="previewImage" style="display:none" />
    <div class="upload-btn-wrap" id="uploadBtnWrap" style="display:none">
      <label for="imageUpload">&#128247; Choose Photo</label>
      <input type="file" id="imageUpload" accept="image/*" style="display:none" />
      <span class="upload-text">Upload a new photo to replace the current one</span>
    </div>
  </div>
</div>
<div class="page edit-gallery-page" id="galleryPage" style="display:none">
  <p class="p__details">Gallery</p>
  <div style="margin-bottom:1em">
    <input type="file" id="galleryUpload" accept="image/*" multiple style="display:none" />
    <button class="add-btn" onclick="document.getElementById('galleryUpload').click()">Upload Images</button>
  </div>
  <div id="galleryToolbar"></div>
  <div class="gallery-grid" id="galleryGrid"></div>
</div>
<div id="galleryPages"></div>
<div class="page content__fourth"><div class="footer"><img src="/asset/logo.png" alt="" /></div></div>
<div class="page contact-page"><div class="footer"><img src="/asset/logo.png" alt="" /></div></div>
</div>
<script>
var itemId = __ITEM_ID__;
var editMode = false;
var features = __FEATURES_JSON__;
var mainImageData = null;
var snapshot = null;
var galleryImages = __GALLERY_JSON__;
var selectedSet = new Set();
var _saveTimer = null;

function getSaveKey() { return 'crm_pdf_edit_' + itemId; }
function getImgDbKey() { return 'imgs_' + itemId; }

function openImageDb(cb) {
  try {
    var req = indexedDB.open('crmPdfEditor', 1);
    req.onupgradeneeded = function(e) {
      e.target.result.createObjectStore('images', { keyPath: 'id' });
    };
    req.onsuccess = function() { cb(null, req.result); };
    req.onerror = function() { cb(req.error || new Error('IndexedDB open failed')); };
  } catch (e) { cb(e); }
}

function storeImagesInDb(imgData, cb) {
  var key = getImgDbKey();
  openImageDb(function(err, db) {
    if (err || !db) return cb && cb(err);
    var tx = db.transaction('images', 'readwrite');
    tx.objectStore('images').put({ id: key, data: imgData });
    tx.oncomplete = function() { db.close(); cb && cb(null); };
    tx.onerror = function(e) { db.close(); cb && cb(e.target.error); };
  });
}

function loadImagesFromDb(cb) {
  var key = getImgDbKey();
  openImageDb(function(err, db) {
    if (err || !db) return cb && cb(err, null);
    var tx = db.transaction('images', 'readonly');
    var req = tx.objectStore('images').get(key);
    req.onsuccess = function() { db.close(); cb && cb(null, req.result ? req.result.data : null); };
    req.onerror = function(e) { db.close(); cb && cb(e.target.error, null); };
  });
}

function clearImageDb(cb) {
  var key = getImgDbKey();
  openImageDb(function(err, db) {
    if (err || !db) return cb && cb(err);
    var tx = db.transaction('images', 'readwrite');
    tx.objectStore('images').delete(key);
    tx.oncomplete = function() { db.close(); cb && cb(null); };
    tx.onerror = function(e) { db.close(); cb && cb(e.target.error); };
  });
}

function saveState() {
  var titleEl = document.getElementById('titleInput');
  var bedEl = document.getElementById('bedNumInput');
  var bathEl = document.getElementById('bathNumInput');
  var sizeEl = document.getElementById('sizeNumInput');
  var priceEl = document.getElementById('priceInput');
  var state = {
    title: titleEl ? titleEl.value : document.getElementById('heroTitle').textContent.trim(),
    bedrooms: bedEl ? bedEl.value : document.getElementById('bedNum').textContent.trim(),
    bathrooms: bathEl ? bathEl.value : document.getElementById('bathNum').textContent.trim(),
    sizeNum: sizeEl ? sizeEl.value : document.getElementById('sizeNum').textContent.trim(),
    price: priceEl ? priceEl.value : document.getElementById('priceDisplay').textContent.trim(),
    mainImage: mainImageData,
    features: JSON.parse(JSON.stringify(features)),
    galleryImages: galleryImages.map(function(g) { return { src: g.src, hidden: g.hidden, fit: g.fit || 'cover' }; }),
    savedAt: Date.now(),
  };
  try {
    localStorage.setItem(getSaveKey(), JSON.stringify(state));
  } catch (e) {
    var stripped = JSON.parse(JSON.stringify(state));
    var imgData = { mainImage: stripped.mainImage, gallery: stripped.galleryImages.map(function(g) { return { src: g.src, hidden: g.hidden, fit: g.fit }; }) };
    storeImagesInDb(imgData, function() {
      stripped.mainImage = null;
      stripped.galleryImages = stripped.galleryImages.map(function(g) { return { src: '', hidden: g.hidden, fit: g.fit || 'cover' }; });
      stripped._imgDb = 1;
      try {
        localStorage.setItem(getSaveKey(), JSON.stringify(stripped));
      } catch (e2) {
        delete stripped._imgDb;
        try { localStorage.setItem(getSaveKey(), JSON.stringify(stripped)); } catch (e3) {}
      }
    });
  }
}

function loadState(cb) {
  try {
    var raw = localStorage.getItem(getSaveKey());
    var state = raw ? JSON.parse(raw) : null;
    if (!state || !state._imgDb) return cb(state);
    loadImagesFromDb(function(err, imgData) {
      if (imgData) {
        state.mainImage = imgData.mainImage;
        state.galleryImages = (state.galleryImages || []).map(function(g, i) {
          var src = (imgData.gallery && imgData.gallery[i] && imgData.gallery[i].src) || '';
          return { src: src, hidden: g.hidden, fit: g.fit || 'cover' };
        });
      }
      cb(state);
    });
  } catch (e) { cb(null); }
}

function discardState() {
  localStorage.removeItem(getSaveKey());
  clearImageDb();
  var banner = document.getElementById('restoreBanner');
  if (banner) banner.style.display = 'none';
}

function debounceSave() {
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(saveState, 800);
}

function showRestoreBanner(state) {
  var wrap = document.querySelector('.preview-wrap');
  if (!wrap) return;
  var existing = document.getElementById('restoreBanner');
  if (existing) existing.remove();
  var banner = document.createElement('div');
  banner.id = 'restoreBanner';
  banner.className = 'restore-banner';
  banner.innerHTML = '<span>Unsaved edits found.</span><div><button class="btn-restore" id="restoreBtn">Restore</button><button class="btn-discard" id="discardBtn" style="margin-left:4px">Discard</button></div>';
  wrap.parentNode.insertBefore(banner, wrap);
  document.getElementById('restoreBtn').onclick = function() { applyState(state); discardState(); };
  document.getElementById('discardBtn').onclick = function() { discardState(); };
}

function applyState(state) {
  document.getElementById('heroTitle').textContent = state.title || '';
  document.getElementById('bedNum').textContent = state.bedrooms || '';
  document.getElementById('bathNum').textContent = state.bathrooms || '';
  document.getElementById('sizeNum').textContent = state.sizeNum || '';
  document.getElementById('priceDisplay').textContent = state.price || '';
  mainImageData = state.mainImage || null;
  if (mainImageData) {
    document.getElementById('imagePlaceholder').style.display = 'none';
    var img = document.getElementById('previewImage');
    img.src = mainImageData;
    img.style.display = 'block';
  }
  features = state.features || [];
  galleryImages = (state.galleryImages || []).filter(function(g) { return g.src; });
  updateBedBathLabels();
  renderFeatures();
  renderGalleryPages();
  if (!editMode) toggleEdit();
  var banner = document.getElementById('restoreBanner');
  if (banner) banner.style.display = 'none';
}

window.addEventListener('DOMContentLoaded', function() {
  loadState(function(saved) {
    if (saved && saved.savedAt && (Date.now() - saved.savedAt) < 86400000) {
      showRestoreBanner(saved);
    }
  });
});

function updateBedBathLabels() {
  var bedNum = document.getElementById('bedNum').textContent.trim();
  var bedLabel = document.getElementById('bedLabel');
  if (bedNum === 'Retail' || bedNum === 'Studio') {
    bedLabel.textContent = '';
  } else {
    var n = parseInt(bedNum, 10);
    bedLabel.textContent = ' ' + (isNaN(n) || n <= 1 ? 'Bedroom' : 'Bedrooms');
  }
  var bathNum = document.getElementById('bathNum').textContent.trim();
  var bathLabel = document.getElementById('bathLabel');
  if (bathNum) {
    var n = parseInt(bathNum, 10);
    bathLabel.textContent = ' ' + (isNaN(n) || n <= 1 ? 'Bathroom' : 'Bathrooms');
  }
}
updateBedBathLabels();

function renderFeatures() {
  var list = document.getElementById('featuresList');
  list.innerHTML = '';
  var visibleFeatures = editMode ? features : features.filter(function(f) { return !f.hidden; });
  visibleFeatures.forEach(function(f, i) {
    var li = document.createElement('li');
    li.style.marginBottom = '0.2em';
    if (editMode) {
      li.draggable = true;
      li.style.display = 'flex';
      li.style.alignItems = 'center';
      li.style.gap = '4px';
      li.style.opacity = f.hidden ? 0.4 : 1;
      li.style.textDecoration = f.hidden ? 'line-through' : 'none';
      li.style.cursor = 'grab';
      li.style.borderTop = '2px solid transparent';
      li.ondragstart = function(e) {
        e.dataTransfer.setData('text/plain', i);
        e.dataTransfer.effectAllowed = 'move';
      };
      li.ondragover = function(e) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        li.style.borderTop = '2px solid #3498db';
      };
      li.ondragleave = function() {
        li.style.borderTop = '2px solid transparent';
      };
      li.ondrop = function(e) {
        e.preventDefault();
        li.style.borderTop = '2px solid transparent';
        var fromIdx = parseInt(e.dataTransfer.getData('text/plain'), 10);
        if (fromIdx !== i) {
          var moved = features.splice(fromIdx, 1)[0];
          features.splice(i, 0, moved);
          renderFeatures();
          saveState();
        }
      };
      li.ondragend = function() { li.style.borderTop = '2px solid transparent'; };
      var handle = document.createElement('span');
      handle.textContent = '\u2800';
      handle.style.cssText = 'cursor:grab;font-size:14px;user-select:none;color:#888;';
      li.appendChild(handle);
      var upBtn = document.createElement('button');
      upBtn.textContent = '\u25B2';
      upBtn.title = 'Move up';
      upBtn.style.cssText = 'font-size:12px;padding:2px 6px;cursor:pointer;line-height:1;opacity:' + (i === 0 ? 0.3 : 1);
      upBtn.disabled = i === 0;
      upBtn.onclick = function() { if (i > 0) { var m = features.splice(i, 1)[0]; features.splice(i - 1, 0, m); renderFeatures(); saveState(); } };
      li.appendChild(upBtn);
      var downBtn = document.createElement('button');
      downBtn.textContent = '\u25BC';
      downBtn.title = 'Move down';
      downBtn.style.cssText = 'font-size:12px;padding:2px 6px;cursor:pointer;line-height:1;opacity:' + (i === features.length - 1 ? 0.3 : 1);
      downBtn.disabled = i === features.length - 1;
      downBtn.onclick = function() { if (i < features.length - 1) { var m = features.splice(i, 1)[0]; features.splice(i + 1, 0, m); renderFeatures(); saveState(); } };
      li.appendChild(downBtn);
      var inp = document.createElement('input');
      inp.className = 'edit-full-input';
      inp.value = f.text;
      inp.style.flex = '1';
      inp.oninput = function() { features[i].text = inp.value; debounceSave(); };
      li.appendChild(inp);
      var hideBtn = document.createElement('button');
      hideBtn.className = 'hide-btn';
      hideBtn.textContent = f.hidden ? 'Show' : 'Hide';
      hideBtn.onclick = function() { features[i].hidden = !features[i].hidden; renderFeatures(); saveState(); };
      li.appendChild(hideBtn);
      if (!f.isDefault) {
        var delBtn = document.createElement('button');
        delBtn.className = 'remove-btn';
        delBtn.textContent = 'x';
        delBtn.onclick = function() { features.splice(i, 1); renderFeatures(); saveState(); };
        li.appendChild(delBtn);
      }
    } else {
      li.textContent = f.text;
      li.style.marginBottom = '0.7em';
    }
    list.appendChild(li);
  });
  var zone = document.getElementById('addFeatureZone');
  zone.innerHTML = '';
  if (editMode) {
    var addBtn = document.createElement('button');
    addBtn.className = 'add-btn';
    var atLimit = features.length >= 20;
    addBtn.textContent = atLimit ? 'Max 20 features' : '+ Add Feature';
    addBtn.disabled = atLimit;
    addBtn.style.opacity = atLimit ? 0.5 : 1;
    addBtn.style.cursor = atLimit ? 'not-allowed' : 'pointer';
    addBtn.onclick = function() { if (features.length < 20) { features.push({ text: 'New Feature', hidden: false, isDefault: false }); renderFeatures(); saveState(); } };
    zone.appendChild(addBtn);
  }
}

function takeSnapshot() {
  snapshot = {
    title: document.getElementById('heroTitle').textContent,
    mainImage: mainImageData,
    bedrooms: document.getElementById('bedNum').textContent,
    bathrooms: document.getElementById('bathNum').textContent,
    sizeNum: document.getElementById('sizeNum').textContent,
    features: JSON.parse(JSON.stringify(features)),
    price: document.getElementById('priceDisplay').textContent,
    galleryImages: JSON.parse(JSON.stringify(galleryImages)),
  };
}

function cancelEdit() {
  if (snapshot) {
    var s = snapshot;
    document.getElementById('heroTitle').textContent = s.title;
    mainImageData = s.mainImage;
    if (s.mainImage) {
      document.getElementById('imagePlaceholder').style.display = 'none';
      var img = document.getElementById('previewImage');
      img.src = s.mainImage;
      img.style.display = 'block';
    } else {
      document.getElementById('imagePlaceholder').style.display = '';
      document.getElementById('previewImage').style.display = 'none';
    }
    document.getElementById('bedNum').textContent = s.bedrooms;
    document.getElementById('bathNum').textContent = s.bathrooms;
    document.getElementById('sizeNum').textContent = s.sizeNum;
    features = s.features;
    document.getElementById('priceDisplay').textContent = s.price;
    if (s.galleryImages) galleryImages = s.galleryImages;
    snapshot = null;
  }
  editMode = false;
  document.getElementById('editBadge').style.display = 'none';
  document.getElementById('editBtn').textContent = 'Edit';
  document.getElementById('editBtn').style.background = '#1a1a2e';
  document.getElementById('cancelBtn').style.display = 'none';
  document.getElementById('pdfBtn').style.display = '';
  document.getElementById('uploadBtnWrap').style.display = 'none';
  document.getElementById('galleryPage').style.display = 'none';
  document.getElementById('detailsPage').classList.remove('edit-mode');
  updateBedBathLabels();
  renderFeatures();
  renderGalleryPages();
}

function toggleEdit() {
  if (!editMode) {
    takeSnapshot();
    editMode = true;
    document.getElementById('editBadge').style.display = 'block';
    document.getElementById('editBtn').textContent = 'Done Editing';
    document.getElementById('editBtn').style.background = '#27ae60';
    document.getElementById('cancelBtn').style.display = '';
    document.getElementById('pdfBtn').style.display = 'none';
    document.getElementById('uploadBtnWrap').style.display = '';
    document.getElementById('galleryPage').style.display = '';
    document.getElementById('detailsPage').classList.add('edit-mode');
    var titleEl = document.getElementById('heroTitle');
    var titleInp = document.createElement('textarea');
    titleInp.className = 'edit-title-input';
    titleInp.id = 'titleInput';
    titleInp.placeholder = itemId === 'new' ? 'Write the title here' : '';
    titleInp.value = titleEl.textContent.trim();
    titleInp.oninput = debounceSave;
    titleEl.textContent = '';
    titleEl.appendChild(titleInp);
    ['bedNum', 'bathNum', 'sizeNum'].forEach(function(id) {
      var el = document.getElementById(id);
      var inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'edit-input-num';
      inp.id = id + 'Input';
      inp.value = el.textContent.trim();
      inp.oninput = debounceSave;
      el.textContent = '';
      el.appendChild(inp);
    });
    var priceEl = document.getElementById('priceDisplay');
    var priceInp = document.createElement('input');
    priceInp.type = 'text';
    priceInp.className = 'edit-input-price';
    priceInp.id = 'priceInput';
    priceInp.value = priceEl.textContent.trim();
    priceInp.oninput = debounceSave;
    priceEl.textContent = '';
    priceEl.appendChild(priceInp);
    renderGalleryEdit();
  } else {
    snapshot = null;
    editMode = false;
    document.getElementById('editBadge').style.display = 'none';
    document.getElementById('editBtn').textContent = 'Edit';
    document.getElementById('editBtn').style.background = '#1a1a2e';
    document.getElementById('cancelBtn').style.display = 'none';
    document.getElementById('pdfBtn').style.display = '';
    document.getElementById('uploadBtnWrap').style.display = 'none';
    document.getElementById('galleryPage').style.display = 'none';
    document.getElementById('detailsPage').classList.remove('edit-mode');
    var titleInp = document.getElementById('titleInput');
    if (titleInp) {
      document.getElementById('heroTitle').textContent = titleInp.value;
    }
    ['bedNum', 'bathNum', 'sizeNum'].forEach(function(id) {
      var inp = document.getElementById(id + 'Input');
      if (inp) {
        document.getElementById(id).textContent = inp.value;
        inp.remove();
      }
    });
    var priceInp = document.getElementById('priceInput');
    if (priceInp) {
      document.getElementById('priceDisplay').textContent = priceInp.value;
      priceInp.remove();
    }
    updateBedBathLabels();
    saveState();
  }
  renderFeatures();
  renderGalleryPages();
}

function compressImage(file, maxDim, quality, cb) {
  var img = new Image();
  img.onload = function() {
    var w = img.width, h = img.height;
    if (w > maxDim || h > maxDim) {
      var ratio = Math.min(maxDim / w, maxDim / h);
      w = Math.round(w * ratio);
      h = Math.round(h * ratio);
    }
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    cb(c.toDataURL('image/jpeg', quality));
  };
  var reader = new FileReader();
  reader.onload = function(e) { img.src = e.target.result; };
  reader.readAsDataURL(file);
}

document.getElementById('imageUpload').onchange = function(e) {
  var file = e.target.files[0];
  if (!file) return;
  compressImage(file, 1600, 0.75, function(dataUrl) {
    mainImageData = dataUrl;
    document.getElementById('imagePlaceholder').style.display = 'none';
    var img = document.getElementById('previewImage');
    img.src = mainImageData;
    img.style.display = 'block';
    saveState();
  });
};

function toggleSelect(i) {
  if (selectedSet.has(i)) selectedSet.delete(i);
  else selectedSet.add(i);
  renderGalleryEdit();
}

function renderGalleryEdit() {
  var grid = document.getElementById('galleryGrid');
  grid.innerHTML = '';
  var tb = document.getElementById('galleryToolbar');
  tb.innerHTML = '';

  if (selectedSet.size > 0) {
    var toolbar = document.createElement('div');
    toolbar.className = 'batch-toolbar';
    var count = document.createElement('span');
    count.className = 'batch-count';
    count.textContent = selectedSet.size + ' selected';
    toolbar.appendChild(count);
    var selAll = document.createElement('button');
    selAll.textContent = 'Select All';
    selAll.onclick = function() { selectedSet = new Set(galleryImages.map(function(_, i) { return i; })); renderGalleryEdit(); };
    toolbar.appendChild(selAll);
    var deselAll = document.createElement('button');
    deselAll.textContent = 'Deselect All';
    deselAll.onclick = function() { selectedSet = new Set(); renderGalleryEdit(); };
    toolbar.appendChild(deselAll);
    var hideSel = document.createElement('button');
    var allHidden = Array.from(selectedSet).every(function(idx) { return galleryImages[idx].hidden; });
    hideSel.textContent = allHidden ? 'Show Selected' : 'Hide Selected';
    hideSel.onclick = function() {
      selectedSet.forEach(function(idx) { galleryImages[idx].hidden = !allHidden; });
      renderGalleryEdit(); renderGalleryPages(); saveState();
    };
    toolbar.appendChild(hideSel);
    var delSel = document.createElement('button');
    delSel.textContent = 'Delete Selected';
    delSel.className = 'btn-batch-del';
    delSel.onclick = function() {
      if (!confirm('Delete ' + selectedSet.size + ' selected image(s)?')) return;
      galleryImages = galleryImages.filter(function(_, i) { return !selectedSet.has(i); });
      selectedSet = new Set();
      renderGalleryEdit(); renderGalleryPages(); saveState();
    };
    toolbar.appendChild(delSel);
    var fitSel = document.createElement('select');
    fitSel.style.cssText = 'padding:4px 6px;font-size:11px;border:1px solid #ccc;border-radius:3px;cursor:pointer;font-family:inherit;background:#fff;';
    fitSel.innerHTML = '<option value="">Set fit mode\u2026</option><option value="cover">Cover</option><option value="contain">Contain</option>';
    fitSel.onchange = function() {
      if (!fitSel.value) return;
      selectedSet.forEach(function(idx) { galleryImages[idx].fit = fitSel.value; });
      fitSel.value = '';
      renderGalleryEdit(); renderGalleryPages(); saveState();
    };
    toolbar.appendChild(fitSel);
    tb.appendChild(toolbar);
  }

  galleryImages.forEach(function(img, i) {
    var item = document.createElement('div');
    item.className = 'gallery-item' + (selectedSet.has(i) ? ' selected' : '');
    item.draggable = true;
    item.style.border = '2px solid ' + (selectedSet.has(i) ? '#3498db' : img.hidden ? '#e74c3c' : '#ddd');
    item.style.opacity = img.hidden ? 0.4 : 1;
    item.style.cursor = 'grab';
    item.ondragstart = function(e) {
      e.dataTransfer.setData('text/plain', i);
      e.dataTransfer.effectAllowed = 'move';
    };
    item.ondragover = function(e) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      item.style.borderColor = '#3498db';
      item.style.boxShadow = '0 0 8px rgba(52,152,219,0.6)';
    };
    item.ondragleave = function() {
      item.style.borderColor = selectedSet.has(i) ? '#3498db' : img.hidden ? '#e74c3c' : '#ddd';
      item.style.boxShadow = selectedSet.has(i) ? '0 0 10px rgba(52,152,219,0.5)' : 'none';
    };
    item.ondrop = function(e) {
      e.preventDefault();
      var fromIdx = parseInt(e.dataTransfer.getData('text/plain'), 10);
      if (fromIdx !== i) {
        var moved = galleryImages.splice(fromIdx, 1)[0];
        galleryImages.splice(i, 0, moved);
        selectedSet = new Set();
        renderGalleryEdit();
        renderGalleryPages();
        saveState();
      }
    };
    item.ondragend = function() {
      document.querySelectorAll('.gallery-item').forEach(function(el) {
        el.style.borderColor = '';
        el.style.boxShadow = '';
      });
    };
    item.onclick = function(e) {
      if (e.ctrlKey || e.metaKey) { toggleSelect(i); }
    };
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'gallery-cb';
    cb.checked = selectedSet.has(i);
    cb.onchange = function() { toggleSelect(i); };
    item.appendChild(cb);
    var imgEl = document.createElement('img');
    imgEl.src = img.src;
    item.appendChild(imgEl);
    if (img.hidden) {
      var overlay = document.createElement('div');
      overlay.style.cssText = 'position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);background:rgba(0,0,0,0.75);color:#e74c3c;font-size:13px;font-weight:700;letter-spacing:2px;padding:4px 12px;border-radius:4px;z-index:1';
      overlay.textContent = 'HIDDEN';
      item.appendChild(overlay);
    }
    var numBadge = document.createElement('div');
    numBadge.textContent = '#' + (i + 1);
    numBadge.style.cssText = 'position:absolute;top:4px;left:24px;background:rgba(0,0,0,0.6);color:#fff;font-size:10px;padding:1px 6px;border-radius:3px;z-index:1';
    item.appendChild(numBadge);
    var delBtn = document.createElement('button');
    delBtn.textContent = '\u2715';
    delBtn.title = 'Delete';
    delBtn.style.cssText = 'position:absolute;top:4px;right:4px;z-index:2;font-size:13px;padding:2px 6px;color:#fff;background:rgba(231,76,60,0.8);border:none;border-radius:3px;cursor:pointer;line-height:1';
    delBtn.onclick = function() { galleryImages.splice(i, 1); selectedSet = new Set(); renderGalleryEdit(); renderGalleryPages(); saveState(); };
    item.appendChild(delBtn);
    var upBtn = document.createElement('button');
    upBtn.textContent = '\u25C0';
    upBtn.title = 'Move left';
    upBtn.style.cssText = 'position:absolute;left:4px;top:50%;transform:translateY(-50%);z-index:2;font-size:14px;padding:6px 4px;color:#fff;background:rgba(0,0,0,0.5);border:none;border-radius:3px;cursor:pointer;line-height:1';
    upBtn.disabled = i === 0;
    upBtn.style.opacity = i === 0 ? 0.3 : 1;
    upBtn.onclick = function() { moveGalleryImage(i, -1); };
    item.appendChild(upBtn);
    var downBtn = document.createElement('button');
    downBtn.textContent = '\u25B6';
    downBtn.title = 'Move right';
    downBtn.style.cssText = 'position:absolute;right:4px;top:50%;transform:translateY(-50%);z-index:2;font-size:14px;padding:6px 4px;color:#fff;background:rgba(0,0,0,0.5);border:none;border-radius:3px;cursor:pointer;line-height:1';
    downBtn.disabled = i === galleryImages.length - 1;
    downBtn.style.opacity = i === galleryImages.length - 1 ? 0.3 : 1;
    downBtn.onclick = function() { moveGalleryImage(i, 1); };
    item.appendChild(downBtn);
    var hideBtn = document.createElement('button');
    hideBtn.textContent = img.hidden ? 'Show' : 'Hide';
    hideBtn.title = img.hidden ? 'Show' : 'Hide';
    hideBtn.style.cssText = 'position:absolute;bottom:4px;left:4px;z-index:2;font-size:11px;padding:2px 8px;color:#fff;background:rgba(0,0,0,0.5);border:none;border-radius:3px;cursor:pointer;line-height:1';
    hideBtn.onclick = function() { galleryImages[i].hidden = !galleryImages[i].hidden; renderGalleryEdit(); saveState(); };
    item.appendChild(hideBtn);
    var fitBtn = document.createElement('button');
    fitBtn.textContent = img.fit === 'contain' ? 'Contain' : 'Cover';
    fitBtn.title = 'Toggle fit mode';
    fitBtn.className = 'fit-btn';
    fitBtn.onclick = function() { galleryImages[i].fit = galleryImages[i].fit === 'contain' ? 'cover' : 'contain'; renderGalleryEdit(); renderGalleryPages(); saveState(); };
    item.appendChild(fitBtn);
    grid.appendChild(item);
  });
}

function moveGalleryImage(idx, dir) {
  var target = idx + dir;
  if (target < 0 || target >= galleryImages.length) return;
  var tmp = galleryImages[idx];
  galleryImages[idx] = galleryImages[target];
  galleryImages[target] = tmp;
  selectedSet = new Set();
  renderGalleryEdit();
  renderGalleryPages();
  saveState();
}

function renderGalleryPages() {
  var container = document.getElementById('galleryPages');
  container.innerHTML = '';
  galleryImages.forEach(function(img) {
    if (img.hidden) return;
    var page = document.createElement('div');
    page.className = 'page content_gallery';
    var pageImg = document.createElement('img');
    pageImg.src = img.src;
    pageImg.style.objectFit = img.fit || 'cover';
    page.appendChild(pageImg);
    var footer = document.createElement('div');
    footer.className = 'footer';
    var logo = document.createElement('img');
    logo.src = '/asset/logo.png';
    logo.alt = '';
    footer.appendChild(logo);
    page.appendChild(footer);
    container.appendChild(page);
  });
}

document.getElementById('galleryUpload').onchange = function(e) {
  var files = Array.from(e.target.files);
  files.forEach(function(file) {
    compressImage(file, 1600, 0.75, function(dataUrl) {
      galleryImages.push({ src: dataUrl, hidden: false, fit: 'cover' });
      renderGalleryEdit();
      renderGalleryPages();
      saveState();
    });
  });
  e.target.value = '';
};

renderFeatures();
renderGalleryPages();

function downloadPdf() {
  var btn = document.getElementById('pdfBtn');
  var loader = document.getElementById('pdfLoader');
  loader.classList.add('show');
  var payload = {
    title: document.getElementById('heroTitle').textContent.trim(),
    bedrooms: document.getElementById('bedNum').textContent.trim(),
    bathrooms: document.getElementById('bathNum').textContent.trim(),
    size: document.getElementById('sizeNum').textContent.trim(),
    price: document.getElementById('priceDisplay').textContent.trim(),
    priceLabel: document.querySelector('.selling__price').textContent.trim(),
    features: features,
    mainImage: mainImageData || '',
    galleryImages: galleryImages,
  };
  fetch('/api/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  .then(function(res) {
    if (!res.ok) throw new Error('PDF generation failed');
    discardState();
    return res.blob();
  })
  .then(function(blob) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.download = 'property.pdf';
    document.body.appendChild(a);
    a.click();
    setTimeout(function() {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 400);
  })
  .catch(function(err) {
    alert('Failed to generate PDF: ' + err.message);
  })
  .finally(function() {
    loader.classList.remove('show');
  });
}
</script>
</body>
</html>`;

const PDF_TEMPLATE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Property Portfolio</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@100;300;400;600&display=swap" rel="stylesheet">
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { font-family: 'Montserrat', Arial, sans-serif; background: #000; width: 297mm; }
.page { width: 297mm; height: 210mm; position: relative; overflow: hidden; page-break-after: always; }
.page:last-of-type { page-break-after: auto; }
.hero-page { background: #000 url('/asset/hero.png') center / cover no-repeat; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.hero-title { position: absolute; bottom: 10%; width: 100%; text-align: center; font-size: 16pt; letter-spacing: 6px; color: #fff; font-weight: 300; text-transform: uppercase; padding: 0 3em; line-height: 1.6; }
.container { display: flex; width: 297mm; height: 210mm; background: #fff; }
.left__two { width: 40%; height: 210mm; padding: 3em 2.5em 3em 4em; display: flex; flex-direction: column; justify-content: center; }
.right__two { width: 60%; height: 210mm; background: #000; display: flex; align-items: center; justify-content: center; color: #999; font-size: 14px; font-weight: 300; font-style: italic; overflow: hidden; position: relative; }
.right__two img { width: 100%; height: 100%; object-fit: cover; display: block; }
.p__details { font-size: 14pt; letter-spacing: 8px; margin-bottom: 1.5em; text-transform: uppercase; font-weight: 400; }
.feature { display: flex; align-items: center; gap: 14px; margin-bottom: 0.7em; }
.feature img { width: 26px; height: auto; }
.feature p { font-size: 15px; font-weight: 300; }
.list__container { margin-top: 0.4em; padding-left: 1.5em; list-style-position: outside; }
.list__container li { font-size: 13px; font-weight: 300; margin-bottom: 0.7em; padding: 1px 0; }
.selling__price { margin: 1em 0 0.15em; font-size: 12px; font-weight: 300; letter-spacing: 1px; }
.price { font-size: 18pt; font-weight: 400; }
.content__fourth { background: #000 url('/asset/footer2.png') center / cover no-repeat; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.contact-page { background: #000 url('/asset/footer-main.png') center / cover no-repeat; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.footer { position: absolute; bottom: 1.5em; left: 3.5em; }
.footer img { width: 45px; }
.content_gallery { position: relative; overflow: hidden; background: #000; width: 297mm; height: 210mm; page-break-after: always; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.content_gallery img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; background: #000; }
</style>
</head>
<body>
<div class="page hero-page">
  <div class="hero-title">__TITLE__</div>
</div>
<div class="page container">
  <div class="left__two">
    <p class="p__details">Property Details</p>
    <div class="feature"><img src="/asset/bedroom.png" alt="" /><p>__BEDROOMS__</p></div>
    <div class="feature"><img src="/asset/bathroom.png" alt="" /><p>__BATHROOMS__</p></div>
    <div class="feature"><img src="/asset/plotsize.png" alt="" /><p>__SIZE__</p></div>
    <ul class="list__container">__FEATURES__</ul>
    <p class="selling__price">__PRICE_LABEL__</p>
    <div class="price">__PRICE__</div>
  </div>
  <div class="right__two">__MAIN_IMAGE__</div>
</div>
__GALLERY__
<div class="page content__fourth"><div class="footer"><img src="/asset/logo.png" alt="" /></div></div>
<div class="page contact-page"><div class="footer"><img src="/asset/logo.png" alt="" /></div></div>
</body>
</html>`;

server = app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
