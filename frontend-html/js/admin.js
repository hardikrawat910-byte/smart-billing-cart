renderNav('user');

let products = [];
let productFilter = 'all';
let editingId = null;
let stockOriginal = null;       // the stock the edit form showed when it was opened
let hwTimer = null;

const REASONS = {
  weight_mismatch: 'Weight does not match the scanned product',
  image_mismatch: 'Camera colour does not match the scanned product',
  no_weight_reference: 'Product has no reference weight (calibrate it)',
  no_image_reference: 'Product has no reference colour (calibrate it)',
};

function init() {
  // Show the scale parts of the admin page only when the server has a scale (SCALE_ENABLED).
  api('/api/health').then((h) => document.body.classList.toggle('no-scale', !h.scale)).catch(() => {});
  if (!Auth.require()) return;
  if (!Auth.isAdmin()) {
    document.getElementById('head-action').innerHTML = '<a class="btn btn-outline btn-sm" href="profile.html">Back</a>';
    document.getElementById('subtitle').textContent = '';
    document.getElementById('main').innerHTML = '<div class="card small muted center">This page is for admin accounts only.</div>';
    return;
  }
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
  document.getElementById('tab-products').addEventListener('click', onProductsClick);
  document.getElementById('tab-flags').addEventListener('click', onFlagsClick);
  document.getElementById('tab-hardware').addEventListener('click', onHardwareClick);
  setupForm();
  setupQuickPhoto();
  setupQrDialog();
  HelpDesk.start();
  const newCode = param('new');           // from the Scan page: "Add this product"
  showTab(newCode || param('tab') === 'products' ? 'products' : param('tab') === 'reports' ? 'reports' : 'dashboard');
  loadFlagCount();
  if (newCode) {
    openForm(null);
    document.getElementById('f-qr').value = newCode;
    document.getElementById('f-status').value = 'published';
    document.getElementById('f-name').focus();
    history.replaceState(null, '', 'admin.html');
  }
}

function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  ['dashboard', 'reports', 'products', 'flags', 'orders', 'hardware'].forEach((n) => { document.getElementById('tab-' + n).hidden = n !== name; });
  clearInterval(hwTimer);
  if (name === 'dashboard') loadDashboard();
  if (name === 'reports') loadReports();
  if (name === 'products') loadProducts();
  if (name === 'flags') loadFlags();
  if (name === 'orders') loadOrders();
  if (name === 'hardware') { renderHardware(); hwTimer = setInterval(refreshHardware, 1500); }
}

/* ---------------- dashboard: today at a glance ---------------- */

let dash = null;
let chartWatch = null;

// Whole rupees when the amount is whole, otherwise with paise - so parts always add up to their total.
function rupees(n) {
  const v = Math.round(Number(n || 0) * 100) / 100;
  return Number.isInteger(v) ? '₹' + v.toLocaleString('en-IN') : money(v);
}
function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

async function loadDashboard() {
  const el = document.getElementById('tab-dashboard');
  if (!dash) {
    const tile = `<div class="card stat-tile">${Skel.line(55, 8)}${Skel.line(40, 18)}</div>`;
    el.innerHTML = Skel.wrap(`<div class="card">${Skel.line(28, 8)}${Skel.line(50, 40)}${Skel.line(70, 8)}</div>
      <div class="stat-grid">${tile.repeat(4)}</div><div class="card" style="margin-top:12px;height:250px"></div>`);
  } else {
    el.classList.add('is-refreshing');          // keep the old numbers on screen while reloading
  }
  try {
    dash = await api('/api/admin/dashboard');
    renderDashboard(dash);
    reveal(el);
  } catch (err) {
    el.innerHTML = `${errorCard(err)}`;
  }
  el.classList.remove('is-refreshing');
}

function statTile(label, value, note) {
  return `<div class="card stat-tile"><p class="xs muted">${label}</p><p class="stat-figure">${value}</p><p class="xs muted">${note}</p></div>`;
}

function renderDashboard(d) {
  const t = d.today;
  const f = d.fraud;
  const el = document.getElementById('tab-dashboard');
  const topQty = Math.max(1, ...d.top_items.map((i) => i.qty));
  const waiting = f.open + f.unscanned_open;
  el.innerHTML = `
    <div class="card">
      <p class="xs muted">Sales today</p>
      <p class="hero-figure">${money(t.revenue)}</p>
      <p class="small muted">${plural(t.orders, 'bill')} &middot; ${plural(t.items, 'item')}${t.orders ? ` &middot; average ${money(t.average_bill)}` : ''}</p>
      ${t.savings > 0 ? `<p class="xs saving-row" style="margin-top:6px">${icon('tag', 13)} Shoppers saved ${money(t.savings)} on offers today</p>` : ''}
      <div class="row" style="gap:8px;margin-top:12px;flex-wrap:wrap">
        <button type="button" class="btn btn-outline btn-sm" data-go="reports">${icon('chart', 14)} Daily &amp; monthly reports</button>
        ${t.help_open ? `<span class="small bad row" style="gap:4px;font-weight:600">${icon('hand', 14)} ${plural(t.help_open, 'shopper')} waiting for help</span>` : ''}
      </div>
    </div>
    <div class="stat-grid">
      ${statTile('Wallet top-ups today', rupees(t.topups_cash + t.topups_upi + (t.topups_online || 0)), `cash ${rupees(t.topups_cash)} &middot; UPI ${rupees(t.topups_upi)}${t.topups_online ? ` &middot; online ${rupees(t.topups_online)}` : ''}`)}
      ${statTile('Bills checked at exit', t.exits, 'today, staff + Pi camera')}
      ${statTile('Money in wallets', rupees(d.wallet.total_balance), `${plural(d.wallet.pending_topups, 'token')} waiting to be paid`)}
      ${statTile('New customers', t.new_customers, 'signed up today')}
    </div>

    <div class="card" style="margin-top:12px">
      <p class="small" style="font-weight:600">Sales, last 7 days</p>
      <p class="xs muted">Paid bills, in rupees per day</p>
      <div class="chart" id="sales-chart"></div>
      <details class="chart-table">
        <summary class="xs">Show as a table</summary>
        <table><thead><tr><th>Day</th><th>Bills</th><th>Sales</th></tr></thead>
          <tbody>${d.days.map((day, i) => `<tr><td>${esc(dayName(day.date, i === d.days.length - 1, true))}</td><td>${day.orders}</td><td>${money(day.revenue)}</td></tr>`).join('')}</tbody></table>
      </details>
    </div>

    <div class="card scale-only" style="margin-top:12px">
      <p class="small" style="font-weight:600">${icon('shield', 16)} Caught by the cart this week</p>
      <dl class="kv">
        <dt>Scans stopped by the checks</dt><dd>${f.flags}</dd>
        <dt class="sub">weight did not match</dt><dd>${f.weight_mismatch}</dd>
        <dt class="sub">camera colour did not match</dt><dd>${f.image_mismatch}</dd>
        <dt>Items put in without scanning</dt><dd>${f.unscanned_alerts}</dd>
        <dt>Still waiting for staff</dt><dd>${waiting ? `<span class="bad">${waiting}</span>` : '0'}</dd>
      </dl>
      ${d.hardware_mode === 'off' ? '<p class="xs muted" style="margin-top:10px">Verification is off, so the scale and camera are not checking scans. Switch it on under Hardware.</p>' : ''}
      ${f.open ? '<button type="button" class="btn btn-outline btn-sm" style="margin-top:12px" data-go="flags">Review flags</button>' : ''}
    </div>

    <div class="card" style="margin-top:12px">
      <p class="small" style="font-weight:600">Best sellers this week</p>
      ${d.top_items.length ? `<ol class="rank">${d.top_items.map((it) => `
        <li><div class="row between" style="gap:10px"><span class="small truncate">${esc(it.name)}</span>
          <span class="small tabular" style="font-weight:600;flex-shrink:0">${it.qty} sold</span></div>
          <div class="row" style="gap:8px"><span class="rank-bar"><span style="width:${Math.max(4, Math.round((it.qty / topQty) * 100))}%"></span></span>
          <span class="xs muted tabular" style="flex-shrink:0">${rupees(it.revenue)}</span></div></li>`).join('')}</ol>`
        : '<p class="xs muted" style="margin-top:6px">Nothing sold yet this week.</p>'}
    </div>

    <div class="card" style="margin-top:12px">
      <p class="small" style="font-weight:600">Running low</p>
      ${d.low_stock.length ? `<ul class="low-stock">${d.low_stock.map((p) => `<li><span class="small truncate grow">${esc(p.name)}</span>
          <span class="badge ${p.stock === 0 ? 'badge-danger' : ''}" data-stock="${p.id}">${p.stock === 0 ? 'sold out' : `${p.stock} left`}</span>
          <button type="button" class="btn btn-outline btn-sm" data-restock="${p.id}" aria-label="Add 10 ${esc(p.name)} to stock">+10</button></li>`).join('')}</ul>
          <p class="xs muted" style="margin-top:8px">+10 adds a box of ten to the stock. Exact numbers: edit the item in Products.</p>`
        : `<p class="xs muted" style="margin-top:6px">Every item has more than ${d.low_stock_threshold ?? 5} in stock.</p>`}
    </div>

    <details class="card danger-zone" style="margin-top:12px" id="reset-box">
      <summary><span class="grow"><span class="small" style="font-weight:600;display:block">Reset for demo</span>
        <span class="xs muted">Clear test orders, wallets and test accounts</span></span><span class="btn-link xs chev"></span></summary>
      <form id="reset-form" novalidate style="margin-top:12px">
        <p class="xs muted">Deletes every order, cart, wallet top-up and history, fraud flag, cart alert, hardware reading and customer account.
          Keeps admin accounts, products, stock and settings. <b>This cannot be undone.</b></p>
        <label class="check-row small"><input type="checkbox" id="reset-electronics"> Also remove the 6 sample electronics items from the first version (Raspberry Pi 5, webcam, SD card, LCD, buzzer kit, sensor pack)</label>
        <div class="field" style="margin-top:10px"><label class="label" for="reset-confirm">Type RESET to confirm</label>
          <input class="input" id="reset-confirm" autocomplete="off" autocapitalize="characters" spellcheck="false"></div>
        <button type="submit" class="btn btn-danger" id="reset-btn" style="width:100%" disabled>Reset everything</button>
      </form>
    </details>`;

  el.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => showTab(b.dataset.go); });
  el.querySelectorAll('[data-restock]').forEach((b) => { b.onclick = () => restock(b); });
  setupReset();
  const box = document.getElementById('sales-chart');
  drawSalesChart(box, d.days);
  if (chartWatch) chartWatch.disconnect();
  if (window.ResizeObserver) {
    let lastWidth = box.clientWidth;
    chartWatch = new ResizeObserver(() => {
      if (box.isConnected && box.clientWidth !== lastWidth) { lastWidth = box.clientWidth; drawSalesChart(box, d.days); }
    });
    chartWatch.observe(box);
  }
}

