import { randomUUID } from 'node:crypto';
import { categories, conditions, markets, modes } from './public/marketplaces.mjs';
import { activeEstimate, parcelSignature, services, shippingSources } from './public/shipping.mjs';

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const now = () => new Date().toISOString();
export const text = (value, max = 160) => typeof value === 'string' ? value.trim().slice(0, max) : '';
export const isMarket = (key) => Object.hasOwn(markets, key);
const isSet = (value) => value !== '' && value !== undefined && value !== null;

function numeric(value, field, min, max) {
  if (!isSet(value)) return 0;
  const number = (typeof value === 'string' || typeof value === 'number') ? Number(value) : NaN;
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new InputError(`${field} must be between ${min} and ${max}.`);
  }
  return Math.round(number * 100) / 100;
}

const amount = (value, field, max = 10000) => numeric(value, field, 0, max);
export const zipCode = (value) => /^\d{5}$/.test(text(value)) ? text(value) : '';

export function defaults() {
  return {
    selected: ['ebay', 'poshmark', 'mercari', 'depop'],
    rules: Object.fromEntries(Object.entries(markets).map(([key, market]) => [key, { ...market.rule }])),
    parcels: [
      { name: 'USPS · Small mailer', service: 'usps-ground', weight: 8, length: 10, width: 8, height: 1 },
      { name: 'USPS · Clothing mailer', service: 'usps-ground', weight: 12, length: 12, width: 10, height: 2 },
      { name: 'FedEx · Shoe box', service: 'fedex-home', weight: 36, length: 14, width: 10, height: 6 },
      { name: 'FedEx · Medium box', service: 'fedex-home', weight: 64, length: 16, width: 12, height: 8 },
    ],
    originZip: '', estimateZip: '',
    poll: false,
    autoWithdraw: false,
  };
}

function selections(value) {
  return Array.isArray(value) ? [...new Set(value.filter(isMarket))] : [];
}

function cleanRule(raw, includePricing) {
  const result = {};
  if (Object.hasOwn(modes, raw.mode)) result.mode = raw.mode;
  if (Object.hasOwn(shippingSources, raw.source)) result.source = raw.source;
  for (const [key, label] of [['seller', 'Seller shipping'], ['buyer', 'Buyer shipping']]) {
    if (isSet(raw[key])) result[key] = amount(raw[key], label, 1000);
  }
  if (!includePricing) return result;
  result.rate = numeric(raw.rate, 'Fee rate', 0, 50);
  result.fixed = amount(raw.fixed, 'Fixed fee', 100);
  result.tax = numeric(raw.tax, 'Estimated tax rate', 0, 20);
  result.markup = numeric(raw.markup, 'Percentage adjustment', -100, 200);
  result.extra = numeric(raw.extra, 'Dollar adjustment', -1000, 1000);
  result.feeShipping = raw.feeShipping === true;
  return result;
}

export function cleanParcel(raw = {}) {
  const parcel = {
    weight: amount(raw.weight, 'Packed weight', 2400),
    length: amount(raw.length, 'Length', 150),
    width: amount(raw.width, 'Width', 150),
    height: amount(raw.height, 'Height', 150),
    service: Object.hasOwn(services, raw.service) ? raw.service : '',
  };
  const estimate = raw.estimate;
  if (estimate && isSet(estimate.amount) && estimate.signature === parcelSignature(parcel)) {
    parcel.estimate = {
      amount: amount(estimate.amount, 'Shipping estimate', 1000),
      signature: estimate.signature,
      source: ['manual', 'preset', 'usps-retail', 'fedex-account', 'fedex-list'].includes(estimate.source)
        ? estimate.source : 'manual',
      destinationZip: zipCode(estimate.destinationZip),
      originZip: zipCode(estimate.originZip),
      at: /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(text(estimate.at, 40)) ? estimate.at : '',
    };
    if (!activeEstimate(parcel)) delete parcel.estimate;
  }
  return parcel;
}

export function cleanSettings(raw) {
  return {
    selected: selections(raw.selected),
    rules: Object.fromEntries(Object.entries(markets).map(([key, market]) => [
      key, { ...market.rule, ...cleanRule(raw.rules?.[key] ?? market.rule, true) },
    ])),
    parcels: Array.isArray(raw.parcels) ? raw.parcels.slice(0, 12).map((parcel) => ({
      name: text(parcel?.name, 40), ...cleanParcel(parcel ?? {}),
      budget: isSet(parcel?.budget) ? amount(parcel.budget, 'Preset shipping estimate', 1000) : null,
    })).filter((parcel) => parcel.name) : [],
    originZip: zipCode(raw.originZip),
    estimateZip: zipCode(raw.estimateZip),
    poll: raw.poll === true,
    autoWithdraw: raw.autoWithdraw === true,
  };
}

function cleanChannel(raw = {}) {
  const categoryId = text(raw.categoryId, 12);
  return {
    title: text(raw.title, 160), description: text(raw.description, 4000), category: text(raw.category, 120),
    brand: text(raw.brand, 120), size: text(raw.size, 80), color: text(raw.color, 80),
    condition: Object.hasOwn(conditions, raw.condition) ? raw.condition : '',
    conditionNotes: text(raw.conditionNotes, 1000),
    price: isSet(raw.price) ? amount(raw.price, 'Marketplace price') : null,
    shipping: cleanRule(raw.shipping ?? {}, false), note: text(raw.note, 500),
    categoryId: /^\d+$/.test(categoryId) ? categoryId : '',
    aspects: text(raw.aspects, 4000),
    policyId: /^\d+$/.test(text(raw.policyId, 32)) ? text(raw.policyId, 32) : '',
  };
}

