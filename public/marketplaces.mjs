import { activeEstimate, mercariLabel, services } from './shipping.mjs';

export const markets = {
  ebay: {
    name: 'eBay', color: 'blue', short: 'eB',
    create: 'https://www.ebay.com/sl/sell',
    manage: 'https://www.ebay.com/sh/lst/active',
    hosts: ['ebay.com', 'sandbox.ebay.com'],
    shipping: 'Choose a shipping policy that matches the shipping estimate. For free shipping, use a free domestic service and budget your label cost here.',
    rule: { mode: 'free', source: 'carrier', seller: 0, buyer: 0, rate: 13.6, fixed: 0.40, markup: 0, extra: 0, tax: 0, feeShipping: true },
  },
  poshmark: {
    name: 'Poshmark', color: 'rose', short: 'P',
    create: 'https://poshmark.com/create-listing', manage: 'https://poshmark.com/feed',
    signIn: 'https://poshmark.com/login',
    hosts: ['poshmark.com'],
    shipping: 'Standard shipping is a buyer-paid prepaid Ground Advantage label, up to 5 lb. Include any seller shipping discount or weight upgrade in seller costs.',
    rule: { mode: 'prepaid', seller: 0, buyer: 6.49, rate: 20, fixed: 0, markup: 0, extra: 0, tax: 0, feeShipping: false },
  },
  mercari: {
    name: 'Mercari', color: 'violet', short: 'M',
    create: 'https://www.mercari.com/sell/', manage: 'https://www.mercari.com/mypage/listings/',
    hosts: ['mercari.com'],
    shipping: 'Choose buyer-paid or seller-paid Mercari shipping at listing time. With a buyer-paid prepaid label, enter its price in Buyer shipping for the fee estimate.',
    rule: { mode: 'prepaid', source: 'marketplace', seller: 0, buyer: 0, rate: 10, fixed: 0, markup: 0, extra: 0, tax: 0, feeShipping: true },
  },
  depop: {
    name: 'Depop', color: 'red', short: 'D',
    create: 'https://www.depop.com/products/create/', manage: 'https://www.depop.com/sellinghub/',
    signIn: 'https://www.depop.com/login/',
    hosts: ['depop.com'],
    shipping: 'New U.S. listings use a Depop label. Check the package tier and payer in Depop, then enter the charge shown. Adjust the fee estimate for boosts or other fees.',
    rule: { mode: 'prepaid', seller: 0, buyer: 0, rate: 3.3, fixed: 0.45, markup: 0, extra: 0, tax: 0, feeShipping: true },
  },
  facebook: {
    name: 'Facebook Marketplace', color: 'blue', short: 'f',
    create: 'https://www.facebook.com/marketplace/create/item',
    manage: 'https://www.facebook.com/marketplace/you/selling/',
    hosts: ['facebook.com'],
    shipping: 'Confirm that your account and item offer shipping in Marketplace. The default assumes local pickup. Enter the fee and shipping amounts shown for a shipped listing.',
    rule: { mode: 'pickup', seller: 0, buyer: 0, rate: 0, fixed: 0, markup: 0, extra: 0, tax: 0, feeShipping: false },
  },
  vinted: {
    name: 'Vinted', color: 'teal', short: 'V',
    create: 'https://www.vinted.com/items/new', manage: 'https://www.vinted.com/',
    hosts: ['vinted.com'],
    shipping: 'U.S. standard accounts are for private selling. Review the Catalog Rules for eligibility. Use the prepaid label and parcel tier shown on Vinted for eligible items.',
    rule: { mode: 'prepaid', seller: 0, buyer: 0, rate: 0, fixed: 0, markup: 0, extra: 0, tax: 0, feeShipping: false },
  },
};

export const modes = {
  prepaid: 'Buyer pays · marketplace label',
  label_seller: 'Seller pays · marketplace label',
  free: 'Seller pays · free shipping',
  separate: 'Buyer pays seller · seller buys label',
  pickup: 'Local pickup',
};

export const conditions = {
  NEW: 'New', NEW_OTHER: 'New (other)', NEW_WITH_DEFECTS: 'New with defects',
  LIKE_NEW: 'Like new', USED_EXCELLENT: 'Used · excellent', USED_VERY_GOOD: 'Used · very good',
  USED_GOOD: 'Used · good', USED_ACCEPTABLE: 'Used · acceptable', FOR_PARTS_OR_NOT_WORKING: 'For parts',
  MANUFACTURER_REFURBISHED: 'Manufacturer refurbished', SELLER_REFURBISHED: 'Seller refurbished',
  CERTIFIED_REFURBISHED: 'Certified refurbished', EXCELLENT_REFURBISHED: 'Excellent refurbished',
  VERY_GOOD_REFURBISHED: 'Very good refurbished', GOOD_REFURBISHED: 'Good refurbished',
  PRE_OWNED_EXCELLENT: 'Pre-owned · excellent', PRE_OWNED_FAIR: 'Pre-owned · fair',
};

