import 'dotenv/config';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import axios from 'axios';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isProduction = process.env.NODE_ENV === 'production';
const API_URL = process.env.API_URL_ENDPOINT;

let usersCache = null;

async function getUsers() {
  if (usersCache) return usersCache;
  const res = await axios.post(`${API_URL}user.get`, {}, {
    timeout: 15000,
  });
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
    const res = await axios.get(`${API_URL}user.get`, {
      params: { ID: userId },
      timeout: 30000,
    });
    const u = res.data?.result?.[0];
    if (u) {
      const name = `${u.NAME || ''} ${u.LAST_NAME || ''}`.trim();
      if (name) {
        usersCache[userId] = name;
        return name;
      }
    }
  } catch (e) {
    console.error(`Failed to resolve user ${userId}: ${e.message}`);
  }
  return `User ${userId}`;
}

const PROPERTY_TYPE_MAP = {
  10859: 'Apartment',
  10861: 'Villa',
  10863: 'Townhouse',
  10865: 'Penthouse',
  10867: 'Duplex',
  10869: 'Commercial',
  10871: 'Land / Freehold',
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
  for (const uid of uniqueUserIds) {
    await resolveUserName(uid);
  }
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

const app = express();

app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://esm.sh'],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", 'https:', "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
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

app.get('/api/pdf/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id || id < 1) {
      return res.status(400).send('Invalid item ID.');
    }

    const bxRes = await axios.get(`${API_URL}crm.item.get?entityTypeId=1032&id=${id}`, { timeout: 15000 });
    const item = bxRes.data?.result?.item;
    if (!item) {
      return res.status(404).send('Item not found.');
    }

    const priceRaw = item.ufCrm9_1739781164039 || '';
    const priceParts = priceRaw.split('|');
    const priceDisplay = priceParts[0] ? `AED ${Number(priceParts[0]).toLocaleString()}` : 'Price Upon Request';
    const bedrooms = BEDROOM_MAP[item.ufCrm6_1724863930215?.[0]] || item.ufCrm6_1724863930215?.[0] || '';
    const bathrooms = item.ufCrm10_1725972362 || '';

    const saleOrRent = item.ufCrm9_1775474470 === 13607 ? 'Rent' : 'Sale';
    const propertyJson = JSON.stringify({
      title: (item.title || '').toUpperCase(),
      bedrooms: bedrooms,
      bathrooms: bathrooms,
      size: item.ufCrm9_1774514481 ? `${Number(item.ufCrm9_1774514481).toLocaleString()} sqft` : '',
      features: [
        'Balcony', 'Barbecue Area', 'Built In Wardrobes', 'Central Ac',
        'Covered Parking', 'Shared Pool', 'Pets Allowed', 'Security',
        'Shared Spa', 'Shared Gym', 'Childrens Play Area', 'Lobby In Building',
        'Childrens Pool', 'View Of Landmark',
      ],
      price: priceDisplay,
      saleOrRent: saleOrRent,
      community: '',
      mainImage: '',
    });

    let html = PDF_TEMPLATE;
    html = html.replace(
      /\/\/\s*__PROPERTY_DATA_START__[\s\S]*?\/\/\s*__PROPERTY_DATA_END__/,
      `// __PROPERTY_DATA_START__\nconst PROPERTY = ${propertyJson};\n// __PROPERTY_DATA_END__`
    );
    html = html.replace(
      /\/\/\s*__GALLERY_DATA_START__[\s\S]*?\/\/\s*__GALLERY_DATA_END__/,
      `// __GALLERY_DATA_START__\nconst GALLERY_IMAGES = [];\n// __GALLERY_DATA_END__`
    );

    res.send(html);
  } catch (err) {
    console.error('Error generating PDF:', err.message);
    res.status(500).send(isProduction ? 'Internal server error' : err.message);
  }
});