// One tap when a box arrives: +10 to the stock
async function restock(btn) {
  setBusy(btn, true);
  try {
    const { product } = await api(`/api/admin/products/${btn.dataset.restock}/restock`, { method: 'POST', body: { add: 10 } });
    const badge = document.querySelector(`[data-stock="${product.id}"]`);
    if (badge) { badge.textContent = `${product.stock} left`; badge.classList.remove('badge-danger'); }
    toast(`${product.name}: ${product.stock} in stock`);
    const i = products.findIndex((x) => x.id === product.id);
    if (i >= 0) products[i] = product;
  } catch (err) { toast(err.message, 'error'); }
  setBusy(btn, false);
}

// GST select: the four standard rates, plus the product's own rate if it is something else (e.g. 3%)
function setGst(rate) {
  const sel = document.getElementById('f-gst');
  sel.querySelectorAll('option[data-custom]').forEach((o) => o.remove());
  const value = rate == null ? '18' : String(Number(rate));
  if (![...sel.options].some((o) => o.value === value)) {
    const o = document.createElement('option');
    o.value = value; o.textContent = `${value}%`; o.dataset.custom = '1';
    sel.appendChild(o);
  }
  sel.value = value;
}

// Spreadsheets (open in Excel / Google Sheets): every bill line, a summary per day or per month,
// and the stock history. The button's data-url says which.
async function downloadCsv(btn) {
  setBusy(btn, true);
  try {
    const res = await fetch(API_BASE + (btn.dataset.url || '/api/admin/export/sales.csv?days=30'), { headers: { Authorization: `Bearer ${Auth.token()}` } });
    if (!res.ok) throw new Error('Could not make the file - try again');
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = (res.headers.get('Content-Disposition') || '').match(/filename="?([^"]+)"?/)?.[1] || 'smartcart-sales.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast('File downloaded');
  } catch (err) { toast(err.message, 'error'); }
  setBusy(btn, false);
}

function dayName(iso, isToday, long) {
  const date = new Date(iso + 'T12:00:00');
  if (isToday) return long ? `Today, ${date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}` : 'Today';
  return date.toLocaleDateString('en-IN', long ? { weekday: 'short', day: 'numeric', month: 'short' } : { weekday: 'short' });
}

// y-axis steps on clean numbers (0 / 500 / 1,000 ...)
function niceScale(max) {
  if (!(max > 0)) return { top: 1000, step: 250 };
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= raw);
  return { top: Math.ceil(max / step) * step, step };
}

// column with a 4px rounded top and a square foot on the baseline
function columnPath(x, top, w, base) {
  const h = base - top;
  if (h <= 0) return '';
  const r = Math.min(4, h, w / 2);
  return `M${x},${base}V${top + r}A${r},${r} 0 0 1 ${x + r},${top}H${x + w - r}A${r},${r} 0 0 1 ${x + w},${top + r}V${base}Z`;
}

function drawSalesChart(box, days) {
  const last = days.length - 1;
  drawColumns(box, days.map((d, i) => ({
    value: d.revenue,
    tick: dayName(d.date, i === last),
    long: dayName(d.date, i === last, true),
    sub: plural(d.orders, 'bill'),
  })), { empty: 'No paid bills in the last 7 days yet.' });
}

