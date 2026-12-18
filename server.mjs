import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32 } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Ebay, listingUrl, loadEbayConfig } from './ebay.mjs';
import { Depop, loadDepopConfig } from './depop.mjs';
import { CarrierRates, loadCarriers } from './carrier-rates.mjs';
import { findSellerBrowser, openSellerBrowser } from './seller-browser.mjs';
import {
  InputError, cleanDraft, cleanSettings, defaults, isMarket, listingLink, now, recordSale, saleFromInput, text,
} from './model.mjs';
import { markets, priceFor } from './public/marketplaces.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const storage = resolve(process.env.SHELFLINE_DATA_DIR || join(root, 'data'));
const configPath = resolve(process.env.SHELFLINE_EBAY_CONFIG || join(root, 'ebay.local.json'));
const depopConfigPath = resolve(process.env.SHELFLINE_DEPOP_CONFIG || join(root, 'depop.local.json'));
const carrierConfigPath = resolve(process.env.SHELFLINE_CARRIER_CONFIG || join(root, 'carriers.local.json'));
const port = Number(process.env.SHELFLINE_PORT || 3782);
const host = '127.0.0.1';
let origin = `http://${host}:${port}`;
const desktopToken = process.env.SHELFLINE_DESKTOP_TOKEN;
const day = 24 * 60 * 60 * 1000;
const pollInterval = 120000;
const imageLimit = 10 * 1024 * 1024;
const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/heic', 'image/heif'];