export const categories = ['Clothing', 'Shoes', 'Accessories', 'Home & kitchen', 'Electronics', 'Books & media', 'Collectibles', 'Toys & games', 'Sporting goods', 'Other'];

export const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export const money = (value) => dollars.format(value);
const cents = (value) => Math.round((Number(value) + Number.EPSILON) * 100);

export function effectiveRule(key, item, settings) {
  const override = item.channels?.[key]?.shipping ?? {};
  const rule = { ...markets[key].rule, ...settings.rules?.[key], ...override };
  if (key === 'mercari' && rule.source === 'marketplace' && ['prepaid', 'label_seller'].includes(rule.mode)) {
    const label = mercariLabel(item.parcel);
    const field = rule.mode === 'prepaid' ? 'buyer' : 'seller';
    if (label && override[field] == null && Number(rule[field]) === 0) {
      rule[field] = label.amount;
      rule.shippingEstimate = 'Mercari ' + label.name + ' label';
    } else if (!label && override[field] == null && Number(rule[field]) === 0) {
      rule.shippingPending = 'Enter a Mercari label cost or add a parcel eligible for a Best rate.';
    }
  }
  if (rule.source === 'carrier' && ['free', 'separate'].includes(rule.mode) && override.seller == null) {
    const quote = activeEstimate(item.parcel);
    if (quote) {
      rule.seller = quote.amount;
      rule.shippingEstimate = services[item.parcel.service]?.name ?? 'Saved parcel estimate';
    } else if (Number(rule.seller) === 0) {
      rule.shippingPending = 'Add a parcel estimate or seller shipping cost.';
    }
  }
  return rule;
}

export function estimate(key, listedPrice, rule) {
  const price = cents(listedPrice);
  const buyerShipping = ['separate', 'prepaid'].includes(rule.mode) ? cents(rule.buyer) : 0;
  const sellerShipping = rule.mode === 'pickup' ? 0 : cents(rule.seller);
  const tax = Math.round((price + buyerShipping) * rule.tax / 100);
  const basis = price + (rule.feeShipping ? buyerShipping : 0) + tax;
  let variable = basis * rule.rate / 100;
  let fixed = cents(rule.fixed);
  if (key === 'poshmark' && price < 1500) {
    fixed = 295;
    variable = 0;
  }
  if (key === 'ebay' && fixed === 40 && price + buyerShipping + tax <= 1000) fixed = 30;
  if (key === 'ebay' && rule.rate === 13.6 && basis > 750000) {
    variable = (750000 * 13.6 + (basis - 750000) * 2.35) / 100;
  }
  const fees = Math.round(variable) + fixed;
  const shippingRevenue = rule.mode === 'separate' ? buyerShipping : 0;
  return {
    fees: fees / 100, sellerShipping: sellerShipping / 100, buyerShipping: buyerShipping / 100,
    proceeds: (price + shippingRevenue - sellerShipping - fees) / 100,
  };
}

export function priceFor(key, item, settings) {
  const rule = effectiveRule(key, item, settings);
  const target = Math.max(0, cents(item.base * (1 + rule.markup / 100) + rule.extra));
  const limit = 1000000;
  let suggested = target;
  if (item.priceMode === 'net' && target > 0) {
    const meets = (price) => cents(estimate(key, price / 100, rule).proceeds) >= target;
    // Search fee tiers independently because crossing a threshold can temporarily reduce proceeds.
    const buyer = ['separate', 'prepaid'].includes(rule.mode) ? cents(rule.buyer) : 0;
    let lowerTier = Math.floor(1000 / (1 + rule.tax / 100));
    if (lowerTier + 1 + Math.round((lowerTier + 1) * rule.tax / 100) <= 1000) lowerTier++;
    const boundary = key === 'poshmark' ? 1499 : (key === 'ebay' && cents(rule.fixed) === 40 ? lowerTier - buyer : 0);
    const ranges = boundary >= 1 ? [[1, boundary], [boundary + 1, limit]] : [[1, limit]];
    suggested = null;
    for (const [start, end] of ranges) {
      if (!meets(end)) continue;
      let low = start;
      let high = end;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (meets(middle)) high = middle;
        else low = middle + 1;
      }
      suggested = low;
      break;
    }
  }
  const override = item.channels?.[key]?.price;
  const price = override != null ? Number(override) : (suggested === null ? null : Math.min(suggested, limit) / 100);
  const totals = price === null ? null : estimate(key, price, rule);
  return { price, target: target / 100, rule, ...totals, profit: totals ? totals.proceeds - item.cost : null };
}

export function titleFor(key, item) {
  const title = item.channels?.[key]?.title || item.title;
  return key === 'ebay' ? Array.from(title).slice(0, 80).join('') : title;
}

export function compStats(comps) {
  if (!comps.length) return null;
  const sorted = comps.map((entry) => entry.price).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return { count: sorted.length, low: sorted[0], high: sorted.at(-1),
    median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2 };
}