// Column chart: one column per period, single series (Sales, in rupees).
// cols: [{ value, tick, long, sub }]. opts: { empty, selected, onSelect, tickEvery }
function drawColumns(box, cols, opts = {}) {
  const W = Math.max(260, Math.floor(box.clientWidth));
  const H = 196;
  const m = { top: 24, right: 4, bottom: 26, left: 50 };
  const pw = W - m.left - m.right;
  const ph = H - m.top - m.bottom;
  const values = cols.map((c) => c.value);
  const max = Math.max(0, ...values);
  const { top, step } = niceScale(max);
  const base = m.top + ph;
  const y = (v) => base - (v / top) * ph;
  const band = pw / cols.length;
  const gap = band >= 12 ? 0.45 : 0.25;                       // thin columns stay at least 2px apart
  const bw = Math.max(2, Math.min(24, Math.floor(band * (1 - gap))));
  const last = cols.length - 1;
  const sel = opts.selected ?? null;
  const every = opts.tickEvery || Math.max(1, Math.ceil(46 / band));   // keep tick labels from colliding
  const maxAt = values.indexOf(max);
  // value labels: the last column and the best one (when they are not side by side), plus the selected one
  // a label sits above its column, so a taller column within 28px either side would run through it
  const clear = (i) => values.every((v, j) => Math.abs(j - i) * band >= 28 || v <= values[i]);
  const labelled = new Set();
  if (max > 0) labelled.add(maxAt);
  if (values[last] > 0 && last !== maxAt && Math.abs(last - maxAt) * band >= 56 && clear(last)) labelled.add(last);
  if (sel != null && values[sel] > 0) { labelled.clear(); labelled.add(sel); }

  let svg = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true" class="${sel != null ? 'has-sel' : ''}">`;
  for (let v = 0; v <= top + 1e-9; v += step) {
    const gy = Math.round(y(v)) + 0.5;
    svg += `<line class="${v === 0 ? 'base' : 'grid'}" x1="${m.left}" x2="${W - m.right}" y1="${gy}" y2="${gy}"/>`;
    svg += `<text class="tick" x="${m.left - 8}" y="${gy + 4}" text-anchor="end">${rupees(v)}</text>`;
  }
  cols.forEach((c, i) => {
    const cx = m.left + band * i + band / 2;
    const x = Math.round(cx - bw / 2);
    if (c.value > 0) svg += `<path class="bar${i === sel ? ' sel' : ''}" data-i="${i}" d="${columnPath(x, y(c.value), bw, base)}"/>`;
    if ((last - i) % every === 0 || i === sel) {
      svg += `<text class="tick${i === last || i === sel ? ' strong' : ''}${band < 30 ? ' tight' : ''}" x="${Math.min(W - 18, Math.max(m.left + 10, cx))}" y="${H - 8}" text-anchor="middle">${esc(c.tick)}</text>`;
    }
    if (labelled.has(i)) {
      const lx = Math.min(W - 24, Math.max(m.left + 24, cx));
      svg += `<text class="value" x="${lx}" y="${y(c.value) - 7}" text-anchor="middle">${rupees(c.value)}</text>`;
    }
  });
  // hit targets: the whole column, bigger than the bar
  cols.forEach((c, i) => {
    const label = `${c.long}: ${money(c.value)}, ${c.sub}`;
    const role = opts.onSelect ? 'button' : 'img';
    svg += `<rect class="hit${opts.onSelect ? ' pick' : ''}" data-i="${i}" x="${m.left + band * i}" y="${m.top}" width="${band}" height="${ph}" tabindex="0" role="${role}" aria-label="${esc(label)}"${opts.onSelect ? ` aria-pressed="${i === sel}"` : ''}/>`;
  });
  svg += '</svg>';
  box.innerHTML = svg + (max > 0 ? '' : `<p class="chart-empty xs muted">${esc(opts.empty || 'No sales yet.')}</p>`)
    + '<div class="chart-tip" role="tooltip" hidden><strong></strong><span></span></div>';

  const tip = box.querySelector('.chart-tip');
  const show = (i) => {
    const c = cols[i];
    tip.querySelector('strong').textContent = money(c.value);
    tip.querySelector('span').textContent = `${c.long} · ${c.sub}`;
    tip.hidden = false;
    box.querySelectorAll('.bar').forEach((b) => b.classList.toggle('hot', b.dataset.i === String(i)));
    const cx = m.left + band * i + band / 2;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const above = y(c.value) - (labelled.has(i) ? 24 : 8);        // keep the value label visible
    if (above - th >= 0) {                                          // room above the column
      tip.style.transform = 'translate(-50%, -100%)';
      tip.style.left = `${Math.min(W - tw / 2, Math.max(tw / 2, cx))}px`;
      tip.style.top = `${above}px`;
    } else {                                                        // tall column: beside it
      tip.style.transform = 'none';
      const right = cx + bw / 2 + 8;
      tip.style.left = `${right + tw <= W ? right : Math.max(0, cx - bw / 2 - 8 - tw)}px`;
      tip.style.top = `${Math.max(0, Math.min(base - th, y(c.value)))}px`;
    }
  };
  const hide = () => { tip.hidden = true; box.querySelectorAll('.bar.hot').forEach((b) => b.classList.remove('hot')); };
  box.querySelectorAll('.hit').forEach((r) => {
    const i = Number(r.dataset.i);
    r.addEventListener('pointerenter', () => show(i));
    r.addEventListener('focus', () => show(i));
    r.addEventListener('pointerleave', hide);
    r.addEventListener('blur', hide);
    if (opts.onSelect) {
      r.addEventListener('click', () => opts.onSelect(i));
      r.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); opts.onSelect(i); } });
    }
  });
}

/* ---------------- reports: sales by day or month, and what each item sold ---------------- */

const report = { by: 'day', data: null, selected: null, sort: 'qty', showAll: false, watch: null };
const REPORT_RANGE = { day: { param: 'days=30', span: 'last 30 days' }, month: { param: 'months=12', span: 'last 12 months' } };