function cleanDepop(raw = {}) {
  const numericId = (key) => /^\d{1,12}$/.test(text(raw[key], 13)) ? text(raw[key], 12) : '';
  return {
    department: text(raw.department, 30), productType: text(raw.productType, 100),
    condition: ['brand_new', 'used_like_new', 'used_excellent', 'used_good', 'used_fair'].includes(raw.condition) ? raw.condition : '',
    parcelSize: text(raw.parcelSize, 50), sizeSetId: numericId('sizeSetId'), sizeId: numericId('sizeId'),
    photoUrls: text(raw.photoUrls, 4000),
  };
}

export function safeLink(value) {
  try {
    const url = new URL(text(value, 2000));
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port) return url;
  } catch {
    return null;
  }
  return null;
}

function underHost(url, hosts) {
  return hosts.some((host) => url.hostname === host || url.hostname.endsWith('.' + host));
}

export function listingLink(key, value) {
  const url = safeLink(value);
  if (!url || !underHost(url, markets[key].hosts)) {
    throw new InputError(`Paste a full HTTPS listing link for ${markets[key].name}.`);
  }
  url.hash = '';
  const ebayId = key === 'ebay' ? url.pathname.match(/\/itm\/(?:[^/]+\/)?(\d{8,})(?:\/|$)/)?.[1] : null;
  const identifier = {
    ebay: ebayId,
    poshmark: url.pathname.match(/^\/listing\/(?:[^/]*-)?([a-f\d]{24})\/?$/i)?.[1],
    mercari: url.pathname.match(/\/item\/(m\d+)\/?$/)?.[1],
    facebook: url.pathname.match(/\/marketplace\/item\/(\d+)\/?$/)?.[1],
    vinted: url.pathname.match(/\/items\/(\d+)(?:-|\/|$)/)?.[1],
    depop: url.pathname.match(/\/products\/([^/]+)\/?$/i)?.[1],
  }[key];
  if (!identifier) {
    throw new InputError(`Paste the public item page for ${markets[key].name}, using its full listing URL.`);
  }
  url.search = '';
  return {
    url: url.href, remoteId: identifier.toLowerCase(),
    environment: ebayId ? (url.hostname.endsWith('.sandbox.ebay.com') || url.hostname === 'sandbox.ebay.com' ? 'sandbox' : 'production') : undefined,
  };
}

export function cleanDraft(raw, older) {
  if (older && raw.revision !== older.revision) {
    throw new InputError('This item changed in another tab or during a sale check. Reopen it to get the latest version.', 409);
  }
  const title = text(raw.title);
  if (!title) throw new InputError('Enter an item title.');
  const timestamp = now();
  const draft = older ?? {
    id: randomUUID(), createdAt: timestamp, photos: [], listings: {}, sales: [],
  };
  const comps = Array.isArray(raw.comps) ? raw.comps.slice(0, 150).map((entry) => ({
    market: isMarket(entry.market) ? entry.market : 'other',
    price: amount(entry.price, 'Comparable sale price'),
    url: safeLink(entry.url)?.href ?? '',
    soldOn: /^\d{4}-\d{2}-\d{2}$/.test(text(entry.soldOn, 10)) ? entry.soldOn : '',
  })).filter(({ price }) => price > 0) : [];
  return {
    ...draft, title, description: text(raw.description, 4000), brand: text(raw.brand, 100),
    size: text(raw.size, 80), color: text(raw.color, 80), specifics: text(raw.specifics, 4000),
    category: categories.includes(raw.category) ? raw.category : '',
    condition: Object.hasOwn(conditions, raw.condition) ? raw.condition : '',
    base: amount(raw.base, 'Base price or target proceeds'), cost: amount(raw.cost, 'Item cost'),
    priceMode: raw.priceMode === 'net' ? 'net' : 'base',
    parcel: cleanParcel(raw.parcel ?? {}), selected: selections(raw.selected), comps,
    approvedVinted: raw.approvedVinted === true,
    channels: Object.fromEntries(Object.keys(markets).map((key) => [key, {
      ...cleanChannel(raw.channels?.[key] ?? {}),
      ...(key === 'depop' ? { depop: cleanDepop(raw.channels?.depop?.depop ?? {}) } : {}),
    }])),
    updatedAt: timestamp,
  };
}

export function saleFromInput(raw) {
  if (!isMarket(raw.market) && raw.market !== 'other') throw new InputError('Choose where the item sold.');
  return {
    id: randomUUID(), market: raw.market, at: now(), recordedAt: now(), source: 'manual',
    order: text(raw.order, 150), price: isSet(raw.price) ? amount(raw.price, 'Sold price') : null,
  };
}

export function recordSale(item, sale, canWithdraw) {
  if (item.sales.some((entry) => entry.id === sale.id)) return false;
  const existingManual = sale.source === 'ebay' && item.sales.find((entry) =>
    entry.market === 'ebay' && entry.source === 'manual' && (!entry.order || entry.order === sale.order));
  if (existingManual) {
    Object.assign(existingManual, {
      id: sale.id, order: sale.order, source: 'ebay', at: sale.at, price: sale.price ?? existingManual.price,
    });
    return true;
  }
  if (sale.source === 'manual' && item.sales.some((entry) => entry.market === sale.market
    && (!sale.order || !entry.order || sale.order === entry.order))) return false;
  item.sales.push(sale);
  item.sales.sort((a, b) => a.at.localeCompare(b.at));
  for (const [key, listing] of Object.entries(item.listings)) {
    if (key === sale.market) {
      listing.status = 'sold';
      delete listing.error;
      continue;
    }
    if (['live', 'preparing', 'publishing', 'publish_error'].includes(listing.status)) {
      listing.status = canWithdraw(key, listing) ? 'auto_remove' : 'remove';
      delete listing.error;
    }
  }
  return true;
}
