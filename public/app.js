import { apiOrigin } from './config.js';

const $ = (selector) => document.querySelector(selector);
const telegram = window.Telegram?.WebApp;
const initData = telegram?.initData;
if (initData) {
  telegram.ready();
  telegram.expand();
  if (telegram.isVersionAtLeast('6.9')) telegram.setHeaderColor('#151516');
  if (telegram.isVersionAtLeast('6.1')) telegram.setBackgroundColor('#111112');
}

const grid = $('#lot-grid');
const filters = $('#filters');
const sortOrder = $('#sort-order');
const catalogStatus = $('#catalog-status');
const bidsStatus = $('#bids-status');
const bidList = $('#bid-list');
const dialog = $('#bid-dialog');
const form = $('#bid-form');
const amountField = $('#bid-amount');
const submitBid = $('#submit-bid');
const bidLimit = Number(amountField.max);
const rulesDialog = $('#rules-dialog');
const reportButton = $('#send-report');
const money = new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', maximumFractionDigits: 0,
});
const plurals = new Intl.PluralRules('ru-RU');
const lotWords = { one: 'лот', few: 'лота', many: 'лотов' };
const bidWords = { one: 'ставка', few: 'ставки', many: 'ставок' };
const price = (lot) => lot.leadingAmount ?? lot.minimum;
const countText = (number, words) => `${number} ${words[plurals.select(number)]}`;

let lots = [];
let bids = [];
let balance;
let category = '';
let clockOffset = 0;
let lotsUpdated = 0;
let bidsUpdated = 0;
let gridSignature;
let bidSignature;
let bidsError = false;
let selectedLot;
let pendingBid;
let submitting = false;

function now() {
  return Date.now() + clockOffset;
}

function closingLabel(endsAt) {
  const total = Math.ceil((endsAt - now()) / 1000);
  if (total <= 0) return 'Завершён';
  const hours = Math.floor(total / 3600);
  if (hours >= 24) return `${Math.floor(hours / 24)} д ${hours % 24} ч`;
  return [hours, Math.floor(total / 60) % 60, total % 60]
    .map((unit) => String(unit).padStart(2, '0')).join(':');
}

async function request(path, options = {}) {
  if (!apiOrigin) return { error: 'Адрес сервера аукциона не настроен.' };
  try {
    const headers = {};
    if (initData && path !== '/api/lots') headers.Authorization = `tma ${initData}`;
    if (options.body) headers['Content-Type'] = 'application/json';
    const response = await fetch(new URL(path, apiOrigin), { ...options, headers });
    if (!response.headers.get('content-type')?.startsWith('application/json')) throw new Error();
    const data = await response.json();
    if (response.ok) return data;
    return { error: data.error, status: response.status };
  } catch {
    return { error: 'Связь с сервером прервалась. Попробуйте ещё раз.' };
  }
}

function statusBox(element, message, retry) {
  element.replaceChildren(document.createTextNode(message));
  element.hidden = !message;
  if (!retry) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button secondary';
  button.textContent = 'Повторить';
  button.addEventListener('click', retry);
  element.append(button);
}

function feedback(selector, message, success = false) {
  const element = $(selector);
  element.textContent = message;
  element.hidden = !message;
  element.classList.toggle('success', success);
}

function applyLots(data) {
  if (data.now < lotsUpdated) return;
  lotsUpdated = data.now;
  clockOffset = data.now - Date.now();
  lots = data.lots;
  renderFilters();
  renderLots();
  updateBidQuote();
}

function applyBids(data) {
  if (data.now < bidsUpdated) return;
  if (bidsError) bidSignature = undefined;
  bidsError = false;
  bidsUpdated = data.now;
  clockOffset = data.now - Date.now();
  bids = data.bids;
  balance = data.balance;
  $('#wallet-available').textContent = money.format(balance.available);
  $('#wallet-reserved').textContent = money.format(balance.reserved);
  $('#wallet-spent').textContent = money.format(balance.spent);
  $('#wallet').hidden = false;
  renderBids();
  updateBidQuote();
}

function renderFilters() {
  if (filters.childElementCount) return;
  for (const label of ['', ...new Set(lots.map((lot) => lot.category))]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'filter';
    button.textContent = label || 'Все лоты';
    button.setAttribute('aria-pressed', String(label === category));
    button.addEventListener('click', () => {
      category = label;
      filters.querySelector('[aria-pressed="true"]').setAttribute('aria-pressed', 'false');
      button.setAttribute('aria-pressed', 'true');
      renderLots();
    });
    filters.append(button);
  }
}

