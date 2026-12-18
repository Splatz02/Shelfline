import { categories, compStats, conditions, markets, modes, money, priceFor, titleFor } from './marketplaces.mjs';
import { activeEstimate, dimensions, mercariLabel, parcelDetails, parcelSignature, services, shippingSources } from './shipping.mjs';

const page = document.querySelector('#page');
const dialog = document.querySelector('#dialog');
const toast = document.querySelector('#toast');
const keys = Object.keys(markets);
const state = { view: 'inventory', filter: 'all', term: '', dashboard: null, item: null, pending: [], dirty: false };
const stateLabels = {
  draft: 'Draft', live: 'Live', sold: 'Sold', attention: 'Needs attention', conflict: 'Possible double sale',
  preparing: 'Form opened', publishing: 'Publish in progress', publish_error: 'Publish needs review',
  remove: 'Remove or verify', auto_remove: 'eBay removal pending', removed: 'Closed',
};
const target = 'target="_blank" rel="noopener noreferrer"';
const draftStatuses = ['preparing', 'publishing', 'publish_error'];
const serviceOptions = Object.entries(services).map(([key, service]) => [key, service.name]);
const estimateNames = { manual: 'Entered estimate', preset: 'Preset estimate', 'usps-retail': 'USPS retail quote',
  'fedex-account': 'FedEx account quote', 'fedex-list': 'FedEx list quote' };
const depopConditions = {
  brand_new: 'Brand new', used_like_new: 'Like new', used_excellent: 'Used · excellent',
  used_good: 'Used · good', used_fair: 'Used · fair',
};
const depopFields = ['department', 'productType', 'condition', 'parcelSize', 'sizeSetId', 'sizeId', 'photoUrls'];
let toastTimeout;
let backgroundBusy = false;

