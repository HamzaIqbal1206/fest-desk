'use strict';

const $ = (q, el = document) => el.querySelector(q);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const money = n => 'Rs ' + Number(n || 0).toLocaleString('en-PK');
const digits = s => String(s || '').replace(/\D/g, '');
const uuid = () => crypto.randomUUID();
const COLOURS = ['#bfe3d5', '#ffdf8a', '#c5d8f7', '#f8c6bd', '#dccbf2', '#cfe39a', '#f6c9e0', '#b9e4ee', '#e3cfae', '#c9ced6'];

const state = {
  tab: 'people', query: '', filter: 'all', bus: null, moving: null,
  people: [], buses: [], pending: [], sheetUrl: '', folderUrl: '', syncing: false, offline: false
};
let config = JSON.parse(localStorage.getItem('config') || 'null');

// ---------- Saved on the phone ----------

const db = new Promise((ok, fail) => {
  const r = indexedDB.open('fest-desk', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
});
async function kv(mode, run) {
  const d = await db;
  return new Promise((ok, fail) => {
    const tx = d.transaction('kv', mode);
    const req = run(tx.objectStore('kv'));
    tx.oncomplete = () => ok(req.result);
    tx.onerror = tx.onabort = () => fail(tx.error);
  });
}
const load = k => kv('readonly', s => s.get(k));
const store = (k, v) => kv('readwrite', s => s.put(v, k));
const savePending = () => store('pending', state.pending);
const saveCache = () => store('cache', {
  people: state.people, buses: state.buses, sheetUrl: state.sheetUrl, folderUrl: state.folderUrl
});

// ---------- Talking to the sheet ----------

class Offline extends Error {}

async function api(action, data = {}, cfg = config) {
  let res, body;
  try {
    res = await fetch(cfg.url, {
      method: 'POST', body: JSON.stringify({ ...data, action, key: cfg.key }),
      signal: AbortSignal.timeout(60000)
    });
    body = await res.text();
  } catch {
    throw new Offline('No connection to the sheet. Check your internet and try again.');
  }
  let out;
  try { out = JSON.parse(body); } catch {
    throw new Error('The sheet link did not answer correctly. In Apps Script, check that access is set to Anyone.');
  }
  if (!out.ok) throw new Error(out.error);
  return out.data;
}

/** Everyone in the sheet, with changes still waiting on this phone laid on top. */
function people() {
  const map = new Map(state.people.map(p => [p.id, p]));
  for (const q of state.pending) {
    map.set(q.person.id, { ...map.get(q.person.id), ...q.person, hash: q.hash || map.get(q.person.id)?.hash, waiting: true, problem: q.problem, localImage: q.image });
  }
  return [...map.values()];
}
const byId = id => people().find(p => p.id === id);
const groups = () => [...new Set(people().map(p => p.group).filter(Boolean))].sort((a, b) => a.localeCompare(b));
const colour = g => g ? COLOURS[groups().indexOf(g) % COLOURS.length] : '#e3e9e6';

let syncRun = null;
function sync() {
  if (!config) return Promise.resolve();
  syncRun ??= runSync().finally(() => { syncRun = null; state.syncing = false; render(); });
  return syncRun;
}

async function runSync() {
  state.syncing = true;
  render();
  try {
    for (const q of [...state.pending]) {
      // It may have been edited or removed since this run began.
      if (!state.pending.includes(q)) continue;
      try {
        const saved = await api('save', { person: q.person, image: q.image || null, hash: q.hash || '' });
        state.people = [...state.people.filter(p => p.id !== saved.id), saved];
        state.pending = state.pending.filter(x => x !== q);
      } catch (e) {
        if (e instanceof Offline) throw e;
        q.problem = e.message;
      }
      await savePending();
      await saveCache();
      render();
    }
    const d = await api('list');
    Object.assign(state, { people: d.people, buses: d.buses, sheetUrl: d.sheetUrl, folderUrl: d.folderUrl, offline: false });
    await saveCache();
  } catch (e) {
    state.offline = e instanceof Offline;
    if (!state.offline) toast(e.message);
  }
}

async function change(action, data) {
  const d = await api(action, data);
  if (d.people) state.people = d.people;
  if (d.buses) state.buses = d.buses;
  await saveCache();
  render();
}

// ---------- Reading WhatsApp text ----------

function formatPhone(s) {
  let d = digits(s);
  if (d.startsWith('0092')) d = d.slice(4);
  else if (d.startsWith('92') && d.length === 12) d = d.slice(2);
  if (/^3\d{9}$/.test(d)) d = '0' + d;
  return /^03\d{9}$/.test(d) ? d : String(s || '').trim();
}
function formatCnic(s) {
  const d = digits(s);
  return d.length === 13 ? `${d.slice(0, 5)}-${d.slice(5, 12)}-${d[12]}` : String(s || '').trim();
}

function parseMessage(text) {
  const out = {};
  // Copying several messages adds "[18/12, 10:30 pm] Ali: " before each one.
  let t = String(text || '').replace(/[\u200e\u200f\u202a-\u202e]/g, '')
    .replace(/^\[[^\]\n]*\d{1,2}:\d{2}[^\]\n]*\]\s*[^:\n]+:\s?/gm, '');
  const take = (re, key, fix) => {
    const m = t.match(re);
    if (!m) return;
    out[key] = fix(m[1]);
    t = t.replace(m[0], '\n');
  };
  take(/(?<!\d)(\d{5}[\s-]?\d{7}[\s-]?\d)(?!\d)/, 'cnic', formatCnic);
  take(/(?<!\d)((?:\+?92|0092|0)?[\s-]?3\d{2}[\s-]?\d{3}[\s-]?\d{4})(?!\d)/, 'phone', formatPhone);
  take(/(?:rs\.?|pkr|amount\s*[:=-]?)\s*(\d[\d,]*)/i, 'amount', s => Number(s.replace(/,/g, '')));
  const labelled = t.match(/^\W*(?:full\s+|my\s+)?name\s*(?:is\b|[:=-])\s*(.+)$/im);
  const isName = s => /^[\p{L}][\p{L}\p{M} .'’-]{2,50}$/u.test(s)
    && !/\b(cnic|contact|phone|number|payment|paid|screenshot|salam|assalam\S*|hello|hi|done|thanks|sent|group|here)\b/i.test(s);
  const name = labelled ? labelled[1] : t.split(/[\n,|]/).map(s => s.trim()).find(isName);
  if (name) out.name = name.split(/[,|]/)[0].trim();
  return out;
}