const sortLots = {
  time: (a, b) => a.endsAt - b.endsAt,
  low: (a, b) => price(a) - price(b),
  high: (a, b) => price(b) - price(a),
  popular: (a, b) => b.bidCount - a.bidCount,
};

function renderLots() {
  const matching = lots.filter((lot) => !category || lot.category === category);
  matching.sort(sortLots[sortOrder.value]);
  const signature = JSON.stringify(matching);
  if (gridSignature === signature) return;
  gridSignature = signature;
  const total = $('#lot-count');
  total.textContent = countText(matching.length, lotWords);
  total.hidden = false;
  statusBox(catalogStatus, matching.length ? '' : 'Лотов в этой категории пока нет.');
  grid.replaceChildren(...matching.map((lot) => {
    const card = $('#lot-template').content.firstElementChild.cloneNode(true);
    card.dataset.endsAt = lot.endsAt;
    card.querySelector('.product-image').classList.add(`product-${lot.image}`);
    card.querySelector('.eyebrow').textContent = lot.category;
    card.querySelector('h3').textContent = lot.name;
    card.querySelector('.specs').textContent = lot.specs;
    card.querySelector('.price-label').textContent = lot.bidCount ? 'Текущая ставка' : 'Стартовая ставка';
    card.querySelector('.price').textContent = money.format(price(lot));
    card.querySelector('.bid-count span').textContent = countText(lot.bidCount, bidWords);
    const button = card.querySelector('button');
    button.setAttribute('aria-label', `Сделать ставку на ${lot.name}`);
    button.addEventListener('click', () => openBid(lot));
    return card;
  }));
  updateTimers();
}

function updateTimers() {
  for (const card of grid.children) {
    const label = closingLabel(Number(card.dataset.endsAt));
    const closed = label === 'Завершён';
    card.querySelector('.remaining').textContent = label;
    card.querySelector('.lot-timer').classList.toggle('closed', closed);
    const button = card.querySelector('button');
    if (button.disabled !== closed) {
      button.disabled = closed;
      button.firstChild.textContent = closed ? 'Торги завершены ' : 'Сделать ставку ';
      if (closed) button.setAttribute('aria-label', 'Торги завершены');
      else button.setAttribute('aria-label', `Сделать ставку на ${card.querySelector('h3').textContent}`);
    }
  }
}

function renderBids() {
  const signature = JSON.stringify(bids.map((bid) => [bid, bid.endsAt <= now()]));
  if (bidSignature === signature) return;
  bidSignature = signature;
  statusBox(bidsStatus, bids.length ? '' : 'Ставок пока нет. Выберите лот на витрине, чтобы начать.');
  bidList.replaceChildren(...bids.map((bid) => {
    const row = $('#bid-template').content.firstElementChild.cloneNode(true);
    const done = bid.endsAt <= now();
    row.querySelector('.product-image').classList.add(`product-${bid.image}`);
    row.querySelector('.eyebrow').textContent = bid.category;
    row.querySelector('h2').textContent = bid.name;
    row.querySelector('.bid-lot .specs').textContent = `Ваши ставки — ${bid.bidCount}`;
    row.querySelector('.price').textContent = money.format(bid.amount);
    row.querySelector('.bid-result .specs').textContent = `Лучшая — ${money.format(bid.leadingAmount)}`;
    const status = row.querySelector('.bid-status');
    status.textContent = bid.leading
      ? (done ? 'Лот выигран' : 'Вы лидируете')
      : (done ? 'Лот выиграл другой участник' : 'Лидирует другой участник');
    status.classList.toggle('leading', Boolean(bid.leading));
    return row;
  }));
}

async function loadLots() {
  const data = await request('/api/lots');
  if (!data.error) return applyLots(data);
  if (!lotsUpdated) statusBox(catalogStatus, data.error, loadLots);
}

async function loadBids(showLoading = false) {
  if (!initData) {
    statusBox(bidsStatus, 'Откройте витрину из чата с ботом в Telegram, чтобы увидеть свои ставки.');
    return;
  }
  if (showLoading && !bidsUpdated) statusBox(bidsStatus, 'Загружаем ваши ставки…');
  const data = await request('/api/bids');
  if (!data.error) return applyBids(data);
  if (showLoading || !bidsUpdated) {
    statusBox(bidsStatus, data.error, data.status === 401 ? undefined : () => loadBids(true));
    bidsError = true;
  }
}