function html(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function action(label, name, { style = '', data = '', type = 'button' } = {}) {
  return `<button type="${type}" class="button ${style}" data-action="${name}" ${data}>${html(label)}</button>`;
}
function jump(label, url, style = '') {
  return `<a class="button ${style}" href="${html(url)}" ${target}>${html(label)} ↗</a>`;
}
function icon(key, dim = false) {
  const market = markets[key];
  return market ? `<span class="market-icon ${market.color}${dim ? ' dim' : ''}" title="${market.name}" aria-label="${market.name}">${market.short}</span>` : '';
}
function pill(status) {
  return `<span class="pill ${html(status)}">${html(stateLabels[status] ?? status)}</span>`;
}
function checked(value) { return value ? ' checked' : ''; }
function selected(value, current) { return value === current ? ' selected' : ''; }
function dollars(value) { return value == null ? '—' : money(value); }
function field(label, name, value, { type = 'text', placeholder = '', span = false, extra = '' } = {}) {
  return `<label class="field${span ? ' span' : ''}">${html(label)}<input type="${type}" name="${name}" value="${html(value)}" placeholder="${html(placeholder)}" ${extra}></label>`;
}
function numberField(label, name, value, { min = 0, max = 10000, placeholder = '', span = false } = {}) {
  return field(label, name, value, { type: 'number', extra: `step="0.01" min="${min}" max="${max}"`, placeholder, span });
}
function selectField(label, name, entries, current, { empty, span } = {}) {
  return `<label class="field${span ? ' span' : ''}">${html(label)}<select name="${name}">${empty !== undefined ? `<option value="">${html(empty)}</option>` : ''}${entries.map(([value, label]) => `<option value="${html(value)}"${selected(value, current)}>${html(label)}</option>`).join('')}</select></label>`;
}
function textarea(label, name, value, { rows = 4, placeholder = '', span = false } = {}) {
  return `<label class="field${span ? ' span' : ''}">${html(label)}<textarea name="${name}" rows="${rows}" maxlength="4000" placeholder="${html(placeholder)}">${html(value)}</textarea></label>`;
}
function checkbox(label, name, value, prefix = '') {
  return `<label class="check"><input type="checkbox" name="${name}"${checked(value)}>${prefix}<span>${html(label)}</span></label>`;
}
function header(title, subtitle, actions = '') {
  return `<div class="header"><div><h1>${html(title)}</h1>${subtitle ? `<p class="subtitle">${html(subtitle)}</p>` : ''}</div><div class="header-actions">${actions}</div></div>`;
}
function back() { return '<a href="#" data-view="inventory" class="back">‹ Inventory</a>'; }
function briefDate(value) {
  return value ? new Date(value).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '—';
}

function notify(message, error = false) {
  window.clearTimeout(toastTimeout);
  toast.textContent = message;
  toast.dataset.error = error;
  toast.hidden = false;
  toastTimeout = window.setTimeout(() => { toast.hidden = true; }, error ? 10000 : 4000);
}

async function api(path, method = 'GET', body, rawType) {
  const headers = { 'X-Shelfline': 'local' };
  const options = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = rawType || 'application/json';
    options.body = rawType ? body : JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Shelfline could not complete the request.');
  return result;
}

async function reload() {
  state.dashboard = await api('/api/dashboard');
  if (state.item && state.view !== 'editor') {
    state.item = state.dashboard.items.find(({ id }) => id === state.item.id) ?? state.item;
  }
}

function stateOf(item) {
  if (item.sales.length > 1) return 'conflict';
  if (Object.values(item.listings).some(({ status }) => ['remove', 'auto_remove', 'publish_error', 'publishing'].includes(status))) return 'attention';
  if (item.sales.length) return 'sold';
  if (Object.values(item.listings).some(({ status }) => status === 'live')) return 'live';
  return 'draft';
}

function taskCount() {
  return state.dashboard.items.filter((item) => ['attention', 'conflict'].includes(stateOf(item))).length;
}

function nav() {
  const active = ['editor', 'item'].includes(state.view) ? 'inventory' : state.view;
  for (const element of document.querySelectorAll('.rail nav [data-view]')) {
    if (element.dataset.view === active) element.setAttribute('aria-current', 'page');
    else element.removeAttribute('aria-current');
  }
  document.querySelector('#nav-count').textContent = taskCount() || '';
  const ebay = state.dashboard.ebay;
  document.querySelector('#connection').innerHTML = `<button type="button" class="connection" data-view="accounts"><strong>${state.dashboard.browser ? html(state.dashboard.browser) + ' seller profile' : 'Seller accounts'}</strong><small>${ebay.configured ? 'eBay API · ' + html(ebay.environment) : 'Open marketplace sign-ins'}</small></button>`;
}

function empty(title, description, buttons = '', mark = '▤') {
  return `<div class="empty"><div class="empty-mark" aria-hidden="true">${mark}</div><h2>${html(title)}</h2><p class="muted">${html(description)}</p>${buttons}</div>`;
}

function summaryCard(item) {
  const photo = item.photos[0];
  return `<div class="record">${photo ? `<img class="thumb" src="/photos/${photo.id}" alt="">` : '<span aria-hidden="true" class="thumb-empty">▧</span>'}
    <div><strong><button data-action="open" data-id="${item.id}">${html(item.title)}</button></strong>
    <small>${html([item.brand, item.category, item.size].filter(Boolean).join(' · ') || 'SKU ' + item.id.slice(0, 8))}</small></div></div>`;
}

function filteredInventory() {
  const term = state.term.toLowerCase().trim();
  return state.dashboard.items.filter((item) => {
    const status = stateOf(item);
    const matches = state.filter === 'all' || state.filter === status ||
      (state.filter === 'attention' && status === 'conflict') || (state.filter === 'sold' && item.sales.length);
    return matches && (!term || [item.title, item.brand, item.category, item.size, item.id].join(' ').toLowerCase().includes(term));
  });
}

function inventoryResults() {
  const items = filteredInventory();
  if (!items.length) {
    if (state.dashboard.items.length) return empty('No matching items', 'Change your search or status filter.');
    return empty('Add your first item', 'Save your photos and listing details once, then choose where you want to list.',
      action('Add item', 'new', { style: 'primary' }));
  }
  return `<div class="table-scroll"><table><thead><tr><th scope="col">Item</th><th scope="col">Status</th><th scope="col">Marketplaces</th><th scope="col">Base / target</th><th scope="col"><span class="small">Open</span></th></tr></thead>
    <tbody>${items.map((item) => `<tr><td>${summaryCard(item)}</td><td>${pill(stateOf(item))}</td>
      <td><div class="icons">${[...new Set([...item.selected, ...Object.keys(item.listings)])].map((key) =>
        icon(key, !['live', 'sold'].includes(item.listings[key]?.status))).join('') || '—'}</div></td>
      <td>${item.base ? money(item.base) : '—'}</td><td>${action('View', 'open', { style: 'compact', data: `data-id="${item.id}"` })}</td></tr>`).join('')}</tbody></table></div>`;
}

function inventory() {
  const { items } = state.dashboard;
  const metrics = [
    ['all', 'Inventory', items.length], ['live', 'Live items', items.filter((item) => stateOf(item) === 'live').length],
    ['attention', 'Needs attention', taskCount()], ['sold', 'Sold items', items.filter((item) => item.sales.length).length],
  ];
  page.innerHTML = header('Inventory', 'Manage listings, prices and sales from one place.',
    action('+ New item', 'new', { style: 'primary' })) +
    `<div class="metrics">${metrics.map(([value, label, number]) => `<button class="metric ${value === 'attention' && number ? 'alert' : ''}"
      data-action="filter" data-filter="${value}" aria-pressed="${state.filter === value}"><span>${label}</span><strong>${number}</strong></button>`).join('')}</div>
    <section class="panel inventory" aria-label="Inventory items"><div class="toolbar">
      <input name="inventory-search" type="search" aria-label="Search inventory" placeholder="Search by item, brand or SKU" value="${html(state.term)}">
      <select name="inventory-filter" aria-label="Filter by status">${[['all', 'All items'], ['draft', 'Drafts'], ['live', 'Live'], ['attention', 'Needs attention'], ['sold', 'Sold']].map(([value, label]) =>
        `<option value="${value}"${selected(value, state.filter)}>${label}</option>`).join('')}</select>
    </div><div id="inventory-results">${inventoryResults()}</div></section>`;
}

function initialDraft() {
  return { title: '', description: '', brand: '', size: '', color: '', category: '', condition: '', specifics: '',
    base: '', cost: '', priceMode: 'net', parcel: {}, photos: [], listings: {}, sales: [], channels: {},
    selected: [...state.dashboard.settings.selected], comps: [], approvedVinted: false };
}

function previewRows(item) {
  return item.selected.map((key) => {
    const price = priceFor(key, item, state.dashboard.settings);
    return `<div class="price-row"><span>${icon(key)} ${markets[key].name}</span><strong>${item.base || item.channels[key]?.price != null ? dollars(price.price) : '—'}</strong>
      <small>${item.base || item.channels[key]?.price != null ? (price.price === null ? 'Target exceeds price limit' :
        `Est. take-home ${money(price.proceeds)} · profit ${money(price.profit)}`) : html(modes[price.rule.mode])}
        ${price.rule.shippingEstimate ? `<br>${html(price.rule.shippingEstimate)} · ${money(price.rule.mode === 'prepaid' ? price.rule.buyer : price.rule.seller)} ${price.rule.mode === 'prepaid' ? 'buyer shipping' : 'seller cost'}` : ''}
        ${price.rule.shippingPending ? `<br>${html(price.rule.shippingPending)}` : ''}</small></div>`;
  }).join('') || '<p class="small muted">Select a marketplace to see its estimate.</p>';
}

function marketChecks(active, prefix) {
  return `<div class="market-select">${keys.map((key) => checkbox(markets[key].name, prefix + key, active.includes(key), icon(key))).join('')}</div>`;
}

function photoGrid(item, editing = false, pending = []) {
  return `<div class="photos">${item.photos.map((photo, index) => `<figure class="photo">
      <a href="/photos/${photo.id}?download" download><img src="/photos/${photo.id}" alt="${html(photo.name)}"></a>
      <figcaption>${index === 0 && editing ? '<span>Cover</span>' : ''}
        ${editing && index !== 0 ? `<button type="button" class="text-action" data-action="cover" data-id="${photo.id}">Make cover</button>` : ''}
        ${editing ? `<button type="button" class="text-action" data-action="remove-photo" data-id="${photo.id}">Remove</button>` :
          `<a href="/photos/${photo.id}?download" download>${html(photo.name)}</a>`}</figcaption></figure>`).join('')}
      ${pending.map(({ file, url }, index) => `<figure class="photo"><img src="${html(url)}" alt="${html(file.name)}"><figcaption>
        <button type="button" class="text-action" data-action="remove-pending" data-index="${index}">Remove</button> <span>${html(file.name)}</span></figcaption></figure>`).join('')}</div>`;
}

function parcelFields(parcel) {
  return `<div class="grid four">${numberField('Weight (oz)', 'parcel-weight', parcel.weight || '', { max: 2400 })}
    ${numberField('Length (in)', 'parcel-length', parcel.length || '', { max: 150 })}
    ${numberField('Width (in)', 'parcel-width', parcel.width || '', { max: 150 })}
    ${numberField('Height (in)', 'parcel-height', parcel.height || '', { max: 150 })}</div>`;
}

function parcelSummary(parcel) {
  const estimate = activeEstimate(parcel);
  const info = parcelDetails(parcel);
  const mercari = mercariLabel(parcel);
  const service = services[parcel.service];
  if (!info) return '<p class="small muted">Enter packed weight and all three outside dimensions for service checks and rates.</p>';
  const ounces = info.billableOunces;
  const billed = ounces < 16 ? ounces + ' oz' : ounces / 16 + ' lb';
  return `<div class="stack">
    ${service ? `<p class="notice ${info.eligible ? '' : 'warn'}">${html(service.name)} · ${Math.round(info.lengthGirth * 10) / 10} in length + girth
      · ${info.eligible ? 'Estimated billed weight ' + billed : `Outside standard limits (up to ${info.maxWeight} lb and ${info.maxGirth} in length + girth${service.carrier === 'fedex' ? ', with a 108 in longest side' : ''})`}.
      ${info.eligible && service.carrier === 'usps' && info.lengthGirth > 108 ? ' Oversized pricing applies.' : ''}</p>` : ''}
    ${estimate ? `<p class="small"><strong>${money(estimate.amount)}</strong> · ${estimateNames[estimate.source]}
      ${estimate.destinationZip ? ' to ZIP ' + html(estimate.destinationZip) : ''} ${estimate.at ? '· ' + html(briefDate(estimate.at)) : ''}
      ${action('Clear estimate', 'clear-estimate', { style: 'compact subtle' })}</p>` :
      (parcel.estimate ? '<p class="small muted">The measurements or service changed. Get a new quote for this parcel.</p>' : '')}
    ${mercari ? `<p class="small muted">Mercari Best-rate estimate · ${html(mercari.name)} · ${money(mercari.amount)}. Confirm the offered label in Mercari.</p>` : ''}
    ${info.packed > 80 ? '<p class="small muted">Poshmark’s standard label covers a packed order up to 5 lb. Check upgrade pricing or eligibility before listing.</p>' : ''}
  </div>`;
}

function editor() {
  const item = state.item;
  page.innerHTML = back() + header(item.id ? 'Edit item' : 'New item', '',
    `<button type="submit" class="button primary" form="editor">Save item</button>`) +
    `<form id="editor" class="editor"><div class="stack roomy">
    <section class="panel stack"><div><h2>Photos</h2></div>
      <label class="photo-upload">Add photos <input type="file" name="photos" accept="image/jpeg,image/png,image/webp,image/avif,image/heic,image/heif,.heic,.heif" multiple>
      <span class="muted">Up to 24 photos, 10 MB each. The first photo is the cover.</span></label>
      <div id="draft-photos">${photoGrid(item, true, state.pending)}</div></section>
    <section class="panel stack"><div><h2>Item details</h2></div>
      ${field('Title', 'title', item.title, { placeholder: 'Brand, item name, size', extra: 'required maxlength="160"' })}
      ${textarea('Description', 'description', item.description, { rows: 5, placeholder: 'Condition, measurements, flaws and what’s included' })}
      <div class="grid">${selectField('Category', 'category', categories.map((name) => [name, name]), item.category, { empty: 'Choose a category' })}
        ${selectField('Condition', 'condition', Object.entries(conditions), item.condition, { empty: 'Choose a condition' })}
        ${field('Brand', 'brand', item.brand)}${field('Size', 'size', item.size)}${field('Color', 'color', item.color, { span: true })}
        ${textarea('Other item specifics', 'specifics', item.specifics, { rows: 2, span: true, placeholder: 'Material: Cotton\nStyle: Straight' })}</div></section>
    <section class="panel stack"><div><h2>Packed parcel</h2></div>
      ${selectField('Parcel preset', 'preset', state.dashboard.settings.parcels.map(({ name }, index) => [String(index), name]), '', { empty: 'Choose a preset or enter dimensions' })}
      ${selectField('Carrier service', 'parcel-service', serviceOptions, item.parcel.service, { empty: 'Choose USPS or FedEx' })}
      ${parcelFields(item.parcel)}
      <div id="parcel-summary">${parcelSummary(item.parcel)}</div>
      <div class="actions">${action('Estimate shipping', 'shipping-quote')}</div></section>
    <section class="panel stack channels"><div><h2>Marketplace details</h2><p class="small muted subtitle">Shared details carry over automatically. Open a marketplace to add overrides.</p></div>
      ${keys.map((key) => editorChannel(key, item)).join('')}</section>
    </div><div class="stack roomy">
    <section class="panel stack"><div><h2>Price &amp; earnings</h2></div>
      ${selectField('Pricing method', 'priceMode', [['net', 'Target take-home after fees and shipping'], ['base', 'Base listing price + marketplace adjustments']], item.priceMode)}
      ${numberField('Base price or target take-home ($)', 'base', item.base)}
      ${numberField('Your item cost ($)', 'cost', item.cost)}
      <div id="draft-prices">${previewRows(item)}</div>
      <p class="small muted">Estimates use your saved fee and shipping rules. Confirm label costs, taxes and fees before listing.</p></section>
    <section class="panel stack"><div><h2>Marketplaces</h2></div>${marketChecks(item.selected, 'market-')}</section>
    <section class="panel stack"><div><h2>Sold comparisons</h2><p class="small muted subtitle">Enter sold prices to calculate a range and median per marketplace.</p></div>
      ${item.comps.length ? compSummary(item) : ''}
      <div class="actions">${action('Add sold comparison', 'comp')}${jump('eBay sold search', soldSearch(item), 'compact')}</div></section>
    <div class="actions"><button type="submit" class="button primary">Save item</button>${action('Cancel', 'cancel-edit')}</div>
    </div></form>`;
}

function editorChannel(key, item) {
  const channel = item.channels[key] ?? {};
  const shipping = channel.shipping ?? {};
  const market = markets[key];
  return `<details><summary><span class="title-with-icon">${icon(key)} ${market.name}</span></summary><div class="stack">
    ${key === 'vinted' ? `<p class="notice warn">Vinted’s U.S. rules restrict commercial reselling on standard accounts. <a href="https://www.vinted.com/catalog-rules" ${target}>View Catalog Rules</a></p>${checkbox('This item is eligible for my Vinted account', 'vinted-approved', item.approvedVinted)}` : ''}
    <div class="grid">${field('Title override', key + '-title', channel.title, { placeholder: key === 'ebay' ? 'Defaults to shared title, up to 80 characters' : 'Use shared title', span: true })}
      ${textarea('Description override', key + '-description', channel.description, { rows: 2, placeholder: 'Use shared description', span: true })}
      ${field('Category', key + '-category', channel.category, { placeholder: 'Use shared category' })}
      ${selectField('Condition', key + '-condition', Object.entries(conditions), channel.condition, { empty: 'Use shared condition' })}
      ${field('Brand', key + '-brand', channel.brand, { placeholder: 'Use shared brand' })}
      ${field('Size', key + '-size', channel.size, { placeholder: 'Use shared size' })}
      ${field('Color', key + '-color', channel.color, { placeholder: 'Use shared color' })}
      ${numberField('Price override ($)', key + '-price', channel.price, { placeholder: 'Use pricing rule' })}
      ${selectField('Shipping method', key + '-mode', Object.entries(modes), shipping.mode, { empty: 'Use marketplace rule', span: true })}
      ${selectField('Shipping estimate source', key + '-source', Object.entries(shippingSources), shipping.source, { empty: 'Use marketplace rule', span: true })}
      ${numberField('Seller shipping cost ($)', key + '-seller', shipping.seller, { max: 1000, placeholder: 'Use marketplace rule' })}
      ${numberField('Buyer shipping charge ($)', key + '-buyer', shipping.buyer, { max: 1000, placeholder: 'Use marketplace rule' })}
      ${textarea('Listing note for you', key + '-note', channel.note, { rows: 2, span: true, placeholder: 'Parcel tier, handling, or another marketplace detail' })}
      ${key === 'ebay' ? `${field('eBay category ID', 'ebay-categoryId', channel.categoryId, { extra: 'inputmode="numeric" pattern="[0-9]*"' })}
        ${field('Shipping policy ID override', 'ebay-policyId', channel.policyId, { extra: 'inputmode="numeric" pattern="[0-9]*"' })}
        ${field('eBay condition notes', 'ebay-conditionNotes', channel.conditionNotes, { span: true, extra: 'maxlength="1000"', placeholder: 'Specific wear, damage or missing parts' })}
        ${state.dashboard.ebay.taxonomy ? `<div class="actions span">${action('Find eBay category', 'categories')}${action('Review category specifics', 'aspects')}</div>` : ''}
        ${textarea('eBay item specifics', 'ebay-aspects', channel.aspects, { rows: 3, span: true, placeholder: 'Brand: Example\nMaterial: Cotton | Polyester' })}
        <div class="notice span">This field replaces the shared specifics when filled. Use one name and value per line. Match eBay’s category fields.</div>` :
    textarea('Specifics override', key + '-aspects', channel.aspects, { span: true, rows: 2, placeholder: 'Use shared item specifics' })}</div>
    ${key === 'depop' ? depopEditor(channel.depop ?? {}) : ''}
    <p class="muted small">${html(market.shipping)}</p></div></details>`;
}

function depopEditor(fields) {
  return `<details><summary>Depop automatic publishing details</summary><div class="grid">
    ${selectField('Department', 'depop-api-department', [['womenswear', 'Womenswear'], ['menswear', 'Menswear'],
      ['kidswear', 'Kidswear'], ['everything-else', 'Everything else']], fields.department, { empty: 'Choose a department' })}
    ${field('Product type code', 'depop-api-productType', fields.productType, { placeholder: 'e.g. tshirts' })}
    ${selectField('Depop condition', 'depop-api-condition', Object.entries(depopConditions), fields.condition, { empty: 'Use shared condition when supported' })}
    ${field('Depop parcel tier ID', 'depop-api-parcelSize', fields.parcelSize, { placeholder: 'From Depop account details' })}
    ${field('Size set ID', 'depop-api-sizeSetId', fields.sizeSetId, { extra: 'inputmode="numeric" pattern="[0-9]*"' })}
    ${field('Size ID', 'depop-api-sizeId', fields.sizeId, { extra: 'inputmode="numeric" pattern="[0-9]*"' })}
    ${textarea('Public photo URLs', 'depop-api-photoUrls', fields.photoUrls, { span: true, placeholder: 'One HTTPS image URL per line, cover photo first' })}
    <p class="small muted span">Depop takes public image URLs and its own category, size and shipping IDs. <a href="https://partnerapi.depop.com/api-docs/concepts/taxonomy/" ${target}>Depop taxonomy</a></p>
  </div></details>`;
}

function soldSearch(item) {
  return 'https://www.ebay.com/sch/i.html?' + new URLSearchParams({ _nkw: item.title, LH_Sold: '1', LH_Complete: '1' });
}

function compSummary(item) {
  const groups = keys.concat('other').map((key) => [key, compStats(item.comps.filter(({ market }) => market === key))])
    .filter(([, stats]) => stats);
  if (!groups.length) return '<p class="small muted">No comparisons saved.</p>';
  return groups.map(([key, stats]) => `<div class="price-row"><span>${icon(key)}${markets[key]?.name ?? 'Other'}</span><strong>${money(stats.median)}</strong>
    <small>${money(stats.low)} – ${money(stats.high)} · ${stats.count} sold ${stats.count === 1 ? 'comparison' : 'comparisons'}
    ${state.view === 'editor' && markets[key] ? action('Use median as asking price', 'use-median', { style: 'compact subtle',
      data: `data-market="${key}" data-price="${stats.median.toFixed(2)}"` }) : ''}</small></div>`).join('');
}

function removalActions(item, key, listing) {
  const data = `data-id="${item.id}" data-market="${key}"`;
  return `${action(listing.url ? 'Open listing' : 'Open seller listings', 'open-market-listing', { data })}
    ${listing.status === 'auto_remove' && state.dashboard.settings.autoWithdraw ?
      action('Retry eBay removal', 'retry', { data }) : ''}
    ${action('Confirm closed', 'confirm-removed', { data, style: 'primary' })}`;
}

function channelPanel(item, key) {
  const market = markets[key];
  const listing = item.listings[key];
  const price = priceFor(key, item, state.dashboard.settings);
  const data = `data-id="${item.id}" data-market="${key}"`;
  let actions = '';
  if (['remove', 'auto_remove'].includes(listing?.status)) {
    actions = removalActions(item, key, listing);
  } else if (listing?.status === 'live') {
    actions = action('Open listing', 'open-market-listing', { data }) + action('Confirm closed', 'confirm-removed', { data });
  } else if (!item.sales.length) {
    if (listing?.kind !== 'api' && (key !== 'vinted' || item.approvedVinted)) {
      actions += action('Listing handoff', 'packet', { data, style: actions ? '' : 'primary' });
    }
    if (listing?.kind !== 'api') actions += action('Link existing listing', 'link', { data });
    if (listing && draftStatuses.includes(listing.status)) actions += action('Confirm closed', 'confirm-removed', { data });
  } else if (listing?.status === 'sold' && listing.url) actions = action('Open listing', 'open-market-listing', { data });
  const heading = `<div class="title-with-icon">${icon(key)}<h3>${market.name}</h3>${listing?.status ? pill(listing.status) : ''}</div>`;
  return `<section class="panel channel-panel">${heading}
    <p>${html(titleFor(key, item))}</p>
    <p class="muted">${price.price ? `<strong>${money(price.price)}</strong> draft price · ${money(price.proceeds)} est. take-home · ` : ''}${html(modes[price.rule.mode])}
    ${listing?.environment ? ' · ' + html(listing.environment) : ''}</p>
    ${!item.sales.length && price.rule.shippingPending ? `<p class="muted">${html(price.rule.shippingPending)}</p>` : ''}
    ${listing?.error ? `<p class="notice error">${html(listing.error)}</p>` : ''}
    ${key === 'vinted' && !item.approvedVinted && !listing ? '<p class="notice warn">Check Vinted eligibility before opening a new listing. Existing listings can be linked for tracking.</p>' : ''}
    ${listing?.status === 'preparing' ? '<p class="muted">Link the public listing after you post it, or confirm it was never published.</p>' : ''}
    ${actions ? `<div class="actions">${actions}</div>` : ''}</section>`;
}

function itemPage() {
  const item = state.item;
  const active = [...new Set([...item.selected, ...Object.keys(item.listings)])];
  const tasks = Object.values(item.listings).filter(({ status }) => ['remove', 'auto_remove'].includes(status));
  page.innerHTML = back() + header(item.title, [item.category, item.brand, item.size].filter(Boolean).join(' · '),
    pill(stateOf(item)) + action('Edit item', 'edit') +
    (!item.sales.length && active.length ? action('Publish to marketplaces', 'publish', { style: 'primary', data: `data-id="${item.id}"` }) : '') +
    action(item.sales.length ? 'Record another sale' : 'Record sale', 'sale')) +
    `<div class="editor">
      ${item.sales.length ? `<section class="span notice ${item.sales.length > 1 ? 'error' : (tasks.length ? 'warn' : '')}">
        ${item.sales.length > 1 ? 'Multiple sales were recorded for this one item. Review each order before fulfilling it.' :
      `Sale recorded on ${html(markets[item.sales[0].market]?.name ?? 'Other')}.${tasks.length ? ' Close the remaining listings below.' : ''}`}</section>` : ''}
      <div class="stack channels"><h2>Marketplace listings</h2>
        ${active.length ? active.map((key) => channelPanel(item, key)).join('') : '<p class="muted">Select marketplaces in Edit item before listing.</p>'}
        <details><summary>Link a listing on another marketplace</summary><div class="actions">
          ${keys.filter((key) => !active.includes(key)).map((key) => action(markets[key].name, 'link', {
            data: `data-id="${item.id}" data-market="${key}"`,
          })).join('') || '<p class="muted">All marketplaces are already shown above.</p>'}</div></details></div>
      <div class="stack">
        <section class="panel stack"><div class="actions"><h2>Photos</h2>${item.photos.length ? `<a class="button compact" href="/api/items/${item.id}/photos.zip" download>Download all</a>` : ''}</div>
          ${item.photos.length ? photoGrid(item) : '<p class="small muted">Add photos in Edit item.</p>'}</section>
        <section class="panel stack"><div><h2>Sold comparisons</h2></div>${compSummary(item)}
          <div class="actions">${action('Add sold comparison', 'comp')}${jump('eBay sold search', soldSearch(item), 'compact')}</div>
          ${item.comps.length ? `<details><summary>View saved comparisons</summary><div class="stack comp-notes">
            ${item.comps.map((comp, index) => `<div class="actions small">${icon(comp.market)} <strong>${money(comp.price)}</strong>
              ${comp.soldOn ? html(comp.soldOn) : ''} ${comp.url ? jump('Source', comp.url, 'compact') : ''}
              ${action('Remove', 'remove-comp', { style: 'compact subtle', data: `data-index="${index}"` })}</div>`).join('')}</div></details>` : ''}</section>
        ${item.sales.length ? `<section class="panel stack"><div><h2>Recorded sales</h2></div>
          ${item.sales.map((sale) => `<div class="price-row"><span>${icon(sale.market)}${html(markets[sale.market]?.name ?? 'Other')}</span><strong>${dollars(sale.price)}</strong>
            <small>${html(briefDate(sale.at))} · ${sale.source === 'ebay' ? 'Detected by eBay' : 'Recorded manually'}${sale.order ? ' · ' + html(sale.order) : ''}</small></div>`).join('')}</section>` : ''}
      </div></div>`;
}

function salesPage() {
  const { items, ebay, settings } = state.dashboard;
  const needRemoval = items.filter((item) => Object.values(item.listings).some(({ status }) => ['remove', 'auto_remove'].includes(status)));
  const publishReview = items.filter((item) => Object.values(item.listings).some(({ status }) => ['publish_error', 'publishing'].includes(status)));
  const history = items.flatMap((item) => item.sales.map((sale) => [item, sale])).sort(([, a], [, b]) => b.at.localeCompare(a.at));
  page.innerHTML = header('Sales & delisting', 'Review orders and close listings for items that have sold.',
    ebay.configured ? action('Check eBay orders', 'sync', { style: 'primary' }) : action('eBay setup', 'settings', { style: 'primary' })) +
    `<div class="stack roomy">${ebay.configured ? `<p class="notice ${ebay.sync.error ? 'error' : ''}">
      ${ebay.sync.error ? html(ebay.sync.error) : `eBay · ${html(ebay.environment)} · ${settings.poll ? 'Checks every two minutes while Shelfline is running' : 'Manual order checks'} · Last check ${html(briefDate(ebay.sync.checkedAt))}`}</p>` : ''}
    <section class="stack"><h2>Listings to close</h2>
      ${needRemoval.length ? needRemoval.map((item) => `<div class="panel sale-card">${summaryCard(item)}
        ${Object.entries(item.listings).filter(([, listing]) => ['remove', 'auto_remove'].includes(listing.status))
          .map(([key, listing]) => `<div class="channel-line stack"><div class="title-with-icon"><span class="title-with-icon">${icon(key)} <strong>${markets[key].name}</strong></span>${pill(listing.status)}</div>
            ${listing.error ? `<p class="notice error">${html(listing.error)}</p>` : ''}<div class="actions">${removalActions(item, key, listing)}</div></div>`).join('')}</div>`).join('') :
    '<div class="panel"><p class="muted">There are no outstanding removals.</p></div>'}</section>
    ${publishReview.length ? `<section class="stack"><h2>Publishing to review</h2>
      ${publishReview.map((item) => `<div class="panel sale-card">${summaryCard(item)}
        ${Object.entries(item.listings).filter(([, { status }]) => ['publish_error', 'publishing'].includes(status))
          .map(([key, listing]) => `<p class="notice warn">${markets[key].name} · ${html(listing.error ?? 'Review this listing from the item page.')}</p>`).join('')}</div>`).join('')}</section>` : ''}
    <section class="stack"><h2>Sale history</h2><div class="panel inventory">
      ${history.length ? `<div class="table-scroll"><table><thead><tr><th scope="col">Item</th><th scope="col">Marketplace</th><th scope="col">Recorded order</th><th scope="col">Sold price</th></tr></thead><tbody>
        ${history.map(([item, sale]) => `<tr><td>${summaryCard(item)}${item.sales.length > 1 ? pill('conflict') : ''}</td>
        <td><div class="title-with-icon">${icon(sale.market)} ${html(markets[sale.market]?.name ?? 'Other')}</div></td>
        <td>${html(briefDate(sale.at))}<br><small class="muted">${html(sale.order || (sale.source === 'ebay' ? 'Detected by eBay' : 'Manual entry'))}</small></td>
        <td>${dollars(sale.price)}</td></tr>`).join('')}</tbody></table></div>` :
    empty('No sales recorded', 'Record a sale from an item or check eBay orders after you connect your account.', '', '◷')}</div></section></div>`;
}

function ruleFields(key, rule) {
  return `<details><summary><span class="title-with-icon">${icon(key)} ${markets[key].name}</span></summary>
    <div class="grid fee-form">${selectField('Shipping method', key + '-mode', Object.entries(modes), rule.mode, { span: true })}
    ${selectField('Shipping estimate source', key + '-source', Object.entries(shippingSources), rule.source ?? 'manual', { span: true })}
    ${numberField('Seller shipping cost ($)', key + '-seller', rule.seller, { max: 1000 })}
    ${numberField('Buyer shipping charge ($)', key + '-buyer', rule.buyer, { max: 1000 })}
    ${numberField('Fee percentage', key + '-rate', rule.rate, { max: 50 })}
    ${numberField('Fixed fee ($)', key + '-fixed', rule.fixed, { max: 100 })}
    ${numberField('Estimated taxable fee basis (%)', key + '-tax', rule.tax, { max: 20 })}
    ${numberField('Price adjustment (%)', key + '-markup', rule.markup, { min: -100, max: 200 })}
    ${numberField('Price adjustment ($)', key + '-extra', rule.extra, { min: -1000, max: 1000 })}
    <div class="span">${checkbox('Apply percentage fee to buyer shipping', key + '-feeShipping', rule.feeShipping)}</div></div>
    <p class="muted small subtitle">${html(markets[key].shipping)}</p></details>`;
}

function presetRow(preset = {}) {
  return `<div class="grid preset-row">
    ${field('Name', 'preset-name', preset.name ?? '', { extra: 'maxlength="40"' })}
    ${numberField('Weight (oz)', 'preset-weight', preset.weight, { max: 2400 })}
    ${numberField('Length (in)', 'preset-length', preset.length, { max: 150 })}
    ${numberField('Width (in)', 'preset-width', preset.width, { max: 150 })}
    ${numberField('Height (in)', 'preset-height', preset.height, { max: 150 })}
    ${selectField('Carrier service', 'preset-service', serviceOptions, preset.service ?? '', { empty: 'Any' })}
    ${numberField('Saved cost ($)', 'preset-budget', preset.budget, { max: 1000, placeholder: 'Optional' })}
    ${action('Remove', 'delete-preset', { style: 'compact subtle' })}</div>`;
}

function zipField(label, name, value) {
  return field(label, name, value, { extra: 'inputmode="numeric" pattern="[0-9]{5}" maxlength="5"', placeholder: '5-digit ZIP' });
}

function accountsPage() {
  const { accounts = {}, browser, ebay } = state.dashboard;
  page.innerHTML = header('Marketplace accounts', 'Sign in once per marketplace in the seller browser used for listing handoffs.') +
    `<div class="stack roomy settings-panel">
      <p class="notice ${browser ? '' : 'warn'}">${browser ?
        `Shelfline opens seller pages in a dedicated ${html(browser)} profile. Sign in there, check the seller name, then mark the account verified here. Each marketplace can ask you to sign in again when its session expires.` :
        'Install Chrome or Microsoft Edge on this PC to open a dedicated seller browser.'}</p>
      ${keys.map((key) => {
        const account = accounts[key];
        const data = `data-market="${key}"`;
        return `<section class="panel channel-panel">
          <div class="title-with-icon">${icon(key)}<h3>${markets[key].name}</h3>
          ${account?.verifiedAt ? '<span class="pill live">Manually confirmed</span>' : '<span class="pill draft">Sign-in unconfirmed</span>'}</div>
          ${account?.verifiedAt ? `<p class="muted">Last confirmed by you ${html(briefDate(account.verifiedAt))}</p>` : ''}
          ${key === 'ebay' ? `<p class="muted">Browser sign-in is for assisted listing. eBay API ${ebay.configured ?
            'credentials loaded for ' + html(ebay.environment) : 'publishing and order checks require eBay developer authorization'}.</p>` : ''}
          <div class="actions">${browser ? action('Open seller sign-in', 'open-account', { style: 'primary', data }) : ''}
          ${account?.verifiedAt ? action('Clear confirmation', 'verify-account', { data: data + ' data-verified="false"' }) :
          (account?.openedAt ? action('I verified the account', 'verify-account', { data: data + ' data-verified="true"' }) : '')}
          ${key === 'ebay' ? action('eBay API settings', 'settings') : ''}</div></section>`;
      }).join('')}</div>`;
}

function settingsPage() {
  const { settings, ebay, depop, carriers = {} } = state.dashboard;
  page.innerHTML = header('Settings', 'Set defaults for new items and manage eBay order monitoring.',
    '<button type="submit" form="settings" class="button primary">Save settings</button>') +
    `<form id="settings" class="stack roomy settings-panel">
      <section class="panel stack"><div><h2>eBay connection</h2></div>
        <p class="notice ${ebay.setupError ? 'error' : ''}">${ebay.setupError ? html(ebay.setupError) :
          ebay.configured ? `Credentials loaded for eBay ${html(ebay.environment)}. Test the connection below.` :
            'Add developer credentials to ebay.local.json, then restart Shelfline. The README explains where to get the keys and seller policy IDs.'}</p>
        <div class="actions">${jump('eBay developer portal', 'https://developer.ebay.com/my/keys')}${ebay.configured ? action('Test connection & view IDs', 'ebay-setup') : ''}</div>
        ${checkbox('Check eBay orders automatically while Shelfline is running', 'poll', settings.poll)}
        ${checkbox('Automatically end eBay listings created here when an item sells elsewhere', 'autoWithdraw', settings.autoWithdraw)}
        <p class="small muted">A sale on an assisted marketplace needs manual recording. Close its other listings in Sales &amp; delisting.</p></section>
      <section class="panel stack"><div><h2>Depop connection</h2></div>
        <p class="notice ${depop?.setupError ? 'error' : ''}">${depop?.setupError ? html(depop.setupError) :
          depop?.configured ? 'Depop partner credentials loaded for ' + html(depop.environment) + '.' :
          'Set up an approved Depop Selling API key in depop.local.json to enable automatic publishing.'}</p>
        <div class="actions">${jump('Depop API setup', 'https://partnerapi.depop.com/api-docs/getting-started/your-first-listing/')}
          ${depop?.configured ? action('Test connection & view shipping IDs', 'depop-setup') : ''}</div></section>
      <section class="panel stack"><div><h2>Default marketplaces</h2></div>${marketChecks(settings.selected, 'market-')}</section>
      <section class="panel stack"><div><h2>Pricing and shipping rules</h2>
        <p class="subtitle small">Default estimates for U.S. sellers. Set actual fees, shipping and tax assumptions for your account and item category. Enter shipping charges before using target take-home pricing.</p></div>
        ${keys.map((key) => ruleFields(key, settings.rules[key])).join('')}</section>
      <section class="panel stack"><div><h2>Parcel presets</h2>
        <p class="subtitle small">Save your packed weights, dimensions, carrier service and an optional reusable label estimate.</p></div>
        <div class="preset-list stack">${settings.parcels.map(presetRow).join('')}</div><div class="actions">${action('Add parcel preset', 'add-preset')}</div></section>
      <section class="panel stack"><div><h2>Carrier rates</h2>
        <p class="subtitle small">Set your shipping ZIP and a representative destination for price planning. Quotes for a different buyer ZIP may vary.</p></div>
        <div class="grid">${zipField('Ship-from ZIP', 'originZip', settings.originZip)}
          ${zipField('Default destination ZIP', 'estimateZip', settings.estimateZip)}</div>
        <p class="notice ${carriers.error ? 'error' : ''}">${carriers.error ? html(carriers.error) :
          `USPS API · ${carriers.usps ? 'credentials loaded' : 'manual estimates'} · FedEx API · ${carriers.fedex ? 'credentials loaded' : 'manual estimates'}`}</p>
        <p class="small muted">To enable carrier quotes directly in Shelfline, enter your carrier developer credentials in carriers.local.json and restart. See the README. You can use the carrier calculators and saved preset amounts immediately.</p>
      </section>
      <div class="actions"><button type="submit" class="button primary">Save settings</button></div></form>`;
}

function render() {
  nav();
  if (state.view === 'editor') editor();
  else if (state.view === 'item') itemPage();
  else if (state.view === 'sales') salesPage();
  else if (state.view === 'accounts') accountsPage();
  else if (state.view === 'settings') settingsPage();
  else inventory();
  document.title = (page.querySelector('h1')?.textContent ?? 'Inventory') + ' · Shelfline';
}

function clearPending() {
  for (const photo of state.pending) URL.revokeObjectURL(photo.url);
  state.pending = [];
}

function navigate(view, item = null, { force = false } = {}) {
  if (state.dirty && !force && !window.confirm('Leave without saving these changes?')) return false;
  state.view = view;
  state.item = item;
  state.dirty = false;
  clearPending();
  if (dialog.open) dialog.close();
  render();
  document.querySelector('main').focus({ preventScroll: true });
  window.scrollTo(0, 0);
  return true;
}

function read(form, name) {
  const input = form.elements.namedItem(name);
  return input?.type === 'checkbox' ? input.checked : input?.value ?? '';
}

function shippingFields(form, key) {
  return Object.fromEntries(['mode', 'source', 'seller', 'buyer'].map((part) => [part, read(form, key + '-' + part)]));
}

function draftFromForm(form) {
  const shared = ['title', 'description', 'brand', 'size', 'color', 'category', 'condition', 'specifics', 'base', 'cost', 'priceMode'];
  const fields = Object.fromEntries(shared.map((key) => [key, read(form, key)]));
  const channels = Object.fromEntries(keys.map((key) => {
    const names = ['title', 'description', 'category', 'condition', 'brand', 'size', 'color', 'price', 'note', 'aspects'];
    if (key === 'ebay') names.push('categoryId', 'policyId', 'conditionNotes');
    const channel = Object.fromEntries(names.map((name) => [name, read(form, key + '-' + name)]));
    if (channel.price === '') channel.price = null;
    const shipping = Object.fromEntries(Object.entries(shippingFields(form, key)).filter(([, value]) => value !== ''));
    return [key, { ...channel, shipping, ...(key === 'depop' ? {
      depop: Object.fromEntries(depopFields.map((field) => [field, read(form, 'depop-api-' + field)])),
    } : {}) }];
  }));
  return {
    ...state.item, ...fields, channels,
    base: Number(fields.base), cost: Number(fields.cost),
    parcel: { ...state.item.parcel, ...Object.fromEntries(['weight', ...dimensions, 'service'].map((key) => [key, read(form, 'parcel-' + key)])) },
    selected: keys.filter((key) => read(form, 'market-' + key)),
    approvedVinted: read(form, 'vinted-approved'),
  };
}

function settingsFromForm(form) {
  return {
    selected: keys.filter((key) => read(form, 'market-' + key)),
    rules: Object.fromEntries(keys.map((key) => [key, {
      ...shippingFields(form, key),
      ...Object.fromEntries(['rate', 'fixed', 'tax', 'markup', 'extra', 'feeShipping'].map((part) => [part, read(form, key + '-' + part)])),
    }])),
    parcels: Array.from(form.querySelectorAll('.preset-row'), (row) =>
      Object.fromEntries(['name', 'weight', ...dimensions, 'service', 'budget'].map((key) => [key, row.querySelector(`[name="preset-${key}"]`).value]))),
    originZip: read(form, 'originZip'), estimateZip: read(form, 'estimateZip'),
    poll: read(form, 'poll'), autoWithdraw: read(form, 'autoWithdraw'),
  };
}

function refreshDraftPrices() {
  const form = document.querySelector('#editor');
  if (form) {
    const draft = draftFromForm(form);
    document.querySelector('#draft-prices').innerHTML = previewRows(draft);
    document.querySelector('#parcel-summary').innerHTML = parcelSummary(draft.parcel);
  }
}

async function useItem(id) {
  if (state.item?.id === id && state.view === 'item') return state.item;
  return state.dashboard.items.find((item) => item.id === id) ?? api('/api/items/' + id);
}

async function refreshItem(item) {
  state.item = item;
  await reload();
  render();
}

function showDialog(title, content) {
  dialog.innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${html(title)}</h2>${action('Close', 'close', { style: 'compact subtle' })}</div>${content}`;
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  if (!dialog.open) dialog.showModal();
}

function dialogForm(id, fields, label) {
  return `<form id="${id}" class="stack">${fields}<p class="inline-error" role="alert" hidden></p><div class="actions">
    <button type="submit" class="button primary">${html(label)}</button></div></form>`;
}

function quoteDialog() {
  const parcel = draftFromForm(document.querySelector('#editor')).parcel;
  const service = services[parcel.service];
  if (!service) throw new Error('Choose USPS or FedEx in Packed parcel first.');
  const info = parcelDetails(parcel);
  if (!info?.eligible) throw new Error('Enter the packed weight and dimensions within the selected service’s limits.');
  const estimate = activeEstimate(parcel);
  const { settings, carriers } = state.dashboard;
  state.liveQuote = null;
  showDialog(service.name + ' shipping estimate', dialogForm('quote-form',
    `<p>${html(parcel.weight)} oz · ${html([info.length, info.width, info.height].join(' × '))} in</p>
      <div class="grid">${zipField('Ship-from ZIP', 'quote-origin', estimate?.originZip || settings.originZip)}
        ${zipField('Destination ZIP', 'quote-destination', estimate?.destinationZip || settings.estimateZip)}</div>
      <div class="actions">${carriers?.[service.carrier] ? action('Get carrier quote', 'fetch-quote') : ''}
        ${jump('Open carrier calculator', service.calculator)}</div>
      <p id="shipping-quote-status" class="small muted" role="status">Use a representative destination before listing, or enter a label estimate you already have. Carrier quotes can differ from your marketplace’s label price.</p>
      ${field('Estimated label cost ($)', 'quote-amount', estimate?.amount, {
        type: 'number', extra: 'min="0" max="1000" step="0.01" required',
      })}`, 'Use this estimate'));
}

async function fetchQuote(button) {
  const form = button.closest('form');
  const parcel = draftFromForm(document.querySelector('#editor')).parcel;
  const originZip = read(form, 'quote-origin');
  const destinationZip = read(form, 'quote-destination');
  if (![originZip, destinationZip].every((zip) => /^\d{5}$/.test(zip))) {
    throw new Error('Enter five-digit shipping and destination ZIP codes.');
  }
  const status = form.querySelector('#shipping-quote-status');
  status.textContent = 'Checking the carrier rate…';
  try {
    const estimate = await api('/api/shipping/quote', 'POST', { parcel, originZip, destinationZip });
    state.liveQuote = estimate;
    form.elements.namedItem('quote-amount').value = Number(estimate.amount).toFixed(2);
    status.textContent = estimateNames[estimate.source] + ' · ' + money(estimate.amount) + ' to ZIP ' + estimate.destinationZip;
  } catch (error) {
    status.textContent = 'You can enter a quote from the carrier calculator.';
    throw error;
  }
}

function linkDialog(item, key) {
  showDialog('Link ' + markets[key].name + ' listing', dialogForm('link-form',
    `<input type="hidden" name="itemId" value="${item.id}"><input type="hidden" name="market" value="${key}">
    ${field('Public listing URL', 'url', item.listings[key]?.url, { type: 'url', extra: 'required', placeholder: 'https://…' })}
    <p class="muted small">${item.sales.length ? 'The listing will be added to your removal queue.' :
      'Paste the published item page to track it alongside your other listings.'}</p>`, 'Link listing'));
}

function saleDialog(item) {
  const marketsOnItem = keys.filter((key) => item.selected.includes(key) || item.listings[key]);
  const options = [...new Set([...marketsOnItem, ...keys, 'other'])].map((key) => [key, markets[key]?.name ?? 'Other / offline']);
  showDialog('Record a sale', dialogForm('sale-form',
    `<input type="hidden" name="itemId" value="${item.id}"><p>${html(item.title)}</p>
      ${item.sales.length ? '<p class="notice warn">This is for an additional sale of the same unit. It will flag a possible double sale.</p>' : ''}
      ${selectField('Sold on', 'market', options, '', { empty: 'Choose a marketplace' })}
      ${numberField('Sold price ($)', 'price', '', { placeholder: 'Optional' })}
      ${field('Order reference', 'order', '', { placeholder: 'Optional', extra: 'maxlength="150"' })}
      <p class="muted small">Other live listings go into the removal queue. An app-published eBay listing can close automatically if enabled.</p>`, 'Record sale'));
}

function packetDialog(item, key) {
  const market = markets[key];
  const channel = item.channels[key] ?? {};
  const stats = priceFor(key, item, state.dashboard.settings);
  const parcel = item.parcel;
  const packedSize = [parcel.length, parcel.width, parcel.height].every(Boolean) ?
    [parcel.length, parcel.width, parcel.height].join(' × ') + ' in' : '';
  const rows = [
    ['Title', titleFor(key, item)],
    ['Description', channel.description || item.description],
    ['Price (USD)', stats.price ? Number(stats.price).toFixed(2) : ''],
    ['Category', channel.category || item.category],
    ['Condition', conditions[channel.condition || item.condition]],
    ['Brand', channel.brand || item.brand], ['Size', channel.size || item.size], ['Color', channel.color || item.color],
    ['Item specifics', channel.aspects || item.specifics],
    ['Shipping', [modes[stats.rule.mode], stats.rule.shippingEstimate, stats.buyerShipping ? money(stats.buyerShipping) + ' buyer shipping' : '',
      stats.sellerShipping ? money(stats.sellerShipping) + ' seller cost' : '', parcel.weight ? parcel.weight + ' oz' : '', packedSize].filter(Boolean).join(' · ')],
    ['Listing note for you', channel.note],
  ].filter(([, value]) => value);
  showDialog(market.name + ' listing handoff', `<div class="stack">
    <div class="actions">${action('Open listing form', 'prepare', { style: 'primary', data: `data-id="${item.id}" data-market="${key}"` })}
      ${action('Link posted listing', 'link', { data: `data-id="${item.id}" data-market="${key}"` })}
      ${item.photos.length ? `<a class="button" href="/api/items/${item.id}/photos.zip" download>Download photos</a>` : ''}</div>
    <p class="small muted">The seller form opens in Shelfline’s ${html(state.dashboard.browser ?? 'dedicated')} browser profile. Copy the fields, attach the photos, publish, and link the public item page here.</p>
    <div class="packet">${rows.map(([label, value], index) => `<div class="packet-row"><div><b>${label}</b><p id="packet-${index}">${html(value)}</p></div>
      ${action('Copy', 'copy', { style: 'compact', data: `data-copy="packet-${index}"` })}</div>`).join('')}</div>
    <p class="notice">${html(market.shipping)}</p></div>`);
}

async function saveEditor(form) {
  const draft = draftFromForm(form);
  const saved = await api(draft.id ? '/api/items/' + draft.id : '/api/items', draft.id ? 'PUT' : 'POST', draft);
  state.item = saved;
  while (state.pending.length) {
    const photo = state.pending[0];
    try {
      state.item = await api(`/api/items/${saved.id}/photos?name=${encodeURIComponent(photo.file.name)}`, 'POST', photo.file, photo.type);
    } catch (error) {
      document.querySelector('#draft-photos').innerHTML = photoGrid(state.item, true, state.pending);
      throw new Error('Item details were saved. ' + error.message);
    }
    URL.revokeObjectURL(photo.url);
    state.pending.shift();
  }
  await reload();
  navigate('item', state.item, { force: true });
  notify('Item saved.');
}

function uploadFiles(files) {
  for (const file of files) {
    const extension = file.name.split('.').at(-1)?.toLowerCase();
    const type = ({
      jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
      avif: 'image/avif', heic: 'image/heic', heif: 'image/heif',
    })[extension] || file.type;
    if (state.pending.length + state.item.photos.length >= 24) {
      notify('Use up to 24 photos per item.', true);
      break;
    }
    if (file.size > 10 * 1024 * 1024 || !['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/heic', 'image/heif'].includes(type)) {
      notify(file.name + ' could not be added. Use a supported photo format under 10 MB.', true);
      continue;
    }
    state.pending.push({ file, type, url: URL.createObjectURL(file) });
    state.dirty = true;
  }
  document.querySelector('#draft-photos').innerHTML = photoGrid(state.item, true, state.pending);
}

function compDialog() {
  showDialog('Add a sold comparison', dialogForm('comp-form',
    `<div class="grid">${selectField('Marketplace', 'market', keys.concat('other').map((key) => [key, markets[key]?.name ?? 'Other']), 'ebay')}
      ${field('Sold price ($)', 'price', '', { type: 'number', extra: 'required min="0.01" max="10000" step="0.01"' })}
      ${field('Sale date', 'soldOn', '', { type: 'date' })}${field('Source listing URL', 'url', '', { type: 'url', span: true })}
      </div>`, 'Add comparison'));
}

async function updateComps(comps) {
  if (state.view === 'editor') {
    state.item = { ...draftFromForm(document.querySelector('#editor')), comps };
    state.dirty = true;
    render();
  } else {
    const item = await api('/api/items/' + state.item.id, 'PUT', { ...state.item, comps });
    await refreshItem(item);
  }
}

function categoriesDialog() {
  const draft = draftFromForm(document.querySelector('#editor'));
  showDialog('Find an eBay category', dialogForm('categories-form',
    `${field('Search by item name', 'query', draft.channels.ebay.title || draft.title, { extra: 'required' })}
    <div id="taxonomy-results" class="stack"></div>`, 'Search categories'));
}

function parseAspects(value) {
  return new Map(value.split(/\r?\n/).map((line) => {
    const split = line.indexOf(':');
    return split > 0 ? [line.slice(0, split).trim().toLowerCase(), line.slice(split + 1).trim()] : ['', ''];
  }).filter(([name, value]) => name && value));
}

async function aspectsDialog() {
  const item = draftFromForm(document.querySelector('#editor'));
  const channel = item.channels.ebay;
  if (!/^\d+$/.test(channel.categoryId)) throw new Error('Select or enter an eBay category ID first.');
  const fields = await api('/api/ebay/aspects?category=' + encodeURIComponent(channel.categoryId));
  const shared = parseAspects(item.specifics);
  for (const [name, value] of [
    ['brand', channel.brand || item.brand], ['size', channel.size || item.size], ['color', channel.color || item.color],
  ]) {
    if (value && !shared.has(name)) shared.set(name, value);
  }
  const overrides = parseAspects(channel.aspects);
  const shown = fields.filter((field) => field.required || shared.has(field.name.toLowerCase()) || overrides.has(field.name.toLowerCase()));
  state.aspectNames = shown.map(({ name }) => name);
  showDialog('Review eBay category specifics', dialogForm('aspects-form',
    `<p class="notice">Shared values appear when the field names match. Verify the required fields and allowed values for this category.</p>
    <div class="grid">${shown.map(({ name, required, values }, index) => {
      const value = overrides.get(name.toLowerCase()) ?? shared.get(name.toLowerCase()) ?? '';
      return field(name + (required ? ' (required)' : ''), 'aspect-' + index, value,
        { extra: `list="aspect-values-${index}"${required ? ' required' : ''}` }) +
        `<datalist id="aspect-values-${index}">${values.map((option) => `<option value="${html(option)}"></option>`).join('')}</datalist>`;
    }).join('')}</div>`, 'Apply specifics'));
}

async function showEbaySetup() {
  const setup = await api('/api/ebay/setup');
  showDialog('eBay seller policies and locations', `<div class="stack"><p class="muted">Copy the IDs for the policies and location you want to use into ebay.local.json, then restart Shelfline.</p>
    ${Object.entries(setup.policies).map(([kind, policies]) => `<section class="stack divider"><h3>${html(kind)} policies</h3>
      ${policies.length ? policies.map(({ id, name, shipping }) => `<div class="small"><strong>${html(name)}</strong> · <code>${html(id)}</code>
        ${shipping?.map(({ type, services }) => `<p>${html(type)} · ${(services ?? []).map((service) =>
          html(service.shippingServiceCode) + (service.freeShipping ? ' (free)' : (service.cost ? ' (' + html(service.cost) + ')' : ''))).join(', ')}</p>`).join('') ?? ''}</div>`).join('') :
        '<p class="muted small">No policies found. Create one in Seller Hub.</p>'}</section>`).join('')}
    <section class="stack divider"><h3>Inventory locations</h3>
      ${setup.locations.length ? setup.locations.map(({ key, name, status }) => `<p class="small"><strong>${html(name || key)}</strong> · <code>${html(key)}</code> · ${html(status)}</p>`).join('') :
        '<p class="muted small">No inventory locations found. See the README to create one.</p>'}</section></div>`);
}

async function showDepopSetup() {
  const { username, addresses, providers } = await api('/api/depop/shop');
  showDialog('Depop API account and shipping', `<div class="stack"><p>Connected as <strong>${html(username)}</strong></p>
    <h3>Address IDs</h3>
    ${addresses.map(({ id, city, state }) => `<p>${html([city, state].filter(Boolean).join(', '))} · <code>${html(id)}</code></p>`).join('') ||
      '<p>Add a U.S. shipping address in Depop.</p>'}
    <h3>Shipping providers and parcel tiers</h3>
    ${providers.flatMap(({ id, parcels }) => parcels.map((parcel) => `<p>${html(id)} · <code>${html(parcel.id)}</code>
      · ${html(parcel.title)} · ${html(parcel.subtitle)}${parcel.cost != null ? ' · ' + money(Number(parcel.cost)) : ''}</p>`)).join('') ||
      '<p>Save a seller address ID in depop.local.json, restart Shelfline, and check again.</p>'}</div>`);
}

async function showPublishReview(id) {
  const preview = await api(`/api/items/${id}/publish`);
  state.publishReview = { id, ...preview };
  const ready = preview.channels.filter((entry) => !entry.reason && !entry.listed);
  const rows = preview.channels.map(({ key, environment, price, shippingMode, reason, listed }) =>
    `<div class="channel-line stack"><div class="title-with-icon">${icon(key)}<strong>${markets[key].name}</strong></div>
      ${reason || listed ? `<p class="small muted">${html(listed ? 'Already listed' : reason)}</p>` :
    checkbox(`${environment === 'production' ? 'Live' : 'Test'} · ${dollars(price)} · ${modes[shippingMode]}`, 'publish-' + key, true)}</div>`).join('');
  showDialog('Publish to marketplaces', ready.length ? dialogForm('publish-form',
    '<p>Publish one unit to each selected marketplace. Live listings may be purchased as soon as they publish.</p>' + rows,
    'Publish selected') : `<div class="stack"><p>No selected marketplace is ready for automatic publishing.</p>${rows}</div>`);
}

async function submitPublish(form) {
  const { id, revision, channels } = state.publishReview;
  const selected = channels.filter(({ key }) => read(form, 'publish-' + key))
    .map(({ key, environment, price, shippingMode }) => ({ key, confirmEnvironment: environment, price, shippingMode }));
  if (!selected.length) throw new Error('Select a marketplace to publish.');
  const result = await api(`/api/items/${id}/publish`, 'POST', { revision, channels: selected });
  await refreshItem(result.item);
  showDialog('Publishing results', `<div class="stack">${result.results.map(({ key, published, error }) =>
    `<div class="notice ${published ? '' : 'error'}"><strong>${markets[key].name}</strong> ·
      ${published ? 'Published' : html(error)}</div>`).join('')}
    ${result.results.some(({ published }) => !published) ? action('Review remaining listings', 'publish', {
      data: `data-id="${id}"`, style: 'primary',
    }) : ''}</div>`);
}

async function clicked(button) {
  const name = button.dataset.action;
  const { id, market, copy } = button.dataset;
  if (button.dataset.view) {
    navigate(button.dataset.view);
    return;
  }
  if (name === 'settings') navigate('settings');
  else if (name === 'new') navigate('editor', initialDraft());
  else if (name === 'edit') navigate('editor', state.item);
  else if (name === 'open') navigate('item', await useItem(id));
  else if (name === 'cancel-edit') navigate(state.item.id ? 'item' : 'inventory',
    state.dashboard.items.find(({ id }) => id === state.item.id) ?? null);
  else if (name === 'filter') {
    state.filter = button.dataset.filter;
    inventory();
    page.querySelector(`[data-filter="${state.filter}"]`)?.focus({ preventScroll: true });
  } else if (name === 'close') dialog.close();
  else if (name === 'shipping-quote') quoteDialog();
  else if (name === 'fetch-quote') await fetchQuote(button);
  else if (name === 'clear-estimate') {
    delete state.item.parcel.estimate;
    state.dirty = true;
    refreshDraftPrices();
  } else if (name === 'open-account' || name === 'verify-account') {
    const verified = button.dataset.verified === 'true';
    const opening = name === 'open-account';
    state.dashboard.accounts = await api(`/api/accounts/${market}/${opening ? 'open' : 'verify'}`, 'POST',
      opening ? undefined : { verified });
    render();
    notify(opening ? 'Opened ' + markets[market].name + ' in Shelfline’s seller profile.' :
      (verified ? 'Sign-in confirmation saved.' : 'Sign-in confirmation cleared.'));
  } else if (name === 'open-market-listing') {
    await api(`/api/items/${id}/listing/${market}/open`, 'POST');
    notify('Opened in Shelfline’s seller profile.');
  }
  else if (name === 'comp') compDialog();
  else if (name === 'use-median') {
    const form = document.querySelector('#editor');
    form.elements.namedItem(market + '-price').value = button.dataset.price;
    form.elements.namedItem('market-' + market).checked = true;
    state.dirty = true;
    refreshDraftPrices();
    notify(markets[market].name + ' price updated in the draft.');
  }
  else if (name === 'remove-comp') {
    const comps = state.item.comps.filter((_, index) => index !== Number(button.dataset.index));
    await updateComps(comps);
    notify('Comparison removed.');
  } else if (name === 'packet') packetDialog(await useItem(id), market);
  else if (name === 'link') linkDialog(await useItem(id), market);
  else if (name === 'sale') saleDialog(state.item);
  else if (name === 'copy') {
    const value = document.getElementById(copy).textContent;
    if (navigator.clipboard) await navigator.clipboard.writeText(value);
    else {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById(copy));
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      return notify('Text selected. Press Ctrl+C to copy.');
    }
    notify('Copied.');
  } else if (name === 'prepare') {
    const item = await api(`/api/items/${id}/listing/${market}/open_form`, 'POST');
    await refreshItem(item);
    notify('Seller form opened in Shelfline’s browser profile.');
  } else if (name === 'confirm-removed') {
    showDialog('Confirm ' + markets[market].name + ' listing is closed', dialogForm('remove-form',
      `<input type="hidden" name="itemId" value="${id}"><input type="hidden" name="market" value="${market}">
      <p class="notice">Check the seller account first. Confirm after you have ended the listing or verified that it was never published.</p>
      <div class="actions">${action('Open seller account', 'open-market-listing', { data: `data-id="${id}" data-market="${market}"` })}</div>`, 'Confirm closed'));
  } else if (name === 'retry') {
    const item = await api(`/api/items/${id}/listing/${market}/retry`, 'POST');
    await refreshItem(item);
    notify(item.listings[market].error || 'eBay removal checked.', Boolean(item.listings[market].error));
  } else if (name === 'publish') await showPublishReview(id);
  else if (name === 'depop-setup') await showDepopSetup();
  else if (name === 'sync') {
    try {
      const result = await api('/api/ebay/sync', 'POST');
      notify(result.detected ? `Recorded or matched ${result.detected} eBay sale${result.detected === 1 ? '' : 's'}.` : 'eBay check complete. No new linked sales found.');
    } finally {
      await reload();
      render();
    }
  } else if (name === 'cover' || name === 'remove-photo') {
    const item = await api(`/api/items/${state.item.id}/photos/${id}/${name === 'cover' ? 'cover' : 'remove'}`, 'POST',
      { revision: state.item.revision });
    state.item = { ...state.item, photos: item.photos, revision: item.revision };
    document.querySelector('#draft-photos').innerHTML = photoGrid(state.item, true, state.pending);
  } else if (name === 'remove-pending') {
    const [removed] = state.pending.splice(Number(button.dataset.index), 1);
    URL.revokeObjectURL(removed.url);
    document.querySelector('#draft-photos').innerHTML = photoGrid(state.item, true, state.pending);
  } else if (name === 'add-preset') {
    const list = document.querySelector('.preset-list');
    if (list.childElementCount >= 12) throw new Error('Save up to 12 parcel presets.');
    list.insertAdjacentHTML('beforeend', presetRow());
    list.lastElementChild.querySelector('input').focus();
    state.dirty = true;
  } else if (name === 'delete-preset') {
    button.closest('.preset-row').remove();
    state.dirty = true;
  } else if (name === 'ebay-setup') await showEbaySetup();
  else if (name === 'categories') categoriesDialog();
  else if (name === 'aspects') await aspectsDialog();
  else if (name === 'use-category') {
    const form = document.querySelector('#editor');
    form.elements.namedItem('ebay-categoryId').value = button.dataset.category;
    form.elements.namedItem('ebay-category').value = button.dataset.label.split(' / ').at(-1);
    state.dirty = true;
    dialog.close();
  }
}

document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-action], [data-view]');
  if (!button || !state.dashboard || (button.type === 'submit' && button.form)) return;
  event.preventDefault();
  button.disabled = true;
  try {
    await clicked(button);
  } catch (error) {
    notify(error.message, true);
  } finally {
    button.disabled = false;
  }
});

document.addEventListener('input', (event) => {
  const input = event.target;
  if (input.name === 'inventory-search') {
    state.term = input.value;
    document.querySelector('#inventory-results').innerHTML = inventoryResults();
  }
  if (input.form?.id === 'editor' || input.form?.id === 'settings') {
    state.dirty = true;
    if (input.form.id === 'editor') refreshDraftPrices();
  }
});

document.addEventListener('change', (event) => {
  const input = event.target;
  if (input.name === 'inventory-filter') {
    state.filter = input.value;
    for (const button of page.querySelectorAll('.metric')) button.setAttribute('aria-pressed', button.dataset.filter === state.filter);
    document.querySelector('#inventory-results').innerHTML = inventoryResults();
  }
  if (input.name === 'photos') {
    uploadFiles(input.files);
    input.value = '';
  }
  if (input.name === 'preset' && input.value !== '') {
    const parcel = state.dashboard.settings.parcels[Number(input.value)];
    for (const key of ['weight', ...dimensions, 'service']) input.form.elements.namedItem('parcel-' + key).value = parcel[key] ?? '';
    state.item.parcel = { ...parcel };
    if (parcel.budget != null) state.item.parcel.estimate = { amount: parcel.budget, signature: parcelSignature(parcel), source: 'preset' };
    state.dirty = true;
    refreshDraftPrices();
  }
});

async function submitted(form) {
  if (form.id === 'editor') await saveEditor(form);
  else if (form.id === 'settings') {
    await api('/api/settings', 'PUT', settingsFromForm(form));
    state.dirty = false;
    await reload();
    render();
    notify('Settings saved.');
  } else if (form.id === 'link-form' || form.id === 'remove-form') {
    const id = read(form, 'itemId');
    const key = read(form, 'market');
    const isLink = form.id === 'link-form';
    const item = await api(`/api/items/${id}/listing/${key}/${isLink ? 'link' : 'removed'}`, 'POST',
      isLink ? { url: read(form, 'url') } : undefined);
    dialog.close();
    await refreshItem(item);
    notify(isLink ? 'Listing linked.' : 'Listing marked closed.');
  } else if (form.id === 'sale-form') {
    const item = await api(`/api/items/${read(form, 'itemId')}/sales`, 'POST',
      Object.fromEntries(['market', 'price', 'order'].map((key) => [key, read(form, key)])));
    dialog.close();
    await refreshItem(item);
    notify('Sale recorded.');
  } else if (form.id === 'publish-form') await submitPublish(form);
  else if (form.id === 'comp-form') {
    const entry = Object.fromEntries(['market', 'price', 'soldOn', 'url'].map((key) => [key, read(form, key)]));
    if (entry.url && !entry.url.startsWith('https://')) throw new Error('Use an HTTPS listing URL.');
    entry.price = Number(entry.price);
    await updateComps([...state.item.comps, entry]);
    dialog.close();
    notify('Sold comparison saved.');
  } else if (form.id === 'quote-form') {
    const parcel = draftFromForm(document.querySelector('#editor')).parcel;
    if (!parcelDetails(parcel)?.eligible) throw new Error('Check the current parcel measurements and carrier service.');
    const amount = Number(read(form, 'quote-amount'));
    const originZip = read(form, 'quote-origin');
    const destinationZip = read(form, 'quote-destination');
    const signature = parcelSignature(parcel);
    const fetched = state.liveQuote;
    const isFetched = fetched?.signature === signature && fetched.amount === amount &&
      fetched.originZip === originZip && fetched.destinationZip === destinationZip;
    state.item.parcel.estimate = isFetched ? fetched : { amount, originZip, destinationZip, signature, source: 'manual' };
    state.dirty = true;
    refreshDraftPrices();
    dialog.close();
    notify('Shipping estimate applied to the draft.');
  } else if (form.id === 'categories-form') {
    const list = await api('/api/ebay/categories?q=' + encodeURIComponent(read(form, 'query')));
    const results = form.querySelector('#taxonomy-results');
    results.innerHTML = list.length ? list.map(({ id, label }) => action(label, 'use-category',
      { data: `data-category="${html(id)}" data-label="${html(label)}"` })).join('') : '<p class="muted">No categories found. Try a shorter search.</p>';
  } else if (form.id === 'aspects-form') {
    const field = document.querySelector('#editor').elements.namedItem('ebay-aspects');
    const values = state.aspectNames.map((name, index) => [name, read(form, 'aspect-' + index).trim()]);
    const edited = new Set(state.aspectNames.map((name) => name.toLowerCase()));
    const existing = field.value.split(/\r?\n/).filter((line) => line.trim() && !edited.has(line.split(':')[0].trim().toLowerCase()));
    field.value = existing.concat(values.filter(([, value]) => value).map(([name, value]) => name + ': ' + value)).join('\n');
    state.dirty = true;
    dialog.close();
  }
}

document.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const submitters = Array.from(document.querySelectorAll('button[type="submit"]')).filter((button) => button.form === form);
  const errorLine = form.querySelector('.inline-error');
  if (errorLine) errorLine.hidden = true;
  for (const button of submitters) button.disabled = true;
  try {
    document.querySelector('main').setAttribute('aria-busy', 'true');
    await submitted(form);
  } catch (error) {
    if (errorLine) {
      errorLine.textContent = error.message;
      errorLine.hidden = false;
    }
    notify(error.message, true);
  } finally {
    for (const button of submitters) button.disabled = false;
    document.querySelector('main').removeAttribute('aria-busy');
  }
});

window.addEventListener('beforeunload', (event) => {
  if (state.dirty) {
    event.preventDefault();
    event.returnValue = '';
  }
});

try {
  await reload();
  render();
  window.setInterval(async () => {
    if (backgroundBusy || dialog.open || state.dirty || document.hidden || !['inventory', 'sales', 'item'].includes(state.view) ||
        document.activeElement?.matches('input,select,button,a') || document.querySelector('main').getAttribute('aria-busy')) return;
    backgroundBusy = true;
    try {
      const previous = JSON.stringify(state.dashboard);
      await reload();
      if (previous !== JSON.stringify(state.dashboard)) render();
    } catch {
      // The foreground actions report local connection errors as needed.
    } finally {
      backgroundBusy = false;
    }
  }, 15000);
} catch (error) {
  page.innerHTML = empty('Could not open Shelfline', error.message);
}