// ---------- Images ----------

async function readImage(blob) {
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))]
    .map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  const bmp = await createImageBitmap(blob);
  const scale = Math.min(1, 1800 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  return { image: c.toDataURL('image/jpeg', 0.85).split(',')[1], hash };
}
function toBlob(base64, type) {
  return new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], { type });
}

// ---------- Small pieces ----------

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  // A popover sits above an open dialog.
  t.popover = 'manual';
  if (t.matches(':popover-open')) t.hidePopover();
  t.showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.hidePopover(), 4000);
}

let cleanup = null;
function openSheet(title, html, onClose) {
  const d = $('#sheet');
  cleanup?.();
  cleanup = onClose || null;
  d.innerHTML = `<div class="head"><h2 tabindex="-1" autofocus>${esc(title)}</h2><button type="button" data-do="close">Close</button></div><div class="body">${html}</div>`;
  if (!d.open) d.showModal();
  d.scrollTop = 0;
  return d;
}
const closeSheet = () => $('#sheet').close();
$('#sheet').addEventListener('close', () => { cleanup?.(); cleanup = null; $('#sheet').innerHTML = ''; });

async function busy(btn, label, run) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = label;
  try { return await run(); } catch (e) { toast(e.message); } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function shareOut(data) {
  try {
    if (navigator.share && (!data.files || navigator.canShare?.(data))) await navigator.share(data);
    else {
      await navigator.clipboard.writeText(data.text);
      toast('Details copied. Sharing is not available in this browser.');
    }
  } catch (e) {
    if (e.name !== 'AbortError') toast('Could not open sharing. Try again.');
  }
}

// ---------- Screens ----------

function render() {
  const sign = $('#sign'), view = $('#view'), tabs = $('#tabs');
  tabs.hidden = !config;
  if (!config) {
    sign.innerHTML = '<div class="board"><h1>Fest Desk</h1></div>';
    if (!$('#connect')) view.innerHTML = connectView();
    return;
  }
  const all = people();
  const total = all.reduce((n, p) => n + (Number(p.amount) || 0), 0);
  const waiting = state.pending.length;
  const status = state.syncing ? 'Updating' : waiting ? `${waiting} waiting to upload` : state.offline ? 'Offline, try again' : 'Refresh';
  sign.innerHTML = `<div class="board"><div><h1>${all.length} ${all.length === 1 ? 'person' : 'people'}</h1><p>${all.filter(p => p.seat).length} with a seat</p></div>
    <div class="right"><p>${money(total)}</p><button type="button" data-do="sync">${status}</button></div></div>`;
  tabs.innerHTML = '<div>' + [['people', 'People'], ['groups', 'Groups'], ['buses', 'Buses'], ['settings', 'Settings']]
    .map(([k, n]) => `<button type="button" data-do="tab" data-tab="${k}" ${state.tab === k ? 'aria-current="page"' : ''}>${n}</button>`).join('') + '</div>';

  if (state.tab === 'people' && $('#people-list')) { $('#people-list').innerHTML = peopleList(all); $('.filters').innerHTML = filterButtons(all); return; }
  view.innerHTML = { people: peopleView, groups: groupsView, buses: busesView, settings: settingsView }[state.tab](all);
}