function updateBidQuote() {
  if (!dialog.open) return;
  const lot = lots.find(({ id }) => id === selectedLot.id) ?? selectedLot;
  const minimum = price(lot);
  const closed = lot.endsAt <= now();
  const ownBid = bids.find((bid) => bid.lotId === lot.id && bid.leading && bid.endsAt > now());
  const maximum = balance ? Math.min(bidLimit, balance.available + (ownBid?.leadingAmount ?? 0)) : bidLimit;
  $('#bid-minimum').textContent = closed ? 'Торги завершены.' : `Минимальная ставка — ${money.format(minimum)}.`;
  amountField.min = minimum;
  amountField.max = maximum;
  const funds = $('#bid-funds');
  funds.hidden = !balance || closed || form.hidden;
  funds.textContent = `Доступно для этого лота — ${money.format(maximum)}.`;
  if (maximum < minimum) funds.textContent += ' Средств для минимальной ставки недостаточно.';
  if (closed) form.hidden = true;
  submitBid.disabled = submitting || closed || maximum < minimum;
  return maximum;
}

function openBid(lot) {
  selectedLot = lot;
  pendingBid = undefined;
  $('#bid-category').textContent = lot.category;
  $('#bid-title').textContent = lot.name;
  $('#bid-telegram').hidden = Boolean(initData);
  form.hidden = !initData;
  $('#bid-history-link').hidden = true;
  feedback('#bid-feedback', '');
  dialog.showModal();
  const maximum = updateBidQuote();
  const minimum = price(lot);
  amountField.value = lot.bidCount ? Math.max(minimum, Math.min(maximum, minimum + 100)) : minimum;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submitBid.disabled) return;
  const amount = amountField.valueAsNumber;
  if (!pendingBid || pendingBid.amount !== amount) {
    pendingBid = { lotId: selectedLot.id, amount, requestId: crypto.randomUUID() };
  }
  submitting = true;
  submitBid.disabled = true;
  amountField.readOnly = true;
  feedback('#bid-feedback', '');
  const data = await request('/api/bids', { method: 'POST', body: JSON.stringify(pendingBid) });
  submitting = false;
  amountField.readOnly = false;
  updateBidQuote();
  if (data.error) {
    feedback('#bid-feedback', data.error);
    if (data.status === 409) await Promise.all([loadLots(), loadBids()]);
    return;
  }
  form.hidden = true;
  applyLots(data);
  applyBids(data);
  const result = bids.find((bid) => bid.lotId === selectedLot.id);
  const message = result?.leading
    ? 'Ставка принята. Вы лидируете.'
    : 'Ставка принята. Сейчас лидирует другой участник.';
  feedback('#bid-feedback', message, true);
  $('#bid-history-link').hidden = false;
  $('#bid-history-link').focus();
});

function switchView() {
  const showBids = location.hash === '#my-bids';
  $('#catalog-view').hidden = showBids;
  $('#my-bids').hidden = !showBids;
  (showBids ? $('#nav-catalog') : $('#nav-bids')).removeAttribute('aria-current');
  (showBids ? $('#nav-bids') : $('#nav-catalog')).setAttribute('aria-current', 'page');
  reportButton.hidden = !initData;
  if (showBids) {
    window.scrollTo(0, 0);
    void loadBids(true);
  } else if (location.hash === '#lots') {
    requestAnimationFrame(() => $('#lots').scrollIntoView());
  }
}

reportButton.addEventListener('click', async () => {
  reportButton.disabled = true;
  feedback('#report-status', '');
  const data = await request('/api/report', { method: 'POST' });
  feedback('#report-status', data.error || 'Отчёт отправлен в чат с ботом.', !data.error);
  reportButton.disabled = false;
});

for (const button of document.querySelectorAll('[data-rules]')) {
  button.addEventListener('click', () => rulesDialog.showModal());
}
for (const box of [dialog, rulesDialog]) {
  box.querySelector('.close-button').addEventListener('click', () => {
    if (!submitting) box.close();
  });
  box.addEventListener('cancel', (event) => {
    if (submitting) event.preventDefault();
  });
}
$('#bid-history-link').addEventListener('click', () => dialog.close());
sortOrder.addEventListener('change', renderLots);
window.addEventListener('hashchange', switchView);

switchView();
void loadLots();
if (initData && location.hash !== '#my-bids') void loadBids();
setInterval(() => {
  updateTimers();
  if (bidsUpdated && !bidsError && location.hash === '#my-bids') renderBids();
}, 1000);
setInterval(() => {
  if (document.hidden) return;
  void loadLots();
  if (initData) void loadBids();
}, 15000);