const PDF_TEMPLATE = (() => {
  const fn = (() => {/*
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Property Portfolio</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@100..900&display=swap" rel="stylesheet">
<style>
@page {
  size: A4 landscape;
  margin: 0;
}

* {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  font-family: 'Montserrat', Arial, sans-serif;
  background: #fff;
}

ul {
  padding-left: 24px;
  margin: 0;
  list-style-position: inside;
}

li {
  margin-bottom: 0.6em;
}

li:last-child {
  margin-bottom: 1em;
}

.page {
  width: 100%;
  height: 100%;
  min-height: 210mm;
  position: relative;
  overflow: hidden;
  page-break-after: always;
}

.page:last-of-type {
  page-break-after: auto;
}

.hero-page {
  background: #000 url('/asset/hero.png') center / cover no-repeat;
  print-color-adjust: exact;
  -webkit-print-color-adjust: exact;
}

.hero-page img,
.content_gallery img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.hero-title {
  position: absolute;
  bottom: 10%;
  width: 100%;
  text-align: center;
  font-size: 12pt;
  letter-spacing: 4px;
  color: #fff;
  font-weight: 300;
  text-transform: uppercase;
  padding: 0 2em;
}

.container {
  display: flex;
  height: 100vh;
}

.left__two {
  width: 40%;
  padding: 1.8em 2.5em 2.5em 5.5em;
  font-size: 11pt;
  display: flex;
  flex-direction: column;
  justify-content: center;
}

.right__two {
  width: 60%;
  max-height: 100vh;
}

.right__two img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.p__details {
  font-size: 13pt;
  letter-spacing: 6px;
  margin-bottom: 1.5em;
  text-transform: uppercase;
  font-weight: 400;
}

.list__container {
  margin-top: 1.2em;
  font-size: 13px;
  font-weight: 300;
}

.feature {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 0.4em;
}

.feature p {
  font-size: 15px;
  font-weight: 300;
  margin: 0.2em 0;
}

.icons {
  width: 24px;
  height: auto;
}

.selling__price {
  margin-bottom: 0.2em;
  margin-top: 1.5em;
  font-size: 12px;
  font-weight: 300;
}

.price {
  font-size: 16pt;
}

.content__fourth {
  background: #000 url('/asset/footer2.png') center / cover no-repeat;
  print-color-adjust: exact;
  -webkit-print-color-adjust: exact;
}

.contact-page {
  background: #000 url('/asset/footer-main.png') center / cover no-repeat;
  print-color-adjust: exact;
  -webkit-print-color-adjust: exact;
}

.footer {
  position: absolute;
  bottom: 1.5em;
  left: 3.5em;
}

.container .footer {
  left: 0.8em;
  bottom: 0.8em;
}

.footer img {
  width: 45px;
}

.controls {
  position: fixed;
  top: 10px;
  right: 10px;
  z-index: 1000;
  background-color: #fff;
  padding: 16px;
  border-radius: 8px;
  box-shadow: 0 2px 12px rgba(0,0,0,0.15);
  min-width: 220px;
}

.controls button {
  width: 100%;
  padding: 8px;
  background: #000;
  color: #fff;
  border: none;
  border-radius: 4px;
  font-size: 13px;
  cursor: pointer;
  margin-bottom: 6px;
}

.controls button:hover {
  background: #16213e;
}

.controls button:last-child {
  margin-bottom: 0;
}

.edit-badge {
  position: fixed;
  top: 10px;
  left: 10px;
  z-index: 1000;
  background: #27ae60;
  color: #fff;
  padding: 8px 16px;
  border-radius: 4px;
  font-size: 12px;
  font-weight: 600;
  box-shadow: 0 2px 12px rgba(0,0,0,0.15);
}

.edit-textarea {
  width: 100%;
  font-family: 'Montserrat', Arial, sans-serif;
  border: 1px dashed #aaa;
  padding: 6px 10px;
  border-radius: 4px;
  font-size: inherit;
  line-height: inherit;
  background: rgba(255,255,255,0.9);
  outline: none;
  transition: border-color 0.2s;
}

.edit-textarea:focus {
  border-color: #27ae60;
  border-style: solid;
}

.edit-textarea {
  min-height: 60px;
  resize: vertical;
}

@media print {
  @page {
    size: A4 landscape;
    margin: 0;
  }

  html, body {
    width: 297mm;
    height: 210mm;
    margin: 0;
    padding: 0;
    background: #fff;
  }

  .controls, .edit-badge, .edit-textarea, .edit-page-inner {
    display: none !important;
  }

  .page {
    width: 297mm;
    height: 210mm;
    min-height: 210mm;
    max-height: 210mm;
    overflow: hidden;
    position: relative;
    page-break-after: always;
  }

  .page:last-of-type {
    page-break-after: auto;
  }

  .container {
    display: flex;
    flex-direction: row;
    width: 297mm;
    height: 210mm;
  }

  .left__two {
    width: 40%;
    height: 210mm;
    padding: 1.8em 2.5em 2.5em 5.5em;
    font-size: 11pt;
    display: flex;
    flex-direction: column;
    justify-content: center;
  }

  .right__two {
    width: 60%;
    height: 210mm;
    max-height: 210mm;
  }

  .right__two img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .hero-page, .content_gallery, .content__fourth, .contact-page {
    width: 297mm;
    height: 210mm;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  .hero-page {
    background: #000 url('/asset/hero.png') center / cover no-repeat;
  }

  .content__fourth {
    background: #000 url('/asset/footer2.png') center / cover no-repeat;
  }

  .contact-page {
    background: #000 url('/asset/footer-main.png') center / cover no-repeat;
  }

  .footer {
    position: absolute;
    bottom: 1.5em;
    left: 3.5em;
  }

  .footer img {
    width: 45px;
  }

  .feature {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 0.4em;
  }

  .feature p {
    font-size: 15px;
    font-weight: 300;
    margin: 0.2em 0;
  }

  .icons {
    width: 24px;
    height: auto;
  }
}

@media screen and (max-width: 768px) {
  .controls {
    top: auto;
    bottom: 0;
    right: 0;
    left: 0;
    border-radius: 12px 12px 0 0;
    padding: 12px;
    min-width: 0;
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    box-shadow: 0 -4px 20px rgba(0,0,0,0.2);
  }
  .controls button {
    flex: 1;
    min-width: 80px;
    padding: 12px 8px;
    font-size: 13px;
    margin-bottom: 0;
  }
  .edit-badge {
    font-size: 10px;
    padding: 6px 12px;
    top: 6px;
    left: 6px;
  }
  .container {
    flex-direction: column;
    height: auto;
    min-height: 100vh;
  }
  .left__two {
    width: 100%;
    padding: 1.8em 1.5em 1.5em 1.5em;
    font-size: 10pt;
    order: 2;
  }
  .right__two {
    width: 100%;
    max-height: 50vh;
    order: 1;
  }
  .hero-title {
    font-size: 10pt;
    padding: 0 1em;
  }
  .content__fourth, .contact-page {
    background-position: center !important;
    background-size: cover !important;
  }
  .edit-gallery-grid {
    gap: 8px !important;
  }
  .gallery-item {
    width: calc(50% - 8px) !important;
    height: 20vh !important;
    flex-shrink: 1 !important;
  }
  .gallery-item img {
    object-fit: cover !important;
  }
  .edit-page-inner {
    padding: 1em !important;
  }
}

@media screen and (min-width: 769px) {
  .container {
    height: 100vh;
  }
}

@media screen and (max-width: 480px) {
  .gallery-item {
    width: 100% !important;
    height: 22vh !important;
  }
  .left__two {
    padding: 1em;
    font-size: 9pt;
  }
  .hero-title {
    font-size: 8pt;
    letter-spacing: 2px;
  }
  .controls button {
    font-size: 12px;
    padding: 10px 6px;
    min-width: 60px;
  }
  .feature button,
  .feature input {
    min-height: 36px;
  }
}
</style>
</head>
<body>
<div id="root"></div>
<script type="module">
import { createElement as h, useState, useRef, Fragment } from 'https://esm.sh/react@18';
import { createRoot } from 'https://esm.sh/react-dom@18/client';

// __PROPERTY_DATA_START__
const PROPERTY = {
  title: 'apartment FOR SALE IN Dubai Harbour Residences Area 3, Dubai Harbour Residences',
  bedrooms: 1,
  bathrooms: 2,
  size: '1,020 sqft',
  features: [
    'Balcony', 'Barbecue Area', 'Built In Wardrobes', 'Central Ac',
    'Covered Parking', 'Shared Pool', 'Pets Allowed', 'Security',
    'Shared Spa', 'Shared Gym', 'Childrens Play Area', 'Lobby In Building',
    'Childrens Pool', 'View Of Landmark',
  ],
  price: 'AED 4,500,000',
  community: 'Dubai Harbour',
  mainImage: 'https://placehold.co/800x600/1a1a2e/e0e0e0?text=Property',
};
// __PROPERTY_DATA_END__

// __GALLERY_DATA_START__
const GALLERY_IMAGES = [
  'https://placehold.co/800x600/1a1a2e/e0e0e0?text=Gallery+1',
  'https://placehold.co/800x600/16213e/e0e0e0?text=Gallery+2',
  'https://placehold.co/800x600/0f3460/e0e0e0?text=Gallery+3',
  'https://placehold.co/800x600/533483/e0e0e0?text=Gallery+4',
];
// __GALLERY_DATA_END__

function Controls({ editMode, setEditMode, onCancel }) {
  const [pdfLoading, setPdfLoading] = useState(false);
  const handlePrint = () => {
    setPdfLoading(true);
    window.print();
    setTimeout(() => setPdfLoading(false), 1000);
  };
  return h('div', { className: 'controls' },
    h('button', {
      onClick: () => setEditMode(!editMode),
      style: { background: editMode ? '#27ae60' : '#2c3e50' },
    }, editMode ? 'Done Editing' : 'Edit'),
    editMode && h('button', {
      onClick: onCancel,
      style: { background: '#e74c3c' },
    }, 'Cancel'),
    !editMode && h('button', {
      onClick: handlePrint,
      style: { background: pdfLoading ? '#2d2d2d' : '#c0392b' },
      disabled: pdfLoading,
    }, pdfLoading ? 'Preparing PDF...' : 'Save as PDF'),
  );
}

function Feature({ icon, label }) {
  return h('div', { className: 'feature' },
    h('img', { className: 'icons', src: icon, alt: '' }),
    h('p', null, label),
  );
}

function GalleryPage({ src }) {
  return h('div', { className: 'page content_gallery' },
    h('img', { src, alt: '' }),
    h('div', { className: 'footer' },
      h('img', { src: '/asset/logo.png', alt: '' }),
    ),
  );
}

function HeroPage({ title, editMode, onTitleChange }) {
  return h('div', { className: 'page hero-page' },
    editMode
      ? h('textarea', {
          className: 'edit-textarea hero-title-edit',
          value: title,
          onChange: (e) => onTitleChange(e.target.value),
          style: {
            position: 'absolute', bottom: '10%', width: '100%', textAlign: 'center',
            fontSize: '12pt', letterSpacing: '4px', color: '#fff', fontWeight: 300,
            textTransform: 'uppercase', padding: '0 2em', background: 'rgba(0,0,0,0.5)',
            border: '1px dashed rgba(255,255,255,0.4)', minHeight: '60px', resize: 'vertical',
            fontFamily: "'Montserrat', Arial, sans-serif", lineHeight: 1.5,
          },
        })
      : h('div', { className: 'hero-title' }, title),
  );
}

function DetailsPage({ property, editMode, mainImage, onMainImageChange, bedrooms, bathrooms, sizeNum, onBedroomsChange, onBathroomsChange, onSizeChange, features, onFeaturesChange, onAddFeature, onRemoveFeature, onToggleFeatureVisibility, onMoveFeature, onMoveFeatureUp, onMoveFeatureDown, price, onPriceChange, title }) {
  const fileInputRef = useRef(null);
  const formatNum = (n) => Number(n).toLocaleString();
  const handleFileUpload = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const MAX_BYTES = 10 * 1024 * 1024;
    if (file.size > MAX_BYTES) {
      alert('File too large: ' + file.name + ' (' + (file.size / 1024 / 1024).toFixed(1) + 'MB). Max size is 10MB.');
      e.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => onMainImageChange(ev.target.result);
    reader.readAsDataURL(file);
    e.target.value = '';
  };
  const visibleFeatures = editMode ? features : features.filter(f => !f.hidden);
  const formatPrice = (p) => p.replace(/(\d[\d,]*)/, (m) => Number(m.replace(/,/g, '')).toLocaleString());
  return h('div', { className: 'page container' },
    h('div', { className: 'left__two' },
      h('p', { className: 'p__details' }, 'Property Details'),
      editMode
        ? h(Fragment, null,
            h('div', { className: 'feature' },
              h('img', { className: 'icons', src: '/asset/bedroom.png', alt: '' }),
              h('input', {
                value: bedrooms,
                onChange: (e) => onBedroomsChange(e.target.value),
                style: { width: '40px', fontSize: '15px', fontWeight: 300, padding: '2px 4px' },
              }),
              h('p', { style: { margin: '0.2em 0', fontSize: '15px', fontWeight: 300 } }, ` ${Number(bedrooms) <= 1 ? 'Bedroom' : 'Bedrooms'}`),
            ),
            h('div', { className: 'feature' },
              h('img', { className: 'icons', src: '/asset/bathroom.png', alt: '' }),
              h('input', {
                value: bathrooms,
                onChange: (e) => onBathroomsChange(e.target.value),
                style: { width: '40px', fontSize: '15px', fontWeight: 300, padding: '2px 4px' },
              }),
              h('p', { style: { margin: '0.2em 0', fontSize: '15px', fontWeight: 300 } }, ` ${Number(bathrooms) <= 1 ? 'Bathroom' : 'Bathrooms'}`),
            ),
            h('div', { className: 'feature' },
              h('img', { className: 'icons', src: '/asset/plotsize.png', alt: '' }),
              h('input', {
                value: sizeNum,
                onChange: (e) => onSizeChange(e.target.value),
                style: { width: '70px', fontSize: '15px', fontWeight: 300, padding: '2px 4px' },
              }),
              h('p', { style: { margin: '0.2em 0', fontSize: '15px', fontWeight: 300 } }, ' sqft'),
            ),
          )
        : h(Fragment, null,
            h(Feature, { icon: '/asset/bedroom.png', label: `${formatNum(bedrooms)} ${Number(bedrooms) <= 1 ? 'Bedroom' : 'Bedrooms'}` }),
            h(Feature, { icon: '/asset/bathroom.png', label: `${formatNum(bathrooms)} ${Number(bathrooms) <= 1 ? 'Bathroom' : 'Bathrooms'}` }),
            h(Feature, { icon: '/asset/plotsize.png', label: `${formatNum(sizeNum)} sqft` }),
          ),
      editMode
        ? h('div', { style: { marginTop: '1.2em' } },
            visibleFeatures.map((f, i) =>
              h('div', {
                key: i,
                draggable: true,
                onDragStart: (e) => {
                  e.dataTransfer.setData('text/plain', i);
                  e.dataTransfer.effectAllowed = 'move';
                },
                onDragOver: (e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  e.currentTarget.style.borderTop = '2px solid #3498db';
                },
                onDragLeave: (e) => {
                  e.currentTarget.style.borderTop = 'none';
                },
                onDrop: (e) => {
                  e.preventDefault();
                  e.currentTarget.style.borderTop = 'none';
                  const fromIdx = parseInt(e.dataTransfer.getData('text/plain'), 10);
                  if (fromIdx !== i) onMoveFeature(fromIdx, i);
                },
                style: { display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '4px', opacity: f.hidden ? 0.4 : 1, cursor: 'grab' },
              },
                h('span', { style: { cursor: 'grab', fontSize: '14px', userSelect: 'none' } }, '\u2800'),
                h('button', {
                  onClick: () => onMoveFeatureUp(i),
                  disabled: i === 0,
                  title: 'Move up',
                  style: { fontSize: '12px', padding: '2px 6px', cursor: 'pointer', opacity: i === 0 ? 0.3 : 1 },
                }, '\u25B2'),
                h('button', {
                  onClick: () => onMoveFeatureDown(i),
                  disabled: i === visibleFeatures.length - 1,
                  title: 'Move down',
                  style: { fontSize: '12px', padding: '2px 6px', cursor: 'pointer', opacity: i === visibleFeatures.length - 1 ? 0.3 : 1 },
                }, '\u25BC'),
                h('input', {
                  value: f.text,
                  onChange: (e) => {
                    const next = [...features];
                    next[i] = { ...next[i], text: e.target.value };
                    onFeaturesChange(next);
                  },
                  style: { flex: 1, fontSize: '13px', fontWeight: 300, padding: '2px 4px', minWidth: '60px' },
                }),
                h('button', {
                  onClick: () => onToggleFeatureVisibility(i),
                  title: f.hidden ? 'Show' : 'Hide',
                  style: { fontSize: '13px', padding: '4px 8px', minWidth: '32px' },
                }, f.hidden ? '\uD83D\uDC41' : '\uD83D\uDC41\u200D\uD83D\uDDE8'),
                !f.isDefault && h('button', {
                  onClick: () => onRemoveFeature(i),
                  title: 'Remove',
                  style: { fontSize: '13px', padding: '4px 8px', color: '#c0392b', minWidth: '32px' },
                }, '\u2715'),
              ),
            ),
            h('button', { onClick: onAddFeature, style: { marginTop: '4px', fontSize: '12px', padding: '2px 10px', cursor: 'pointer' } }, '+ Add Item'),
          )
        : h('ul', { className: 'list__container' },
            visibleFeatures.map((f, i) => h('li', { key: i }, f.text)),
          ),
      h('p', { className: 'selling__price' }, PROPERTY.saleOrRent === 'Rent' ? 'RENTAL PRICE:' : 'SELLING PRICE:'),
      editMode
        ? h('input', {
            value: price,
            onChange: (e) => onPriceChange(e.target.value),
            style: { fontSize: '13px', fontWeight: 300, padding: '2px 4px', width: '100%' },
          })
        : h('div', { className: 'price' }, formatPrice(price)),
    ),
    h('div', { className: 'right__two', style: editMode ? { position: 'relative' } : {} },
      mainImage
        ? h('img', { src: mainImage, alt: '' })
        : h('div', { style: { width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f0f0f0', color: '#999', fontSize: '14px', fontWeight: 300, fontStyle: 'italic' } }, 'Go to edit mode to add an image'),
      editMode && h('div', {
        style: {
          position: 'absolute', top: 0, left: 0, right: 0,
          background: 'rgba(0,0,0,0.7)', padding: '10px', display: 'flex', gap: '6px', flexWrap: 'wrap',
        },
      },
        h('input', {
          type: 'file', accept: 'image/*',
          ref: fileInputRef,
          style: { display: 'none' },
          onChange: handleFileUpload,
        }),
        h('button', {
          onClick: () => fileInputRef.current.click(),
          style: { fontSize: '12px', padding: '4px 8px' },
        }, 'Upload'),
        h('span', { style: {display: 'flex', alignItems: 'center', color: '#fff', fontSize: '11px', fontWeight: 300, letterSpacing: '0.5px' } }, 'Upload a new photo to replace the current one'),
      ),
    ),
  );
}


function App() {
  const formatNum = (n) => Number(n).toLocaleString();
  const [editMode, setEditMode] = useState(false);
  const touchDragRef = useRef(null);
  const touchCloneRef = useRef(null);
  const [title, setTitle] = useState(PROPERTY.title);
  const [mainImage, setMainImage] = useState(PROPERTY.mainImage);
  const [bedrooms, setBedrooms] = useState(PROPERTY.bedrooms);
  const [bathrooms, setBathrooms] = useState(PROPERTY.bathrooms);
  const [sizeNum, setSizeNum] = useState(String(PROPERTY.size).replace(/[^0-9]/g, ''));
  const [features, setFeatures] = useState(PROPERTY.features.map(text => ({ text, hidden: false, isDefault: true })));
  const [price, setPrice] = useState(PROPERTY.price);
  const [galleryImages, setGalleryImages] = useState(PROPERTY.mainImage ? GALLERY_IMAGES.map(src => ({ src, hidden: false })) : []);
  const snapshotRef = useRef(null);

  const takeSnapshot = () => {
    snapshotRef.current = {
      title, mainImage, bedrooms, bathrooms, sizeNum,
      features: JSON.parse(JSON.stringify(features)), price,
      galleryImages: JSON.parse(JSON.stringify(galleryImages)),
    };
  };

  const enterEditMode = () => {
    takeSnapshot();
    setEditMode(true);
  };

  const cancelEdit = () => {
    if (snapshotRef.current) {
      const s = snapshotRef.current;
      setTitle(s.title);
      setMainImage(s.mainImage);
      setBedrooms(s.bedrooms);
      setBathrooms(s.bathrooms);
      setSizeNum(s.sizeNum);
      setFeatures(s.features);
      setPrice(s.price);
      if (s.galleryImages) setGalleryImages(s.galleryImages);
      snapshotRef.current = null;
    }
    setEditMode(false);
  };

  const doneEditing = () => {
    snapshotRef.current = null;
    setEditMode(false);
  };

  const addFeature = () => {
    setFeatures(prev => [...prev, { text: '', hidden: false, isDefault: false }]);
  };

  const removeFeature = (index) => {
    setFeatures(prev => prev.filter((_, i) => i !== index));
  };

  const toggleFeatureVisibility = (index) => {
    setFeatures(prev => prev.map((f, i) =>
      i === index ? { ...f, hidden: !f.hidden } : f
    ));
  };

  const moveFeature = (from, to) => {
    if (from === to) return;
    setFeatures(prev => {
      const next = [...prev];
      const [removed] = next.splice(from, 1);
      next.splice(to, 0, removed);
      return next;
    });
  };

  const moveFeatureUp = (i) => {
    if (i <= 0) return;
    moveFeature(i, i - 1);
  };

  const moveFeatureDown = (i) => {
    if (i >= features.length - 1) return;
    moveFeature(i, i + 1);
  };

  const addGalleryImage = (src) => {
    setGalleryImages(prev => [...prev, { src, hidden: false }]);
  };

  const removeGalleryImage = (index) => {
    setGalleryImages(prev => prev.filter((_, i) => i !== index));
  };

  const toggleGalleryVisibility = (index) => {
    setGalleryImages(prev => prev.map((img, i) =>
      i === index ? { ...img, hidden: !img.hidden } : img
    ));
  };

  const moveGalleryImage = (index, direction) => {
    const target = index + direction;
    if (target < 0 || target >= galleryImages.length) return;
    const next = [...galleryImages];
    [next[index], next[target]] = [next[target], next[index]];
    setGalleryImages(next);
  };

  const moveGalleryImageTo = (from, to) => {
    if (from === to) return;
    const next = [...galleryImages];
    const [removed] = next.splice(from, 1);
    next.splice(to, 0, removed);
    setGalleryImages(next);
  };

  return h(Fragment, null,
    h(Controls, { editMode, setEditMode: editMode ? doneEditing : enterEditMode, onCancel: cancelEdit }),
    editMode && h('div', { className: 'edit-badge' }, '\u270E Edit Mode'),
    h('div', { id: 'pages-container' },
      h(HeroPage, { title, editMode, onTitleChange: setTitle }),
      h(DetailsPage, { property: PROPERTY, editMode, mainImage, onMainImageChange: setMainImage, bedrooms, bathrooms, sizeNum, onBedroomsChange: setBedrooms, onBathroomsChange: setBathrooms, onSizeChange: setSizeNum, features, onFeaturesChange: setFeatures, onAddFeature: addFeature, onRemoveFeature: removeFeature, onToggleFeatureVisibility: toggleFeatureVisibility, onMoveFeature: moveFeature, onMoveFeatureUp: moveFeatureUp, onMoveFeatureDown: moveFeatureDown, price, onPriceChange: setPrice, title }),
      editMode && h('div', { className: 'page edit-page-inner', style: { padding: '2em', overflowY: 'auto' } },
        h('p', { style: { fontSize: '13pt', letterSpacing: '6px', textTransform: 'uppercase', fontWeight: 400, marginBottom: '1em' } }, 'Gallery'),
        h('div', { style: { display: 'flex', gap: '8px', marginBottom: '1em' } },
          h('input', { type: 'file', accept: 'image/*', multiple: true, id: 'gallery-upload-input', style: { display: 'none' }, onChange: (e) => { const files = Array.from(e.target.files); const MAX = 10*1024*1024; files.forEach(f => { if (f.size > MAX) { alert('File too large'); return; } const r = new FileReader(); r.onload = (ev) => addGalleryImage(ev.target.result); r.readAsDataURL(f); }); e.target.value = ''; } }),
          h('button', { onClick: () => document.getElementById('gallery-upload-input').click(), style: { fontSize: '12px', padding: '6px 14px', background: '#2980b9', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer' } }, 'Upload Images'),
        ),
        h('div', { className: 'edit-gallery-grid', style: { display: 'flex', flexWrap: 'wrap', gap: '12px' } },
          galleryImages.map((img, i) =>
            h('div', {
              key: i, draggable: true,
              onDragStart: (e) => { e.dataTransfer.setData('text/plain', i); e.dataTransfer.effectAllowed = 'move'; },
              onDragOver: (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; e.currentTarget.style.borderColor = '#3498db'; e.currentTarget.style.boxShadow = '0 0 8px rgba(52,152,219,0.6)'; },
              onDragLeave: (e) => { e.currentTarget.style.borderColor = img.hidden ? '#e74c3c' : '#ddd'; e.currentTarget.style.boxShadow = 'none'; },
              onDrop: (e) => { e.preventDefault(); e.currentTarget.style.borderColor = img.hidden ? '#e74c3c' : '#ddd'; e.currentTarget.style.boxShadow = 'none'; const from = parseInt(e.dataTransfer.getData('text/plain'), 10); if (from !== i) moveGalleryImageTo(from, i); },
              onDragEnd: (e) => { document.querySelectorAll('.gallery-item').forEach(el => { el.style.borderColor = ''; el.style.boxShadow = ''; }); },
              onTouchStart: (e) => { touchDragRef.current = i; e.currentTarget.style.opacity = '0.5'; e.currentTarget.style.transform = 'scale(0.95)'; },
              onTouchMove: (e) => {
                e.preventDefault();
                const touch = e.touches[0];
                const el = document.elementFromPoint(touch.clientX, touch.clientY);
                document.querySelectorAll('.gallery-item').forEach(el => {
                  el.style.borderColor = el.dataset.origBorder || '';
                  el.style.boxShadow = '';
                });
                if (el && el.closest('.gallery-item')) {
                  const item = el.closest('.gallery-item');
                  item.style.borderColor = '#3498db';
                  item.style.boxShadow = '0 0 12px rgba(52,152,219,0.7)';
                }
              },
              onTouchEnd: (e) => {
                const from = touchDragRef.current;
                e.currentTarget.style.opacity = '1';
                e.currentTarget.style.transform = '';
                document.querySelectorAll('.gallery-item').forEach(el => {
                  el.style.borderColor = '';
                  el.style.boxShadow = '';
                });
                if (from === null || from === i) { touchDragRef.current = null; return; }
                const touch = e.changedTouches[0];
                const el = document.elementFromPoint(touch.clientX, touch.clientY);
                const target = el && el.closest('.gallery-item');
                if (target) {
                  const items = Array.from(document.querySelectorAll('.gallery-item'));
                  const toIdx = items.indexOf(target);
                  if (toIdx !== -1 && toIdx !== from) moveGalleryImageTo(from, toIdx);
                }
                touchDragRef.current = null;
              },
              className: 'gallery-item',
              style: { position: 'relative', width: '240px', height: '170px', border: '2px solid ' + (img.hidden ? '#e74c3c' : '#ddd'), borderRadius: '4px', overflow: 'hidden', flexShrink: 0, opacity: img.hidden ? 0.4 : 1, cursor: 'grab' },
            },
              h('span', { style: { position: 'absolute', top: '4px', right: '4px', zIndex: 2, cursor: 'grab', fontSize: '16px', color: 'rgba(255,255,255,0.8)', background: 'rgba(0,0,0,0.4)', borderRadius: '3px', padding: '0 4px', lineHeight: '1.3', userSelect: 'none' } }, '\u2800'),
              h('img', { src: img.src, alt: '', style: { width: '100%', height: '100%', objectFit: 'cover', display: 'block' } }),
              img.hidden && h('div', { style: { position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%,-50%)', background: 'rgba(0,0,0,0.75)', color: '#e74c3c', fontSize: '13px', fontWeight: 700, letterSpacing: '2px', padding: '4px 12px', borderRadius: '4px', zIndex: 1 } }, 'HIDDEN'),
              h('div', { style: { position: 'absolute', bottom: '4px', left: '4px', background: 'rgba(0,0,0,0.6)', color: '#fff', fontSize: '10px', padding: '1px 6px', borderRadius: '3px', zIndex: 1 } }, '#' + (i + 1)),
              h('button', {
                onClick: () => moveGalleryImage(i, -1), disabled: i === 0,
                style: { position: 'absolute', left: '4px', top: '50%', transform: 'translateY(-50%)', zIndex: 1, fontSize: '14px', padding: '6px 4px', color: '#fff', background: 'rgba(0,0,0,0.5)', border: 'none', borderRadius: '3px', cursor: 'pointer', lineHeight: 1, opacity: i === 0 ? 0.3 : 1 },
              }, '\u25C0'),
              h('button', {
                onClick: () => moveGalleryImage(i, 1), disabled: i === galleryImages.length - 1,
                style: { position: 'absolute', right: '4px', top: '50%', transform: 'translateY(-50%)', zIndex: 1, fontSize: '14px', padding: '6px 4px', color: '#fff', background: 'rgba(0,0,0,0.5)', border: 'none', borderRadius: '3px', cursor: 'pointer', lineHeight: 1, opacity: i === galleryImages.length - 1 ? 0.3 : 1 },
              }, '\u25B6'),
              h('div', { style: { position: 'absolute', bottom: '4px', right: '4px', display: 'flex', gap: '6px', zIndex: 1 } },
                h('button', { onClick: () => toggleGalleryVisibility(i), style: { fontSize: '11px', padding: '2px 6px', color: '#fff', background: 'rgba(0,0,0,0.5)', border: 'none', borderRadius: '3px', cursor: 'pointer', lineHeight: 1 } }, img.hidden ? '\uD83D\uDC41' : '\uD83D\uDC41\u200D\uD83D\uDDE8'),
                h('button', { onClick: () => removeGalleryImage(i), style: { fontSize: '11px', padding: '2px 6px', color: '#fff', background: 'rgba(231,76,60,0.7)', border: 'none', borderRadius: '3px', cursor: 'pointer', lineHeight: 1 } }, '\u2715'),
              ),
            )
          ),
        ),
      ),
      galleryImages.filter(img => !img.hidden).map((img, i) =>
        h(GalleryPage, { key: i, src: img.src }),
      ),
      h('div', { className: 'page content__fourth' }),
      h('div', { className: 'page contact-page' }),
    ),
  );
}

createRoot(document.getElementById('root')).render(h(App));
</script>
</body>
</html>

*/}).toString();
  return fn.slice(fn.indexOf('/*') + 2, fn.lastIndexOf('*/'));
})();

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
