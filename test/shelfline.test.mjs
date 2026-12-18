import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ebay } from '../ebay.mjs';
import { CarrierRates } from '../carrier-rates.mjs';
import { cleanDraft, defaults, recordSale } from '../model.mjs';
import { estimate, priceFor } from '../public/marketplaces.mjs';
import { activeEstimate, mercariLabel, parcelDetails, parcelSignature } from '../public/shipping.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6V+cYoAAAAASUVORK5CYII=', 'base64');
const draft = {
  title: 'Canvas work jacket', description: 'Clean lining. Some wear on the cuffs.',
  brand: 'Example', size: 'M', condition: 'USED_GOOD', base: 25, cost: 4, priceMode: 'net',
  selected: ['ebay', 'poshmark', 'mercari', 'facebook'],
  channels: { ebay: { categoryId: '57988', shipping: { seller: 6 } } },
};

test('shipping and fee estimates solve for the minimum asking price across fee brackets', () => {
  const settings = defaults();
  const mercari = estimate('mercari', 25, { ...settings.rules.mercari, buyer: '5.00' });
  assert.equal(mercari.fees, 3);
  assert.equal(mercari.proceeds, 22);
  const ebay = priceFor('ebay', draft, settings);
  assert.ok(ebay.proceeds >= 25);
  assert.ok(estimate('ebay', ebay.price - 0.01, ebay.rule).proceeds < 25);
  assert.equal(ebay.sellerShipping, 6);
  assert.equal(priceFor('ebay', { base: 8.34, priceMode: 'net', cost: 0 }, settings).price, 10);
  assert.equal(priceFor('ebay', { base: 8.35, priceMode: 'net', cost: 0 }, settings).price, 10.13);
  assert.equal(priceFor('poshmark', { base: 11.99, priceMode: 'net', cost: 0 }, settings).price, 14.94);
  assert.equal(priceFor('poshmark', { base: 12.02, priceMode: 'net', cost: 0 }, settings).price, 14.97);
  assert.equal(priceFor('poshmark', { base: 12.06, priceMode: 'net', cost: 0 }, settings).price, 15.07);
});

test('carrier limits, label tiers and parcel quote changes propagate into pricing', () => {
  const parcel = { service: 'usps-ground', weight: 10, length: 12, width: 8, height: 2 };
  assert.equal(parcelDetails(parcel).billableOunces, 12);
  assert.equal(parcelDetails({ ...parcel, weight: 1120.01 }).eligible, false);
  assert.equal(parcelDetails({ ...parcel, length: 108, width: 10, height: 8 }).eligible, false);
  assert.equal(parcelDetails({ ...parcel, service: 'fedex-home', length: 109, width: 4, height: 4 }).eligible, false);
  assert.equal(parcelDetails({ ...parcel, service: 'fedex-home', length: 16, width: 12, height: 8 }).billableOunces, 192);
  assert.equal(mercariLabel({ ...parcel, weight: 30 }).amount, 8.49);
  assert.equal(mercariLabel({ ...parcel, weight: 30, length: 22.1 }), null);

  const priced = cleanDraft({ ...draft, channels: {}, parcel: {
    ...parcel, estimate: { amount: 8, signature: parcelSignature(parcel), source: 'manual' },
  } });
  const settings = defaults();
  const ebay = priceFor('ebay', priced, settings);
  assert.equal(ebay.sellerShipping, 8);
  assert.ok(ebay.proceeds >= 25);
  assert.equal(priceFor('mercari', priced, settings).buyerShipping, 7.39);
  priced.channels.mercari.shipping.mode = 'label_seller';
  assert.equal(priceFor('mercari', priced, settings).sellerShipping, 7.39);
  priced.parcel.weight += 1;
  assert.equal(activeEstimate(priced.parcel), null);
  assert.ok(priceFor('ebay', priced, settings).price < ebay.price);
});