function connectView() {
  return `<form id="connect" class="empty">
    <h2>Connect your Google Sheet</h2>
    <p>Paste the web app link and the key from the sheet's "Fest app" menu. You can paste both together.</p>
    <label>Link and key<textarea name="code" rows="4" required autocomplete="off" spellcheck="false"></textarea></label>
    <p class="error" hidden></p>
    <button class="btn main">Connect</button></form>`;
}

const FILTERS = {
  all: ['All', () => true],
  noseat: ['No seat', p => !p.seat],
  noshot: ['No screenshot', p => !p.screenshot && !p.localImage],
  nogroup: ['No group', p => !p.group],
  waiting: ['Waiting to upload', p => p.waiting]
};
const filterButtons = all => Object.entries(FILTERS)
  .filter(([k]) => k !== 'waiting' || state.pending.length || state.filter === 'waiting')
  .map(([k, [name, test]]) => `<button type="button" data-do="filter" data-filter="${k}" aria-pressed="${state.filter === k}">${name} ${all.filter(test).length}</button>`).join('');

function peopleView(all) {
  return `<input class="search" type="search" id="search" placeholder="Search name, number or CNIC" aria-label="Search people" value="${esc(state.query)}">
    <div class="filters">${filterButtons(all)}</div>
    <div id="people-list">${peopleList(all)}</div>
    <button type="button" class="add" data-do="new">Add person</button>`;
}

function matches(p, q) {
  q = q.trim().toLowerCase();
  if (!q) return true;
  const n = digits(q);
  return [p.name, p.group, p.notes].some(s => String(s || '').toLowerCase().includes(q))
    || (n.length > 2 && (digits(p.phone).includes(n) || digits(p.cnic).includes(n)));
}

function peopleList(all) {
  if (!all.length) {
    return state.syncing ? '<p class="note">Loading your sheet</p>'
      : '<div class="empty"><h2>No one here yet</h2><p>Share a payment screenshot from WhatsApp to Fest Desk, or tap Add person.</p></div>';
  }
  const shown = all.filter(p => FILTERS[state.filter][1](p) && matches(p, state.query)).sort((a, b) => a.name.localeCompare(b.name));
  if (!shown.length) return '<p class="note">No one matches this search and filter.</p>';
  return '<ul class="list">' + shown.map(p => {
    const sub = p.problem ? `<span class="warn">${esc(p.problem)}</span>`
      : p.waiting ? '<span class="warn">Waiting to upload</span>'
        : !p.screenshot ? '<span class="warn">No screenshot</span>'
          : `<span>${esc(p.phone)}${p.group ? `, ${esc(p.group)}` : ''}</span>`;
    return `<li><button type="button" class="row" data-do="person" data-id="${esc(p.id)}"><span class="grow"><strong>${esc(p.name)}</strong>${sub}</span>
      ${p.seat ? `<span class="tag">${esc(p.bus)}, ${esc(p.seat)}</span>` : ''}</button></li>`;
  }).join('') + '</ul>';
}

function groupsView(all) {
  const list = groups();
  return (list.length ? '<ul class="list">' + list.map(g => {
    const m = all.filter(p => p.group === g);
    return `<li><button type="button" class="row" data-do="group" data-name="${esc(g)}"><span class="grow"><strong>${esc(g)}</strong><span>${m.map(p => esc(p.name)).join(', ')}</span></span><span class="tag" style="background:${colour(g)}">${m.length}</span></button></li>`;
  }).join('') + '</ul>' : '<div class="empty"><h2>No groups yet</h2><p>Put friends in a group, then seat them together on a bus in one tap.</p></div>')
    + '<button type="button" class="add" data-do="group" data-name="">Add group</button>';
}

const capacity = b => (b.rows - 1) * (b.left + b.right) + b.back;