function periodName(key, by, long) {
  if (by === 'month') {
    const d = new Date(key + '-01T12:00:00');
    return long ? d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
      : d.toLocaleDateString('en-IN', { month: 'short' }).slice(0, 3);          // "Sep", not "Sept": fits a phone
  }
  const d = new Date(key + 'T12:00:00');
  return d.toLocaleDateString('en-IN', long ? { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' });
}

async function loadReports() {
  const el = document.getElementById('tab-reports');
  if (!report.data) {
    el.innerHTML = Skel.wrap(`<div class="card">${Skel.line(40, 30)}${Skel.line(28, 8)}${Skel.line(50, 40)}</div><div class="card" style="margin-top:12px;height:250px"></div>`);
  } else {
    el.classList.add('is-refreshing');
  }
  try {
    report.data = await api(`/api/admin/reports?by=${report.by}&${REPORT_RANGE[report.by].param}`);
    report.selected = null;
    report.showAll = false;
    renderReports();
    reveal(el);
  } catch (err) {
    el.innerHTML = errorCard(err);
  }
  el.classList.remove('is-refreshing');
}

function renderReports() {
  const el = document.getElementById('tab-reports');
  const { by, data, selected } = report;
  const periods = data.periods;
  const sum = (k) => periods.reduce((a, p) => a + p[k], 0);
  const total = { sales: sum('sales'), bills: sum('bills'), items: sum('items'), gst: sum('gst') };
  const best = periods.reduce((a, p) => (p.sales > a.sales ? p : a), periods[0]);
  const noun = by === 'day' ? 'day' : 'month';
  const span = REPORT_RANGE[by].span;
  const sel = selected != null ? periods[selected] : null;
  const scope = sel ? periodName(sel.period, by, true) : span;

  el.innerHTML = `
    <div class="segmented two" role="group" aria-label="Report period">
      <button type="button" data-by="day" class="${by === 'day' ? 'active' : ''}" aria-pressed="${by === 'day'}">Daily</button>
      <button type="button" data-by="month" class="${by === 'month' ? 'active' : ''}" aria-pressed="${by === 'month'}">Monthly</button>
    </div>

    <div class="card" style="margin-top:12px">
      <p class="xs muted">Sales, ${span}</p>
      <p class="hero-figure">${money(total.sales)}</p>
      <p class="small muted">${plural(total.bills, 'bill')} &middot; ${plural(total.items, 'item')}${total.bills ? ` &middot; average ${money(total.sales / total.bills)}` : ''}</p>
      <p class="xs muted" style="margin-top:4px">Includes GST of ${money(total.gst)}${best && best.sales > 0 ? ` &middot; best ${noun}: ${esc(periodName(best.period, by, true))}, ${money(best.sales)}` : ''}</p>
    </div>

    <div class="card" style="margin-top:12px">
      <div class="row between" style="gap:8px;align-items:baseline">
        <p class="small" style="font-weight:600">Sales per ${noun}</p>
        ${sel ? '<button type="button" class="btn-link xs" id="clear-sel">Show all</button>' : ''}
      </div>
      <p class="xs muted">Paid bills, in rupees. Tap a ${noun} to see what sold that ${noun}.</p>
      <div class="chart" id="report-chart"></div>
      <details class="chart-table">
        <summary class="xs">Show as a table</summary>
        <table><thead><tr><th>${by === 'day' ? 'Day' : 'Month'}</th><th>Bills</th><th>Items</th><th>Sales</th><th>GST</th></tr></thead>
          <tbody>${periods.slice().reverse().map((p) => `<tr><td>${esc(periodName(p.period, by, true))}</td><td>${p.bills}</td><td>${p.items}</td><td>${money(p.sales)}</td><td>${money(p.gst)}</td></tr>`).join('')}</tbody></table>
      </details>
    </div>

    <div class="card" style="margin-top:12px" id="item-card">${itemCard(scope, sel)}</div>

    <div class="card" style="margin-top:12px">
      <p class="small" style="font-weight:600">${icon('download', 15)} Download for Excel</p>
      <p class="xs muted">For your accountant: the same numbers as the charts, with CGST and SGST.</p>
      <div class="row" style="gap:8px;margin-top:10px;flex-wrap:wrap">
        <button type="button" class="btn btn-outline btn-sm csv-btn" data-url="/api/admin/export/summary.csv?by=${by}&amp;${REPORT_RANGE[by].param}">Sales per ${noun}</button>
        <button type="button" class="btn btn-outline btn-sm csv-btn" data-url="/api/admin/export/items.csv?by=${by}&amp;${REPORT_RANGE[by].param}">Item sales per ${noun}</button>
        <button type="button" class="btn btn-outline btn-sm csv-btn" data-url="/api/admin/export/sales.csv?days=30">Every bill line (30 days)</button>
        <button type="button" class="btn btn-outline btn-sm csv-btn" data-url="/api/admin/export/stock.csv?days=30">Stock history (30 days)</button>
      </div>
    </div>`;

  el.querySelectorAll('[data-by]').forEach((b) => {
    b.onclick = () => { if (report.by !== b.dataset.by) { report.by = b.dataset.by; loadReports(); } };
  });
  el.querySelectorAll('.csv-btn').forEach((b) => { b.onclick = () => downloadCsv(b); });
  const clear = document.getElementById('clear-sel');
  if (clear) clear.onclick = () => selectPeriod(null);
  bindItemCard();
  drawReportChart();
  const box = document.getElementById('report-chart');
  if (report.watch) report.watch.disconnect();
  if (window.ResizeObserver) {
    let lastWidth = box.clientWidth;
    report.watch = new ResizeObserver(() => {
      if (box.isConnected && box.clientWidth !== lastWidth) { lastWidth = box.clientWidth; drawReportChart(); }
    });
    report.watch.observe(box);
  }
}

function drawReportChart() {
  const { by, data, selected } = report;
  const last = data.periods.length - 1;
  drawColumns(document.getElementById('report-chart'), data.periods.map((p, i) => ({
    value: p.sales,
    tick: by === 'day' && i === last ? 'Today' : periodName(p.period, by),
    long: periodName(p.period, by, true),
    sub: `${plural(p.bills, 'bill')} · ${plural(p.items, 'item')}`,
  })), {
    empty: `No paid bills in the ${REPORT_RANGE[by].span} yet.`,
    selected,
    onSelect: (i) => selectPeriod(report.selected === i ? null : i),
    tickEvery: by === 'month' ? 1 : undefined,
  });
}

function selectPeriod(i) {
  report.selected = i;
  report.showAll = false;
  renderReports();
  const target = document.getElementById(i == null ? 'report-chart' : 'item-card');
  if (i != null && target.getBoundingClientRect().top > window.innerHeight * 0.75) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// What each item sold: in the whole range, or in the tapped day/month
function itemCard(scope, sel) {
  const key = sel ? sel.period : null;
  const rows = report.data.items
    .map((it) => (key ? { ...it, qty: (it.by[key] || [0, 0])[0], sales: (it.by[key] || [0, 0])[1] } : it))
    .filter((it) => it.qty > 0)
    .sort((a, b) => (report.sort === 'qty' ? b.qty - a.qty || b.sales - a.sales : b.sales - a.sales || b.qty - a.qty) || a.name.localeCompare(b.name));
  const totalQty = rows.reduce((a, r) => a + r.qty, 0);
  const totalSales = rows.reduce((a, r) => a + r.sales, 0);
  const topVal = Math.max(1e-9, ...rows.map((r) => (report.sort === 'qty' ? r.qty : r.sales)));
  const LIMIT = 10;
  const shown = report.showAll ? rows : rows.slice(0, LIMIT);
  return `
    <div class="row between" style="gap:8px;align-items:baseline">
      <p class="small" style="font-weight:600">What sold</p>
      <div class="sort-toggle xs" role="group" aria-label="Sort items">
        <button type="button" data-sort="qty" class="${report.sort === 'qty' ? 'active' : ''}" aria-pressed="${report.sort === 'qty'}">Most sold</button>
        <button type="button" data-sort="sales" class="${report.sort === 'sales' ? 'active' : ''}" aria-pressed="${report.sort === 'sales'}">Most money</button>
      </div>
    </div>
    <p class="xs muted">${esc(scope)} &middot; ${plural(rows.length, 'item')}, ${totalQty} sold, ${money(totalSales)}</p>
    ${rows.length ? `<ol class="rank">${shown.map((it) => {
      const v = report.sort === 'qty' ? it.qty : it.sales;
      const share = totalSales > 0 ? Math.round((it.sales / totalSales) * 100) : 0;
      return `<li><div class="row between" style="gap:10px"><span class="small truncate">${esc(it.name)}</span>
          <span class="small tabular" style="font-weight:600;flex-shrink:0">${it.qty} sold</span></div>
        <div class="row" style="gap:8px"><span class="rank-bar"><span style="width:${Math.max(3, Math.round((v / topVal) * 100))}%"></span></span>
          <span class="xs muted tabular" style="flex-shrink:0">${money(it.sales)} &middot; ${share}%</span></div></li>`;
    }).join('')}</ol>
    ${rows.length > LIMIT ? `<button type="button" class="btn-link xs" id="items-more" style="margin-top:10px">${report.showAll ? 'Show top 10' : `Show all ${rows.length} items`}</button>` : ''}
    <details class="chart-table">
      <summary class="xs">Show as a table</summary>
      <table><thead><tr><th>Item</th><th>Sold</th><th>Sales</th><th>Share</th></tr></thead>
        <tbody>${rows.map((it) => `<tr><td>${esc(it.name)}</td><td>${it.qty}</td><td>${money(it.sales)}</td><td>${totalSales > 0 ? Math.round((it.sales / totalSales) * 100) : 0}%</td></tr>`).join('')}</tbody></table>
    </details>`
    : `<p class="xs muted" style="margin-top:6px">Nothing sold ${sel ? 'on this ' + (report.by === 'day' ? 'day' : 'month') : 'in this period'}.</p>`}`;
}

function bindItemCard() {
  const card = document.getElementById('item-card');
  card.querySelectorAll('[data-sort]').forEach((b) => {
    b.onclick = () => { report.sort = b.dataset.sort; refreshItemCard(); };
  });
  const more = document.getElementById('items-more');
  if (more) more.onclick = () => { report.showAll = !report.showAll; refreshItemCard(); };
}

function refreshItemCard() {
  const { by, data, selected } = report;
  const sel = selected != null ? data.periods[selected] : null;
  document.getElementById('item-card').innerHTML = itemCard(sel ? periodName(sel.period, by, true) : REPORT_RANGE[by].span, sel);
  bindItemCard();
}

function setupReset() {
  const form = document.getElementById('reset-form');
  const input = document.getElementById('reset-confirm');
  const btn = document.getElementById('reset-btn');
  input.addEventListener('input', () => { btn.disabled = input.value.trim() !== 'RESET'; });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (input.value.trim() !== 'RESET') return;
    setBusy(btn, true);
    try {
      const { removed } = await api('/api/admin/reset', {
        method: 'POST',
        body: { confirm: 'RESET', remove_sample_electronics: document.getElementById('reset-electronics').checked },
      });
      const people = removed.customer_accounts;
      toast(`Reset done: ${plural(removed.orders, 'order')} and ${plural(people, 'customer account')} removed`);
      products = [];
      dash = null;
      loadDashboard();
      loadFlagCount();
    } catch (err) {
      toast(err.message, 'error');
      setBusy(btn, false);
    }
  });
}

/* ---------------- products ---------------- */

async function loadProducts() {
  const el = document.getElementById('tab-products');
  if (!products.length) el.innerHTML = Skel.rows(4);
  try {
    products = (await api('/api/admin/products')).products;
    renderProducts();
  } catch (err) {
    el.innerHTML = `${errorCard(err)}`;
  }
}

function renderProducts() {
  const rows = productFilter === 'all' ? products : products.filter((p) => p.status === productFilter);
  document.getElementById('tab-products').innerHTML = `
    <div class="row" style="margin-bottom:16px;gap:6px">
      ${['all', 'draft', 'published'].map((f) => `<button type="button" class="chip${f === productFilter ? ' active' : ''}" data-filter="${f}" style="padding:6px 12px;font-size:.75rem;text-transform:capitalize">${f}</button>`).join('')}
      <button type="button" class="btn btn-sm" style="margin-left:auto" id="new-product">${icon('plus', 14)} New</button>
    </div>
    ${rows.length ? `<ul class="list">${rows.map(productRow).join('')}</ul>` : '<p class="card small muted center">No products in this view yet.</p>'}`;
}

function productRow(p) {
  const weightRef = p.weight_min_g !== null ? `${p.weight_min_g}-${p.weight_max_g} g` : '<span class="bad">no weight ref</span>';
  const colorRef = p.ref_color ? `<span class="swatch" style="background:${esc(p.ref_color)}"></span> ${esc(p.ref_color)}` : '<span class="bad">no colour ref</span>';
  return `<li class="card row" style="padding:12px;align-items:flex-start">
    ${productImage(p, 'thumb')}
    <div class="grow">
      <div class="row" style="gap:8px"><p class="grow truncate small" style="font-weight:600">${esc(p.name)}</p>
        <span class="badge ${p.status === 'published' ? 'badge-solid' : ''}">${p.status}</span></div>
      <p class="xs muted">${esc(p.category)} &middot; ${money(p.price)}${p.mrp > p.price ? ` <s>${money(p.mrp).replace('.00', '')}</s> <span class="save-pill">Offer</span>` : ''} &middot; stock ${p.stock}</p>
      <p class="mono muted">${esc(p.qr_code)}</p>
      <p class="xs muted scale-only" style="margin-top:2px">${weightRef} &middot; ${colorRef}</p>
      <div class="row" style="gap:4px;margin-top:8px;flex-wrap:wrap">
        <button type="button" class="btn btn-outline btn-sm" data-act="edit" data-id="${p.id}">${icon('edit', 13)} Edit</button>
        <button type="button" class="btn btn-ghost btn-sm" data-act="toggle" data-id="${p.id}">${p.status === 'published' ? icon('eyeoff', 13) + ' Unpublish' : icon('eye', 13) + ' Publish'}</button>
        <button type="button" class="btn btn-ghost btn-sm" data-act="photo" data-id="${p.id}">${icon('camera2', 13)} ${(p.image_url || '').startsWith('/api/products/') ? 'Retake' : 'Photo'}</button>
        <button type="button" class="btn btn-ghost btn-sm scale-only" data-act="calibrate" data-id="${p.id}">${icon('scale', 13)} Calibrate</button>
        <button type="button" class="btn btn-ghost btn-sm" data-act="qr" data-id="${p.id}">${icon('qr', 13)} QR</button>
        <button type="button" class="btn btn-ghost btn-icon" style="margin-left:auto" data-act="delete" data-id="${p.id}" aria-label="Delete ${esc(p.name)}">${icon('trash', 15)}</button>
      </div>
    </div>
  </li>`;
}

async function onProductsClick(e) {
  const filter = e.target.closest('[data-filter]');
  if (filter) { productFilter = filter.dataset.filter; renderProducts(); return; }
  if (e.target.closest('#new-product')) { openForm(null); return; }
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const p = products.find((x) => String(x.id) === btn.dataset.id);
  if (!p) return;
  const act = btn.dataset.act;
  if (act === 'edit') { openForm(p); return; }
  if (act === 'photo') { quickPhoto(p, btn); return; }
  if (act === 'qr') { showQr(p); return; }
  if (act === 'delete' && !confirm(`Delete ${p.name}? It disappears from the catalogue and carts, but past orders keep their records.`)) return;
  if (act === 'calibrate' && !confirm(`Calibrate ${p.name} from the latest readings?\n\nPlace ONLY this item on the scale (and under the camera) first.`)) return;

  setBusy(btn, true);
  try {
    if (act === 'toggle') {
      const next = p.status === 'published' ? 'draft' : 'published';
      await api(`/api/admin/products/${p.id}/status`, { method: 'PATCH', body: { status: next } });
      toast(next === 'published' ? 'Product published' : 'Product unpublished');
    } else if (act === 'delete') {
      await api(`/api/admin/products/${p.id}`, { method: 'DELETE' });
      toast('Product deleted');
    } else if (act === 'calibrate') {
      const { calibrated } = await api(`/api/admin/products/${p.id}/calibrate`, { method: 'POST', body: {} });
      const parts = [];
      if (calibrated.weight) parts.push(`weight ${calibrated.weight.min_g}-${calibrated.weight.max_g} g`);
      if (calibrated.color) parts.push(`colour ${calibrated.color}`);
      toast('Calibrated: ' + parts.join(', '));
    }
    await loadProducts();
  } catch (err) {
    toast(err.message, 'error');
    setBusy(btn, false);
  }
}

function setupForm() {
  const dialog = document.getElementById('product-dialog');
  const form = document.getElementById('product-form');
  const picker = document.getElementById('f-color-picker');
  const colorInput = document.getElementById('f-color');
  picker.addEventListener('input', () => { colorInput.value = picker.value; });
  colorInput.addEventListener('input', () => {
    if (/^#[0-9a-f]{6}$/i.test(colorInput.value)) picker.value = colorInput.value.toLowerCase();
  });
  document.getElementById('form-cancel').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { stopCodeScan(); setPhotoPreview(null); });
  document.getElementById('f-qr-scan').onclick = toggleCodeScan;
  document.getElementById('f-photo-icon').outerHTML = icon('camera2', 15);
  document.getElementById('f-photo').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (!/^image\//.test(file.type)) { toast('Choose a photo (JPG or PNG)', 'error'); e.target.value = ''; return; }
    photo.file = file;
    photo.remove = false;
    setPhotoPreview(URL.createObjectURL(file));
  });
  document.getElementById('f-photo-remove').onclick = () => {
    photo.file = null;
    photo.remove = photo.stored;
    document.getElementById('f-photo').value = '';
    setPhotoPreview(null);
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    form.querySelectorAll('.field-error').forEach((el) => { el.textContent = ''; });
    const body = Object.fromEntries(new FormData(form).entries());
    // Sales may happen while the form is open: send the stock we started from, so an untouched
    // stock field never puts sold items back (the server leaves stock alone when it's unchanged).
    if (editingId && stockOriginal !== null) body.stock_original = String(stockOriginal);
    const save = document.getElementById('form-save');
    setBusy(save, true);
    try {
      const { product } = editingId
        ? await api(`/api/admin/products/${editingId}`, { method: 'PUT', body })
        : await api('/api/admin/products', { method: 'POST', body });
      let note = '';
      try {
        if (photo.file) {
          const fd = new FormData();
          fd.append('photo', await shrinkPhoto(photo.file), 'photo.jpg');
          await api(`/api/admin/products/${product.id}/photo`, { method: 'POST', body: fd });
          note = ' with its photo';
        } else if (photo.remove) {
          await api(`/api/admin/products/${product.id}/photo`, { method: 'DELETE' });
        }
      } catch (photoErr) {
        toast(`Saved, but the photo did not upload: ${photoErr.message}`, 'error');
      }
      dialog.close();
      toast((editingId ? 'Product updated' : 'Product created') + note);
      loadProducts();
    } catch (err) {
      Object.entries(err.data.fields || {}).forEach(([key, msg]) => {
        const el = form.querySelector(`.field-error[data-for="${key}"]`);
        if (el) el.textContent = msg;
      });
      if (err.status === 409 && typeof err.data.stock === 'number') {
        stockOriginal = err.data.stock;                   // now based on the real count
        document.getElementById('f-stock').value = err.data.stock;
      }
      toast(err.message, 'error');
    }
    setBusy(save, false);
  });
}