test('carrier adapters quote the selected package by ZIP without buying a label', async () => {
  const config = { usps: { clientId: 'fixture', clientSecret: 'secret' },
    fedex: { clientId: 'fixture', clientSecret: 'secret', accountNumber: '123456789' } };
  let grants = 0;
  const rates = new CarrierRates(config, async (url, options) => {
    if (url.endsWith('/oauth2/v3/token') || url.endsWith('/oauth/token')) {
      grants++;
      return Response.json({ access_token: 'fixture', expires_in: 3600 });
    }
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    const body = JSON.parse(options.body);
    if (url.endsWith('/prices/v3/total-rates/search')) {
      assert.equal(body.originZIPCode, '02108');
      assert.equal(body.destinationZIPCode, '95814');
      assert.equal(body.weight, 0.5);
      assert.equal(body.length, 10);
      return Response.json({ rateOptions: [{ totalPrice: 9.49,
        rates: [{ mailClass: 'USPS_GROUND_ADVANTAGE', priceType: 'RETAIL' }] }] });
    }
    assert.ok(url.endsWith('/rate/v1/rates/quotes'));
    assert.equal(body.requestedShipment.recipient.address.residential, true);
    assert.equal(body.requestedShipment.serviceType, 'GROUND_HOME_DELIVERY');
    return Response.json({ output: { rateReplyDetails: [
      { serviceType: 'GROUND_HOME_DELIVERY', ratedShipmentDetails: [
        { rateType: 'PAYOR_LIST_PACKAGE', totalNetCharge: 17.1, currency: 'USD' },
        { rateType: 'PAYOR_ACCOUNT_PACKAGE', totalNetCharge: 12.55, currency: 'USD' },
      ] },
    ] } });
  });
  const parcel = { service: 'usps-ground', weight: 8, length: 6, width: 10, height: 1 };
  const request = { parcel, originZip: '02108', destinationZip: '95814' };
  const usps = await rates.quote(request);
  assert.equal(usps.amount, 9.49);
  assert.equal(usps.signature, parcelSignature(parcel));
  await rates.quote(request);
  const fedex = await rates.quote({ ...request, parcel: { ...parcel, service: 'fedex-home' } });
  assert.equal(fedex.amount, 12.55);
  assert.equal(fedex.source, 'fedex-account');
  assert.equal(grants, 2);
});

test('eBay sale events deduplicate, reconcile manual entries and retain a second sale', () => {
  const item = cleanDraft(draft);
  item.listings.ebay = { status: 'live', kind: 'api' };
  item.listings.poshmark = { status: 'live', kind: 'manual' };
  item.listings.mercari = { status: 'preparing', kind: 'manual' };
  const time = new Date().toISOString();
  const eBayOrder = { id: 'eBay:order:line', market: 'ebay', order: 'order', source: 'ebay', at: time };
  const auto = (key, listing) => key === 'ebay' && listing.kind === 'api';
  assert.equal(recordSale(item, { id: 'p', market: 'poshmark', source: 'manual', at: time }, auto), true);
  assert.equal(item.listings.ebay.status, 'auto_remove');
  assert.equal(item.listings.mercari.status, 'remove');
  assert.equal(item.listings.poshmark.status, 'sold');
  assert.equal(recordSale(item, eBayOrder, auto), true);
  assert.equal(recordSale(item, eBayOrder, auto), false);
  assert.equal(item.sales.length, 2);
  assert.equal(item.listings.ebay.status, 'sold');
  const other = cleanDraft(draft);
  assert.equal(recordSale(other, { ...eBayOrder, id: 'manual', source: 'manual' }, auto), true);
  assert.equal(recordSale(other, eBayOrder, auto), true);
  assert.equal(other.sales.length, 1);
  assert.equal(other.sales[0].source, 'ebay');
});