function busesView(all) {
  if (!state.buses.length) return '<div class="empty"><h2>No buses yet</h2><p>Add a bus with its rows and seats, then tap a seat to fill it.</p><button type="button" class="btn main" data-do="add-bus">Add bus</button></div>';
  const bus = state.buses.find(b => b.name === state.bus) || state.buses[0];
  state.bus = bus.name;
  const riders = all.filter(p => p.bus === bus.name && p.seat);
  const at = new Map(riders.map(p => [String(p.seat), p]));
  const moving = state.moving && byId(state.moving);
  const seat = n => {
    const p = at.get(String(n));
    return `<button type="button" class="seat ${p ? 'full' : ''} ${p && p.id === state.moving ? 'moving' : ''}" data-do="seat" data-seat="${n}" ${p ? `style="--c:${colour(p.group)}"` : ''} aria-label="Seat ${n}, ${p ? esc(p.name) : 'empty'}"><b>${n}</b>${p ? `<span>${esc(p.name.split(' ')[0])}</span>` : ''}</button>`;
  };
  let n = 0, rows = '';
  for (let r = 1; r < bus.rows; r++) {
    rows += '<div class="seats">';
    for (let i = 0; i < bus.left; i++) rows += seat(++n);
    rows += '<i></i>';
    for (let i = 0; i < bus.right; i++) rows += seat(++n);
    rows += '</div>';
  }
  rows += '<div class="seats">';
  for (let i = 0; i < bus.back; i++) rows += seat(++n);
  rows += '</div>';
  const here = [...new Set(riders.map(p => p.group).filter(Boolean))].sort();
  return `<div class="filters">${state.buses.map(b => `<button type="button" data-do="bus" data-name="${esc(b.name)}" aria-pressed="${b === bus}">${esc(b.name)}</button>`).join('')}<button type="button" data-do="add-bus">Add bus</button></div>
    <div><h2>${esc(bus.name)}</h2><p>${riders.length} of ${capacity(bus)} seats taken</p></div>
    ${moving ? `<p class="alert">Tap a new seat for ${esc(moving.name)}. A taken seat swaps them. <button type="button" data-do="stop-move"><u>Cancel</u></button></p>` : ''}
    <div class="actions"><button type="button" class="btn" data-do="seat-group">Seat a group</button><button type="button" class="btn" data-do="share-bus" ${riders.length ? '' : 'disabled'}>Share list</button></div>
    ${here.length ? `<div class="key">${here.map(g => `<span style="--c:${colour(g)}">${esc(g)}</span>`).join('')}</div>` : ''}
    <div class="bus"><div class="front"><span>Front</span><span>Driver</span></div>${rows}</div>
    <button type="button" class="btn danger" data-do="remove-bus" ${riders.length ? 'disabled' : ''}>${riders.length ? 'Empty the bus to remove it' : 'Remove bus'}</button>`;
}

function settingsView() {
  const link = (url, text) => /^https:\/\//.test(url) ? `<a class="btn" href="${esc(url)}" target="_blank" rel="noopener">${text}</a>` : '';
  return `<h2>Records</h2>
    <p>To let the liaison head check payments without asking you, share both of these with them in Google as a viewer.</p>
    <div class="actions">${link(state.sheetUrl, 'Open sheet')}${link(state.folderUrl, 'Open screenshots')}</div>
    <p class="note">Both contain private details, so share them with named people only and never by public link.</p>
    <h2>This phone</h2>
    <p>The app keeps a copy of the list here so it works without internet.</p>
    <button type="button" class="btn danger" data-do="disconnect">Disconnect and clear this phone</button>`;
}

// ---------- Adding and editing a person ----------

