import { readFile } from 'node:fs/promises';
import { InputError } from './model.mjs';
import { priceFor, titleFor } from './public/marketplaces.mjs';

export const scopes = [
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.account.readonly',
];
const generalScope = 'https://api.ebay.com/oauth/api_scope';
const inventory = '/sell/inventory/v1';
const media = '/commerce/media/v1_beta';
const marketplace = 'EBAY_US';
const encode = encodeURIComponent;

class EbayError extends Error {
  constructor(response, data) {
    const details = data?.errors?.map(({ errorId, message, longMessage }) =>
      [errorId, longMessage || message].filter(Boolean).join(' ')).join(' · ');
    super(`eBay (${response.status}). ${details || data?.error_description || data?.error || response.statusText}`);
    this.status = 502;
    this.remoteStatus = response.status;
    this.codes = data?.errors?.map(({ errorId }) => Number(errorId)) ?? [];
  }
}

export const ebayOrigin = (env) => env === 'sandbox' ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
export const listingUrl = (env, id) => `https://www.${env === 'sandbox' ? 'sandbox.' : ''}ebay.com/itm/${encode(id)}`;

export function consentUrl(config, state) {
  if (!config.clientId || !config.ruName) throw new InputError('Set clientId and ruName in ebay.local.json first.');
  const host = config.environment === 'sandbox' ? 'auth.sandbox.ebay.com' : 'auth.ebay.com';
  return `https://${host}/oauth2/authorize?` + new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.ruName, response_type: 'code',
    scope: scopes.join(' '), state,
  });
}

export async function loadEbayConfig(path) {
  try {
    const config = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
    if (!['sandbox', 'production'].includes(config.environment)) throw new Error('Choose sandbox or production in ebay.local.json.');
    return config;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(error instanceof SyntaxError ? 'ebay.local.json contains invalid JSON.' : error.message);
  }
}

export class Ebay {
  constructor(config, request = fetch) {
    this.config = config;
    this.request = request;
    this.environment = config?.environment;
    this.origin = ebayOrigin(this.environment);
    this.tokens = new Map();
  }

  get ready() {
    const config = this.config;
    return Boolean(config?.accessToken || (config?.refreshToken && config?.clientId && config?.clientSecret));
  }

  async send(url, options) {
    let response;
    let body;
    try {
      response = await this.request(url, { ...options, signal: AbortSignal.timeout(30000), redirect: 'error' });
      body = await response.text();
    } catch {
      throw new InputError('The eBay request did not complete. Check your connection and retry from the same item.', 502);
    }
    let data;
    try {
      data = body ? JSON.parse(body) : {};
    } catch {
      data = {};
    }
    if (!response.ok) throw new EbayError(response, data);
    if (body && !Object.keys(data).length && body.trim() !== '{}') {
      throw new InputError('eBay returned an unexpected response. Retry from the same item.', 502);
    }
    return { data, headers: response.headers };
  }

