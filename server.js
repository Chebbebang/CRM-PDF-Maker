import 'dotenv/config';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import axios from 'axios';
import path from 'path';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isProduction = process.env.NODE_ENV === 'production';
const API_URL = process.env.API_URL_ENDPOINT;

let usersCache = null;

async function getUsers() {
  if (usersCache) return usersCache;
  const res = await axios.post(`${API_URL}user.get`, {}, { timeout: 15000 });
  const map = {};
  for (const u of res.data.result || []) {
    const name = `${u.NAME || ''} ${u.LAST_NAME || ''}`.trim();
    if (name) map[u.ID] = name;
  }
  usersCache = map;
  return map;
}

async function resolveUserName(userId) {
  if (!userId) return '';
  const map = await getUsers();
  if (map[userId]) return map[userId];
  try {
    const res = await axios.get(`${API_URL}user.get`, { params: { ID: userId }, timeout: 30000 });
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

async function fetchBxPage(start = 0) {
  const res = await axios.post(`${API_URL}crm.item.list?entityTypeId=1032&start=${start}`, {
    select: [
      'id', 'title', 'categoryId', 'assignedById', 'createdTime',
      'ufCrm9_1755521860', 'ufCrm9_1755522258', 'ufCrm9_1739781164039',
      'ufCrm9_1739875470040', 'ufCrm10_1725972362', 'ufCrm10_1725613911',
      'ufCrm6_1724863930215', 'ufCrm9_1774514481', 'ufCrm9_1775474470',
    ],
    order: { id: 'DESC' },
  }, { timeout: 30000 });

  const items = res.data?.result?.items || [];
  const uniqueUserIds = [...new Set(items.map(i => i.assignedById).filter(Boolean))];
  for (const uid of uniqueUserIds) await resolveUserName(uid);
  const users = await getUsers();

  return items.map(item => ({
    id: item.id,
    title: item.title || '',
    clientName: item.ufCrm9_1755521860 || '',
    clientPhone: item.ufCrm9_1755522258 || '',
    saleOrRent: SALE_RENT_MAP[item.ufCrm9_1775474470] || (item.categoryId === 57 ? 'Rent' : 'Sale'),
    bedrooms: BEDROOM_MAP[item.ufCrm6_1724863930215?.[0]] || item.ufCrm6_1724863930215?.[0] || '',
    bathrooms: item.ufCrm10_1725972362 || '',
    price: item.ufCrm9_1739781164039 || '',
    bua: item.ufCrm9_1774514481 || '',
    propertyType: PROPERTY_TYPE_MAP[item.ufCrm10_1725613911] || '',
    assignedToName: users[item.assignedById] || `User ${item.assignedById}`,
    assignedById: item.assignedById,
    createdTime: item.createdTime,
    categoryId: item.categoryId,
  }));
}

async function fetchAllItems() {
  let allItems = [];
  let start = 0;
  for (;;) {
    const items = await fetchBxPage(start);
    allItems = allItems.concat(items);
    if (items.length < 50) break;
    start += 50;
  }
  return allItems;
}

const app = express();

app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://esm.sh'],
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

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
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

process.on('SIGINT', async () => { await shutdown(); process.exit(0); });
process.on('SIGTERM', async () => { await shutdown(); process.exit(0); });

app.get('/api/pdf/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id || id < 1) return res.status(400).send('Invalid item ID.');

  let bxRes;
  try {
    bxRes = await axios.get(`${API_URL}crm.item.get?entityTypeId=1032&id=${id}`, { timeout: 15000 });
  } catch (e) {
    console.error('Bitrix24 API error:', e.message);
    return res.status(502).send('Failed to fetch property data.');
  }

  const item = bxRes.data?.result?.item;
  if (!item) return res.status(404).send('Item not found.');

  const priceRaw = item.ufCrm9_1739781164039 || '';
  const priceParts = priceRaw.split('|');
  const priceDisplay = priceParts[0] ? `AED ${Number(priceParts[0]).toLocaleString()}` : 'Price Upon Request';
  const bedrooms = BEDROOM_MAP[item.ufCrm6_1724863930215?.[0]] || item.ufCrm6_1724863930215?.[0] || '';
  const bathrooms = item.ufCrm10_1725972362 || '';
  const saleOrRent = item.ufCrm9_1775474470 === 13607 ? 'Rent' : 'Sale';

  let html = PDF_TEMPLATE;
  html = html.replace('__TITLE__', (item.title || '').toUpperCase());
  html = html.replace('__BEDROOMS__', bedrooms === 'Retail' || bedrooms === 'Studio' ? bedrooms : `${bedrooms} ${Number(bedrooms) <= 1 ? 'Bedroom' : 'Bedrooms'}`);
  html = html.replace('__BATHROOMS__', bathrooms ? `${Number(bathrooms).toLocaleString()} ${Number(bathrooms) <= 1 ? 'Bathroom' : 'Bathrooms'}` : '');
  html = html.replace('__SIZE__', item.ufCrm9_1774514481 ? `${Number(item.ufCrm9_1774514481).toLocaleString()} sqft` : '');
  html = html.replace('__FEATURES__', ['Balcony', 'Barbecue Area', 'Built In Wardrobes', 'Central AC', 'Covered Parking', 'Shared Pool', 'Security', 'Shared Gym', 'Childrens Play Area'].map(f => `<li>${f}</li>`).join(''));
  html = html.replace('__PRICE_LABEL__', saleOrRent === 'Rent' ? 'RENTAL PRICE:' : 'SELLING PRICE:');
  html = html.replace('__PRICE__', priceDisplay);
  html = html.replace('__MAIN_IMAGE__', '');
  html = html.replace('<head>', `<head><base href="http://localhost:${PORT}">`);

  try {
    const br = await getBrowser();
    const page = await br.newPage();
    await page.setViewport({ width: 1123, height: 794 });
    await page.setContent(html, { waitUntil: 'load', timeout: 15000 });
    await new Promise(r => setTimeout(r, 1000));

    const pdfBuffer = await page.pdf({
      format: 'A4',
      landscape: true,
      printBackground: true,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
    });

    await page.close().catch(() => {});

    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="property-${id}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('Error generating PDF:', err.message);
    if (!res.headersSent) res.status(500).send(isProduction ? 'Internal server error' : err.message);
  }
});

app.get('/property/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id || id < 1) return res.status(400).send('Invalid item ID.');

  let bxRes;
  try {
    bxRes = await axios.get(`${API_URL}crm.item.get?entityTypeId=1032&id=${id}`, { timeout: 15000 });
  } catch (e) {
    console.error('Bitrix24 API error:', e.message);
    return res.status(502).send('Failed to fetch property data.');
  }

  const item = bxRes.data?.result?.item;
  if (!item) return res.status(404).send('Item not found.');

  const priceRaw = item.ufCrm9_1739781164039 || '';
  const priceParts = priceRaw.split('|');
  const priceVal = priceParts[0] ? Number(priceParts[0]).toLocaleString() : 'Price Upon Request';
  const bedrooms = BEDROOM_MAP[item.ufCrm6_1724863930215?.[0]] || item.ufCrm6_1724863930215?.[0] || '';
  const bathrooms = String(item.ufCrm10_1725972362 || '');
  const sizeNum = item.ufCrm9_1774514481 ? Number(item.ufCrm9_1774514481).toLocaleString() : '';
  const saleOrRent = item.ufCrm9_1775474470 === 13607 ? 'Rent' : 'Sale';
  const priceLabel = saleOrRent === 'Rent' ? 'RENTAL PRICE:' : 'SELLING PRICE:';
  const bedroomLabel = (bedrooms === 'Retail' || bedrooms === 'Studio') ? '' : (Number(bedrooms) <= 1 ? 'Bedroom' : 'Bedrooms');
  const bathroomLabel = bathrooms ? (Number(bathrooms) <= 1 ? 'Bathroom' : 'Bathrooms') : '';
  const defaultFeatures = ['Balcony', 'Barbecue Area', 'Built In Wardrobes', 'Central AC', 'Covered Parking', 'Shared Pool', 'Security', 'Shared Gym', 'Childrens Play Area'];

  let html = DETAIL_TEMPLATE;
  html = html.replace('__TITLE__', (item.title || '').toUpperCase());
  html = html.replace('__BEDROOM_NUM__', bedrooms);
  html = html.replace('__BEDROOM_LABEL__', bedroomLabel);
  html = html.replace('__BATHROOM_NUM__', bathrooms);
  html = html.replace('__BATHROOM_LABEL__', bathroomLabel);
  html = html.replace('__SIZE_NUM__', sizeNum);
  html = html.replace('__FEATURES_JSON__', JSON.stringify(defaultFeatures));
  html = html.replace('__PRICE_LABEL__', priceLabel);
  html = html.replace('__PRICE_VALUE__', priceVal);
  html = html.replace('__ITEM_ID__', String(id));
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
.edit-badge { position: fixed; top: 10px; left: 10px; z-index: 1000; background: #27ae60; color: #fff; padding: 8px 16px; border-radius: 4px; font-size: 12px; font-weight: 600; box-shadow: 0 2px 12px rgba(0,0,0,0.15); }
.edit-input { width: 60px; font-family: 'Montserrat', Arial, sans-serif; border: 1px dashed #aaa; padding: 2px 6px; border-radius: 4px; font-size: inherit; background: rgba(255,255,255,0.9); outline: none; text-align: center; }
.edit-input:focus { border-color: #27ae60; border-style: solid; }
.edit-title-input { max-width: 80%; font-family: 'Montserrat', Arial, sans-serif; border: 1px dashed rgba(255,255,255,0.4); padding: 6px 12px; border-radius: 4px; font-size: inherit; font-weight: 300; background: rgba(0,0,0,0.5); outline: none; text-align: center; color: #fff; letter-spacing: 6px; text-transform: uppercase; }
.edit-title-input:focus { border-color: #27ae60; border-style: solid; background: rgba(0,0,0,0.7); }
.edit-full-input { width: 100%; font-family: 'Montserrat', Arial, sans-serif; border: 1px dashed #aaa; padding: 2px 6px; border-radius: 4px; font-size: inherit; background: rgba(255,255,255,0.9); outline: none; }
.edit-full-input:focus { border-color: #27ae60; border-style: solid; }
.preview-wrap { width: 297mm; margin: 20px auto; box-shadow: 0 4px 24px rgba(0,0,0,0.2); }
.page { width: 297mm; height: 210mm; position: relative; overflow: hidden; }
.hero-page { background: #000 url('/asset/hero.png') center / cover no-repeat; }
.hero-title { position: absolute; bottom: 10%; width: 100%; text-align: center; font-size: 16pt; letter-spacing: 6px; color: #fff; font-weight: 300; text-transform: uppercase; padding: 0 3em; line-height: 1.6; }
.container { display: flex; width: 297mm; height: 210mm; }
.left__two { width: 40%; height: 210mm; padding: 3em 2.5em 2.5em 5.5em; display: flex; flex-direction: column; justify-content: center; }
.right__two { width: 60%; height: 210mm; background: #f0f0f0; display: flex; align-items: center; justify-content: center; color: #999; font-size: 14px; font-weight: 300; font-style: italic; overflow: hidden; position: relative; }
.right__two img { width: 100%; height: 100%; object-fit: cover; }
.p__details { font-size: 14pt; letter-spacing: 8px; margin-bottom: 1.5em; text-transform: uppercase; font-weight: 400; }
.feature { display: flex; align-items: center; gap: 14px; margin-bottom: 0.5em; }
.feature img { width: 26px; height: auto; }
.feature p { font-size: 15px; font-weight: 300; }
.feature.hidden { display: none; }
.list__container { margin-top: 1em; padding-left: 24px; list-style-position: inside; }
.list__container li { font-size: 13px; font-weight: 300; margin-bottom: 0.6em; padding: 2px 0; }
.selling__price { margin: 1.8em 0 0.3em; font-size: 12px; font-weight: 300; letter-spacing: 1px; }
.price { font-size: 18pt; font-weight: 400; }
.price-edit-wrap { display: inline-flex; align-items: center; gap: 4px; }
.price-edit-wrap .edit-input { width: 140px; }
.content__fourth { background: #000 url('/asset/footer2.png') center / cover no-repeat; }
.contact-page { background: #000 url('/asset/footer-main.png') center / cover no-repeat; }
.footer { position: absolute; bottom: 1.5em; left: 3.5em; }
.footer img { width: 45px; }
.add-btn { display: inline-block; margin-top: 8px; padding: 3px 10px; background: #27ae60; color: #fff; border: none; border-radius: 3px; font-size: 11px; cursor: pointer; font-family: inherit; }
.remove-btn { margin-left: 6px; padding: 0 5px; background: #e74c3c; color: #fff; border: none; border-radius: 3px; font-size: 10px; cursor: pointer; }
.upload-btn-wrap { position: absolute; bottom: 10px; right: 10px; z-index: 10; }
.upload-btn-wrap label { display: inline-block; background: rgba(0,0,0,0.6); color: #fff; padding: 6px 12px; border-radius: 4px; font-size: 11px; cursor: pointer; }
.upload-btn-wrap label:hover { background: rgba(0,0,0,0.8); }
</style>
</head>
<body>
<div id="editBadge" class="edit-badge" style="display:none">&#9998; Edit Mode</div>
<div class="controls">
  <button class="btn-edit" id="editBtn" onclick="toggleEdit()">Edit</button>
  <button class="btn-pdf" id="pdfBtn" onclick="downloadPdf()">Save as PDF</button>
</div>
<div class="preview-wrap">
<div class="page hero-page">
  <div class="hero-title" id="heroTitle">__TITLE__</div>
</div>
<div class="page container">
  <div class="left__two">
    <p class="p__details">Property Details</p>
    <div class="feature"><img src="/asset/bedroom.png" alt="" /><p><span id="bedNum">__BEDROOM_NUM__</span> <span id="bedLabel">__BEDROOM_LABEL__</span></p></div>
    <div class="feature" id="bathroomRow"><img src="/asset/bathroom.png" alt="" /><p><span id="bathNum">__BATHROOM_NUM__</span> <span id="bathLabel">__BATHROOM_LABEL__</span></p></div>
    <div class="feature"><img src="/asset/plotsize.png" alt="" /><p><span id="sizeNum">__SIZE_NUM__</span> <span id="sizeLabel">sqft</span></p></div>
    <ul class="list__container" id="featuresContainer">
      <div id="featuresList"></div>
      <div id="addFeatureZone"></div>
    </ul>
    <p class="selling__price">__PRICE_LABEL__</p>
    <div class="price" id="priceDisplay">AED __PRICE_VALUE__</div>
  </div>
  <div class="right__two" id="imagePanel">
    <span id="imagePlaceholder">No Image</span>
    <img id="previewImage" style="display:none" />
    <div class="upload-btn-wrap" id="uploadBtnWrap" style="display:none">
      <label for="imageUpload">&#128247; Choose Photo</label>
      <input type="file" id="imageUpload" accept="image/*" style="display:none" />
    </div>
  </div>
</div>
<div class="page content__fourth"><div class="footer"><img src="/asset/logo.png" alt="" /></div></div>
<div class="page contact-page"><div class="footer"><img src="/asset/logo.png" alt="" /></div></div>
</div>
<script>
var editMode = false;
var features = __FEATURES_JSON__;
var mainImageData = null;

var bathroomEl = document.getElementById('bathroomRow');
if (!document.getElementById('bathNum').textContent.trim()) {
  bathroomEl.className = 'feature hidden';
}

function renderFeatures() {
  var list = document.getElementById('featuresList');
  list.innerHTML = '';
  features.forEach(function(f, i) {
    var li = document.createElement('li');
    li.id = 'feat-' + i;
    if (editMode) {
      var inp = document.createElement('input');
      inp.className = 'edit-full-input';
      inp.value = f;
      inp.style.width = '70%';
      inp.oninput = function() { features[i] = inp.value; };
      li.appendChild(inp);
      var rm = document.createElement('button');
      rm.className = 'remove-btn';
      rm.textContent = 'x';
      rm.onclick = function() { features.splice(i, 1); renderFeatures(); };
      li.appendChild(rm);
    } else {
      li.textContent = f;
    }
    list.appendChild(li);
  });
  var zone = document.getElementById('addFeatureZone');
  zone.innerHTML = '';
  if (editMode) {
    var addBtn = document.createElement('button');
    addBtn.className = 'add-btn';
    addBtn.textContent = '+ Add Feature';
    addBtn.onclick = function() { features.push('New Feature'); renderFeatures(); };
    zone.appendChild(addBtn);
  }
}

function toggleEdit() {
  editMode = !editMode;
  document.getElementById('editBadge').style.display = editMode ? 'block' : 'none';
  document.getElementById('editBtn').textContent = editMode ? 'Done Editing' : 'Edit';
  document.getElementById('uploadBtnWrap').style.display = editMode ? 'block' : 'none';

  var numFields = [
    { id: 'bedNum', type: 'number' },
    { id: 'bathNum', type: 'number' },
    { id: 'sizeNum', type: 'number' },
  ];
  numFields.forEach(function(f) {
    var el = document.getElementById(f.id);
    if (editMode) {
      var inp = document.createElement('input');
      inp.type = f.type;
      inp.className = 'edit-input';
      inp.id = f.id + 'Input';
      inp.value = el.textContent.trim();
      el.style.display = 'none';
      el.parentNode.insertBefore(inp, el.nextSibling);
    } else {
      var inp = document.getElementById(f.id + 'Input');
      if (inp) {
        el.textContent = inp.value;
        inp.remove();
        el.style.display = '';
      }
    }
  });

  var titleEl = document.getElementById('heroTitle');
  if (editMode) {
    var inp = document.createElement('input');
    inp.className = 'edit-title-input';
    inp.id = 'titleInput';
    inp.value = titleEl.textContent.trim();
    titleEl.textContent = '';
    titleEl.appendChild(inp);
  } else {
    var inp = document.getElementById('titleInput');
    if (inp) {
      titleEl.textContent = inp.value;
    }
  }

  var priceEl = document.getElementById('priceDisplay');
  if (editMode) {
    var current = priceEl.textContent.trim();
    var wrap = document.createElement('span');
    wrap.className = 'price-edit-wrap';
    var inp = document.createElement('input');
    inp.className = 'edit-input';
    inp.id = 'priceInput';
    inp.value = current;
    priceEl.textContent = '';
    wrap.appendChild(inp);
    priceEl.appendChild(wrap);
  } else {
    var inp = document.getElementById('priceInput');
    if (inp) {
      priceEl.textContent = inp.value;
    }
  }

  if (editMode && bathroomEl.classList.contains('hidden')) {
    bathroomEl.className = 'feature';
    document.getElementById('bathNum').textContent = '0';
  }

  renderFeatures();
}

document.getElementById('imageUpload').onchange = function(e) {
  var file = e.target.files[0];
  if (!file) return;
  var reader = new FileReader();
  reader.onload = function(ev) {
    mainImageData = ev.target.result;
    document.getElementById('imagePlaceholder').style.display = 'none';
    var img = document.getElementById('previewImage');
    img.src = mainImageData;
    img.style.display = 'block';
  };
  reader.readAsDataURL(file);
};

renderFeatures();

async function downloadPdf() {
  var btn = document.getElementById('pdfBtn');
  btn.disabled = true;
  btn.textContent = 'Generating...';
  try {
    var a = document.createElement('a');
    a.href = '/api/pdf/__ITEM_ID__';
    a.download = 'property-__ITEM_ID__.pdf';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save as PDF';
  }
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
html, body { font-family: 'Montserrat', Arial, sans-serif; background: #fff; width: 297mm; }
.page { width: 297mm; height: 210mm; position: relative; overflow: hidden; page-break-after: always; }
.page:last-of-type { page-break-after: auto; }
.hero-page { background: #000 url('/asset/hero.png') center / cover no-repeat; }
.hero-title { position: absolute; bottom: 10%; width: 100%; text-align: center; font-size: 16pt; letter-spacing: 6px; color: #fff; font-weight: 300; text-transform: uppercase; padding: 0 3em; line-height: 1.6; }
.container { display: flex; width: 297mm; height: 210mm; }
.left__two { width: 40%; height: 210mm; padding: 3em 2.5em 2.5em 5.5em; display: flex; flex-direction: column; justify-content: center; }
.right__two { width: 60%; height: 210mm; background: #f0f0f0; display: flex; align-items: center; justify-content: center; color: #999; font-size: 14px; font-weight: 300; font-style: italic; }
.p__details { font-size: 14pt; letter-spacing: 8px; margin-bottom: 1.5em; text-transform: uppercase; font-weight: 400; }
.feature { display: flex; align-items: center; gap: 14px; margin-bottom: 0.5em; }
.feature img { width: 26px; height: auto; }
.feature p { font-size: 15px; font-weight: 300; }
.list__container { margin-top: 1em; padding-left: 24px; list-style-position: inside; }
.list__container li { font-size: 13px; font-weight: 300; margin-bottom: 0.6em; }
.selling__price { margin: 1.8em 0 0.3em; font-size: 12px; font-weight: 300; letter-spacing: 1px; }
.price { font-size: 18pt; font-weight: 400; }
.content__fourth { background: #000 url('/asset/footer2.png') center / cover no-repeat; }
.contact-page { background: #000 url('/asset/footer-main.png') center / cover no-repeat; }
.footer { position: absolute; bottom: 1.5em; left: 3.5em; }
.footer img { width: 45px; }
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
<div class="page content__fourth"><div class="footer"><img src="/asset/logo.png" alt="" /></div></div>
<div class="page contact-page"><div class="footer"><img src="/asset/logo.png" alt="" /></div></div>
</body>
</html>`;

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