function personForm(p = {}, shot = null, message = '') {
  const isNew = !p.id;
  const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString();
  const v = { amount: isNew && shot ? localStorage.getItem('amount') || '' : '', date: isNew ? now.slice(0, 10) : '', time: isNew ? now.slice(11, 16) : '', ...p };
  const id = p.id || uuid();
  let picture = shot, preview = null, reading = null;
  const field = (name, label, extra = '') => `<label>${label}<input name="${name}" value="${esc(v[name])}" autocomplete="off" ${extra}></label>`;

  const d = openSheet(isNew ? 'Add person' : 'Edit ' + p.name, `<form id="person-form" novalidate>
    <label class="pick"><span></span><input type="file" accept="image/*"></label>
    <img class="shot" alt="Payment screenshot" hidden>
    ${isNew ? `<label>WhatsApp message<small>Paste their message here to fill in the boxes below.</small><textarea id="message" rows="3"></textarea></label>
    <button type="button" class="btn" id="paste">Paste copied message</button>` : ''}
    ${field('name', 'Name', 'autocapitalize="words"')}
    ${field('phone', 'Contact number', 'inputmode="tel"')}
    ${field('cnic', 'CNIC', 'inputmode="numeric"')}
    ${field('amount', 'Amount paid (Rs)', 'inputmode="numeric"')}
    <div class="pair">${field('date', 'Payment date', 'type="date"')}${field('time', 'Payment time', 'type="time"')}</div>
    ${field('group', 'Group (optional)', 'list="group-names"')}<datalist id="group-names">${groups().map(g => `<option value="${esc(g)}">`).join('')}</datalist>
    ${field('notes', 'Notes (optional)')}
    <div class="foot"><p class="alert" id="warnings" hidden></p><p class="error" id="form-error" hidden></p><button class="btn main">Save person</button></div></form>`,
  () => preview && URL.revokeObjectURL(preview));
  const form = $('#person-form', d);

  const showShot = () => {
    $('.pick span', form).textContent = picture ? 'Change screenshot' : p.screenshot ? 'Replace screenshot' : 'Choose payment screenshot';
    const img = $('.shot', form);
    if (preview) URL.revokeObjectURL(preview);
    preview = picture ? URL.createObjectURL(toBlob(picture.image, 'image/jpeg')) : null;
    img.hidden = !preview;
    if (preview) img.src = preview;
  };
  const warn = () => {
    const others = people().filter(x => x.id !== id), out = [];
    const cnic = digits(form.elements.cnic.value), phone = digits(formatPhone(form.elements.phone.value));
    const same = (test, text) => { const o = others.find(test); if (o) out.push(`${text} ${o.name}.`); };
    if (cnic.length === 13) same(x => digits(x.cnic) === cnic, 'This CNIC is already saved for');
    else if (cnic) out.push('A CNIC has 13 digits.');
    if (phone.length > 9) same(x => digits(formatPhone(x.phone)) === phone, 'This number is already saved for');
    if (picture) same(x => x.hash && x.hash === picture.hash, 'This exact screenshot was already used by');
    $('#warnings', form).hidden = !out.length;
    $('#warnings', form).textContent = out.join(' ');
  };
  const fill = text => {
    const got = parseMessage(text);
    for (const [k, val] of Object.entries(got)) form.elements[k].value = val;
    warn();
    return Object.keys(got).length;
  };

  showShot();
  form.addEventListener('input', e => { if (e.target.id === 'message') fill(e.target.value); else warn(); });
  form.addEventListener('focusout', () => {
    form.elements.phone.value = formatPhone(form.elements.phone.value);
    form.elements.cnic.value = formatCnic(form.elements.cnic.value);
  });
  $('input[type=file]', form).addEventListener('change', e => {
    const f = e.target.files[0];
    if (!f) return;
    reading = readImage(f).then(r => { picture = r; showShot(); warn(); })
      .catch(() => toast('This image could not be opened. Choose another one.')).finally(() => { reading = null; });
  });
  $('#paste', form)?.addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      $('#message', form).value = text;
      toast(fill(text) ? 'Filled in. Check the details.' : 'No details found in the copied text.');
    } catch { toast('Press and hold in the message box, then choose Paste.'); }
  });
  if (message) { $('#message', form).value = message; fill(message); }
  warn();

  form.onsubmit = async e => {
    e.preventDefault();
    if (reading) await reading;
    const val = k => form.elements[k].value.trim();
    const err = $('#form-error', form);
    if (!val('name')) {
      err.textContent = 'Add a name.';
      err.hidden = false;
      form.elements.name.focus();
      return;
    }
    const person = { id, name: val('name'), phone: formatPhone(val('phone')), cnic: formatCnic(val('cnic')), amount: val('amount').replace(/,/g, ''), date: val('date') || (/^\d{4}-\d\d-\d\d$/.test(p.date || '') ? '' : p.date || ''), time: val('time'), group: val('group'), notes: val('notes') };
    if (isNew && person.amount) localStorage.setItem('amount', person.amount);
    const before = state.pending.find(q => q.person.id === id);
    const image = picture || before;
    state.pending = [...state.pending.filter(q => q !== before), { person, image: image?.image, hash: image?.hash }];
    try { await savePending(); } catch {
      err.textContent = 'This phone is out of storage. Free some space and save again.';
      err.hidden = false;
      return;
    }
    closeSheet();
    render();
    toast('Person saved');
    await sync();
    // Saved while another update was already running.
    if (state.pending.some(q => !q.problem) && !state.offline) sync();
  };
}

const details = p => [
  p.name, p.phone && `Contact: ${p.phone}`, p.cnic && `CNIC: ${p.cnic}`,
  p.amount && `Paid: ${money(p.amount)}`, p.date && `Payment: ${p.date} ${p.time || ''}`.trim(),
  p.seat && `Seat: ${p.bus}, ${p.seat}`
].filter(Boolean).join('\n');

