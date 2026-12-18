import { readFile } from 'node:fs/promises';
import { InputError, safeLink, text } from './model.mjs';
import { priceFor, titleFor } from './public/marketplaces.mjs';

const conditions = {
  NEW: 'brand_new', LIKE_NEW: 'used_like_new', USED_EXCELLENT: 'used_excellent',
  PRE_OWNED_EXCELLENT: 'used_excellent', USED_GOOD: 'used_good',
  USED_ACCEPTABLE: 'used_fair', PRE_OWNED_FAIR: 'used_fair',
};
const departments = new Set(['womenswear', 'menswear', 'kidswear', 'everything-else']);

export async function loadDepopConfig(path) {
  try {
    const config = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
    if (!['staging', 'production'].includes(config?.environment)) {
      throw new Error('Choose staging or production in depop.local.json.');
    }
    return config;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(error instanceof SyntaxError ? 'depop.local.json contains invalid JSON.' : error.message);
  }
}

export class Depop {
  constructor(config, request = fetch) {
    this.config = config;
    this.request = request;
    this.environment = config?.environment;
    this.origin = this.environment === 'staging' ? 'https://partnerapi-staging.depop.com' : 'https://partnerapi.depop.com';
  }

  get ready() { return Boolean(text(this.config?.apiKey, 1000)); }

  async call(path, { method = 'GET', body, missing = false } = {}) {
    if (!this.ready) throw new InputError('Configure an approved Depop Selling API key first.');
    let response;
    try {
      response = await this.request(this.origin + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { Authorization: 'Bearer ' + this.config.apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new InputError('The Depop request did not complete. Retry from this item to check whether Depop published it.', 502);
    }
    const data = await response.json().catch(() => null);
    if (response.status === 404 && missing) return null;
    if (!response.ok) {
      const details = data?.errors?.map(({ message }) => text(message, 240)).filter(Boolean).join(' · ');
      throw new InputError(`Depop returned HTTP ${response.status}.${details ? ' ' + details.slice(0, 500) : ''}`, 502);
    }
    if (!data) throw new InputError('Depop did not return listing details. Retry from the same item.', 502);
    return data;
  }

  async shop() {
    const { username, country_code: country } = await this.call('/api/v1/shop/');
    if (!username || country !== 'US') throw new InputError('Connect a U.S. Depop seller account to use this integration.');
    const { data } = await this.call('/api/v1/shop/seller-addresses/');
    const addresses = (data ?? []).filter(({ country }) => country === 'US')
      .map(({ id, city, state }) => ({ id, city, state }));
    const address = addresses.find(({ id }) => id === Number(this.config.shippingAddressId));
    const providers = address ? await this.call(`/api/v1/shop/seller-addresses/${address.id}/shipping-providers/`) : [];
    return { username, addresses, providers: providers.map(({ id, parcel_sizes }) => ({
      id, parcels: (parcel_sizes ?? []).map(({ id, title, subtitle, cost }) =>
        ({ id, title, subtitle, cost: cost?.currency === 'USD' ? cost.amount : undefined })),
    })) };
  }

  validatePublish(item, settings) {
    if (!this.ready) throw new InputError('Configure an approved Depop Selling API key first.');
    const channel = item.channels.depop;
    const fields = channel.depop ?? {};
    const { price, rule } = priceFor('depop', item, settings);
    const condition = fields.condition || conditions[channel.condition || item.condition];
    const address = Number(this.config.shippingAddressId);
    const provider = text(this.config.shippingProvider, 40);
    if (!Number.isSafeInteger(address) || address < 1 || !provider || provider === 'MANUAL') {
      throw new InputError('Set the Depop seller address ID and managed shipping provider in depop.local.json.');
    }
    if (!departments.has(fields.department) || !fields.productType || !fields.parcelSize || !condition) {
      throw new InputError('Complete the Depop API department, product type, parcel tier and condition in Edit item.');
    }
    if (Boolean(fields.sizeSetId) !== Boolean(fields.sizeId)) {
      throw new InputError('Enter both Depop size IDs for sized categories.');
    }
    if (!price || price < 1 || !['prepaid', 'label_seller'].includes(rule.mode)) {
      throw new InputError('Depop requires a price of at least $1 and a buyer- or seller-paid marketplace label.');
    }
    const photoLines = (fields.photoUrls ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const photos = photoLines.map(safeLink);
    if (!photos.length || photos.length > 8 || photos.some((url) => !url)) {
      throw new InputError('Add 1–8 public HTTPS photo URLs in the Depop API details.');
    }
    const description = [titleFor('depop', item), channel.description || item.description].filter(Boolean).join('\n\n');
    if (description.length > 1000 || (description.match(/#[\p{L}\p{N}_]+/gu)?.length ?? 0) > 5) {
      throw new InputError('Shorten the Depop description. The title and description combined allow 1,000 characters and five hashtags.');
    }
    return {
      address: { country_code: 'US', ...(this.config.state ? { state: text(this.config.state, 100) } : {}) },
      description, price_currency: 'USD', price_amount: price.toFixed(2), quantity: 1,
      department: fields.department, product_type: fields.productType, condition,
      brand_name: channel.brand || item.brand || 'unbranded', attributes: {},
      pictures: photos.map((url) => ({ url: url.href })),
      depop_shipping: { address_id: address, shipping_provider_id: provider, parcel_size_id: fields.parcelSize,
        payer: rule.mode === 'prepaid' ? 'buyer' : 'seller' },
      ...(fields.sizeId ? { size_set_id: Number(fields.sizeSetId), size_id: Number(fields.sizeId) } : {}),
    };
  }

  async publish(sku, payload) {
    const path = `/api/v1/products/by-sku/${encodeURIComponent(sku)}/`;
    let product = await this.call(path, { missing: true });
    if (!product) {
      await this.call(path, { method: 'PUT', body: payload });
      product = await this.call(path);
    }
    if (product.sku !== sku || product.status !== 'STATUS_ONSALE' || !/^[a-z0-9-]+$/i.test(product.slug ?? '')) {
      throw new InputError('Depop did not confirm an active listing for this item. Check it in Selling Hub before retrying.', 409);
    }
    return { remoteId: product.slug.toLowerCase(), productId: product.product_id,
      url: this.environment === 'production' ? `https://www.depop.com/products/${product.slug}/` : undefined,
      postedPrice: Number(product.price_amount) || Number(payload.price_amount) };
  }
}