// Fill the product code by scanning the pack's barcode (or an existing QR label).
let codeScanner = null;
async function toggleCodeScan() {
  if (codeScanner) { stopCodeScan(); return; }
  const box = document.getElementById('f-qr-box');
  const btn = document.getElementById('f-qr-scan');
  if (!window.isSecureContext) {
    toast('The camera needs https or localhost - type the number under the barcode instead.', 'error');
    return;
  }
  box.hidden = false;
  btn.textContent = 'Stop';
  try {
    codeScanner = await startCodeScanner('f-qr-reader', (text) => {
      document.getElementById('f-qr').value = text.trim();
      toast('Code scanned: ' + text.trim());
      stopCodeScan();
    });
  } catch (e) {
    toast(cameraHelp(e, 'type the number under the barcode'), 'error');
    stopCodeScan();
  }
}
function stopCodeScan() {
  const box = document.getElementById('f-qr-box');
  const btn = document.getElementById('f-qr-scan');
  const s = codeScanner;
  codeScanner = null;
  if (s) s.stop().then(() => s.clear()).catch(() => {});
  if (box) box.hidden = true;
  if (btn) btn.textContent = 'Scan';
}

function openForm(p) {
  editingId = p ? p.id : null;
  const form = document.getElementById('product-form');
  form.reset();
  form.querySelectorAll('.field-error').forEach((el) => { el.textContent = ''; });
  document.getElementById('form-title').textContent = p ? `Edit ${p.name}` : 'New product';
  const set = (id, value) => { document.getElementById(id).value = value == null ? '' : value; };
  set('f-name', p && p.name);
  set('f-category', p && p.category);
  set('f-status', p ? p.status : 'draft');
  set('f-price', p && p.price);
  set('f-mrp', p && p.mrp);
  set('f-stock', p ? p.stock : 0);
  setGst(p ? p.gst_rate : 18);
  stockOriginal = p ? p.stock : null;
  set('f-qr', p && p.qr_code);
  set('f-image', p && p.image_url);
  set('f-desc', p && p.description);
  set('f-wmin', p && p.weight_min_g);
  set('f-wmax', p && p.weight_max_g);
  set('f-color', p && p.ref_color);
  document.getElementById('f-color-picker').value = (p && p.ref_color) || '#888888';
  const cats = sortSections([...new Set(products.map((x) => x.category))]);
  document.getElementById('category-list').innerHTML = cats.map((c) => `<option value="${esc(c)}">`).join('');
  photo.file = null;
  photo.remove = false;
  photo.stored = Boolean(p && p.image_url && p.image_url.startsWith('/api/products/'));
  photo.current = p && p.image_url ? (p.image_url.startsWith('/api/') ? API_BASE + p.image_url : p.image_url) : null;
  setPhotoPreview(null);
  document.getElementById('product-dialog').showModal();
}

