export const services = {
  'usps-ground': { name: 'USPS Ground Advantage', carrier: 'usps', calculator: 'https://postcalc.usps.com/' },
  'fedex-home': { name: 'FedEx Home Delivery', carrier: 'fedex', calculator: 'https://www.fedex.com/en-us/online/rating.html' },
  'fedex-ground': { name: 'FedEx Ground (business delivery)', carrier: 'fedex', calculator: 'https://www.fedex.com/en-us/online/rating.html' },
};

export const shippingSources = {
  manual: 'Saved marketplace amounts',
  carrier: 'Use the parcel’s carrier estimate',
  marketplace: 'Use published marketplace label estimates',
};

export const dimensions = ['length', 'width', 'height'];

export function parcelSignature(parcel) {
  return [parcel.service, Number(parcel.weight), ...dimensions.map((key) => Number(parcel[key])).sort((a, b) => b - a)].join('/');
}

export function parcelDetails(parcel = {}, service = parcel.service) {
  const packed = Number(parcel.weight);
  const [length, width, height] = dimensions.map((key) => Number(parcel[key])).sort((a, b) => b - a);
  if (![packed, length, width, height].every((value) => Number.isFinite(value) && value > 0)) return null;
  const volume = length * width * height;
  const lengthGirth = length + 2 * (width + height);
  const roundedVolume = Math.ceil(length) * Math.ceil(width) * Math.ceil(height);
  const usps = service === 'usps-ground';
  const dimPounds = usps && roundedVolume <= 1728 ? 0 : Math.ceil(roundedVolume / 139);
  const maxWeight = usps ? 70 : 150;
  const maxGirth = usps ? 130 : 165;
  const eligible = packed <= maxWeight * 16 && lengthGirth <= maxGirth && (usps || length <= 108);
  const actualOunces = usps ? ([4, 8, 12, 15.999].find((tier) => packed <= tier) ?? Math.ceil(packed / 16) * 16)
    : Math.ceil(packed / 16) * 16;
  const billableOunces = Math.max(actualOunces, (usps ? Math.min(dimPounds, 70) : dimPounds) * 16);
  return { packed, length, width, height, volume, lengthGirth, maxWeight, maxGirth, dimPounds, billableOunces, eligible };
}

export function activeEstimate(parcel) {
  if (!parcel?.estimate || parcel.estimate.signature !== parcelSignature(parcel)) return null;
  if (parcel.service && !parcelDetails(parcel)?.eligible) return null;
  return parcel.estimate;
}

// Mercari's published Best-rate card effective October 19, 2026. Larger parcels
// use the marketplace's own Standard label quote. Economy has a separate DIM cap.
const mercariTiers = [4, 8, 12, 16, 32, 48, 64, 80, 96, 112, 128, 144, 160];
const mercariUsps = [5.39, 5.99, 7.39, 7.99, 13.09, 13.99, 14.99, 15.99, 17.09, 17.99, 19.09, 20.99, 21.99];
const mercariFedex = [7.94, 7.99, 8.04, 8.09, 8.49, 8.69, 8.99, 9.39, 10.49, 10.99, 11.49, 11.99, 12.49];

export function mercariLabel(parcel) {
  const details = parcelDetails(parcel);
  if (!details || details.volume > 1728 || details.length > 22) return null;
  const i = mercariTiers.findIndex((tier) => details.packed <= tier);
  if (i < 0) return null;
  const fedexFits = details.volume / 139 <= 10;
  const useFedex = fedexFits && mercariFedex[i] < mercariUsps[i];
  return { amount: useFedex ? mercariFedex[i] : mercariUsps[i],
    name: useFedex ? 'FedEx Ground Economy' : 'USPS Ground Advantage', ounces: mercariTiers[i] };
}