test('eBay publish reuses its offer after an ambiguous response and withdraw retries are safe', async () => {
  const config = {
    environment: 'production', accessToken: 'fixture', merchantLocationKey: 'shelfline',
    fulfillmentPolicyId: '10', paymentPolicyId: '11', returnPolicyId: '12',
  };
  let offerStatus = 'UNPUBLISHED';
  let creates = 0;
  let uploads = 0;
  let withdrawals = 0;
  const sku = 'SL-fixture';
  const published = { sku, offerId: 'offer-1', status: 'PUBLISHED', listing: { listingId: '123456789012' } };
  const ebay = new Ebay(config, async (url, options) => {
    const { pathname, hostname, searchParams } = new URL(url);
    if (pathname.endsWith('/offer') && options.method === 'GET') {
      assert.equal(searchParams.get('sku'), sku);
      return Response.json({ errors: [{ errorId: 25713 }] }, { status: 404 });
    }
    if (pathname.endsWith('/fulfillment_policy/10')) {
      return Response.json({ shippingOptions: [{ optionType: 'DOMESTIC', shippingServices: [{ freeShipping: true }] }] });
    }
    if (pathname.endsWith('/create_image_from_file')) {
      assert.equal(hostname, 'apim.ebay.com');
      assert.equal(options.body.get('image').name, 'jacket.png');
      uploads++;
      return new Response(null, { status: 201, headers: { location: 'https://apim.ebay.com/commerce/media/v1_beta/image/photo-1' } });
    }
    if (pathname.endsWith('/image/photo-1')) return Response.json({ imageUrl: 'https://i.ebayimg.com/test.png' });
    if (pathname.endsWith('/inventory_item/' + sku)) {
      assert.equal(JSON.parse(options.body).availability.shipToLocationAvailability.quantity, 1);
      return new Response(null, { status: 204 });
    }
    if (pathname.endsWith('/offer') && options.method === 'POST') {
      creates++;
      assert.equal(JSON.parse(options.body).listingPolicies.fulfillmentPolicyId, '10');
      return Response.json({ offerId: 'offer-1' }, { status: 201 });
    }
    if (pathname.endsWith('/offer/offer-1/publish')) {
      offerStatus = 'PUBLISHED';
      throw new Error('Lost response after successful publication');
    }
    if (pathname.endsWith('/offer/offer-1/withdraw')) {
      withdrawals++;
      offerStatus = 'UNPUBLISHED';
      return Response.json({ listingId: '123456789012' });
    }
    if (pathname.endsWith('/offer/offer-1')) return Response.json({ ...published, status: offerStatus });
    assert.fail('Unexpected eBay endpoint ' + pathname);
  });
  const item = cleanDraft(draft);
  item.listings.ebay = { sku };
  item.photos = [{ id: 'photo', name: 'jacket.png', type: 'image/png' }];
  let checkpoints = 0;
  const publish = () => ebay.publish(item, defaults(), () => photo, () => { checkpoints++; });
  await assert.rejects(publish(), /did not complete/);
  assert.equal(item.listings.ebay.offerId, 'offer-1');
  assert.equal(checkpoints, 2);
  assert.deepEqual(await publish(), { offerId: 'offer-1', remoteId: '123456789012' });
  assert.equal(creates, 1);
  assert.equal(uploads, 1);
  await ebay.withdraw(item.listings.ebay);
  await ebay.withdraw(item.listings.ebay);
  assert.equal(withdrawals, 1);
});

async function getPort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