/* ---------------- product photo (taken on the phone, stored on the server) ---------------- */

// One tap in the product list: camera opens, the photo uploads, the list shows it. Quick for 48 items.
let quickTarget = null;
function quickPhoto(p, btn) {
  quickTarget = { product: p, btn };
  const input = document.getElementById('quick-photo');
  input.value = '';
  input.click();
}
function setupQuickPhoto() {
  document.getElementById('quick-photo').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    const target = quickTarget;
    quickTarget = null;
    if (!file || !target) return;
    if (!/^image\//.test(file.type)) { toast('Choose a photo (JPG or PNG)', 'error'); return; }
    setBusy(target.btn, true);
    try {
      const fd = new FormData();
      fd.append('photo', await shrinkPhoto(file), 'photo.jpg');
      await api(`/api/admin/products/${target.product.id}/photo`, { method: 'POST', body: fd });
      toast(`Photo saved for ${target.product.name}`);
      loadProducts();
    } catch (err) {
      toast(err.message, 'error');
      setBusy(target.btn, false);
    }
  });
}

const photo = { file: null, remove: false, stored: false, current: null, objectUrl: null };

function setPhotoPreview(newUrl) {
  if (photo.objectUrl) URL.revokeObjectURL(photo.objectUrl);
  photo.objectUrl = newUrl;
  const shown = newUrl || (photo.remove ? null : photo.current);
  const box = document.getElementById('f-photo-preview');
  box.innerHTML = shown ? `<img src="${esc(shown)}" alt="Product photo">` : icon('camera2', 22);
  document.getElementById('f-photo-label').textContent = shown ? 'Change photo' : 'Add photo';
  document.getElementById('f-photo-remove').hidden = !(newUrl || (photo.stored && !photo.remove));
}

// Phone photos are 3-8 MB: shrink to 1280 px JPEG before uploading (the server re-encodes again).
async function shrinkPhoto(file) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
    return blob || file;
  } catch (e) {
    return file;
  }
}

/* ---------------- printable QR labels ---------------- */

function setupQrDialog() {
  const dialog = document.getElementById('qr-dialog');
  document.getElementById('qr-close').onclick = () => dialog.close();
  document.getElementById('qr-download').onclick = () => {
    const canvas = document.querySelector('#qr-target canvas');
    if (!canvas) return;
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = `${document.getElementById('qr-code-text').textContent}.png`;
    a.click();
  };
}

function showQr(p) {
  const target = document.getElementById('qr-target');
  target.innerHTML = '';
  document.getElementById('qr-title').textContent = p.name;
  document.getElementById('qr-code-text').textContent = p.qr_code;
  drawQr(target, p.qr_code, 200, 'QR code could not load - use the code below.');
  document.getElementById('qr-dialog').showModal();
}

