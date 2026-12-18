import { readFile } from 'node:fs/promises';
import { cleanParcel, InputError, now, zipCode } from './model.mjs';
import { parcelDetails, parcelSignature, services } from './public/shipping.mjs';

export async function loadCarriers(path) {
  try {
    const parsed = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new SyntaxError();
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(error instanceof SyntaxError ? 'carriers.local.json contains invalid JSON.' : error.message);
  }
}

const carriers = {
  usps: { name: 'USPS', origin: 'https://apis.usps.com', tokenPath: '/oauth2/v3/token' },
  fedex: { name: 'FedEx', origin: 'https://apis.fedex.com', tokenPath: '/oauth/token' },
};

export class CarrierRates {
  constructor(config, request = fetch) {
    this.config = config;
    this.request = request;
    this.tokens = new Map();
  }

  configured(key) {
    const config = this.config[key];
    return Boolean(config?.clientId && config.clientSecret && (key === 'usps' || config.accountNumber));
  }

  async post(key, path, body, token) {
    const carrier = carriers[key];
    const form = body instanceof URLSearchParams;
    let response;
    let result;
    try {
      response = await this.request(carrier.origin + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: {
          'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
          Accept: 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
        body: form ? body : JSON.stringify(body),
      });
      result = await response.json().catch(() => null);
    } catch {
      throw new InputError(`Could not reach ${carrier.name}. Try again or enter an estimate from its calculator.`, 502);
    }
    if (response.status === 401 || response.status === 403) {
      this.tokens.delete(key);
      throw new InputError(`${carrier.name} did not authorize this rate request. Check the carrier credentials and product access.`, 502);
    }
    if (!response.ok || !result) {
      throw new InputError(`${carrier.name} could not quote this package (HTTP ${response.status}). Check the ZIP codes and measurements or use its calculator.`, 502);
    }
    return result;
  }

  async token(key) {
    const cached = this.tokens.get(key);
    if (cached?.expires > Date.now()) return cached.token;
    const { clientId: client_id, clientSecret: client_secret } = this.config[key];
    const fields = { grant_type: 'client_credentials', client_id, client_secret };
    const body = key === 'fedex' ? new URLSearchParams(fields) : fields;
    const data = await this.post(key, carriers[key].tokenPath, body);
    if (!data.access_token) throw new InputError(`${carriers[key].name} did not send an access token.`, 502);
    this.tokens.set(key, { token: data.access_token, expires: Date.now() + (Number(data.expires_in || 300) - 60) * 1000 });
    return data.access_token;
  }

  async quote(raw) {
    const parcel = cleanParcel(raw.parcel ?? {});
    const service = services[parcel.service];
    if (!service) throw new InputError('Choose a carrier service.');
    const key = service.carrier;
    if (!this.configured(key)) throw new InputError('Set up carrier rates first or add an estimate from the carrier calculator.');
    const originZip = zipCode(raw.originZip);
    const destinationZip = zipCode(raw.destinationZip);
    if (!originZip || !destinationZip) throw new InputError('Enter a five-digit origin and destination ZIP code.');
    const details = parcelDetails(parcel);
    if (!details?.eligible) throw new InputError('Enter all packed measurements within the selected service’s limits.');
    const token = await this.token(key);
    const rate = key === 'usps' ? await this.usps(token, details, originZip, destinationZip) :
      await this.fedex(token, parcel.service, details, originZip, destinationZip);
    if (!Number.isFinite(rate.amount) || rate.amount <= 0 || rate.amount > 1000) {
      throw new InputError(`${carriers[key].name} returned no usable USD rate for this route and package.`, 502);
    }
    return { ...rate, signature: parcelSignature(parcel), originZip, destinationZip, at: now() };
  }

  async usps(token, parcel, originZIPCode, destinationZIPCode) {
    const { packed, length, width, height } = parcel;
    const result = await this.post('usps', '/prices/v3/total-rates/search', {
      originZIPCode, destinationZIPCode, weight: packed / 16, length, width, height,
      mailClass: 'USPS_GROUND_ADVANTAGE', priceType: 'RETAIL',
    }, token);
    const prices = (result.rateOptions ?? []).filter((option) => option.rates?.some((rate) =>
      rate.mailClass === 'USPS_GROUND_ADVANTAGE' && rate.priceType === 'RETAIL'))
      .map(({ totalPrice }) => Number(totalPrice)).filter((amount) => amount > 0);
    return { amount: Math.min(...prices), source: 'usps-retail' };
  }

  async fedex(token, service, parcel, originZip, destinationZip) {
    const { packed, length, width, height } = parcel;
    const residential = service === 'fedex-home';
    const serviceType = residential ? 'GROUND_HOME_DELIVERY' : 'FEDEX_GROUND';
    const result = await this.post('fedex', '/rate/v1/rates/quotes', {
      accountNumber: { value: this.config.fedex.accountNumber },
      requestedShipment: {
        shipper: { address: { postalCode: originZip, countryCode: 'US' } },
        recipient: { address: { postalCode: destinationZip, countryCode: 'US', residential } },
        pickupType: 'DROPOFF_AT_FEDEX_LOCATION',
        packagingType: 'YOUR_PACKAGING',
        serviceType, rateRequestType: ['LIST'], totalPackageCount: 1,
        requestedPackageLineItems: [{
          groupPackageCount: 1, weight: { units: 'LB', value: packed / 16 },
          dimensions: { length: Math.ceil(length), width: Math.ceil(width), height: Math.ceil(height), units: 'IN' },
        }],
      },
    }, token);
    const rates = result.output?.rateReplyDetails?.find((entry) => entry.serviceType === serviceType)?.ratedShipmentDetails ?? [];
    const valid = rates.filter((entry) => (entry.currency ?? entry.shipmentRateDetail?.currency) === 'USD' && Number(entry.totalNetCharge) > 0);
    const match = valid.find(({ rateType }) => String(rateType).includes('ACCOUNT')) ??
      valid.find(({ rateType }) => String(rateType).includes('LIST'));
    return { amount: Number(match?.totalNetCharge), source: match?.rateType?.includes('ACCOUNT') ? 'fedex-account' : 'fedex-list' };
  }
}