  async grant(fields) {
    const config = this.config;
    if (!config?.clientId || !config.clientSecret) throw new InputError('Set the eBay client ID and secret first.');
    const { data } = await this.send(this.origin + '/identity/v1/oauth2/token', {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields),
    });
    return data;
  }

  async token(kind) {
    const cached = this.tokens.get(kind);
    if (cached && cached.expires > Date.now()) return cached.value;
    if (kind === 'user' && this.config?.accessToken && !this.config.refreshToken) return this.config.accessToken;
    if (kind === 'user' && !this.ready) throw new InputError('Connect your eBay developer account first. See Settings.');
    const response = await this.grant(kind === 'application' ? {
      grant_type: 'client_credentials', scope: generalScope,
    } : {
      grant_type: 'refresh_token', refresh_token: this.config.refreshToken, scope: scopes.join(' '),
    });
    if (!response.access_token) throw new InputError('eBay did not issue an access token.', 502);
    this.tokens.set(kind, { value: response.access_token, expires: Date.now() + (response.expires_in - 60) * 1000 });
    return response.access_token;
  }

  async call(path, { method = 'GET', body, kind = 'user', origin = this.origin } = {}) {
    const headers = {
      Authorization: 'Bearer ' + await this.token(kind),
      'Content-Language': 'en-US', 'Accept-Language': 'en-US',
      'X-EBAY-C-MARKETPLACE-ID': marketplace,
    };
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    return this.send(origin + path, { method, headers, body });
  }

  async offers(sku) {
    const params = new URLSearchParams({ sku, marketplace_id: marketplace, format: 'FIXED_PRICE' });
    try {
      const { data } = await this.call(`${inventory}/offer?${params}`);
      return (data.offers ?? []).filter((offer) => offer.marketplaceId === marketplace && offer.format === 'FIXED_PRICE');
    } catch (error) {
      if (error.remoteStatus === 404 || (error.remoteStatus === 400 && error.codes.includes(25713))) return [];
      throw error;
    }
  }

  async findOffer(sku) {
    const offers = await this.offers(sku);
    if (offers.length > 1) throw new InputError('Multiple eBay offers use this SKU. Review them in Seller Hub.', 409);
    return offers[0];
  }

  async getOffer(offerId) {
    const { data } = await this.call(`${inventory}/offer/${encode(offerId)}`);
    return data;
  }

  async createLocation(postalCode) {
    if (!/^\d{5}$/.test(postalCode)) throw new InputError('Enter a five-digit U.S. shipping ZIP code.');
    const key = this.config.merchantLocationKey || 'shelfline';
    await this.call(`${inventory}/location/${encode(key)}`, {
      method: 'POST',
      body: {
        name: 'Shelfline shipping location',
        merchantLocationStatus: 'ENABLED',
        locationTypes: ['WAREHOUSE'],
        location: { address: { country: 'US', postalCode } },
      },
    });
    return key;
  }

  async upload(photo, content) {
    const origin = 'https://apim.ebay.com';
    const image = new FormData();
    image.append('image', new Blob([content], { type: photo.type }), photo.name);
    const { data, headers } = await this.call(`${media}/image/create_image_from_file`, {
      method: 'POST', body: image, origin,
    });
    if (data.imageUrl) return data.imageUrl;
    const location = headers.get('location');
    const id = location?.match(/\/image\/([\w-]+)$/)?.[1];
    if (id) {
      const result = await this.call(`${media}/image/${id}`, { origin });
      if (result.data.imageUrl) return result.data.imageUrl;
    }
    throw new InputError('eBay uploaded a photo but did not return its listing URL. Retry publishing.', 502);
  }

  async settings() {
    const { data: locations } = await this.call(`${inventory}/location?limit=100`);
    const policies = {};
    for (const type of ['fulfillment', 'payment', 'return']) {
      const { data } = await this.call(`/sell/account/v1/${type}_policy?marketplace_id=${marketplace}`);
      policies[type] = (data[`${type}Policies`] ?? []).map((policy) => ({
        id: policy[`${type}PolicyId`], name: policy.name,
        shipping: policy.shippingOptions?.map((option) => ({
          type: option.optionType,
          services: option.shippingServices?.map(({ freeShipping, shippingServiceCode, shippingCost }) => ({
            freeShipping, shippingServiceCode, cost: shippingCost?.value,
          })),
        })),
      }));
    }
    return { policies, locations: (locations.locations ?? []).map(({ merchantLocationKey, name, merchantLocationStatus }) =>
      ({ key: merchantLocationKey, name, status: merchantLocationStatus })) };
  }

  async tree() {
    if (this.categoryTreeId) return this.categoryTreeId;
    const prefix = '/commerce/taxonomy/v1';
    const { data } = await this.call(`${prefix}/get_default_category_tree_id?marketplace_id=${marketplace}`,
      { kind: 'application' });
    this.categoryTreeId = data.categoryTreeId;
    return this.categoryTreeId;
  }

  async categories(query) {
    const id = await this.tree();
    const { data } = await this.call(`/commerce/taxonomy/v1/category_tree/${encode(id)}/get_category_suggestions?q=${encode(query)}`,
      { kind: 'application' });
    return (data.categorySuggestions ?? []).slice(0, 12).map(({ category, categoryTreeNodeAncestors }) => ({
      id: category.categoryId,
      label: [...(categoryTreeNodeAncestors ?? [])].reverse().map(({ categoryName }) => categoryName)
        .concat(category.categoryName).join(' / '),
    }));
  }

  async aspects(categoryId) {
    const id = await this.tree();
    const { data } = await this.call(`/commerce/taxonomy/v1/category_tree/${encode(id)}/get_item_aspects_for_category?category_id=${encode(categoryId)}`,
      { kind: 'application' });
    return (data.aspects ?? []).map(({ localizedAspectName: name, aspectConstraint, aspectValues }) => ({
      name, required: aspectConstraint.aspectRequired, selection: aspectConstraint.aspectMode === 'SELECTION_ONLY',
      values: (aspectValues ?? []).slice(0, 120).map(({ localizedValue }) => localizedValue),
    }));
  }

  validatePublish(item, settings) {
    if (!this.ready) throw new InputError('Connect eBay in Settings before publishing by API.');
    const config = this.config;
    const channel = item.channels.ebay;
    const { price, rule } = priceFor('ebay', item, settings);
    const policyId = channel.policyId || config.fulfillmentPolicyId;
    if (!policyId || !config.paymentPolicyId || !config.returnPolicyId || !config.merchantLocationKey) {
      throw new InputError('Set the eBay shipping, payment and return policy IDs and inventory location in ebay.local.json.');
    }
    if (!['free', 'separate', 'pickup'].includes(rule.mode)) {
      throw new InputError('Select free shipping, buyer-paid shipping, or pickup for eBay.');
    }
    if (!channel.categoryId || !(channel.condition || item.condition)) {
      throw new InputError('Enter the eBay category ID and item condition in the eBay listing details.');
    }
    if (!(channel.description || item.description) || !price || !item.photos.length) {
      throw new InputError('Add a description, at least one photo, and a positive eBay price.');
    }
    if (this.environment === 'sandbox' && !config.sandboxImageUrls?.some(validImageUrl)) {
      throw new InputError('Set a publicly reachable test image URL in sandboxImageUrls in ebay.local.json.');
    }
  }

  async publish(item, settings, readPhoto, checkpoint) {
    const listing = item.listings.ebay;
    let offer = listing.offerId ? await this.getOffer(listing.offerId) : await this.findOffer(listing.sku);
    if (offer && offer.sku !== listing.sku) throw new InputError('The eBay offer does not belong to this item.', 409);
    if (offer?.status === 'PUBLISHED') {
      if (!offer.listing?.listingId) throw new InputError('eBay has published the offer but the listing ID is not ready yet. Retry publishing.', 502);
      if (['ENDED', 'EBAY_ENDED', 'INACTIVE'].includes(offer.listing.listingStatus)) {
        throw new InputError('eBay reports that the offer’s listing has already ended. Check your eBay orders and Seller Hub.', 409);
      }
      return { offerId: offer.offerId, remoteId: offer.listing.listingId };
    }
    const channel = item.channels.ebay;
    const { price, rule } = priceFor('ebay', item, settings);
    const fulfillmentPolicyId = channel.policyId || this.config.fulfillmentPolicyId;
    if (rule.mode === 'free' || rule.mode === 'pickup') {
      const { data: policy } = await this.call(`/sell/account/v1/fulfillment_policy/${encode(fulfillmentPolicyId)}`);
      const freeService = policy.shippingOptions?.filter(({ optionType }) => optionType === 'DOMESTIC')
        .some(({ shippingServices }) => shippingServices?.some(({ freeShipping, shippingCost }) =>
          freeShipping === true || (shippingCost?.value != null && Number(shippingCost.value) === 0)));
      if (rule.mode === 'free' && !freeService) {
        throw new InputError('The selected eBay shipping policy has no free domestic service. Choose a free-shipping policy or change the draft’s shipping method.');
      }
      if (rule.mode === 'pickup' && !policy.localPickup) {
        throw new InputError('The selected eBay shipping policy does not offer local pickup.');
      }
    }
    const description = escapeHtml(channel.description || item.description).replace(/\r?\n/g, '<br>');
    const imageUrls = [];
    if (this.environment === 'sandbox') {
      imageUrls.push(...this.config.sandboxImageUrls.filter(validImageUrl).slice(0, 24));
    } else {
      for (const photo of item.photos) {
        const cached = listing.uploads?.[photo.id];
        if (cached && Date.now() - cached.at < 7 * 86400000) {
          imageUrls.push(cached.url);
          continue;
        }
        const url = await this.upload(photo, readPhoto(photo.id));
        (listing.uploads ??= {})[photo.id] = { url, at: Date.now() };
        checkpoint();
        imageUrls.push(url);
      }
    }
    const aspects = buildAspects(item, channel);
    const product = { title: titleFor('ebay', item), description, imageUrls, aspects };
    const packageWeightAndSize = {};
    const parcel = item.parcel;
    if (parcel.weight > 0) packageWeightAndSize.weight = { value: parcel.weight, unit: 'OUNCE' };
    if (parcel.length && parcel.width && parcel.height) {
      packageWeightAndSize.dimensions = { length: parcel.length, width: parcel.width, height: parcel.height, unit: 'INCH' };
    }
    await this.call(`${inventory}/inventory_item/${encode(listing.sku)}`, {
      method: 'PUT',
      body: {
        availability: { shipToLocationAvailability: { quantity: 1 } },
        condition: channel.condition || item.condition, product,
        ...(channel.conditionNotes ? { conditionDescription: channel.conditionNotes } : {}),
        ...(Object.keys(packageWeightAndSize).length ? { packageWeightAndSize } : {}),
      },
    });
    const terms = {
      availableQuantity: 1, categoryId: channel.categoryId, listingDescription: description, listingDuration: 'GTC',
      merchantLocationKey: this.config.merchantLocationKey, includeCatalogProductDetails: false,
      listingPolicies: {
        fulfillmentPolicyId,
        paymentPolicyId: this.config.paymentPolicyId, returnPolicyId: this.config.returnPolicyId,
      },
      pricingSummary: { price: { currency: 'USD', value: price.toFixed(2) } },
    };
    if (!offer) {
      const { data } = await this.call(`${inventory}/offer`, {
        method: 'POST', body: { ...terms, sku: listing.sku, marketplaceId: marketplace, format: 'FIXED_PRICE' },
      });
      offer = data;
    } else {
      await this.call(`${inventory}/offer/${encode(offer.offerId)}`, {
        method: 'PUT', body: terms,
      });
    }
    if (!offer.offerId) throw new InputError('eBay did not return an offer ID. Retry publishing from this item.', 502);
    listing.offerId = offer.offerId;
    checkpoint();
    const { data } = await this.call(`${inventory}/offer/${encode(offer.offerId)}/publish`, { method: 'POST' });
    if (!data.listingId) throw new InputError('eBay did not return the listing ID. Retry from this item to check its status.', 502);
    return { offerId: offer.offerId, remoteId: data.listingId };
  }

  async withdraw(listing) {
    const offer = listing.offerId ? await this.getOffer(listing.offerId) : await this.findOffer(listing.sku);
    if (!offer) return;
    if (offer.sku !== listing.sku) throw new InputError('The eBay offer does not belong to this item.', 409);
    if (offer.status === 'UNPUBLISHED' || ['ENDED', 'EBAY_ENDED', 'NOT_LISTED'].includes(offer.listing?.listingStatus)) return;
    if (offer.status !== 'PUBLISHED') throw new InputError('eBay returned an unknown offer status. Verify the listing in Seller Hub.', 502);
    await this.call(`${inventory}/offer/${encode(offer.offerId)}/withdraw`, { method: 'POST' });
  }

  async *orderPages(from, to) {
    const path = '/sell/fulfillment/v1/order';
    for (let offset = 0; ; offset += 200) {
      const fields = new URLSearchParams({ filter: `lastmodifieddate:[${from}..${to}]`, limit: '200', offset: String(offset) });
      const { data } = await this.call(`${path}?${fields}`);
      if (!Array.isArray(data.orders) && data.total !== 0) {
        throw new InputError('eBay returned an unexpected orders response. The next check will retry.', 502);
      }
      yield data.orders ?? [];
      if (!data.next) break;
    }
  }
}

function validImageUrl(value) {
  return typeof value === 'string' && value.startsWith('https://');
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

export function aspectEntries(value) {
  return value.split(/\r?\n/).flatMap((line) => {
    const delimiter = line.indexOf(':');
    if (delimiter < 1) return [];
    const name = line.slice(0, delimiter).trim();
    const values = line.slice(delimiter + 1).split('|').map((part) => part.trim()).filter(Boolean);
    return name && values.length ? [[name, values]] : [];
  });
}

function buildAspects(item, channel) {
  const aspects = new Map();
  const add = (name, values) => aspects.set(name.toLowerCase(), [name, values]);
  // If category details were entered, they form the eBay-specific set; otherwise reuse the shared set.
  if (!channel.aspects.trim()) {
    for (const [name, value] of [
      ['Brand', channel.brand || item.brand], ['Size', channel.size || item.size], ['Color', channel.color || item.color],
    ]) {
      if (value) add(name, [value]);
    }
    for (const [name, values] of aspectEntries(item.specifics)) add(name, values);
  }
  for (const [name, values] of aspectEntries(channel.aspects)) add(name, values);
  return Object.fromEntries(aspects.values());
}