/* ---------------- fraud flags ---------------- */

async function loadFlagCount() {
  try {
    const { flags } = await api('/api/admin/flags?status=open');
    document.getElementById('flag-count').textContent = flags.length ? `(${flags.length})` : '';
  } catch (e) { /* ignore */ }
}

async function loadFlags() {
  const el = document.getElementById('tab-flags');
  el.innerHTML = Skel.rows(2, false);
  try {
    const { flags } = await api('/api/admin/flags?status=all');
    el.innerHTML = flags.length
      ? `<ul class="list">${flags.map(flagRow).join('')}</ul>`
      : '<p class="card small muted center">No flagged scans. Every scan so far matched its weight and camera checks.</p>';
  } catch (err) {
    el.innerHTML = `${errorCard(err)}`;
  }
}

function flagRow(f) {
  const rows = f.reasons.map((r) => `<li><span>${esc(REASONS[r] || r)}</span><span class="bad">&#10007;</span></li>`);
  if (f.measured_weight_g !== null) {
    const exp = f.expected_weight_g[0] !== null ? ` (expected ${f.expected_weight_g[0]}-${f.expected_weight_g[1]} g)` : '';
    rows.push(`<li><span>Measured weight</span><span>${f.measured_weight_g} g${exp}</span></li>`);
  }
  if (f.measured_color) {
    const exp = f.expected_color ? ` vs <span class="swatch" style="background:${esc(f.expected_color)}"></span>` : '';
    rows.push(`<li><span>Camera colour</span><span><span class="swatch" style="background:${esc(f.measured_color)}"></span>${exp}</span></li>`);
  }
  const actions = f.status === 'open'
    ? `<div class="row" style="margin-top:12px;gap:8px">
         <button type="button" class="btn btn-sm" data-flag="${f.id}" data-action="approve">Approve &amp; add to cart</button>
         <button type="button" class="btn btn-outline btn-sm" data-flag="${f.id}" data-action="reject">Reject</button>
       </div>`
    : '';
  return `<li class="card" style="padding:14px">
    <div class="row between"><p class="small" style="font-weight:600">${esc(f.product_name)}</p>
      <span class="badge ${f.status === 'open' ? 'badge-danger' : ''}">${f.status}</span></div>
    <p class="xs muted">${esc(f.user_name)} &middot; ${esc(f.user_email)} &middot; ${fmtDate(f.created_at, true)}</p>
    <p class="mono muted">scanned: ${esc(f.scanned_code)}</p>
    <ul class="checks">${rows.join('')}</ul>
    ${actions}
  </li>`;
}

async function onFlagsClick(e) {
  const btn = e.target.closest('button[data-flag]');
  if (!btn) return;
  setBusy(btn, true);
  try {
    await api(`/api/admin/flags/${btn.dataset.flag}/resolve`, { method: 'POST', body: { action: btn.dataset.action } });
    toast(btn.dataset.action === 'approve' ? "Approved - item added to the shopper's cart" : 'Flag rejected');
    loadFlags();
    loadFlagCount();
  } catch (err) {
    toast(err.message, 'error');
    setBusy(btn, false);
  }
}

/* ---------------- all orders ---------------- */

async function loadOrders() {
  const el = document.getElementById('tab-orders');
  el.innerHTML = Skel.rows(4);
  try {
    const { orders } = await api('/api/admin/orders');
    el.innerHTML = orders.length
      ? `<ul class="list">${orders.map((o) => `
          <li><a class="card row" style="padding:12px;text-decoration:none" href="order.html?id=${o.id}">
            <span style="color:var(--primary)">${icon('receipt', 20)}</span>
            <div class="grow">
              <p class="small" style="font-weight:500">${esc(o.number)} &middot; ${fmtDate(o.created_at)}</p>
              <p class="xs muted truncate">${esc(o.user_name)} &middot; ${o.item_count} item${o.item_count === 1 ? '' : 's'} &middot; ${o.exited ? `<span class="ok">exited</span>${o.exit_by && o.exit_by.startsWith('Pi') ? ' (Pi camera)' : ''}` : 'not exited yet'}</p>
            </div>
            <span style="font-weight:600">${money(o.total_amount)}</span>
          </a></li>`).join('')}</ul>`
      : '<p class="card small muted center">No orders yet.</p>';
  } catch (err) {
    el.innerHTML = `${errorCard(err)}`;
  }
}

/* ---------------- hardware: mode, devices, memory cache, simulator ---------------- */

const MODE_TEXT = {
  off: 'Software only - the barcode/QR alone adds an item.',
  weight: 'Barcode + load-cell weight must agree.',
  full: 'Barcode + weight + camera colour must all agree.',
};

function renderHardware() {
  alertsKey = '';
  const el = document.getElementById('tab-hardware');
  el.innerHTML = `
    <div class="card scale-off-only">
      <p class="small" style="font-weight:600">${icon('scale', 16)} Cart scale: switched off</p>
      <p class="xs muted" style="margin-top:4px">Items are added by their barcode or QR code. The weight and camera-colour
        checks are built but switched off on this server (<span class="mono">SCALE_ENABLED</span>) until a working
        load cell is fitted. The Pi camera still checks bills at the exit and reads wallet top-up tokens.</p>
    </div>
    <div class="card scale-only">
      <p class="small" style="font-weight:600">Verification mode</p>
      <div class="segmented" id="mode-switch" role="group" aria-label="Verification mode">
        ${['off', 'weight', 'full'].map((m) => `<button type="button" data-mode="${m}">${m}</button>`).join('')}
      </div>
      <p class="xs muted" style="margin-top:8px" id="a-mode-text">&nbsp;</p>
    </div>
    <div class="card" style="margin-top:16px">
      <p class="small" style="font-weight:600">${icon('chip', 16)} Devices</p>
      <div id="a-devices" style="margin-top:8px">${Skel.line(70)}${Skel.line(50, 8)}</div>
    </div>
    <div class="card scale-only" style="margin-top:16px">
      <p class="small" style="font-weight:600">${icon('alert', 16)} Put in without scanning</p>
      <p class="xs muted" style="margin-top:4px">Weight landed on a cart's scale but no scan used it. These clear by themselves when the item is scanned or taken out.</p>
      <div id="a-alerts" style="margin-top:8px"><p class="xs muted">Checking&hellip;</p></div>
    </div>
    <div class="hw scale-only">
      <div class="card"><p class="xs muted">Latest weight</p><p class="value tabular" id="a-weight">-</p><p class="xs muted" id="a-weight-age"></p></div>
      <div class="card"><p class="xs muted">Latest camera</p><img class="cam-thumb" id="a-cam-img" alt="Latest camera capture" hidden><p class="xs muted" id="a-cam-age"></p></div>
    </div>
    <div class="card" style="margin-top:16px">
      <p class="small" style="font-weight:600">${icon('bolt', 16)} Memory cache</p>
      <p class="xs muted" style="margin-top:4px">Products are kept in the server's memory, so the shop and every scan skip the database.</p>
      <dl class="kv" id="a-cache"></dl>
    </div>
    <div class="card scale-only" style="margin-top:16px">
      <p class="small" style="font-weight:600">Simulator (demo without hardware)</p>
      <p class="xs muted" style="margin:4px 0 12px">Sends readings exactly like the Raspberry Pi would. Scan the item within <span id="a-age">15</span> seconds.</p>
      <div class="row"><input class="input" id="sim-weight" type="number" step="0.1" placeholder="Weight in grams"><button type="button" class="btn" id="sim-weight-btn">Send</button></div>
      <div class="row" style="margin-top:10px">
        <input type="color" id="sim-color" value="#c8323c" style="width:44px;height:44px;border:none;background:none;padding:0">
        <span class="small muted grow">Camera colour</span>
        <button type="button" class="btn" id="sim-color-btn">Send</button>
      </div>
    </div>`;
  document.getElementById('sim-weight-btn').onclick = (e) => simulate(e.currentTarget, { weight_g: document.getElementById('sim-weight').value });
  document.getElementById('sim-color-btn').onclick = (e) => simulate(e.currentTarget, { color_hex: document.getElementById('sim-color').value });
  document.getElementById('mode-switch').onclick = (e) => {
    const b = e.target.closest('button[data-mode]');
    if (b && !b.classList.contains('active')) setMode(b);
  };
  refreshHardware();
}