test('HTTP inventory persists, queues manual removals, and handles simulated eBay orders and withdrawals', async (context) => {
  const dir = await mkdtemp(join(tmpdir(), 'shelfline-test-'));
  const port = await getPort();
  const origin = 'http://127.0.0.1:' + port;
  let child;
  async function stop() {
    if (child?.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  }
  context.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  async function start(configPath = join(dir, 'absent.json'), eBayMock = '') {
    const preload = eBayMock ? ['--import', 'data:text/javascript,' + encodeURIComponent(eBayMock)] : [];
    child = spawn(process.execPath, [...preload, 'server.mjs'], {
      cwd: root, windowsHide: true, env: { ...process.env, SHELFLINE_PORT: String(port),
        SHELFLINE_DATA_DIR: dir, SHELFLINE_EBAY_CONFIG: configPath, SHELFLINE_DEPOP_CONFIG: join(dir, 'depop.json') },
    });
    let output = '';
    child.stderr.on('data', (value) => { output += value; });
    for (let i = 0; i < 50; i++) {
      if (await fetch(origin + '/api/dashboard').then((response) => response.ok).catch(() => false)) return;
      if (child.exitCode !== null) break;
      await delay(40);
    }
    assert.fail('Local server did not start. ' + output);
  }
  async function request(path, method = 'GET', value, expected = 200, type = 'application/json') {
    const response = await fetch(origin + path, {
      method, headers: { 'X-Shelfline': 'local', 'Content-Type': type },
      body: value === undefined ? undefined : type === 'application/json' ? JSON.stringify(value) : value,
    });
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return body;
  }
  await start();
  assert.match(await fetch(origin).then((response) => response.text()), /Shelfline/);
  assert.ok((await request('/api/accounts/facebook/verify', 'POST', { verified: true })).facebook.verifiedAt);
  await request('/api/accounts/unknown/open', 'POST', undefined, 404);
  const blocked = await fetch(origin + '/api/items', { method: 'POST', body: '{}' });
  assert.equal(blocked.status, 403);
  const item = await request('/api/items', 'POST', draft);
  const path = '/api/items/' + item.id;
  const withPhoto = await request(path + '/photos?name=Jacket.png', 'POST', photo, 200, 'image/png');
  assert.equal(withPhoto.photos.length, 1);
  assert.equal((await fetch(origin + '/photos/' + withPhoto.photos[0].id)).headers.get('content-type'), 'image/png');
  const zip = Buffer.from(await fetch(origin + path + '/photos.zip').then((response) => response.arrayBuffer()));
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
  assert.equal(zip.readUInt32LE(zip.length - 6), zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])));
  assert.deepEqual(zip.subarray(30 + zip.readUInt16LE(26), 30 + zip.readUInt16LE(26) + photo.length), photo);
  const linked = await request(path + '/listing/ebay/link', 'POST', { url: 'https://www.ebay.com/itm/123456789012' });
  assert.equal(linked.listings.ebay.status, 'live');
  await request(path, 'PUT', { ...item, title: 'Stale edit' }, 409);
  await request(path + '/listing/facebook/prepare', 'POST');
  await request(path + '/listing/vinted/link', 'POST', { url: 'https://www.vinted.com/items/123456789-jacket' });
  const sold = await request(path + '/sales', 'POST', { market: 'vinted', price: 27 });
  assert.equal(sold.listings.vinted.status, 'sold');
  assert.equal(sold.listings.ebay.status, 'remove');
  assert.equal(sold.listings.facebook.status, 'remove');
  await request(path + '/listing/mercari/prepare', 'POST', undefined, 409);
  await request(path + '/listing/ebay/removed', 'POST');
  await stop();
  await start();
  const after = await request(path);
  assert.equal(after.sales[0].price, 27);
  assert.equal(after.listings.ebay.status, 'removed');
  assert.equal(after.listings.facebook.status, 'remove');
  assert.equal(after.photos.length, 1);
  assert.ok((await request('/api/dashboard')).accounts.facebook.verifiedAt);

  await stop();
  const configPath = join(dir, 'sandbox.json');
  await writeFile(configPath, JSON.stringify({
    environment: 'sandbox', accessToken: 'simulated', merchantLocationKey: 'shelfline',
    fulfillmentPolicyId: '10', paymentPolicyId: '11', returnPolicyId: '12',
    sandboxImageUrls: ['https://example.com/test.png'],
  }));
  await writeFile(join(dir, 'depop.json'), JSON.stringify({
    environment: 'staging', apiKey: 'simulated', shippingAddressId: '12345', shippingProvider: 'USPS',
  }));
  await start(configPath, `
    import { EventEmitter } from 'node:events';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    childProcess.spawn = (executable, args) => {
      const child = new EventEmitter();
      child.unref = () => {};
      const profile = args[0].startsWith('--user-data-dir=') && /seller-(chrome|edge)$/.test(args[0]);
      const destination = args.at(-1);
      const supported = destination === 'https://www.facebook.com/marketplace/you/selling/' ||
        destination === 'https://www.facebook.com/marketplace/create/item';
      queueMicrotask(() => profile && supported ? child.emit('spawn') : child.emit('error'));
      return child;
    };
    syncBuiltinESMExports();
    let sku;
    let status = 'UNPUBLISHED';
    let depopListing;
    globalThis.fetch = async (url, options) => {
      const path = new URL(url).pathname;
      if (path.startsWith('/api/v1/products/by-sku/')) {
        if (new URL(url).hostname !== 'partnerapi-staging.depop.com') throw new Error('Incorrect Depop environment.');
        if (options.method === 'GET') return depopListing ? Response.json(depopListing) : new Response(null, { status: 404 });
        if (depopListing) throw new Error('Repeated Depop write.');
        const data = JSON.parse(options.body);
        if (data.depop_shipping.shipping_provider_id !== 'USPS' || data.pictures.length !== 1 || data.quantity !== 1) {
          throw new Error('Invalid Depop payload.');
        }
        depopListing = { sku: path.split('/').at(-2), status: 'STATUS_ONSALE', slug: 'canvas-work-jacket',
          price_amount: data.price_amount, product_id: 10001 };
        throw new Error('Simulated network loss after Depop created the listing');
      }
      if (path.endsWith('/fulfillment/v1/order')) {
        const order = { orderId: 'paid-1', orderPaymentStatus: 'PAID', cancelStatus: { cancelState: 'NONE_REQUESTED' },
          creationDate: new Date().toISOString(), lineItems: [{ legacyItemId: '987654321012', lineItemId: 'line-1',
            lineItemCost: { currency: 'USD', value: '31.00' } }] };
        return Response.json({ orders: [order, { ...order, orderId: 'pending', orderPaymentStatus: 'PENDING' },
          { ...order, orderId: 'canceled', cancelStatus: { cancelState: 'CANCELED' } }] });
      }
      if (path.endsWith('/fulfillment_policy/10')) return Response.json({
        shippingOptions: [{ optionType: 'DOMESTIC', shippingServices: [{ freeShipping: true }] }],
      });
      if (path.endsWith('/offer')) {
        if (options.method === 'GET') return Response.json({}, { status: 404 });
        sku = JSON.parse(options.body).sku;
        return Response.json({ offerId: 'offer-1' });
      }
      if (path.includes('/inventory_item/')) return new Response(null, { status: 204 });
      if (path.endsWith('/offer-1/publish')) {
        status = 'PUBLISHED';
        return Response.json({ listingId: '987654321013' });
      }
      if (path.endsWith('/offer-1/withdraw')) {
        status = 'UNPUBLISHED';
        return Response.json({ listingId: '987654321013' });
      }
      if (path.endsWith('/offer-1')) return Response.json({ sku, offerId: 'offer-1', status });
      throw new Error('Unexpected mocked API call ' + path);
    };
  `);
  const autoSettings = { ...defaults(), autoWithdraw: true };
  await request('/api/settings', 'PUT', autoSettings);
  if ((await request('/api/dashboard')).browser) {
    assert.ok((await request('/api/accounts/facebook/open', 'POST')).facebook.openedAt);
    const assisted = await request('/api/items', 'POST', draft);
    const opened = await request('/api/items/' + assisted.id + '/listing/facebook/open_form', 'POST');
    assert.equal(opened.listings.facebook.status, 'preparing');
  }
  const incoming = await request('/api/items', 'POST', draft);
  const incomingPath = '/api/items/' + incoming.id;
  await request(incomingPath + '/listing/ebay/link', 'POST', { url: 'https://www.sandbox.ebay.com/itm/987654321012' });
  await request(incomingPath + '/listing/mercari/link', 'POST', { url: 'https://www.mercari.com/us/item/m100001/' });
  const outgoing = await request('/api/items', 'POST', {
    ...draft, selected: [...draft.selected, 'depop'],
    channels: { ...draft.channels, depop: { depop: { department: 'menswear', productType: 'jackets',
      parcelSize: 'SMALL', photoUrls: 'https://example.com/jacket.jpg' } } },
  });
  const outgoingPath = '/api/items/' + outgoing.id;
  const pictured = await request(outgoingPath + '/photos?name=Jacket.png', 'POST', photo, 200, 'image/png');
  const preview = await request(outgoingPath + '/publish');
  assert.equal(preview.revision, pictured.revision);
  assert.match(preview.channels.find(({ key }) => key === 'facebook').reason, /unavailable/);
  const channels = preview.channels.filter(({ reason }) => !reason).map(({ key, environment, price, shippingMode }) =>
    ({ key, price, shippingMode, confirmEnvironment: environment }));
  assert.deepEqual(channels.map(({ key }) => key), ['ebay', 'depop']);
  await request(outgoingPath + '/publish', 'POST', { revision: pictured.revision, channels: [
    channels[0], { ...channels[1], price: 1 },
  ] }, 409);
  assert.equal(Object.keys((await request(outgoingPath)).listings).length, 0);
  const published = await request(outgoingPath + '/publish', 'POST', { revision: pictured.revision, channels });
  const publisher = published.item;
  assert.deepEqual(published.results.map(({ published }) => published), [true, false]);
  assert.equal(publisher.listings.depop.status, 'publish_error');
  assert.equal((await request(outgoingPath + '/publish')).channels.find(({ key }) => key === 'ebay').listed, true);
  const retry = await request(outgoingPath + '/publish', 'POST', {
    revision: publisher.revision, channels: [channels[1]],
  });
  assert.deepEqual(retry.results, [{ key: 'depop', published: true }]);
  assert.equal(retry.item.listings.depop.productId, 10001);
  assert.equal(publisher.listings.ebay.status, 'live');
  assert.equal(publisher.listings.ebay.remoteId, '987654321013');
  const external = await request(outgoingPath + '/sales', 'POST', { market: 'poshmark', price: 28 });
  assert.equal(external.listings.ebay.status, 'auto_remove');
  assert.deepEqual(await request('/api/ebay/sync', 'POST'), { detected: 1 });
  assert.equal((await request(outgoingPath)).listings.ebay.status, 'removed');
  const synced = await request(incomingPath);
  assert.equal(synced.sales[0].price, 31);
  assert.equal(synced.listings.mercari.status, 'remove');
  assert.equal(synced.listings.ebay.status, 'sold');
  assert.deepEqual(await request('/api/ebay/sync', 'POST'), { detected: 0 });
});