mkdirSync(storage, { recursive: true });
const db = new DatabaseSync(join(storage, 'shelfline.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, document TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id),
    name TEXT NOT NULL, type TEXT NOT NULL, bytes BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS local_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);
const queryItems = db.prepare('SELECT document FROM items');
const queryItem = db.prepare('SELECT document FROM items WHERE id = ?');
const writeItem = db.prepare('INSERT INTO items (id, document) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET document = excluded.document');
const queryState = db.prepare('SELECT value FROM local_state WHERE key = ?');
const writeState = db.prepare('INSERT OR REPLACE INTO local_state (key, value) VALUES (?, ?)');
const queryPhoto = db.prepare('SELECT * FROM photos WHERE id = ?');
const writePhoto = db.prepare('INSERT INTO photos (id, item_id, name, type, bytes) VALUES (?, ?, ?, ?, ?)');
const deletePhoto = db.prepare('DELETE FROM photos WHERE id = ?');

let configError;
const config = await loadEbayConfig(configPath).catch((error) => {
  configError = error.message;
  return null;
});
const ebay = new Ebay(config);
let depopConfigError;
const depop = new Depop(await loadDepopConfig(depopConfigPath).catch((error) => {
  depopConfigError = error.message;
  return null;
}));
const publishers = { ebay, depop };
let carrierConfigError;
const carrierRates = new CarrierRates(await loadCarriers(carrierConfigPath).catch((error) => {
  carrierConfigError = error.message;
  return {};
}));
const savedSettings = getState('settings', null);
let settings = savedSettings ? cleanSettings({ ...defaults(), ...savedSettings }) : defaults();
const sellerBrowser = findSellerBrowser(getState('seller-browser', 'chrome'));
if (sellerBrowser) setState('seller-browser', sellerBrowser.id);
let work = Promise.resolve();
let backgroundQueued = false;

function serialize(task) {
  const result = work.then(task);
  work = result.catch(() => {});
  return result;
}

function getState(key, fallback) {
  const row = queryState.get(key);
  return row ? JSON.parse(row.value) : fallback;
}

function setState(key, value) {
  writeState.run(key, JSON.stringify(value));
}

function getItems() {
  return queryItems.all().map(({ document }) => JSON.parse(document));
}

function getItem(id) {
  const row = queryItem.get(id);
  if (!row) throw new InputError('Item not found.', 404);
  return JSON.parse(row.document);
}

function saveItem(item) {
  item.revision = (item.revision ?? 0) + 1;
  item.updatedAt = now();
  writeItem.run(item.id, JSON.stringify(item));
  return item;
}

function transaction(task) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = task();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function status() {
  return {
    configured: ebay.ready, setupError: configError, environment: ebay.environment,
    taxonomy: Boolean(config?.clientId && config?.clientSecret && config.environment === 'production'),
    publishReady: Boolean(ebay.ready && config?.paymentPolicyId && config?.returnPolicyId && config?.merchantLocationKey),
    sync: ebay.environment ? getState('sync-' + ebay.environment, {}) : {},
    pollSeconds: pollInterval / 1000,
  };
}

function dashboard() {
  const items = getItems().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { items, settings, ebay: status(), accounts: getState('accounts', {}),
    depop: { configured: depop.ready, environment: depop.environment, setupError: depopConfigError },
    browser: sellerBrowser?.name,
    carriers: { usps: carrierRates.configured('usps'), fedex: carrierRates.configured('fedex'), error: carrierConfigError },
  };
}

function automatedEbay(key, listing) {
  return key === 'ebay' && listing.kind === 'api' && !!listing.sku && settings.autoWithdraw &&
    ebay.ready && listing.environment === ebay.environment;
}

function uniqueListing(item, key, link) {
  for (const other of getItems()) {
    const listing = other.listings[key];
    if (other.id !== item.id && listing?.remoteId === link.remoteId &&
      (listing.environment ?? 'production') === (link.environment ?? 'production')) {
      throw new InputError(`This listing is already linked to “${other.title}”.`, 409);
    }
  }
}

function canStart(item, key) {
  if (item.sales.length) throw new InputError('This item has already sold.', 409);
  if (!item.selected.includes(key)) throw new InputError('Select this marketplace on the item first.');
  if (key === 'vinted' && !item.approvedVinted) {
    throw new InputError('Confirm this item is eligible for your Vinted account in its listing details.');
  }
}

async function processRemovals(force = false, id) {
  for (const item of getItems()) {
    if (id && item.id !== id) continue;
    const listing = item.listings.ebay;
    if (listing?.status !== 'auto_remove' || !automatedEbay('ebay', listing)) continue;
    if (!force && listing.retryAfter && Date.now() < listing.retryAfter) continue;
    try {
      await ebay.withdraw(listing);
      listing.status = 'removed';
      delete listing.error;
      delete listing.retryAfter;
    } catch (error) {
      listing.error = error.message;
      listing.retryAfter = Date.now() + 5 * 60000;
    }
    saveItem(item);
  }
}

async function syncOrders() {
  if (!ebay.ready) throw new InputError('Connect eBay before checking orders.');
  const key = 'sync-' + ebay.environment;
  const report = getState(key, {});
  const to = now();
  const items = getItems().filter((item) => item.listings.ebay?.environment === ebay.environment);
  const newListing = items.some(({ listings: { ebay } }) => (ebay.listedAt ?? ebay.startedAt) >= report.cursor);
  const resumedFrom = report.cursor ? Date.parse(report.cursor) - 10 * 60000 : Date.now() - day;
  const from = new Date(Math.max(Date.now() - 80 * day,
    newListing ? Math.min(resumedFrom, Date.now() - day) : resumedFrom)).toISOString();
  const listingIds = new Map();
  const skus = new Map();
  for (const item of items) {
    const listing = item.listings.ebay;
    if (listing.remoteId) listingIds.set(listing.remoteId, item);
    if (listing.sku) skus.set(listing.sku, item);
  }
  let detected = 0;
  try {
    if (listingIds.size || skus.size) {
      for await (const orders of ebay.orderPages(from, to)) {
        for (const order of orders) {
          if (order.orderPaymentStatus !== 'PAID' || order.cancelStatus?.cancelState !== 'NONE_REQUESTED') continue;
          for (const line of order.lineItems ?? []) {
            const byListing = listingIds.get(line.legacyItemId);
            const bySku = skus.get(line.sku);
            if (byListing && bySku && byListing !== bySku) continue;
            const item = byListing ?? bySku;
            if (!item || !line.lineItemId || !order.orderId) continue;
            const listing = item.listings.ebay;
            if (listing.remoteId && line.legacyItemId && listing.remoteId !== line.legacyItemId) continue;
            const amount = line.discountedLineItemCost ?? line.lineItemCost;
            const at = new Date(order.creationDate);
            const sale = {
              id: `ebay:${ebay.environment}:${order.orderId}:${line.lineItemId}`,
              order: order.orderId, source: 'ebay', market: 'ebay',
              price: amount?.currency === 'USD' && Number.isFinite(Number(amount.value)) ? Number(amount.value) : null,
              at: Number.isFinite(at.valueOf()) ? at.toISOString() : to, recordedAt: to,
            };
            if (recordSale(item, sale, automatedEbay)) {
              if (!listing.remoteId && line.legacyItemId) {
                listing.remoteId = line.legacyItemId;
                listing.url = listingUrl(ebay.environment, line.legacyItemId);
              }
              saveItem(item);
              detected++;
            }
          }
        }
      }
    }
    setState(key, { cursor: items.length ? to : report.cursor, checkedAt: to, detected });
  } catch (error) {
    setState(key, { ...report, checkedAt: to, error: error.message });
    throw error;
  }
  return { detected };
}

function storedPhoto(id) {
  const row = queryPhoto.get(id);
  if (!row) throw new InputError('Photo not found.', 404);
  return row;
}

function downloadPhotos(id, response) {
  const item = getItem(id);
  if (!item.photos.length) throw new InputError('This item has no photos.', 404);
  const entries = [];
  let offset = 0;
  for (const [index, photo] of item.photos.entries()) {
    const bytes = storedPhoto(photo.id).bytes;
    const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/avif': 'avif',
      'image/heic': 'heic', 'image/heif': 'heif' }[photo.type];
    const name = Buffer.from(`${String(index + 1).padStart(2, '0')}-${photo.name.replace(/\.[^.]+$/, '').slice(0, 100)}.${extension}`);
    const checksum = crc32(bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 filenames. Photos are already compressed.
    header.writeUInt16LE(33, 12); // ZIP DOS date for 1980-01-01.
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    header.copy(directory, 6, 4, 28);
    directory.writeUInt32LE(offset, 42);
    entries.push({ header, name, directory, id: photo.id });
    offset += header.length + name.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(entries.reduce((size, entry) => size + entry.directory.length + entry.name.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  response.setHeader('Content-Type', 'application/zip');
  response.setHeader('Content-Disposition', `attachment; filename="shelfline-${item.id.slice(0, 8)}-photos.zip"`);
  response.setHeader('Content-Length', offset + end.readUInt32LE(12) + end.length);
  for (const { header, name, id } of entries) {
    response.write(header);
    response.write(name);
    response.write(storedPhoto(id).bytes);
  }
  for (const { directory, name } of entries) {
    response.write(directory);
    response.write(name);
  }
  response.end(end);
}

function preparePublish(item, key) {
  const adapter = publishers[key];
  if (!Object.hasOwn(publishers, key)) throw new InputError('Automatic publishing is unavailable for this marketplace.');
  const market = markets[key].name;
  canStart(item, key);
  const prior = item.listings[key];
  if (prior?.status === 'live') throw new InputError(`This item already has a live ${market} listing.`, 409);
  if (prior?.kind === 'manual' && prior.status === 'preparing') {
    throw new InputError(`Check the open ${market} form before publishing by API. Confirm it closed if you never posted it.`, 409);
  }
  if (prior?.kind === 'api' && prior.environment !== adapter.environment) {
    throw new InputError(`Switch back to the ${market} environment associated with this item.`, 409);
  }
  if (key === 'depop' && prior?.kind === 'api' && prior.status === 'removed') {
    throw new InputError('Depop requires a fresh SKU after ending this listing. Create a new inventory record to relist.', 409);
  }
  const payload = adapter.validatePublish(item, settings);
  const { price, rule } = priceFor(key, item, settings);
  return { key, prior, payload, environment: adapter.environment, price, shippingMode: rule.mode };
}

function confirmPublish(plan, selection) {
  if (selection.confirmEnvironment !== plan.environment || selection.price !== plan.price || selection.shippingMode !== plan.shippingMode) {
    throw new InputError('The marketplace environment, price or shipping method changed. Review the updated details before publishing.', 409);
  }
}

async function publishPrepared(item, plan) {
  const { key, prior, environment, payload, price } = plan;
  const listing = item.listings[key] = {
    ...(prior?.kind === 'api' ? prior : {}),
    kind: 'api', sku: 'SL-' + item.id,
    environment, status: 'publishing', error: undefined,
    startedAt: prior?.startedAt ?? now(),
  };
  saveItem(item);
  try {
    const published = key === 'ebay' ?
      await ebay.publish(item, settings, (id) => storedPhoto(id).bytes, () => saveItem(item)) :
      await depop.publish(listing.sku, payload);
    uniqueListing(item, key, { remoteId: published.remoteId, environment });
    Object.assign(listing, {
      status: 'live', listedAt: now(), postedPrice: price, error: undefined,
      ...(key === 'ebay' ? { url: listingUrl(environment, published.remoteId) } : {}),
      ...published,
    });
    saveItem(item);
  } catch (error) {
    Object.assign(listing, { status: 'publish_error', error: error.message });
    saveItem(item);
    throw error;
  }
  return item;
}

function publishPreview(item) {
  return { revision: item.revision, channels: item.selected.map((key) => {
    if (item.listings[key]?.status === 'live') return { key, listed: true };
    try {
      const { environment, price, shippingMode } = preparePublish(item, key);
      return { key, environment, price, shippingMode };
    } catch (error) {
      return { key, reason: error.message };
    }
  }) };
}

async function publishSelected(item, body) {
  if (body.revision !== item.revision) throw new InputError('This item changed. Reopen the publish review.', 409);
  const { channels } = body;
  if (!Array.isArray(channels) || !channels.length || channels.length > Object.keys(publishers).length ||
    channels.some((selection) => !selection || typeof selection.key !== 'string') ||
    new Set(channels.map(({ key }) => key)).size !== channels.length) {
    throw new InputError('Choose one or more distinct marketplaces to publish.');
  }
  const plans = channels.map((selection) => {
    const plan = preparePublish(item, selection.key);
    confirmPublish(plan, selection);
    return plan;
  });
  const results = [];
  for (const plan of plans) {
    try {
      await publishPrepared(item, plan);
      results.push({ key: plan.key, published: true });
    } catch (error) {
      results.push({ key: plan.key, published: false, error: error.message });
    }
  }
  return { item, results };
}

async function channelAction(id, key, action, body) {
  const item = getItem(id);
  if (!isMarket(key)) throw new InputError('Unknown marketplace.', 404);
  const listing = item.listings[key];
  if (action === 'publish' && Object.hasOwn(publishers, key)) {
    if (body.revision !== item.revision) throw new InputError('This item changed. Reopen the publish review.', 409);
    const plan = preparePublish(item, key);
    confirmPublish(plan, body);
    return publishPrepared(item, plan);
  }
  if (action === 'open') {
    if (!listing) throw new InputError('This marketplace has no listing to open.', 404);
    await openSellerBrowser(sellerBrowser, storage, listing.url ?? markets[key].manage);
    return { opened: true };
  }
  if (action === 'prepare' || action === 'open_form') {
    canStart(item, key);
    if (listing && !['preparing', 'removed'].includes(listing.status)) throw new InputError('Review the existing listing first.', 409);
    if (listing?.kind === 'api') throw new InputError('Use the existing eBay API listing record.', 409);
    item.listings[key] = { kind: 'manual', status: 'preparing', startedAt: now() };
    if (action === 'open_form') {
      saveItem(item);
      await openSellerBrowser(sellerBrowser, storage, markets[key].create);
      return item;
    }
  } else if (action === 'link') {
    if (listing?.kind === 'api' || listing?.status === 'sold') throw new InputError('This listing is already tracked.', 409);
    const link = listingLink(key, body.url);
    uniqueListing(item, key, link);
    const { price } = priceFor(key, item, settings);
    item.listings[key] = { kind: 'manual', ...link, status: item.sales.length ? 'remove' : 'live', listedAt: now(), postedPrice: price };
    if (!item.selected.includes(key)) item.selected.push(key);
  } else if (action === 'removed') {
    if (!listing || !['live', 'remove', 'auto_remove', 'preparing', 'publish_error', 'publishing'].includes(listing.status)) {
      throw new InputError('There is no open listing to close.', 409);
    }
    listing.status = 'removed';
    listing.error = undefined;
  } else if (action === 'retry' && key === 'ebay') {
    if (listing?.status !== 'auto_remove' || !automatedEbay(key, listing)) {
      throw new InputError('eBay removal requires its original connection and automatic withdrawal enabled in Settings.');
    }
    await processRemovals(true, id);
    return getItem(id);
  } else {
    throw new InputError('Unknown listing action.', 404);
  }
  return saveItem(item);
}

function magicMatches(bytes, type) {
  const tag = (from, to) => bytes.toString('ascii', from, to);
  if (type === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (type === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === 'image/webp') return tag(0, 4) === 'RIFF' && tag(8, 12) === 'WEBP';
  return bytes.length > 12 && tag(4, 8) === 'ftyp' && /avif|avis|hei[cfmsvx]|mif1|msf1/.test(tag(8, 64));
}

function addPhoto(item, name, type, bytes) {
  if (item.photos.length >= 24) throw new InputError('Use up to 24 photos per item.');
  if (!allowedTypes.includes(type) || !magicMatches(bytes, type)) {
    throw new InputError('Upload a JPEG, PNG, WebP, AVIF, or HEIC photo.');
  }
  const photo = {
    id: randomUUID(), type,
    name: text(name, 150).replace(/[^\p{L}\p{N} ._()-]/gu, '_') || 'photo',
  };
  transaction(() => {
    writePhoto.run(photo.id, item.id, photo.name, type, bytes);
    item.photos.push(photo);
    saveItem(item);
  });
  return item;
}

async function readBody(request, limit) {
  const buffers = [];
  let length = 0;
  for await (const buffer of request.iterator({ destroyOnReturn: false })) {
    length += buffer.length;
    if (length > limit) {
      request.resume();
      throw new InputError('Upload is larger than allowed.', 413);
    }
    buffers.push(buffer);
  }
  return Buffer.concat(buffers);
}

async function jsonBody(request) {
  const bytes = await readBody(request, 200 * 1024);
  if (!bytes.length) return {};
  try {
    const body = JSON.parse(bytes.toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new InputError('Expected a JSON object.');
  }
}

const staticFiles = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ['/marketplaces.mjs', ['marketplaces.mjs', 'text/javascript']],
  ['/shipping.mjs', ['shipping.mjs', 'text/javascript']],
  ['/styles.css', ['styles.css', 'text/css']],
].map(([url, [file, type]]) => [url, { payload: readFileSync(join(root, 'public', file)), type }]));

async function api(request, url) {
  const method = request.method;
  const path = url.pathname;
  if (method === 'GET' && path === '/api/dashboard') return dashboard();
  if (method === 'GET' && path === '/api/depop/shop') return depop.shop();
  if (method === 'POST' && path === '/api/shipping/quote') return carrierRates.quote(await jsonBody(request));
  const accountAction = path.match(/^\/api\/accounts\/(\w+)\/(open|verify)$/);
  if (method === 'POST' && accountAction) {
    const [, key, action] = accountAction;
    if (!isMarket(key)) throw new InputError('Unknown marketplace.', 404);
    const accounts = getState('accounts', {});
    const entry = accounts[key] ?? {};
    if (action === 'open') {
      const market = markets[key];
      await openSellerBrowser(sellerBrowser, storage, market.signIn ?? market.manage);
      entry.openedAt = now();
    } else {
      const { verified } = await jsonBody(request);
      entry.verifiedAt = verified === true ? now() : null;
    }
    accounts[key] = entry;
    setState('accounts', accounts);
    return accounts;
  }
  if (method === 'GET' && path === '/api/ebay/setup') return ebay.settings();
  if (method === 'GET' && path === '/api/ebay/categories') {
    const q = text(url.searchParams.get('q'), 100);
    if (!q) throw new InputError('Enter a few words for the category search.');
    return ebay.categories(q);
  }
  if (method === 'GET' && path === '/api/ebay/aspects') {
    const category = text(url.searchParams.get('category'), 12);
    if (!/^\d+$/.test(category)) throw new InputError('Enter the numeric eBay category ID first.');
    return ebay.aspects(category);
  }
  if (method === 'POST' && path === '/api/ebay/sync') {
    const result = await syncOrders();
    await processRemovals(true);
    return result;
  }
  if (method === 'PUT' && path === '/api/settings') {
    settings = cleanSettings(await jsonBody(request));
    setState('settings', settings);
    return settings;
  }
  if (method === 'POST' && path === '/api/items') return saveItem(cleanDraft(await jsonBody(request)));
  const match = path.match(/^\/api\/items\/([a-f0-9-]+)(?:\/(.*))?$/);
  if (!match) throw new InputError('Not found.', 404);
  const [, id, route] = match;
  if (!route && method === 'GET') return getItem(id);
  if (route === 'publish' && method === 'GET') return publishPreview(getItem(id));
  if (route === 'publish' && method === 'POST') return publishSelected(getItem(id), await jsonBody(request));
  if (!route && method === 'PUT') return saveItem(cleanDraft(await jsonBody(request), getItem(id)));
  if (route === 'sales' && method === 'POST') {
    const sale = saleFromInput(await jsonBody(request));
    const item = getItem(id);
    if (!recordSale(item, sale, automatedEbay)) throw new InputError('This sale is already recorded.', 409);
    saveItem(item);
    if (item.listings.ebay?.status === 'auto_remove') {
      setImmediate(() => serialize(() => processRemovals(true, id)).catch((error) => console.error(error.message)));
    }
    return item;
  }
  if (route === 'photos' && method === 'POST') {
    const bytes = await readBody(request, imageLimit);
    return addPhoto(getItem(id), url.searchParams.get('name'), request.headers['content-type'], bytes);
  }
  const photoAction = route?.match(/^photos\/([a-f0-9-]+)\/(cover|remove)$/);
  if (photoAction && method === 'POST') {
    const [, photo, action] = photoAction;
    const { revision } = await jsonBody(request);
    const item = getItem(id);
    if (item.revision !== revision) throw new InputError('This item changed. Reopen it before editing photos.', 409);
    const index = item.photos.findIndex(({ id: photoId }) => photo === photoId);
    if (index < 0) throw new InputError('Photo not found.', 404);
    return transaction(() => {
      const [entry] = item.photos.splice(index, 1);
      if (action === 'cover') item.photos.unshift(entry);
      else deletePhoto.run(photo);
      return saveItem(item);
    });
  }
  const listingAction = route?.match(/^listing\/(\w+)\/(\w+)$/);
  if (listingAction && method === 'POST') {
    return channelAction(id, listingAction[1], listingAction[2], await jsonBody(request));
  }
  throw new InputError('Not found.', 404);
}

const server = createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    if (request.headers.host !== new URL(origin).host ||
      (desktopToken && request.headers['x-shelfline-desktop'] !== desktopToken)) {
      throw new InputError('Open Shelfline directly to access this workspace.', 403);
    }
    const url = new URL(request.url, origin);
    if (url.origin !== origin) throw new InputError('Invalid local request.', 403);
    if (request.method !== 'GET' && (
      request.headers['x-shelfline'] !== 'local' || (request.headers.origin && request.headers.origin !== origin)
    )) throw new InputError('Open Shelfline directly to make changes.', 403);
    const file = request.method === 'GET' && staticFiles.get(url.pathname);
    if (file) {
      response.setHeader('Content-Type', file.type + '; charset=utf-8');
      response.end(file.payload);
      return;
    }
    response.setHeader('Cache-Control', 'no-store');
    const archive = request.method === 'GET' && url.pathname.match(/^\/api\/items\/([a-f0-9-]+)\/photos\.zip$/);
    if (archive) {
      downloadPhotos(archive[1], response);
      return;
    }
    const photo = request.method === 'GET' && url.pathname.match(/^\/photos\/([a-f0-9-]+)$/);
    if (photo) {
      const row = storedPhoto(photo[1]);
      if (url.searchParams.has('download')) response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`);
      response.setHeader('Content-Type', row.type);
      response.setHeader('Content-Length', row.bytes.length);
      response.end(row.bytes);
      return;
    }
    const isRead = (request.method === 'GET' && !url.pathname.startsWith('/api/ebay/')) || url.pathname === '/api/shipping/quote';
    const result = isRead ? await api(request, url) : await serialize(() => api(request, url));
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.end(JSON.stringify(result));
  } catch (error) {
    const statusCode = error.status ?? 500;
    if (statusCode === 500) console.error(error);
    response.statusCode = statusCode;
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.end(JSON.stringify({ error: statusCode === 500 ? 'Shelfline could not complete this action. Check the server window.' : error.message }));
  }
});

function background() {
  if (!ebay.ready || backgroundQueued || (!settings.poll && !settings.autoWithdraw)) return;
  backgroundQueued = true;
  serialize(async () => {
    if (settings.poll) await syncOrders().catch((error) => console.error('eBay orders:', error.message));
    await processRemovals();
  }).catch((error) => console.error(error.message)).finally(() => { backgroundQueued = false; });
}

function openBrowser() {
  if (process.platform === 'win32') {
    if (sellerBrowser) {
      openSellerBrowser(sellerBrowser, storage, origin).catch((error) => console.log(error.message + ' Open ' + origin + ' in your browser.'));
      return;
    }
    const launch = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', origin], { detached: true, stdio: 'ignore', windowsHide: true });
    launch.on('error', () => console.log('Open ' + origin + ' in your browser.'));
    launch.unref();
  }
}

let timer;
export const ready = new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, host, () => {
    origin = `http://${host}:${server.address().port}`;
    timer = setInterval(background, pollInterval);
    timer.unref();
    background();
    resolve(origin);
  });
});

export async function stop() {
  clearInterval(timer);
  await new Promise((done) => server.close(done));
  await work;
  db.close();
}

if (!desktopToken) {
  try {
    console.log('Shelfline is running at ' + await ready);
    console.log('Inventory database: ' + join(storage, 'shelfline.sqlite'));
    if (configError) console.log(configError);
    if (process.argv.includes('--open')) openBrowser();
  } catch (error) {
    db.close();
    if (error.code === 'EADDRINUSE' && process.argv.includes('--open')) openBrowser();
    else {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