const shots = new Map();
async function showPerson(id) {
  const p = byId(id);
  if (!p) return;
  const rows = [['Contact', p.phone], ['CNIC', p.cnic], ['Paid', p.amount ? money(p.amount) : ''], ['Payment', `${p.date || ''} ${p.time || ''}`.trim()], ['Group', p.group], ['Seat', p.seat ? `${p.bus}, ${p.seat}` : 'None'], ['Notes', p.notes]].filter(r => r[1]);
  const has = p.localImage || p.screenshot;
  const tel = formatPhone(p.phone);
  let url = null, file = null;
  const d = openSheet(p.name, `${p.problem ? `<p class="alert">${esc(p.problem)}</p>` : ''}
    <p class="note" id="shot-note">${has ? 'Loading screenshot' : 'No screenshot yet. Tap Edit to add one.'}</p><img class="shot" alt="Payment screenshot" hidden>
    <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
    <div class="actions"><button type="button" class="btn main wide" id="share-person" ${has ? 'disabled' : ''}>Share payment details</button>
    <button type="button" class="btn" id="edit-person">Edit</button>
    ${/^03\d{9}$/.test(tel) ? `<a class="btn" href="https://wa.me/92${tel.slice(1)}" target="_blank" rel="noopener">WhatsApp</a>` : ''}
    ${p.waiting && !state.people.some(x => x.id === id) ? '<button type="button" class="btn danger" id="drop-person">Discard</button>' : '<button type="button" class="btn danger" id="remove-person">Remove</button>'}</div>`,
  () => url && URL.revokeObjectURL(url));
  const on = (q, fn) => $(q, d)?.addEventListener('click', fn);
  const share = $('#share-person', d), note = $('#shot-note', d), img = $('.shot', d);
  on('#share-person', () => shareOut(file ? { files: [file], text: details(p) } : { text: details(p) }));
  on('#edit-person', () => personForm(byId(id) || p));
  on('#drop-person', async () => {
    if (!confirm(`Discard ${p.name}? This entry has not reached the sheet.`)) return;
    state.pending = state.pending.filter(q => q.person.id !== id);
    await savePending();
    closeSheet();
    render();
  });
  on('#remove-person', e => {
    if (!confirm(`Remove ${p.name}? Their record moves to the Removed tab of your sheet.`)) return;
    busy(e.target, 'Removing', async () => {
      await api('remove', { id });
      state.pending = state.pending.filter(q => q.person.id !== id);
      state.people = state.people.filter(x => x.id !== id);
      await savePending();
      await saveCache();
      closeSheet();
      render();
      toast('Person removed');
    });
  });
  if (!has) return;
  try {
    const cacheKey = p.screenshot;
    let blob = p.localImage ? toBlob(p.localImage, 'image/jpeg') : shots.get(cacheKey);
    if (!blob) {
      const r = await api('image', { id });
      blob = toBlob(r.base64, r.type);
      shots.set(cacheKey, blob);
      if (shots.size > 20) shots.delete(shots.keys().next().value);
    }
    if (!img.isConnected) return;
    if (!blob.type.startsWith('image/')) {
      note.textContent = 'This payment proof is not an image. Open it from the sheet.';
    } else {
      url = URL.createObjectURL(blob);
      img.src = url;
      img.hidden = false;
      note.hidden = true;
    }
    const ext = { 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' }[blob.type] || 'jpg';
    file = new File([blob], `${p.name.replace(/[\\/:*?"<>|]/g, '')} payment.${ext}`, { type: blob.type });
  } catch (e) {
    note.textContent = 'The screenshot did not load. ' + e.message + ' You can still share the written details.';
  }
  share.disabled = false;
}

// ---------- Groups ----------

function groupForm(name) {
  const all = people().filter(p => !p.waiting).sort((a, b) => (b.group === name && !!name) - (a.group === name && !!name) || a.name.localeCompare(b.name));
  const d = openSheet(name || 'Add group', `<form id="group-form">
    ${name ? '' : '<label>Group name<input name="title" required autocomplete="off"></label>'}
    <ul class="list">${all.map(p => `<li><label class="row"><input type="checkbox" value="${esc(p.id)}" ${name && p.group === name ? 'checked' : ''}><span class="grow"><strong>${esc(p.name)}</strong>${p.group && p.group !== name ? `<span>Now in ${esc(p.group)}</span>` : ''}</span></label></li>`).join('')}</ul>
    <div class="foot"><button class="btn main">Save group</button></div></form>`);
  $('#group-form', d).onsubmit = e => {
    e.preventDefault();
    const title = name || e.target.elements.title.value.trim();
    const ids = [...e.target.querySelectorAll(':checked')].map(c => c.value);
    if (!name && groups().includes(title)) return toast('There is already a group with this name.');
    if (!name && !ids.length) return toast('Tick at least one person.');
    busy($('.foot .btn', d), 'Saving', async () => { await change('group', { name: title, ids }); closeSheet(); toast('Group saved'); });
  };
}

// ---------- Buses ----------

function busForm() {
  const num = (n, l, v, min, max) => `<label>${l}<input name="${n}" type="number" inputmode="numeric" min="${min}" max="${max}" value="${v}" required></label>`;
  const d = openSheet('Add bus', `<form id="bus-form">
    <label>Bus name<input name="name" required autocomplete="off" value="Bus ${state.buses.length + 1}"></label>
    <div class="pair">${num('rows', 'Rows, with back row', 11, 1, 25)}${num('back', 'Seats in back row', 5, 1, 7)}</div>
    <div class="pair">${num('left', 'Seats left of aisle', 2, 1, 3)}${num('right', 'Seats right of aisle', 2, 1, 3)}</div>
    <p id="bus-total"></p><div class="foot"><button class="btn main">Save bus</button></div></form>`);
  const form = $('#bus-form', d);
  const read = () => Object.fromEntries(['rows', 'back', 'left', 'right'].map(k => [k, Number(form.elements[k].value)]));
  const total = () => { $('#bus-total', d).textContent = `${capacity(read())} seats in total. Seats are numbered from the front left.`; };
  form.oninput = total;
  total();
  form.onsubmit = e => {
    e.preventDefault();
    const bus = { name: form.elements.name.value.trim(), ...read() };
    busy($('.foot .btn', d), 'Saving', async () => { await change('addBus', { bus }); state.bus = bus.name; closeSheet(); render(); toast('Bus saved'); });
  };
}

async function moveSeats(moves, done) {
  toast('Saving seats');
  try { await change('seats', { moves }); toast(done); } catch (e) { toast(e.message); }
}

function tapSeat(n) {
  const here = state.people.find(p => p.bus === state.bus && String(p.seat) === String(n));
  const mover = state.moving && state.people.find(p => p.id === state.moving);
  state.moving = null;
  if (mover) {
    render();
    if (here?.id === mover.id) return;
    const moves = [{ id: mover.id, bus: state.bus, seat: n }];
    if (here) moves.push({ id: here.id, bus: mover.bus, seat: mover.seat });
    return moveSeats(moves, here ? 'Seats swapped' : 'Seat changed');
  }
  if (here) {
    const d = openSheet(`Seat ${n}: ${here.name}`, `<div class="actions"><button type="button" class="btn main" id="move">Move or swap</button><button type="button" class="btn" id="open">See details</button><button type="button" class="btn danger wide" id="unseat">Empty this seat</button></div>`);
    $('#move', d).onclick = () => { state.moving = here.id; closeSheet(); render(); scrollTo(0, 0); };
    $('#open', d).onclick = () => showPerson(here.id);
    $('#unseat', d).onclick = () => { closeSheet(); moveSeats([{ id: here.id, bus: '', seat: '' }], 'Seat emptied'); };
    return;
  }
  const free = state.people.filter(p => !p.seat).sort((a, b) => a.name.localeCompare(b.name));
  const rows = q => free.filter(p => matches(p, q)).map(p => `<li><button type="button" class="row" data-pick="${esc(p.id)}"><span class="grow"><strong>${esc(p.name)}</strong><span>${esc(p.group || 'No group')}</span></span></button></li>`).join('');
  const d = openSheet(`Who sits in seat ${n}?`, free.length ? `<input type="search" placeholder="Search name or group" aria-label="Search people"><ul class="list">${rows('')}</ul>` : '<p>Everyone already has a seat.</p>');
  $('input', d)?.addEventListener('input', e => { $('.list', d).innerHTML = rows(e.target.value); });
  $('.list', d)?.addEventListener('click', e => {
    const b = e.target.closest('[data-pick]');
    if (b) { closeSheet(); moveSeats([{ id: b.dataset.pick, bus: state.bus, seat: n }], `Seat ${n} filled`); }
  });
}

/** Prefers an unbroken run of seats, and otherwise picks the closest set. */
function seatsFor(count, free) {
  let best = null;
  for (let i = 0; i + count <= free.length; i++) {
    const span = free[i + count - 1] - free[i];
    if (!best || span < best.span) best = { span, seats: free.slice(i, i + count) };
  }
  return best?.seats;
}

function seatGroup() {
  const bus = state.buses.find(b => b.name === state.bus);
  const taken = new Set(state.people.filter(p => p.bus === bus.name).map(p => Number(p.seat)));
  const free = Array.from({ length: capacity(bus) }, (_, i) => i + 1).filter(n => !taken.has(n));
  const list = groups().map(g => ({ g, m: state.people.filter(p => p.group === g && !p.seat) })).filter(x => x.m.length);
  const d = openSheet('Seat a group', list.length ? `<p>${free.length} seats are free on ${esc(bus.name)}. The group gets the closest seats together.</p><ul class="list">${list.map((x, i) => `<li><button type="button" class="row" data-i="${i}" ${x.m.length > free.length ? 'disabled' : ''}><span class="grow"><strong>${esc(x.g)}</strong><span>${x.m.length > free.length ? `Needs ${x.m.length} seats, not enough space` : `${x.m.length} without a seat`}</span></span></button></li>`).join('')}</ul>` : '<p>Every group already has seats. Add people to a group in the Groups tab first.</p>');
  $('.list', d)?.addEventListener('click', e => {
    const b = e.target.closest('[data-i]');
    if (!b || b.disabled) return;
    const x = list[b.dataset.i], seats = seatsFor(x.m.length, free);
    closeSheet();
    moveSeats(x.m.map((p, i) => ({ id: p.id, bus: bus.name, seat: seats[i] })), `${x.g} seated`);
  });
}

// ---------- Taps ----------

const actions = {
  close: closeSheet,
  sync: () => sync(),
  tab: b => { state.tab = b.dataset.tab; state.moving = null; $('#view').innerHTML = ''; render(); scrollTo(0, 0); },
  filter: b => { state.filter = b.dataset.filter; render(); },
  new: () => personForm(),
  person: b => showPerson(b.dataset.id),
  group: b => groupForm(b.dataset.name),
  bus: b => { state.bus = b.dataset.name; render(); },
  'add-bus': busForm,
  seat: b => tapSeat(b.dataset.seat),
  'stop-move': () => { state.moving = null; render(); },
  'seat-group': seatGroup,
  'share-bus': () => shareOut({
    text: `${state.bus}\n` + state.people.filter(p => p.bus === state.bus && p.seat).sort((a, b) => a.seat - b.seat).map(p => `${p.seat}. ${p.name}${p.group ? ` (${p.group})` : ''}`).join('\n')
  }),
  'remove-bus': b => { if (confirm(`Remove ${state.bus}?`)) busy(b, 'Removing', () => change('removeBus', { name: state.bus })); },
  disconnect: async () => {
    const n = state.pending.length;
    if (!confirm(n ? `${n} people have not reached the sheet and will be lost. Disconnect anyway?` : 'Disconnect this phone? Your sheet is not affected.')) return;
    localStorage.clear();
    await store('pending', []);
    await store('cache', null);
    location.replace('./');
  }
};
document.addEventListener('click', e => {
  const b = e.target.closest('[data-do]');
  if (b && !b.disabled) actions[b.dataset.do](b);
});
document.addEventListener('input', e => {
  if (e.target.id === 'search') { state.query = e.target.value; $('#people-list').innerHTML = peopleList(people()); }
});
document.addEventListener('submit', e => {
  if (e.target.id !== 'connect') return;
  e.preventDefault();
  const text = e.target.elements.code.value, err = $('.error', e.target);
  const url = text.match(/https:\/\/script\.google\.com\/\S+?\/exec/)?.[0] || text.match(/http:\/\/localhost:\d+\/exec/)?.[0];
  const key = text.match(/fest_[0-9a-f]{40}/)?.[0];
  err.hidden = true;
  if (!url || !key) {
    err.textContent = !url ? 'The link is missing. It starts with https://script.google.com and ends with /exec.' : 'The key is missing. It starts with fest_.';
    err.hidden = false;
    return;
  }
  const btn = $('.btn', e.target);
  btn.disabled = true;
  btn.textContent = 'Connecting';
  api('list', {}, { url, key }).then(async d => {
    config = { url, key };
    localStorage.setItem('config', JSON.stringify(config));
    Object.assign(state, d);
    await saveCache();
    $('#view').innerHTML = '';
    render();
    openShared();
  }).catch(x => {
    err.textContent = x.message;
    err.hidden = false;
    btn.disabled = false;
    btn.textContent = 'Connect';
  });
});

// ---------- Installing ----------

let installPrompt = null;
function showInstall() {
  const box = $('#install'), ua = navigator.userAgent;
  box.hidden = matchMedia('(display-mode: standalone)').matches || !/Android/i.test(ua);
  if (box.hidden) return;
  if (installPrompt) {
    box.innerHTML = '<p>Install Fest Desk to share screenshots to it from WhatsApp.</p><button type="button" class="btn main" data-do="install">Install Fest Desk</button>';
    return;
  }
  const inside = /; wv\)|FBAN|FBAV|Instagram/.test(ua);
  const other = /SamsungBrowser|Firefox|OPR\/|EdgA|MiuiBrowser|UCBrowser/.test(ua);
  box.innerHTML = `<p>${inside ? 'This page is open inside another app, which cannot install it. Open this address in Chrome.'
    : other ? 'This is not Chrome. Open this address in Chrome to install Fest Desk.'
      : 'To install, tap the three dots at the top right of Chrome, then "Add to Home screen" or "Install app". If neither is there, check that this is not an Incognito tab.'}</p>
    <button type="button" class="btn" data-do="copy-address">Copy address</button>`;
}
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installPrompt = e; showInstall(); });
addEventListener('appinstalled', () => { $('#install').hidden = true; toast('Installed. Open Fest Desk from your home screen.'); });
actions.install = async () => {
  const p = installPrompt;
  installPrompt = null;
  await p.prompt();
  await p.userChoice;
  showInstall();
};
actions['copy-address'] = async () => {
  try {
    await navigator.clipboard.writeText(location.origin + location.pathname);
    toast('Address copied. Paste it into Chrome.');
  } catch { toast('Copy the address from the bar at the top.'); }
};
showInstall();

// ---------- Start ----------

async function openShared() {
  if (!new URLSearchParams(location.search).has('shared') || !config) return;
  history.replaceState(null, '', './');
  const cache = await caches.open('shared');
  const info = await (await cache.match('shared-text'))?.json() || {};
  const img = await cache.match('shared-image');
  await caches.delete('shared');
  let shot = null;
  if (img) {
    try { shot = await readImage(await img.blob()); } catch { toast('The shared image could not be opened. Choose it again.'); }
  }
  personForm({}, shot, info.text || '');
  if (info.count > 1) toast('Only the first screenshot was added. Share one per person.');
}

(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
  navigator.storage?.persist?.();
  try {
    state.pending = await load('pending') || [];
    Object.assign(state, await load('cache') || {});
  } catch { toast('This browser is blocking storage, so entries cannot be kept offline.'); }
  render();
  await openShared();
  sync();
  addEventListener('online', sync);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
})();