async function setMode(btn) {
  setBusy(btn, true);
  try {
    const { hardware_mode: mode } = await api('/api/admin/settings', { method: 'PUT', body: { hardware_mode: btn.dataset.mode } });
    toast(`Verification mode: ${mode}`);
  } catch (err) {
    toast(err.message, 'error');
  }
  setBusy(btn, false);
  refreshHardware();
}

async function simulate(btn, body) {
  setBusy(btn, true);
  try {
    await api('/api/hardware/simulate', { method: 'POST', body });
    toast('Reading sent - now scan the item');
    refreshHardware();
  } catch (err) {
    toast(err.message, 'error');
  }
  setBusy(btn, false);
}

function deviceRow(d) {
  const name = d.device_id.startsWith('rpi') ? `Raspberry Pi <span class="mono">(${esc(d.device_id)})</span>` : esc(d.device_id);
  const parts = [d.online ? `online &middot; ${ago(d.last_seen_sec)}` : `offline &middot; last seen ${ago(d.last_seen_sec)}`];
  if (d.roles) parts.push(esc([].concat(d.roles).join(' + ')));
  if (d.scale) parts.push('scale ' + esc(d.scale));
  if (d.camera) parts.push('camera ' + esc(d.camera));
  if (d.platform_weight_g != null) parts.push(`${d.platform_weight_g} g on platform`);
  if (d.version) parts.push('v' + esc(d.version));
  return `<div class="row" style="gap:10px;padding:6px 0;align-items:flex-start">
    <span class="dot ${d.online ? 'on' : 'off'}" style="margin-top:6px"></span>
    <div class="grow"><p class="small" style="font-weight:600">${name}</p><p class="xs muted">${parts.join(' &middot; ')}</p></div></div>`;
}

let alertsKey = '';
function renderAlerts(alerts, mode) {
  const box = document.getElementById('a-alerts');
  if (!box) return;
  const key = mode + alerts.map((a) => `${a.id}:${Math.floor(a.age_sec / 10)}`).join(',');
  if (key === alertsKey) return;            // unchanged: don't redraw under the staff's finger
  alertsKey = key;
  if (mode === 'off') {
    box.innerHTML = '<p class="xs muted">Only works when verification is on (weight or full), because it needs the scale.</p>';
    return;
  }
  box.innerHTML = alerts.length
    ? alerts.map((a) => `<div class="row alert-row">
        <span style="color:var(--destructive)">${icon('alert', 18)}</span>
        <div class="grow"><p class="small" style="font-weight:600">${a.weight_g} g not scanned</p>
          <p class="xs muted">${esc(a.device_id)} &middot; ${ago(a.age_sec)}</p></div>
        <button type="button" class="btn btn-outline btn-sm" data-dismiss="${a.id}">Dismiss</button></div>`).join('')
    : '<p class="xs muted">Nothing waiting. Every item on the scale was scanned.</p>';
}

async function onHardwareClick(e) {
  const btn = e.target.closest('button[data-dismiss]');
  if (!btn) return;
  setBusy(btn, true);
  try {
    await api(`/api/admin/alerts/${btn.dataset.dismiss}/dismiss`, { method: 'POST', body: {} });
    toast('Alert dismissed');
    alertsKey = '';
    refreshHardware();
  } catch (err) {
    toast(err.message, 'error');
    setBusy(btn, false);
  }
}

let lastSystem = 0;
async function refreshHardware() {
  if (!document.getElementById('a-mode-text')) return;
  try {
    const s = await api('/api/hardware/status');
    const stale = (r) => (r.age_sec > s.max_age_sec ? ' &middot; stale' : ' &middot; fresh');
    document.querySelectorAll('#mode-switch button').forEach((b) => {
      if (!b.disabled) b.classList.toggle('active', b.dataset.mode === s.mode);
    });
    document.getElementById('a-age').textContent = s.max_age_sec;
    const w = s.weight;
    document.getElementById('a-weight').textContent = w ? `${w.weight_g} g` : '-';
    document.getElementById('a-weight-age').innerHTML = w ? `${esc(w.device_id)} &middot; ${ago(w.age_sec)}${stale(w)}` : 'No reading yet';
    const im = s.image;
    const img = document.getElementById('a-cam-img');
    if (im && im.image_url) {
      const src = API_BASE + im.image_url;
      if (img.dataset.src !== src) { img.src = src; img.dataset.src = src; }
      img.hidden = false;
    }
    document.getElementById('a-cam-age').innerHTML = im
      ? `<span class="swatch" style="background:${esc(im.color_hex || '#ccc')}"></span> ${esc(im.color_hex || '')} &middot; ${ago(im.age_sec)}${stale(im)}`
      : 'No photo yet';
    renderAlerts(s.alerts || [], s.mode);
  } catch (e) { /* ignore polling errors */ }
  if (Date.now() - lastSystem < 2900) return;     // devices + cache: every 3 s is plenty
  lastSystem = Date.now();
  try {
    const sys = await api('/api/admin/system');
    document.getElementById('a-mode-text').innerHTML = `${esc(MODE_TEXT[sys.hardware_mode] || '')}<br><span class="muted">Set by: ${esc(sys.hardware_mode_source)}</span>`;
    document.getElementById('a-devices').innerHTML = sys.devices.length
      ? sys.devices.map(deviceRow).join('')
      : '<p class="xs muted">No device has connected yet. On the Pi run <span class="mono">python3 cart_agent.py run</span> (or switch the Pi on if auto-start is set up).</p>';
    const c = sys.cache;
    const rate = c.hit_rate_pct == null ? '-' : `${c.hit_rate_pct}%`;
    document.getElementById('a-cache').innerHTML = `
      <dt>Products in memory</dt><dd>${c.products_in_memory}</dd>
      <dt>Answered from memory</dt><dd>${rate} (${c.hits} of ${c.hits + c.misses})</dd>
      <dt>Read from MySQL</dt><dd>${c.misses} time${c.misses === 1 ? '' : 's'}</dd>
      <dt>Copy age</dt><dd>${c.age_sec == null ? '-' : ago(c.age_sec)} (refresh every ${Math.round(c.refresh_every_sec / 60)} min)</dd>
      <dt>Last cleared</dt><dd>${esc(c.last_cleared_because)}</dd>
      ${sys.network ? `<dt>Your address as the server sees it</dt><dd class="mono">${esc(sys.network.your_address || '-')}</dd>
      <dt>Proxy hops trusted</dt><dd>${sys.network.proxy_hops} <span class="muted xs">(X-Forwarded-For: ${esc(sys.network.x_forwarded_for || 'none')})</span></dd>` : ''}`;
  } catch (e) { /* ignore polling errors */ }
}

init();
