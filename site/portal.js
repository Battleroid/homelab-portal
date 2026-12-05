// Homelab portal. Static page; state is saved through /api/state (api/server.py),
// metrics come from Prometheus via /prom (read-only query endpoints only), log panels
// read Loki via /loki (query_range only).
// seed.json (config/seed.json, or the one the discovery sidecar generates) provides the
// services, default columns, panels, presets and a few settings (title, probe job).
//
// Data model (what /api/state stores; seed.json provides the defaults):
//   columns   [{ id, title, tone, items: [linkId] }]   order of links per column
//   hidden    [linkId]                                  hidden links stay in their column
//   custom    { linkId: { name, url, mono } }           links added here
//   overrides { serviceId: { name?, mono? } }           renamed seed services
//   known     [serviceId]                               seed services already placed
//   panels    [panel]                                   see PANEL_DEFAULTS / SLIDE_DEFAULTS

const API = '/api/state';
const PROM = '/prom/api/v1/';
const CACHE_KEY = 'portal-state-cache';
const THEME_KEY = 'portal-theme';
const COL_TONES = ['teal', 'yellow', 'pink', 'purple'];
const TILE_TONES = ['purple', 'surface', 'teal', 'yellow', 'pink'];
const RANGES = ['15m', '1h', '6h', '24h', '7d', '30d'];
const UNITS = [['', 'none'], ['%', '%'], ['bytes', 'bytes'], ['bytes/s', 'bytes/s'], ['bits/s', 'bits/s'], ['duration', 'duration'], ['°C', '°C'], ['W', 'W'], ['custom', 'custom…']];
const REFRESHES = [10, 15, 30, 60, 300];
// Panel size: w = share of the row (0.25 = a quarter), h = rows of ROW_PX. The desktop grid has
// about one column per grid step (gridCols), and neither rows nor columns have gaps: each tile
// keeps a GAP_PX right and bottom margin inside its cells, so its visible height is h*ROW_PX - GAP_PX.
// Must match .tiles in portal.css. GRID_V marks layouts using these units (see reconcile).
const ROW_PX = 8, GAP_PX = 16, GRID_V = 3;
const MIN_WPX = 120, MIN_H = 15, MAX_H = 80;     // at least 120px wide; 104px .. 624px tall
const PANEL_DEFAULTS = { kind: 'metric', title: '', tone: 'surface', xl: false, w: 0.25, h: 24, rotate: 6, refresh: 30, slides: [], filter: '' };
// Status panels (kind "status"): one row per series of `query`, named by its `name_label` label,
// judged ok / warn / bad by thresholds. worse "below": bad when value < bad; "above": value > bad.
const STATUS_DEFAULTS = { query: '', name_label: '', worse: 'below', warn: '', bad: '', unit: '', decimals: '', rows: 8 };
const STATUS_KEYS = Object.keys(STATUS_DEFAULTS).concat('customUnit');
// Log panels (kind "logs"): one tab per stream. place "links" puts the panel in the row of
// link columns (the cells the last row leaves empty), "panels" in the panel grid.
const LOG_STREAM_DEFAULTS = { label: 'logs', query: '', limit: 50, source: '' };
const LOG_LIMIT_MAX = 200;
const LOG_LOOKBACK_S = 24 * 3600;   // how far back the first fetch looks
const LOG_OVERLAP_S = 120;          // later fetches re-read this much, for lines that arrive late
const LOG_KEYS = ['streams', 'place'];
const tilePx = h => h * ROW_PX - GAP_PX;

// Grid step (layout modal → grid), for both directions. Heights snap so that height + gap is a
// multiple of the step, which keeps panels of different heights aligned. Widths move one column
// at a time, and a column is about one step wide (see gridCols).
const SNAPS = [8, 16, 32, 64], SNAP_DEFAULT = 32;
const snapPx = () => (state && SNAPS.includes(state.snap) ? state.snap : SNAP_DEFAULT);
const isDesktop = () => matchMedia('(min-width: 901px)').matches;   // portal.css switches to 2 columns below
// Columns on the desktop grid: about one per step, rounded to a multiple of 4 so that halves and
// quarters always fill a row exactly. (.tiles is GAP_PX wider than the page to absorb the last margin.)
function gridCols() {
  const W = tilesEl.clientWidth || 1136;
  return Math.max(4, Math.round(W / snapPx() / 4) * 4);
}
const colPx = cols => (tilesEl.clientWidth || 1136) / cols;
// a share of the row -> whole columns, at least MIN_WPX wide
function spanOf(w, cols) {
  const min = Math.ceil((MIN_WPX + GAP_PX) / colPx(cols));
  return Math.min(cols, Math.max(min, Math.round(w * cols)));
}
const shareOf = (span, cols) => Math.round(span / cols * 10000) / 10000;
const widthPx = w => { const cols = gridCols(); return Math.round(spanOf(w, cols) * colPx(cols) - GAP_PX); };
function snapH(h) {
  const s = snapPx() / ROW_PX;   // rows per step
  const lo = Math.ceil(MIN_H / s) * s, hi = Math.floor(MAX_H / s) * s;
  return Math.min(hi, Math.max(lo, Math.round(h / s) * s));
}
// the heights a panel can snap to, plus its current one (it may predate the current step)
const heightSteps = cur => [...new Set([...Array(MAX_H).keys()].map(i => snapH(i + 1)).concat(cur))].sort((a, b) => a - b);
const SLIDE_DEFAULTS = { label: 'new metric', query: '', unit: '', decimals: '', scale: 1, chart: 'line', range: '1h', color: 1, baseline: '', delta: false };
// Link health comes from blackbox_exporter probes whose `instance` label is the link's URL.
// The job name is seed.settings.probe_job (default probe_https); set it to "" to turn probes off.
let PROBE_JOB = 'probe_https';
const PROBE_QUERY = () => `probe_success{job="${PROBE_JOB}"}`;
const PROBE_DURATION = () => `probe_duration_seconds{job="${PROBE_JOB}"}`;
const SLOW_PROBE_S = 2;

// ---------------------------------------------------------------- helpers
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clone = o => JSON.parse(JSON.stringify(o));
const uid = p => p + '-' + Math.random().toString(36).slice(2, 9);
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
};
const monoOf = n => String(n).replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean)
  .map((w, i, a) => a.length > 1 ? w[0] : w.slice(0, 2)).join('').slice(0, 2).toLowerCase() || '··';
const rangeSec = r => { const m = /^(\d+)([smhdw])$/.exec(r || '1h'); return m ? +m[1] * { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[m[2]] : 3600; };
function hostOf(url) { try { return new URL(url).host; } catch (e) { return url; } }
function shownUrl(url) { try { const u = new URL(url); return u.host + (u.pathname === '/' ? '' : u.pathname) + u.search; } catch (e) { return url; } }
function safeUrl(v) {
  v = String(v || '').trim();
  if (!v) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = 'https://' + v;
  try { const u = new URL(v); return /^https?:$/.test(u.protocol) && u.host ? u.href : null; } catch (e) { return null; }
}

// ---------------------------------------------------------------- state + persistence
let seed = null;
let state = null;
let etag = null;
let saveTimer = null;
let dirty = false;
const seedById = new Map();

// A locked layout can't be edited (shared: it's part of the saved state) until it's unlocked.
const locked = () => !!(state && state.locked);
function applyLock() {
  document.body.classList.toggle('is-locked', locked());
  $$('.lock [data-lock]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.lock === '1') === locked())));
  if (locked()) $$('.hl-col__form').forEach(f => f.remove());
}
function setLocked(on) {
  if (!state || on === locked()) return;
  state.locked = on;
  if (on && modal.open) closeModal();
  applyLock();
  save();
}

function freshState() {
  const cols = seed.columns.map(c => ({ id: c.id, title: c.title, tone: c.tone, items: [] }));
  return { v: 1, grid: GRID_V, snap: SNAP_DEFAULT, locked: false, columns: cols, hidden: [], custom: {}, overrides: {}, known: [], panels: clone(seed.panels || []) };
}

// Bring a saved (or fresh) state in line with the current seed. Returns true if it changed.
function reconcile(s) {
  let changed = false;
  for (const k of ['columns', 'hidden', 'known', 'panels']) if (!Array.isArray(s[k])) { s[k] = []; changed = true; }
  for (const k of ['custom', 'overrides']) if (!s[k] || typeof s[k] !== 'object') { s[k] = {}; changed = true; }
  if (!s.columns.length) { s.columns = freshState().columns; changed = true; }
  s.columns.forEach(c => { if (!Array.isArray(c.items)) c.items = []; if (!c.id) c.id = uid('c'); });
  const exists = id => seedById.has(id) || id in s.custom;
  // drop links no longer in the seed (custom links are kept)
  s.columns.forEach(c => { const n = c.items.filter(exists); if (n.length !== c.items.length) { c.items = n; changed = true; } });
  const placed = new Set(s.columns.flatMap(c => c.items));
  const keepKnown = s.known.filter(id => seedById.has(id));
  if (keepKnown.length !== s.known.length) { s.known = keepKnown; changed = true; }
  s.hidden = s.hidden.filter(id => placed.has(id));
  // new services from the seed go to their group's column (or the first one)
  for (const svc of seed.services) {
    if (s.known.includes(svc.id)) continue;
    if (!placed.has(svc.id)) (s.columns.find(c => c.id === svc.group) || s.columns[0]).items.push(svc.id);
    s.known.push(svc.id);
    changed = true;
  }
  if (s.grid !== GRID_V) {
    // Older layouts, converted to the same visible size: grid 2 had w in 12ths; before that,
    // 4 columns × 80px rows with 16px gaps (or just `wide`).
    s.panels.forEach(p => {
      if (!p || typeof p !== 'object') return;
      if (s.grid === 2) { p.w = (+p.w || 3) / 12; return; }
      const w = p.w || (p.wide ? 2 : 1), h = p.h || 2;
      p.w = w / 4;
      p.h = Math.round((h * 80 + (h - 1) * 16 + GAP_PX) / ROW_PX);
    });
    s.grid = GRID_V;
    changed = true;
  }
  s.locked = s.locked === true;
  if (!SNAPS.includes(s.snap)) { s.snap = SNAP_DEFAULT; changed = true; }
  s.panels = s.panels.filter(p => p && typeof p === 'object').map(normPanel);
  return changed;
}

function normPanel(p) {
  const out = Object.assign({}, PANEL_DEFAULTS, p);
  if (!out.id) out.id = uid('p');
  if (!TILE_TONES.includes(out.tone)) out.tone = 'surface';
  delete out.wide;
  out.w = Math.min(1, Math.max(0.05, +out.w || PANEL_DEFAULTS.w));
  out.h = Math.min(MAX_H, Math.max(MIN_H, Math.round(+out.h) || PANEL_DEFAULTS.h));
  out.slides = (Array.isArray(out.slides) ? out.slides : []).map(sl => Object.assign({}, SLIDE_DEFAULTS, sl));
  if (out.kind === 'metric' && !out.slides.length) out.slides = [Object.assign({}, SLIDE_DEFAULTS)];
  if (out.kind === 'status') {
    for (const k in STATUS_DEFAULTS) if (out[k] === undefined || out[k] === null) out[k] = STATUS_DEFAULTS[k];
    out.worse = out.worse === 'above' ? 'above' : 'below';
    out.rows = Math.min(50, Math.max(1, Math.round(+out.rows) || STATUS_DEFAULTS.rows));
  }
  if (out.kind === 'logs') {
    out.place = out.place === 'panels' ? 'panels' : 'links';
    if (p.refresh === undefined) out.refresh = 10;
    out.streams = (Array.isArray(out.streams) ? out.streams : []).filter(st => st && typeof st === 'object').map(st => {
      const o = Object.assign({}, LOG_STREAM_DEFAULTS, st);
      o.limit = logLimit(o.limit);
      return o;
    });
    if (!out.streams.length) out.streams = [Object.assign({}, LOG_STREAM_DEFAULTS)];
  }
  return out;
}

function setSaveState(text, kind) {
  const el = $('#savestate');
  el.textContent = text;
  el.parentElement.dataset.state = kind || '';
}

function save() {
  dirty = true;
  store.set(CACHE_KEY, state);
  setSaveState('saving…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => flush(), 400);
}

async function flush(unloading) {
  clearTimeout(saveTimer);
  if (!dirty) return;
  const headers = { 'Content-Type': 'application/json' };
  if (etag) headers['If-Match'] = etag; else headers['If-None-Match'] = '*';
  let r;
  try {
    const body = JSON.stringify(state);
    // keepalive lets a save started by closing the tab finish (browsers cap it at 64 KB). Only
    // then: a keepalive request can't show the browser's password prompt (PORTAL_EDIT_AUTH).
    r = await fetch(API, { method: 'PUT', headers, body, keepalive: !!unloading && body.length < 60000 });
  } catch (e) {
    setSaveState('offline · kept in this browser, retrying', 'error');
    saveTimer = setTimeout(() => flush(), 15000);
    return;
  }
  if (r.ok) {
    etag = r.headers.get('ETag');
    dirty = false;
    setSaveState('saved');
  } else if (r.status === 412) {
    // Changed in another tab or device: take theirs, so nothing is silently overwritten.
    await loadRemote();
    dirty = false;
    renderAll();
    setSaveState('changed elsewhere · reloaded that version', 'error');
  } else if (r.status === 401) {
    // PORTAL_EDIT_AUTH is on and the password prompt was cancelled (or wrong). The change stays
    // in this browser's copy; the next change asks again.
    setSaveState('not saved · needs the edit password', 'error');
  } else {
    let msg = 'http ' + r.status;
    try { msg = (await r.json()).error || msg; } catch (e) { /* not json */ }
    setSaveState('not saved · ' + msg, 'error');
  }
}

async function loadRemote() {
  const r = await fetch(API, { cache: 'no-store' });
  if (r.status === 404) { etag = null; return null; }
  if (!r.ok) throw new Error('state api: http ' + r.status);
  etag = r.headers.get('ETag');
  state = await r.json();
  return state;
}

async function boot() {
  try {
    const r = await fetch('seed.json', { cache: 'no-cache' });
    seed = await r.json();
  } catch (e) {
    $('#cols').innerHTML = '<p class="note" data-state="error">could not load seed.json</p>';
    return;
  }
  seed.services = Array.isArray(seed.services) ? seed.services : [];
  seed.columns = Array.isArray(seed.columns) && seed.columns.length ? seed.columns : [{ id: 'apps', title: 'apps', tone: 'teal' }];
  seed.services.forEach(s => { if (!s.id) s.id = s.url; seedById.set(s.id, s); });
  const settings = seed.settings || {};
  if (typeof settings.probe_job === 'string') PROBE_JOB = settings.probe_job.replace(/["\\]/g, '');
  if (settings.title) { document.title = settings.title; $('.head .hl-title').textContent = settings.title; }
  if (typeof settings.favicon === 'string' && settings.favicon.trim()) {
    const icon = $('link[rel="icon"]');
    icon.removeAttribute('type');
    icon.href = settings.favicon.trim();
  }
  let online = true;
  try {
    if (!(await loadRemote())) state = store.get(CACHE_KEY) || freshState();
  } catch (e) {
    online = false;
    state = store.get(CACHE_KEY) || freshState();
  }
  const changed = reconcile(state);
  renderAll();
  if (!online) setSaveState('offline · showing this browser\'s copy', 'error');
  else if (changed || !etag) save();
  else setSaveState('saved');
  if (PROBE_JOB) {
    refreshProbes();
    setInterval(refreshProbes, 60000);
  }
  if (typeof settings.alert_query === 'string' && settings.alert_query.trim()) {
    alertCfg = { query: settings.alert_query.trim(), url: settings.alert_url ? safeUrl(settings.alert_url) : null, text: typeof settings.alert_text === 'string' ? settings.alert_text : '' };
    refreshAlerts();
    setInterval(refreshAlerts, 60000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAlerts(); });
  }
  if (seed.services.some(badgeOf)) {
    refreshBadges();
    setInterval(refreshBadges, 60000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - badges.at > 30000) refreshBadges(); });
  }
}

// ---------------------------------------------------------------- links
function linkOf(id) {
  const s = seedById.get(id);
  if (s) {
    const o = state.overrides[id] || {};
    return { id, name: o.name || s.name, mono: o.mono || s.mono || monoOf(o.name || s.name), url: s.url, source: s.source || s.stack || 'seed.json', probed: !!PROBE_JOB && s.probed !== false, custom: false, badge: badgeOf(s) };
  }
  const c = state.custom[id];
  return c ? { id, name: c.name, mono: c.mono || monoOf(c.name), url: c.url, probed: false, custom: true } : null;
}

const colsEl = $('#cols');

function linkHTML(l) {
  const st = linkStatus(l);
  return `<li draggable="true" data-id="${esc(l.id)}" data-search="${esc((l.name + ' ' + shownUrl(l.url)).toLowerCase())}">` +
    `<a class="hl-link" href="${esc(l.url)}">` +
    `<span class="hl-link__mono">${esc(l.mono)}</span>` +
    `<span><span class="hl-link__name">${esc(l.name)}</span><span class="hl-link__host">${esc(shownUrl(l.url))}</span></span>` +
    (l.badge ? badgeHTML(l) : '') +
    `<span class="hl-status hl-status--glyph" data-state="${st.state}" title="${esc(st.title)}">${esc(st.title)}</span>` +
    `</a><button class="act" type="button" data-act="edit-link" aria-label="Edit ${esc(l.name)}">…</button></li>`;
}

function renderCols() {
  const hidden = new Set(state.hidden);
  colsEl.innerHTML = state.columns.map((c, i) => {
    const links = c.items.filter(id => !hidden.has(id)).map(linkOf).filter(Boolean);
    return `<section class="hl-col" data-tone="${esc(COL_TONES.includes(c.tone) ? c.tone : 'teal')}" data-i="${i}">` +
      `<header class="hl-col__head"><button type="button" data-act="edit-col" aria-label="Edit column ${esc(c.title)}">${esc(c.title)}</button>` +
      `<span class="hl-col__tail"><button class="hl-col__plus" type="button" data-act="add-link" aria-label="Add a link to ${esc(c.title)}" title="add link">+</button>` +
      `<span class="hl-col__count">${links.length}</span></span></header>` +
      `<ul class="hl-links">${links.map(linkHTML).join('')}</ul></section>`;
  }).join('');
  $('#showhidden').textContent = 'hidden · ' + state.hidden.length;
  filter();
  if (state.panels) mountDock();
}

// The DOM order after a drag becomes the saved order. Hidden links keep their column.
function readCols() {
  const hidden = new Set(state.hidden);
  $$('.hl-col', colsEl).forEach((sec, i) => {
    const col = state.columns[i];
    const shown = $$('.hl-links > li', sec).map(li => li.dataset.id);
    col.items = shown.concat(col.items.filter(id => hidden.has(id)));
  });
  // a link dragged out of a column must not stay listed there as hidden
  const seen = new Set();
  state.columns.forEach(c => { c.items = c.items.filter(id => !seen.has(id) && seen.add(id)); });
  save();
}

let dragLi = null;
colsEl.addEventListener('dragstart', e => {
  const li = e.target.closest('.hl-links > li');
  if (!li) return;
  if (locked()) { e.preventDefault(); return; }
  dragLi = li;
  li.classList.add('is-dragging');
  e.dataTransfer.effectAllowed = 'move';
  try { e.dataTransfer.setData('text/plain', li.dataset.id); } catch (err) { /* old browsers */ }
});
colsEl.addEventListener('dragover', e => {
  const ul = e.target.closest('.hl-links');
  if (!dragLi || !ul) return;
  e.preventDefault();
  $$('.is-over', colsEl).forEach(x => x !== ul && x.classList.remove('is-over'));
  ul.classList.add('is-over');
  const after = [...ul.children].filter(c => c !== dragLi).find(c => { const r = c.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
  ul.insertBefore(dragLi, after || null);
});
colsEl.addEventListener('drop', e => e.preventDefault());
colsEl.addEventListener('dragend', () => {
  if (!dragLi) return;
  dragLi.classList.remove('is-dragging');
  dragLi = null;
  $$('.is-over', colsEl).forEach(x => x.classList.remove('is-over'));
  readCols();
  renderCols();
});

colsEl.addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (!b || locked()) return;
  const tile = b.closest('.dock .hl-tile');
  if (tile) {
    if (b.dataset.act === 'add-panel') openPanelModal(null, tile.dataset.pid);
    if (b.dataset.act === 'edit-panel') openPanelModal(tile.dataset.pid);
    return;
  }
  const sec = b.closest('.hl-col'), ci = +sec.dataset.i;
  if (b.dataset.act === 'edit-link') { e.preventDefault(); openLinkModal(b.closest('li').dataset.id); }
  if (b.dataset.act === 'edit-col') openColumnModal(ci);
  if (b.dataset.act === 'add-link') inlineAdd(b, ci);
});

// The header's "+" opens a name + address form at the bottom of the column.
function inlineAdd(btn, ci) {
  const sec = btn.closest('.hl-col');
  const open = $('.hl-col__form', sec);
  if (open) { open.n.focus(); return; }
  const f = document.createElement('form');
  f.className = 'hl-col__form';
  f.innerHTML = '<input name="n" placeholder="name" aria-label="Name" required><input name="u" placeholder="app.example.lan" aria-label="Address" required><button type="submit">add</button>';
  sec.appendChild(f);
  f.n.focus();
  const cancel = () => { if (f.isConnected) f.remove(); };
  f.addEventListener('keydown', ev => { if (ev.key === 'Escape') { ev.stopPropagation(); cancel(); btn.focus(); } });
  f.addEventListener('focusout', () => setTimeout(() => { if (f.isConnected && !f.contains(document.activeElement)) cancel(); }, 0));
  f.addEventListener('submit', ev => {
    ev.preventDefault();
    const name = f.n.value.trim(), url = safeUrl(f.u.value);
    if (!name) { f.n.focus(); return; }
    if (!url) { f.u.setCustomValidity('an http(s) address, e.g. nas.lan or https://192.168.1.1'); f.u.reportValidity(); return; }
    const id = uid('l');
    state.custom[id] = { name, url };
    state.columns[ci].items.push(id);
    save();
    renderCols();
    $(`.hl-col[data-i="${ci}"] .hl-col__plus`, colsEl).focus();
  });
  f.u.addEventListener('input', () => f.u.setCustomValidity(''));
}

// ---------------------------------------------------------------- search
const q = $('#q'), nomatch = $('#nomatch');
function filter() {
  const v = q.value.trim().toLowerCase();
  let shown = 0;
  $$('.hl-links > li', colsEl).forEach(li => {
    const hit = !v || li.dataset.search.includes(v);
    li.hidden = !hit;
    if (hit) shown++;
  });
  nomatch.hidden = shown > 0 || !v;
}
q.addEventListener('input', filter);
// the full placeholder is cut mid-word on a phone
const narrow = matchMedia('(max-width: 560px)'), fullPlaceholder = q.placeholder;
const fitPlaceholder = () => { q.placeholder = narrow.matches ? 'search links' : fullPlaceholder; };
fitPlaceholder();
narrow.addEventListener('change', fitPlaceholder);
q.addEventListener('keydown', e => {
  if (e.key === 'Enter') { const a = $('.hl-links > li:not([hidden]) a', colsEl); if (a) a.focus(); }
  if (e.key === 'Escape') { q.value = ''; filter(); q.blur(); }
});

// ---------------------------------------------------------------- prometheus
// Errors where Prometheus (or the way to it) is down, rather than a bad query, carry
// `unreachable`: panels then keep their last good value, marked stale.
function unreachable(msg) { const e = new Error(msg); e.unreachable = true; return e; }
async function prom(path, params, signal) {
  let r;
  try { r = await fetch(PROM + path + '?' + new URLSearchParams(params), { signal, cache: 'no-store' }); }
  catch (e) { if (e.name === 'AbortError') throw e; throw unreachable('prometheus not answering'); }
  let j = null;
  try { j = await r.json(); } catch (e) { /* not json */ }
  if (!j && r.status >= 500) throw unreachable('prometheus not answering (http ' + r.status + ')');
  if (!r.ok || !j || j.status !== 'success') throw new Error((j && j.error) || 'prometheus: http ' + r.status);
  return j.data;
}

// Last good result per panel slide / status panel, so a Prometheus outage shows the old
// value marked stale (with its time) instead of passing it off as current.
const lastGood = new Map();   // key -> { q, v, at }
function hhmm(ts) {
  const d = new Date(ts);
  const day = d.toDateString() === new Date().toDateString() ? '' : d.toLocaleDateString('en-US', { day: 'numeric', month: 'short' }).toLowerCase() + ' ';
  return day + d.toTimeString().slice(0, 5);
}
function showStale(e, err, at) {
  e.hidden = false;
  e.dataset.kind = 'stale';
  e.textContent = `stale since ${hhmm(at)}`;
  e.title = String(err.message || err);
}
function clearStale(e) { delete e.dataset.kind; e.removeAttribute('title'); }

// ---------------------------------------------------------------- loki (log panels)
const LOKI = '/loki/api/v1/';
function logLimit(v) { return Math.min(LOG_LIMIT_MAX, Math.max(1, Math.round(+v) || LOG_STREAM_DEFAULTS.limit)); }
async function loki(path, params, signal) {
  let r;
  try { r = await fetch(LOKI + path + '?' + new URLSearchParams(params), { signal, cache: 'no-store' }); }
  catch (e) { if (e.name === 'AbortError') throw e; throw unreachable('loki not answering'); }
  const text = await r.text().catch(() => '');
  let j = null;
  try { j = JSON.parse(text); } catch (e) { /* loki sends query errors as plain text */ }
  if (r.status === 404 && j && j.error === 'logs not configured') throw new Error('logs not configured · set LOKI_URL in .env');
  if (!j && r.status >= 500) throw unreachable('loki not answering (http ' + r.status + ')');
  if (!r.ok || !j || j.status !== 'success') throw new Error((j && (j.error || j.message)) || text.trim().slice(0, 200) || 'loki: http ' + r.status);
  return j.data;
}

// Lines per stream, newest first, kept across repaints and re-renders. Each fetch asks only
// for what's newer than the newest line held (minus a small overlap; duplicates are dropped).
const logBufs = new Map();   // key -> { q, src, limit, rows, from, at, err, stale }
const LOG_SOURCES = ['appname', 'unit', 'container', 'container_name', 'hostname', 'host', 'job'];
function logSource(labels, pick) {
  const v = pick ? labels[pick] : (LOG_SOURCES.map(k => labels[k]).find(Boolean) || Object.values(labels)[0]);
  return String(v || '—').replace(/\.(service|scope|socket|timer)$/, '');
}
function logBuf(key, st) {
  let b = logBufs.get(key);
  const limit = logLimit(st.limit);
  if (!b || b.q !== st.query || b.src !== st.source) {
    b = { q: st.query, src: st.source, limit, rows: [], from: null, at: 0, err: null, stale: null };
    logBufs.set(key, b);
  }
  if (b.limit !== limit) { b.limit = limit; b.rows = b.rows.slice(0, limit); }
  return b;
}
const NS = 1000000n;
async function fetchLogs(b, signal) {
  if (!b.q.trim()) throw new Error('no query');
  const end = BigInt(Date.now()) * NS;
  const start = b.from === null ? end - BigInt(LOG_LOOKBACK_S) * 1000n * NS : b.from - BigInt(LOG_OVERLAP_S) * 1000n * NS;
  const d = await loki('query_range', { query: b.q, start: String(start), end: String(end), limit: b.limit, direction: 'backward' }, signal);
  if (d.resultType !== 'streams') throw new Error('that is a metric query; a log panel needs log lines (no rate(), count_over_time() …)');
  const seen = new Set(b.rows.map(r => r.key));
  const fresh = [];
  for (const s of d.result) {
    const src = logSource(s.stream || {}, b.src);
    for (const [t, line] of s.values) {
      const key = t + ' ' + line;
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push({ ts: BigInt(t), src, line: line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim(), key });
    }
  }
  b.rows = fresh.concat(b.rows).sort((x, y) => (y.ts > x.ts ? 1 : y.ts < x.ts ? -1 : 0)).slice(0, b.limit);
  b.from = b.rows.length ? b.rows[0].ts : end;
  b.at = Date.now();
  b.err = b.stale = null;
  const kept = new Set(b.rows);
  return fresh.filter(r => kept.has(r)).length;   // new lines that made it into the list
}
function logTime(ts) {
  const d = new Date(Number(ts / NS));
  const day = d.toDateString() === new Date().toDateString() ? '' : d.toLocaleDateString('en-US', { day: 'numeric', month: 'short' }).toLowerCase() + ' ';
  return day + d.toTimeString().slice(0, 8);
}
// level words get the status colors; the word itself says what it is
const LEVEL_RE = /\b(?:(error|errors|err|fail|failed|failure|fatal|crit|critical|panic|emerg)|(warn|warning|warnings))\b/gi;
function logLineHTML(line) {
  return esc(line).replace(LEVEL_RE, (w, bad) => `<b class="${bad ? 'lv-bad' : 'lv-warn'}">${w}</b>`);
}

// One number (first series) plus, if wanted, its history over the slide's range.
async function evalSlide(sl, signal) {
  if (!sl.query.trim()) throw new Error('no query');
  const scale = Number(sl.scale) || 1;
  const wantRange = sl.chart !== 'none' || sl.delta;
  const now = Date.now() / 1000, span = rangeSec(sl.range);
  const [inst, rng] = await Promise.all([
    prom('query', { query: sl.query }, signal),
    wantRange ? prom('query_range', { query: sl.query, start: now - span, end: now, step: Math.max(15, Math.round(span / 48)) }, signal) : null,
  ]);
  let value = null, n = 0;
  if (inst.resultType === 'scalar') { value = +inst.result[1]; n = 1; }
  else if (inst.resultType === 'vector') { n = inst.result.length; if (n) value = +inst.result[0].value[1]; }
  else throw new Error('query must return a number or an instant vector');
  const series = rng && rng.result.length ? rng.result[0].values.map(v => +v[1] * scale).filter(Number.isFinite) : [];
  if (value !== null) value *= scale;
  const delta = sl.delta && series.length > 1 ? series[series.length - 1] - series[0] : null;
  return { value, series, delta, n };
}

// ---------------------------------------------------------------- formatting
const PREFIX = ['', 'K', 'M', 'G', 'T', 'P', 'E'];
function si(v) { let i = 0; while (Math.abs(v) >= 1000 && i < PREFIX.length - 1) { v /= 1000; i++; } return [v, PREFIX[i]]; }
function num(v, d) {
  if (d === '' || d === null || d === undefined || Number.isNaN(+d)) { const a = Math.abs(v); d = a >= 100 ? 0 : a >= 10 ? 1 : 2; }
  return (+v).toFixed(Math.max(0, Math.min(6, +d)));
}
// -> [number text, unit text]
function fmt(v, sl) {
  if (v === null || v === undefined || !Number.isFinite(v)) return ['—', ''];
  const u = sl.unit === 'custom' ? (sl.customUnit || '') : sl.unit, d = sl.decimals;
  if (u === 'bytes') { const [x, p] = si(v); return [num(x, d), p + 'B']; }
  if (u === 'bytes/s') { const [x, p] = si(v); return [num(x, d), p + 'B/s']; }
  if (u === 'bits/s') { const [x, p] = si(v * 8); return [num(x, d), p.toLowerCase() + 'b/s']; }
  if (u === 'duration') {
    const a = Math.abs(v);
    const [div, s] = a >= 86400 ? [86400, 'd'] : a >= 3600 ? [3600, 'h'] : a >= 60 ? [60, 'm'] : [1, 's'];
    return [num(v / div, d === '' ? (a / div >= 10 ? 0 : 1) : d), s];
  }
  return [num(v, d), u];
}
const fmtText = (v, sl) => { const [a, b] = fmt(v, sl); return b ? (/^[%°]/.test(b) ? a + b : a + ' ' + b) : a; };

// ---------------------------------------------------------------- sparklines
function drawSpark(svg, pts, base) {
  const W = 200, H = svg.classList.contains('hl-spark--bg') ? 56 : 48;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  if (!pts || pts.length < 2) { svg.innerHTML = ''; return; }
  const vals = base !== '' && base !== null && base !== undefined && Number.isFinite(+base) ? pts.concat([+base]) : pts;
  const mx = Math.max(...vals), mn = Math.min(...vals), r = (mx - mn) || 1;
  const y = v => (H - 4 - (v - mn) / r * (H - 8)).toFixed(1);
  const line = pts.map((v, i) => (i * W / (pts.length - 1)).toFixed(1) + ',' + y(v)).join(' ');
  let h = '';
  if (vals.length > pts.length) h += `<line class="hl-spark__base" x1="0" x2="${W}" y1="${y(+base)}" y2="${y(+base)}"/>`;
  if (svg.classList.contains('hl-spark--bg')) h += `<polygon points="0,${H} ${line} ${W},${H}"/>`;
  svg.innerHTML = h + `<polyline points="${line}"/>`;
}

// ---------------------------------------------------------------- panels
const tilesEl = $('#tiles');
const runtime = new Map();   // panel id -> { timers, abort }

// Grid spans as CSS variables: --w (columns) / --h (rows) on the desktop grid, --w2 on the
// 2-column tablet layout (panels over half the row take both). Phones stack everything (portal.css).
const sizeStyle = (w, h, cols = gridCols()) => `--w:${spanOf(w, cols)};--h:${h};--w2:${w > 0.5 ? 2 : 1}`;

// Re-derive column count and spans, e.g. after the window or the grid step changed.
function layoutTiles() {
  if (!state) return;
  const cols = gridCols();
  tilesEl.style.setProperty('--cols', cols);
  $$('.hl-tile[data-pid]', tilesEl).forEach(t => {
    const p = state.panels.find(x => x.id === t.dataset.pid);
    if (p && !t.classList.contains('is-resizing')) t.setAttribute('style', sizeStyle(p.w, p.h, cols));
  });
}

function tileClass(p) {
  return 'hl-tile' + (p.tone === 'purple' ? ' hl-tile--pop' : '') + (p.kind === 'metric' && p.xl ? ' hl-metric--xl' : '') + (p.kind === 'logs' ? ' logs' : '');
}
const docked = p => p.kind === 'logs' && p.place === 'links';

function slideBody(sl) {
  const bg = sl.chart === 'bg', line = sl.chart === 'line';
  return `<span class="hl-metric__value"><span data-v>—</span><span class="hl-metric__unit" data-u></span></span>` +
    `<span class="hl-metric__delta" data-d hidden></span>` +
    `<span class="hl-tile__err" data-e hidden></span>` +
    (bg || line ? `<svg class="hl-spark${bg ? ' hl-spark--bg' : ''}" data-series="${sl.color == 2 ? 2 : 1}" data-sp role="img" aria-label="${esc(sl.label)}, last ${esc(sl.range)}"></svg>` : '');
}

function tileHTML(p, preview) {
  const tone = p.tone === 'purple' || p.tone === 'surface' ? '' : ` data-tone="${esc(p.tone)}"`;
  const name = esc(p.title || (p.slides[0] || {}).label || 'panel');
  const dock = !preview && docked(p);   // in the row of link columns: fixed height, no drag or resize
  const more = preview ? '' : `<span class="tile-acts"><button class="act" type="button" data-act="add-panel" aria-label="Add a panel after ${name}" title="add a panel after this one">+</button>` +
    `<button class="act" type="button" data-act="edit-panel" aria-label="Edit panel ${name}" title="edit">…</button></span>` +
    (dock ? '' : `<span class="tile-resize" data-act="resize" aria-hidden="true" title="drag to resize"></span>`);
  const attrs = `class="${tileClass(p)}"${tone} data-pid="${esc(p.id)}" style="${dock ? `height:${tilePx(p.h)}px` : sizeStyle(p.w, p.h)}"${preview || dock ? '' : ' draggable="true"'}`;
  if (p.kind === 'logs') {
    const one = p.streams.length === 1;
    return `<section ${attrs}>${more}<div class="hl-tile__head">` +
      (one ? `<span class="hl-label">${esc(p.title || p.streams[0].label)}</span>`
        : `<div class="tabs logs__tabs" role="tablist" aria-label="${esc(p.title || 'logs')}">${p.streams.map((st, i) => `<button type="button" role="tab" data-stream="${i}" aria-selected="${i === 0}">${esc(st.label)}</button>`).join('')}</div>`) +
      `<span class="hl-label logs__sum" data-sum></span></div>` +
      `<input class="input logs__filter" type="search" data-filter placeholder="filter lines" aria-label="Filter log lines" autocomplete="off" spellcheck="false">` +
      `<span class="hl-tile__err" data-e hidden></span><ol class="logs__rows" data-list aria-live="off"></ol></section>`;
  }
  if (p.kind === 'checks') {
    return `<section ${attrs}>${more}<div class="hl-tile__head"><span class="hl-label">${esc(p.title || 'checks')}</span><span data-sum></span></div>` +
      `<span class="hl-metric__value"><span data-v>—</span><span class="hl-metric__unit" data-u></span></span>` +
      `<span class="hl-tile__err" data-e hidden></span><ul class="hl-checks" data-list></ul></section>`;
  }
  if (p.kind === 'status') {
    return `<section ${attrs}>${more}<div class="hl-tile__head"><span class="hl-label">${esc(p.title || 'status')}</span><span data-sum></span></div>` +
      `<span class="hl-metric__value"><span data-v>—</span><span class="hl-metric__unit" data-u></span></span>` +
      `<span class="hl-tile__err" data-e hidden></span><ul class="hl-checks hl-checks--status" data-list></ul></section>`;
  }
  if (p.slides.length > 1) {
    return `<section ${attrs}>${more}<div class="hl-tile__head"><span class="hl-label">${esc(p.title)}</span><span class="hl-rotator__dots"></span></div>` +
      `<div class="hl-rotator" data-interval="${Math.max(3, +p.rotate || 6) * 1000}">` +
      p.slides.map((sl, i) => `<div class="hl-rotator__slide" data-name="${esc(sl.label)}" data-si="${i}"><span class="hl-label">${esc(sl.label)}</span>${slideBody(sl)}</div>`).join('') +
      `</div></section>`;
  }
  const sl = p.slides[0];
  return `<section ${attrs}>${more}<div class="hl-tile__head"><span class="hl-label">${esc(sl.label)}</span><span class="hl-label">${esc(p.title)}</span></div>` +
    `<div data-si="0" style="display:contents">${slideBody(sl)}</div></section>`;
}

function paintSlide(el, sl, res, err) {
  const v = $('[data-v]', el), u = $('[data-u]', el), d = $('[data-d]', el), e = $('[data-e]', el), sp = $('[data-sp]', el);
  clearStale(e);
  if (d) clearStale(d);
  if (err) {
    e.hidden = false; e.textContent = String(err.message || err).slice(0, 160);
    v.textContent = '—'; u.textContent = '';
    if (d) d.hidden = true;
    return;
  }
  e.hidden = true;
  const [a, b] = fmt(res.value, sl);
  v.textContent = res.n === 0 ? '—' : a;
  u.textContent = res.n === 0 ? '' : b;
  if (res.n === 0) { e.hidden = false; e.textContent = 'no data'; }
  if (d) {
    if (res.delta === null || res.delta === undefined) d.hidden = true;
    else {
      d.hidden = false;
      d.dataset.trend = res.delta > 0 ? 'up' : res.delta < 0 ? 'down' : '';
      d.textContent = (res.delta === 0 ? 'no change' : fmtText(Math.abs(res.delta), sl)) + ' vs ' + sl.range + ' ago';
    }
  }
  if (sp) drawSpark(sp, res.series, sl.chart === 'line' ? sl.baseline : '');
}

// Starts (or restarts) the refresh loop and rotator for one rendered tile.
function runTile(p, tile) {
  stopTile(p.id, tile);
  const rt = { timers: [], abort: new AbortController(), tile };
  runtime.set(p.id + (tile.dataset.preview ? ':preview' : ''), rt);
  if (p.kind === 'logs') setupLogs(p, tile, rt);
  const tick = async () => {
    if (document.hidden && !tile.dataset.preview) return;
    if (p.kind === 'checks') { paintChecks(p, tile); return; }
    if (p.kind === 'logs') { await tickLogs(p, tile, rt); return; }
    if (p.kind === 'status') {
      const key = p.id + ':status';
      try {
        const rows = await evalStatus(p, rt.abort.signal);
        lastGood.set(key, { q: p.query, v: rows, at: Date.now() });
        delete tile.dataset.stale;
        paintStatus(p, tile, rows);
      } catch (e) {
        if (e.name === 'AbortError') return;
        const lg = lastGood.get(key);
        if (e.unreachable && lg && lg.q === p.query) { tile.dataset.stale = ''; paintStatus(p, tile, lg.v, null, { err: e, at: lg.at }); }
        else { delete tile.dataset.stale; paintStatus(p, tile, null, e); }
      }
      return;
    }
    await Promise.all(p.slides.map(async (sl, i) => {
      const el = $(`[data-si="${i}"]`, tile), key = p.id + ':' + i;
      try {
        const res = await evalSlide(sl, rt.abort.signal);
        lastGood.set(key, { q: sl.query, v: res, at: Date.now() });
        delete el.dataset.stale;
        paintSlide(el, sl, res);
      } catch (e) {
        if (e.name === 'AbortError') return;
        const lg = lastGood.get(key);
        if (e.unreachable && lg && lg.q === sl.query) {
          paintSlide(el, sl, lg.v);
          el.dataset.stale = '';
          // the note takes the change-over-window line (just under the number, always in view;
          // that history is stale too) rather than the error line, which a big number can push out
          const d = $('[data-d]', el), note = $('[data-e]', el);
          note.hidden = true;
          d.dataset.trend = '';
          showStale(d, e, lg.at);
        }
        else { delete el.dataset.stale; paintSlide(el, sl, null, e); }
      }
    }));
  };
  tick();
  rt.timers.push(setInterval(tick, Math.max(5, +p.refresh || 30) * 1000));
  rt.tick = tick;
  const rot = $('.hl-rotator', tile);
  if (rot) startRotator(tile, rot, rt);
}

function stopTile(id, tile) {
  const key = id + (tile && tile.dataset.preview ? ':preview' : '');
  const rt = runtime.get(key);
  if (!rt) return;
  rt.timers.forEach(clearInterval);
  rt.abort.abort();
  runtime.delete(key);
}

function startRotator(tile, rot, rt) {
  const slides = $$('.hl-rotator__slide', rot), dots = $('.hl-rotator__dots', tile);
  let i = 0, paused = false;
  const show = k => {
    i = k;
    slides.forEach((s, j) => s.toggleAttribute('data-active', j === k));
    $$('button', dots).forEach((b, j) => b.setAttribute('aria-current', j === k ? 'true' : 'false'));
  };
  dots.innerHTML = '';
  slides.forEach((s, k) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('aria-label', 'Show ' + s.dataset.name);
    b.addEventListener('click', () => show(k));
    dots.appendChild(b);
  });
  tile.addEventListener('mouseenter', () => { paused = true; });
  tile.addEventListener('mouseleave', () => { paused = false; });
  tile.addEventListener('focusin', () => { paused = true; });
  tile.addEventListener('focusout', () => { paused = false; });
  show(0);
  rt.show = show;
  rt.timers.push(setInterval(() => { if (!paused) show((i + 1) % slides.length); }, +rot.dataset.interval));
}

function renderPanels() {
  [...runtime.keys()].filter(k => !k.endsWith(':preview')).forEach(k => stopTile(k));
  tilesEl.style.setProperty('--cols', gridCols());
  const grid = state.panels.filter(p => !docked(p));
  tilesEl.innerHTML = grid.map(p => tileHTML(p)).join('');
  grid.forEach(p => runTile(p, $(`.hl-tile[data-pid="${CSS.escape(p.id)}"]`, tilesEl)));
  mountDock();
  // New panels are added from an existing panel's "+"; this footer link only shows when there are none.
  $('#addpanel').hidden = state.panels.length > 0;
  $('#addpanel-sep').hidden = state.panels.length > 0;
}

// Log panels placed "next to the links" fill the cells the last row of columns leaves empty
// (a whole row of their own when it's full). renderCols rebuilds the columns, so it calls this too.
function mountDock() {
  const ps = state.panels.filter(docked);
  ps.forEach(p => stopTile(p.id));
  let dock = $('.dock', colsEl);
  if (!ps.length) { if (dock) dock.remove(); return; }
  if (!dock) { dock = document.createElement('div'); dock.className = 'dock'; colsEl.appendChild(dock); }
  dock.style.setProperty('--span', (3 - state.columns.length % 3) % 3 || 3);
  dock.innerHTML = ps.map(p => tileHTML(p)).join('');
  ps.forEach(p => runTile(p, $(`.hl-tile[data-pid="${CSS.escape(p.id)}"]`, dock)));
}

// ---------------------------------------------------------------- log panels
const logView = new Map();   // panel id -> { si, filter, open } per viewer, survives re-renders
function logKey(p, tile, si) { return (tile.dataset.preview ? 'pv:' : '') + p.id + ':' + si; }
function setupLogs(p, tile, rt) {
  const v = logView.get(p.id) || { si: 0, filter: '', open: new Set() };
  if (v.si >= p.streams.length) v.si = 0;
  if (!tile.dataset.preview) logView.set(p.id, v);
  rt.view = v;
  rt.pending = 0;
  const input = $('[data-filter]', tile);
  input.value = v.filter;
  input.addEventListener('input', () => { v.filter = input.value; paintLogs(p, tile, rt, true); });
  input.addEventListener('keydown', e => { if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = v.filter = ''; paintLogs(p, tile, rt, true); } });
  $$('[data-stream]', tile).forEach(b => b.addEventListener('click', () => {
    v.si = +b.dataset.stream;
    $$('[data-stream]', tile).forEach(x => x.setAttribute('aria-selected', String(x === b)));
    paintLogs(p, tile, rt, true);
    rt.tick && rt.tick();
  }));
  // hold still while the pointer is over the panel; catch up when it leaves
  tile.addEventListener('mouseenter', () => { rt.paused = true; });
  tile.addEventListener('mouseleave', () => { rt.paused = false; if (rt.pending) paintLogs(p, tile, rt, true); });
  $('[data-list]', tile).addEventListener('click', e => {
    const li = e.target.closest('li[data-k]');
    if (!li || getSelection().toString()) return;   // selecting text isn't a click
    if (v.open.has(li.dataset.k)) v.open.delete(li.dataset.k); else v.open.add(li.dataset.k);
    li.toggleAttribute('data-open');
  });
  const si = v.si, b = logBufs.get(logKey(p, tile, si));
  if (b && b.q === p.streams[si].query) paintLogs(p, tile, rt, true);   // show what's held at once
}
async function tickLogs(p, tile, rt) {
  const si = rt.view.si, st = p.streams[si];
  const b = logBuf(logKey(p, tile, si), st);
  try {
    rt.pending += await fetchLogs(b, rt.abort.signal);
  } catch (e) {
    if (e.name === 'AbortError') return;
    if (e.unreachable && b.rows.length) { b.stale = { err: e, at: b.at }; b.err = null; }
    else { b.err = e; b.stale = null; }
  }
  if (rt.view.si === si) paintLogs(p, tile, rt);
}
function paintLogs(p, tile, rt, now) {
  const v = rt.view, st = p.streams[v.si] || p.streams[0];
  const b = logBufs.get(logKey(p, tile, v.si));
  const sum = $('[data-sum]', tile), e = $('[data-e]', tile), list = $('[data-list]', tile);
  if (rt.paused && !now) {
    if (rt.pending) sum.textContent = `paused · ${rt.pending} new`;
    return;
  }
  rt.pending = 0;
  const all = b && b.q === st.query ? b.rows : [];
  const f = v.filter.trim().toLowerCase();
  const rows = f ? all.filter(r => (r.src + ' ' + r.line).toLowerCase().includes(f)) : all;
  list.innerHTML = rows.map(r => `<li data-k="${esc(r.key)}"${v.open.has(r.key) ? ' data-open' : ''}>` +
    `<time class="logs__time" title="${esc(new Date(Number(r.ts / NS)).toString())}">${logTime(r.ts)}</time>` +
    `<span class="logs__src" title="${esc(r.src)}">${esc(r.src)}</span>` +
    `<span class="logs__line" title="${esc(r.line.slice(0, 2000))}">${logLineHTML(r.line)}</span></li>`).join('');
  sum.textContent = !b || (!all.length && (b.err || !b.at)) ? '' : f ? `${rows.length} of ${all.length}` : `${all.length} line${all.length === 1 ? '' : 's'}`;
  clearStale(e);
  if (b && b.stale) { tile.dataset.stale = ''; showStale(e, b.stale.err, b.stale.at); return; }
  delete tile.dataset.stale;
  if (b && b.err) { e.hidden = false; e.textContent = String(b.err.message || b.err).slice(0, 200); return; }
  e.hidden = !(b && b.at && !rows.length);
  e.textContent = f && all.length ? 'no lines match the filter' : 'no lines in the last ' + LOG_LOOKBACK_S / 3600 + 'h';
}

// The column count follows the page width, so spans are recomputed whenever it changes.
let lastWidth = 0;
new ResizeObserver(() => {
  if (tilesEl.clientWidth !== lastWidth) { lastWidth = tilesEl.clientWidth; layoutTiles(); }
}).observe(tilesEl);

tilesEl.addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (!b || locked()) return;
  const pid = b.closest('.hl-tile').dataset.pid;
  if (b.dataset.act === 'add-panel') openPanelModal(null, pid);
  if (b.dataset.act === 'edit-panel') openPanelModal(pid);
});

// drag tiles to reorder
let dragTile = null;
tilesEl.addEventListener('dragstart', e => {
  const t = e.target.closest('.hl-tile[data-pid]');
  if (!t) return;
  if (locked()) { e.preventDefault(); return; }
  dragTile = t;
  t.classList.add('is-dragging');
  e.dataTransfer.effectAllowed = 'move';
  try { e.dataTransfer.setData('text/plain', t.dataset.pid); } catch (err) { /* old browsers */ }
});
tilesEl.addEventListener('dragover', e => {
  if (!dragTile) return;
  e.preventDefault();
  const over = e.target.closest('.hl-tile[data-pid]');
  if (!over || over === dragTile) return;
  const r = over.getBoundingClientRect();
  const before = e.clientY < r.top + r.height / 2 && e.clientX < r.left + r.width / 2 || e.clientY < r.top;
  tilesEl.insertBefore(dragTile, before ? over : over.nextSibling);
});
tilesEl.addEventListener('drop', e => e.preventDefault());
tilesEl.addEventListener('dragend', () => {
  if (!dragTile) return;
  dragTile.classList.remove('is-dragging');
  dragTile = null;
  const order = $$('.hl-tile[data-pid]', tilesEl).map(t => t.dataset.pid);
  state.panels.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  save();
});

// Resize from the bottom-right corner, snapping to the layout's grid step (columns / snapH).
// Only on the full 12-column layout (the grip is hidden on narrower screens).
tilesEl.addEventListener('pointerdown', e => {
  const grip = e.target.closest('.tile-resize');
  if (!grip || e.button !== 0 || locked()) return;
  e.preventDefault();
  const tile = grip.closest('.hl-tile'), p = state.panels.find(x => x.id === tile.dataset.pid);
  if (!p) return;
  if (!isDesktop()) return;
  const cols = gridCols(), cw = colPx(cols);
  const r = tile.getBoundingClientRect(), x0 = e.clientX, y0 = e.clientY;
  const start = { w: p.w, h: p.h };
  let w = p.w, h = p.h;
  tile.draggable = false;
  tile.classList.add('is-resizing');
  grip.setPointerCapture(e.pointerId);
  const move = ev => {
    // whole columns (≈ one grid step each) and whole steps of height
    const span = spanOf(Math.round((r.width + ev.clientX - x0 + GAP_PX) / cw) / cols, cols);
    w = shareOf(span, cols);
    h = snapH((r.height + ev.clientY - y0 + GAP_PX) / ROW_PX);
    tile.setAttribute('style', sizeStyle(w, h, cols));
    tile.dataset.size = `${Math.round(span * cw - GAP_PX)} × ${tilePx(h)}px`;
  };
  const up = () => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', up);
    grip.removeEventListener('pointercancel', up);
    tile.classList.remove('is-resizing');
    delete tile.dataset.size;
    tile.draggable = true;
    if (w !== start.w || h !== start.h) {
      p.w = w; p.h = h;
      save();
      const rt = runtime.get(p.id);
      if (rt && rt.tick) rt.tick();   // redraw sparklines at the new size
    }
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', up);
  grip.addEventListener('pointercancel', up);
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) runtime.forEach(rt => rt.tick && rt.tick());
});

// ---------------------------------------------------------------- probes (link status + checks)
let probes = { at: 0, byUrl: new Map(), lastIncident: undefined, error: null };

async function refreshProbes() {
  try {
    const [ok, dur] = await Promise.all([prom('query', { query: PROBE_QUERY() }), prom('query', { query: PROBE_DURATION() })]);
    const d = new Map(dur.result.map(r => [r.metric.instance, +r.value[1]]));
    const byUrl = new Map();
    ok.result.forEach(r => {
      const url = r.metric.instance, up = +r.value[1] === 1, s = d.get(url);
      byUrl.set(url, { url, host: hostOf(url), state: !up ? 'down' : s > SLOW_PROBE_S ? 'degraded' : 'up', secs: s });
    });
    probes = Object.assign({}, probes, { at: Date.now(), byUrl, error: null });
  } catch (e) {
    // probes.at stays the time of the last good answer: glyphs and checks show stale from then
    probes = Object.assign({}, probes, { error: e });
  }
  // last time any probe failed, within a week (refreshed every 10 minutes)
  if (!probes.error && (!probes.incidentAt || Date.now() - probes.incidentAt > 600000)) {
    try {
      const now = Date.now() / 1000;
      const rng = await prom('query_range', { query: `min(${PROBE_QUERY()})`, start: now - 7 * 86400, end: now, step: 600 });
      const vals = rng.result.length ? rng.result[0].values : [];
      const last = [...vals].reverse().find(v => +v[1] < 1);
      probes.lastIncident = last ? now - last[0] : null;
      probes.incidentAt = Date.now();
    } catch (e) { /* keep the previous answer; tried again next round */ }
  }
  // link glyphs
  $$('.hl-links > li', colsEl).forEach(li => {
    const l = linkOf(li.dataset.id), g = $('.hl-status', li);
    if (!l || !g) return;
    const st = linkStatus(l);
    g.dataset.state = st.state; g.title = st.title; g.textContent = st.title;
  });
  $$('.hl-tile[data-pid]', tilesEl).forEach(t => {
    const p = (state.panels.find(x => x.id === t.dataset.pid));
    if (p && p.kind === 'checks') paintChecks(p, t);
  });
  if (currentEditor && currentEditor.draft.kind === 'checks') currentEditor.refresh();
}

function linkStatus(l) {
  if (!l.probed) return { state: 'unknown', title: 'not monitored' };
  if (probes.error && probes.at) return { state: 'unknown', title: `stale since ${hhmm(probes.at)} · ${probes.error.message || probes.error}` };
  const pr = probes.byUrl.get(l.url) || [...probes.byUrl.values()].find(p => p.host === hostOf(l.url));
  if (!pr) return { state: 'unknown', title: probes.at ? 'no probe' : 'checking' };
  return { state: pr.state, title: pr.state === 'degraded' ? `slow (${pr.secs.toFixed(1)}s)` : pr.state };
}

function probeName(pr) {
  for (const c of state.columns) for (const id of c.items) { const l = linkOf(id); if (l && l.url === pr.url) return l.name.toLowerCase(); }
  return pr.host;
}

function paintChecks(p, tile) {
  const v = $('[data-v]', tile), u = $('[data-u]', tile), sum = $('[data-sum]', tile), list = $('[data-list]', tile), e = $('[data-e]', tile);
  if (!PROBE_JOB) { e.hidden = false; e.textContent = 'probes are off (settings.probe_job in seed.json)'; return; }
  if (probes.error && !probes.at) { e.hidden = false; e.textContent = String(probes.error.message || probes.error); return; }
  if (!probes.at) return;
  clearStale(e);
  delete tile.dataset.stale;
  let re = null;
  try { re = p.filter ? new RegExp(p.filter) : null; e.hidden = true; } catch (err) { e.hidden = false; e.textContent = 'filter: ' + err.message; return; }
  const all = [...probes.byUrl.values()].filter(pr => !re || re.test(pr.url));
  const order = { down: 0, degraded: 1, unknown: 2, up: 3 };
  const bad = all.filter(pr => pr.state !== 'up').sort((a, b) => order[a.state] - order[b.state]);
  const down = bad.filter(pr => pr.state === 'down').length;
  v.textContent = all.length - bad.length;
  u.textContent = '/' + all.length + ' up';
  sum.innerHTML = down ? `<span class="hl-status" data-state="down">${down} down</span>`
    : bad.length ? `<span class="hl-status" data-state="degraded">${bad.length} slow</span>`
    : '<span class="hl-status" data-state="up">all up</span>';
  const ago = probes.lastIncident;
  list.innerHTML = bad.length
    ? bad.slice(0, 3).map(pr => `<li><span class="hl-status" data-state="${pr.state}">${esc(probeName(pr))}</span><span>${pr.state === 'down' ? 'failing' : esc(pr.secs.toFixed(1) + 's')}</span></li>`).join('')
    : `<li><span class="hl-label">last incident</span><span>${ago === undefined ? '—' : ago === null ? 'none in 7d' : esc(fmtText(ago, { unit: 'duration', decimals: 0 })) + ' ago'}</span></li>`;
  if (probes.error) {
    // the numbers are from the last good answer; don't let "all up" pass for current
    sum.innerHTML = '<span class="hl-status" data-state="unknown">stale</span>';
    tile.dataset.stale = '';
    showStale(e, probes.error, probes.at);
  }
}

// ---------------------------------------------------------------- alerts strip
// settings.alert_query: a strip under the header while it sums to more than 0 (e.g. firing alerts,
// or count(up == 0)). settings.alert_url makes it a link; settings.alert_text words it ("{n}" = the number).
let alertCfg = null;
const alertsEl = $('#alerts');

async function refreshAlerts() {
  if (!alertCfg || document.hidden) return;
  let n;
  try {
    const d = await prom('query', { query: alertCfg.query });
    n = d.resultType === 'scalar' ? +d.result[1] : d.resultType === 'vector' ? d.result.reduce((a, r) => a + (+r.value[1] || 0), 0) : NaN;
    if (!Number.isFinite(n)) throw new Error('alert_query must return a number or an instant vector');
  } catch (e) {
    // a broken query or an unreachable Prometheus must not look like "all clear"
    paintAlerts('unknown', 'alerts unknown · ' + String(e.message || e).slice(0, 120));
    return;
  }
  if (n <= 0) { paintAlerts(null); return; }
  const count = Math.round(n * 100) / 100;
  const text = alertCfg.text ? alertCfg.text.replace(/\{n\}/g, count) : count === 1 ? '1 alert firing' : count + ' alerts firing';
  paintAlerts('down', text);
}

function paintAlerts(state, text) {
  if (!state) { alertsEl.hidden = true; alertsEl.replaceChildren(); return; }
  const inner = `<span class="hl-status" data-state="${state}">${esc(text)}</span>`;
  alertsEl.dataset.state = state;
  alertsEl.innerHTML = alertCfg.url && state === 'down'
    ? `<a class="alert-strip__link" href="${esc(alertCfg.url)}">${inner}<span class="alert-strip__go">${esc(shownUrl(alertCfg.url))} →</span></a>`
    : `<span class="alert-strip__link">${inner}</span>`;
  alertsEl.hidden = false;
}

// ---------------------------------------------------------------- link badges
// A seed service may carry `badge: { query, unit, decimals, label }`: a small live value shown
// next to the link. All badges are fetched in one query, refreshed with the probes.
let badges = { at: 0, byId: new Map(), error: null };

function badgeOf(s) {
  const b = s && s.badge;
  if (!b || typeof b !== 'object' || typeof b.query !== 'string' || !b.query.trim()) return null;
  return { query: b.query.trim(), unit: typeof b.unit === 'string' ? b.unit : '', decimals: b.decimals ?? '', label: typeof b.label === 'string' ? b.label : '' };
}

function badgeText(l) {
  const v = badges.byId.get(l.id);
  if (v === undefined) return { text: '—', title: badges.at ? 'no data' : 'loading' };
  if (v instanceof Error) return { text: '—', title: v.message };
  // units the panels know (bytes, duration, ...) are formatted; anything else is shown as given
  const sl = { unit: UNITS.some(([u]) => u === l.badge.unit) ? l.badge.unit : 'custom', customUnit: l.badge.unit, decimals: l.badge.decimals };
  if (typeof v === 'object') return { text: fmtText(v.stale, sl), title: `stale since ${hhmm(v.at)} · ${v.err.message}`, stale: true };
  return { text: fmtText(v, sl), title: '' };
}

function badgeHTML(l) {
  const b = badgeText(l), title = [l.badge.label, b.title].filter(Boolean).join(' · ');
  return `<span class="hl-link__badge" data-badge${b.stale ? ' data-stale' : ''}${title ? ` title="${esc(title)}"` : ''}>${esc(b.text)}</span>`;
}

function badgeLinks() {
  const out = [];
  for (const c of state.columns) for (const id of c.items) { const l = linkOf(id); if (l && l.badge) out.push(l); }
  return out;
}

// First value of one query (scalar or the first series).
const firstValue = d => d.resultType === 'scalar' ? +d.result[1] : d.resultType === 'vector' && d.result.length ? +d.result[0].value[1] : undefined;

async function refreshBadges() {
  if (!state || document.hidden) return;
  const links = badgeLinks();
  if (!links.length) return;
  const byId = new Map();
  try {
    // one request: each query tagged with its index, joined with `or`
    const q = links.map((l, i) => `label_replace((${l.badge.query}), "portal_badge", "${i}", "", "")`).join(' or ');
    const d = await prom('query', { query: q });
    for (const r of d.result) {
      const l = links[+r.metric.portal_badge];
      if (l && !byId.has(l.id)) byId.set(l.id, +r.value[1]);
    }
  } catch (e) {
    // One bad query fails the whole batch: ask each one on its own, so only it goes blank.
    await Promise.all(links.map(async l => {
      try { const v = firstValue(await prom('query', { query: l.badge.query })); if (v !== undefined) byId.set(l.id, v); }
      catch (err) {
        // Prometheus down: keep the last value, marked stale from when it was fetched
        const old = badges.byId.get(l.id);
        if (err.unreachable && typeof old === 'number') byId.set(l.id, { stale: old, at: badges.at, err });
        else if (err.unreachable && old && old.stale !== undefined) byId.set(l.id, Object.assign({}, old, { err }));
        else byId.set(l.id, err);
      }
    }));
  }
  badges = { at: Date.now(), byId, error: null };
  paintBadges();
}

function paintBadges() {
  $$('.hl-links > li', colsEl).forEach(li => {
    const el = $('[data-badge]', li), l = el && linkOf(li.dataset.id);
    if (!l || !l.badge) return;
    const b = badgeText(l);
    el.textContent = b.text;
    el.toggleAttribute('data-stale', !!b.stale);
    const title = [l.badge.label, b.title].filter(Boolean).join(' · ');
    if (title) el.title = title; else el.removeAttribute('title');
  });
}

// ---------------------------------------------------------------- status panels
const STATUS_ORDER = { down: 0, degraded: 1, unknown: 2, up: 3 };
const STATUS_WORD = { down: 'bad', degraded: 'warn', unknown: 'no value', up: 'ok' };

// ok (up) / warn (degraded) / bad (down) for one value. Empty thresholds are skipped.
function judge(v, p) {
  if (!Number.isFinite(v)) return 'unknown';
  const set = t => t !== '' && t !== null && t !== undefined && Number.isFinite(+t);
  const past = t => (p.worse === 'above' ? v > +t : v < +t);
  if (set(p.bad) && past(p.bad)) return 'down';
  if (set(p.warn) && past(p.warn)) return 'degraded';
  return 'up';
}

// The name of one series: its name_label, else instance, else job, else the whole label set.
function seriesName(m, label) {
  if (label && m[label] !== undefined) return m[label];
  if (m.instance !== undefined) return m.instance;
  if (m.job !== undefined) return m.job;
  const rest = Object.entries(m).filter(([k]) => k !== '__name__');
  return rest.length ? rest.map(([k, v]) => k + '=' + v).join(', ') : (m.__name__ || 'value');
}

async function evalStatus(p, signal) {
  if (!String(p.query || '').trim()) throw new Error('no query');
  const d = await prom('query', { query: p.query }, signal);
  if (d.resultType === 'scalar') return [{ name: p.title || 'value', value: +d.result[1], state: judge(+d.result[1], p) }];
  if (d.resultType !== 'vector') throw new Error('query must return an instant vector');
  return d.result.map(r => { const v = +r.value[1]; return { name: seriesName(r.metric, p.name_label), value: v, state: judge(v, p) }; })
    .sort((a, b) => STATUS_ORDER[a.state] - STATUS_ORDER[b.state] || String(a.name).localeCompare(String(b.name)));
}

// stale: { err, at } when `rows` are the last good ones and Prometheus isn't answering.
function paintStatus(p, tile, rows, err, stale) {
  const v = $('[data-v]', tile), u = $('[data-u]', tile), sum = $('[data-sum]', tile), list = $('[data-list]', tile), e = $('[data-e]', tile);
  clearStale(e);
  if (err) {
    e.hidden = false; e.textContent = String(err.message || err).slice(0, 160);
    v.textContent = '—'; u.textContent = ''; sum.innerHTML = ''; list.innerHTML = '';
    return;
  }
  e.hidden = !!rows.length;
  e.textContent = rows.length ? '' : 'no data';
  const count = s => rows.filter(r => r.state === s).length;
  const bad = count('down'), warn = count('degraded'), ok = count('up');
  v.textContent = rows.length ? ok : '—';
  u.textContent = rows.length ? '/' + rows.length + ' ok' : '';
  sum.innerHTML = !rows.length ? ''
    : bad ? `<span class="hl-status" data-state="down">${bad} bad</span>`
    : warn ? `<span class="hl-status" data-state="degraded">${warn} warn</span>`
    : count('unknown') ? `<span class="hl-status" data-state="unknown">${count('unknown')} no value</span>`
    : '<span class="hl-status" data-state="up">all ok</span>';
  if (stale) {
    // last good rows: don't let "all ok" pass for current
    sum.innerHTML = '<span class="hl-status" data-state="unknown">stale</span>';
    showStale(e, stale.err, stale.at);
  }
  // Up to p.rows rows, fewer if the tile is too short for them. Worst first, so whatever
  // doesn't fit is no worse than the last row shown.
  const draw = max => {
    const shown = rows.length > max ? rows.slice(0, Math.max(0, max - 1)) : rows;
    const rest = rows.slice(shown.length), restBad = rest.filter(r => r.state !== 'up').length;
    list.innerHTML = shown.map(r => `<li><span class="hl-status" data-state="${r.state}" title="${esc(r.name)}"><span class="hl-checks__name">${esc(r.name)}</span></span>` +
      `<span>${r.state === 'up' ? '' : STATUS_WORD[r.state] + ' · '}${esc(fmtText(r.value, p))}</span></li>`).join('') +
      (rest.length ? `<li><span class="hl-label">+${rest.length} more</span><span>${restBad ? restBad + ' not ok' : 'all ok'}</span></li>` : '');
  };
  let max = Math.min(rows.length, Math.max(1, +p.rows || STATUS_DEFAULTS.rows));
  draw(max);
  if (!tile.isConnected) return;
  const limit = () => tile.getBoundingClientRect().bottom - parseFloat(getComputedStyle(tile).paddingBottom) + 1;
  while (max > 1 && list.getBoundingClientRect().bottom > limit()) draw(--max);
}

// ---------------------------------------------------------------- modal plumbing
const modal = $('#modal');
let currentEditor = null;
let modalClose = null;

// One <dialog> for every modal. Each open replaces its inner element (and with it every
// listener the previous modal attached); the returned element is that inner one.
function openModal({ title, body, foot, wide, onClose }) {
  if (modal.open && modalClose) { const f = modalClose; modalClose = null; f(); }
  modal.classList.toggle('hl-modal--wide', !!wide);
  const inner = document.createElement('div');
  inner.className = 'hl-modal__inner';
  inner.innerHTML = `<header class="hl-modal__head"><h2 class="hl-modal__title" id="modal-title">${esc(title)}</h2>` +
    `<button class="act" type="button" data-close aria-label="Close">×</button></header>` +
    `<div class="hl-modal__body">${body}</div>` + (foot ? `<footer class="hl-modal__foot">${foot}</footer>` : '');
  modal.replaceChildren(inner);
  modalClose = onClose || null;
  if (!modal.open) modal.showModal();
  return inner;
}
function closeModal() {
  const f = modalClose; modalClose = null;
  if (f) f();
  if (modal.open) modal.close();
}
modal.addEventListener('close', () => {   // also fires on Esc
  const f = modalClose; modalClose = null;
  if (f) f();
  if (!modal.open) modal.replaceChildren();
});
// Close on a click that started and ended on the backdrop (not a text selection dragged out).
let downOnBackdrop = false;
modal.addEventListener('mousedown', e => { downOnBackdrop = e.target === modal; });
modal.addEventListener('click', e => {
  if (e.target === modal && downOnBackdrop) closeModal();
  else if (e.target.closest('[data-close]')) closeModal();
});
// Pressing a "danger" button once arms it; the second press does it.
function armed(btn) {
  if (btn.dataset.armed) return true;
  btn.dataset.armed = '1';
  btn.dataset.label = btn.textContent;
  btn.textContent = 'confirm ' + btn.textContent;
  setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = btn.dataset.label; } }, 4000);
  return false;
}
function seg(name, options, value) {
  return `<div class="seg" role="group" data-seg="${name}">` +
    options.map(([v, l]) => `<button type="button" data-v="${esc(v)}" aria-pressed="${String(v) === String(value)}">${esc(l)}</button>`).join('') + '</div>';
}
function bindSeg(root, name, fn) {
  const g = $(`[data-seg="${name}"]`, root);
  if (!g) return;
  g.addEventListener('click', e => {
    const b = e.target.closest('button[data-v]');
    if (!b) return;
    $$('button', g).forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    fn(b.dataset.v);
  });
}
function swatches(name, tones, value) {
  return `<div class="swatches" role="group" data-seg="${name}">` +
    tones.map(t => `<button type="button" class="swatch" data-v="${t}" data-tone="${t}" aria-pressed="${t === value}" aria-label="${t}" title="${t}"></button>`).join('') + '</div>';
}
const field = (label, inner, hint) => `<label class="field"><span class="hl-label">${esc(label)}</span>${inner}${hint ? `<span class="field__hint">${hint}</span>` : ''}</label>`;
const opt = (v, l, cur) => `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(l)}</option>`;

// ---------------------------------------------------------------- link modal
function openLinkModal(id) {
  const l = linkOf(id);
  if (!l) return;
  const ci = state.columns.findIndex(c => c.items.includes(id));
  const m = openModal({
    title: l.custom ? 'edit link' : 'edit service',
    body: field('name', `<input class="input" name="name" value="${esc(l.name)}" required>`) +
      (l.custom ? field('address', `<input class="input" name="url" value="${esc(l.url)}" required>`, 'http(s) only; https:// is added if you leave it out')
        : field('address', `<input class="input" value="${esc(l.url)}" readonly>`, `from <b>${esc(l.source)}</b>` + (l.probed ? ' · health from its blackbox probe' : ''))) +
      `<div class="row">` + field('monogram', `<input class="input" name="mono" maxlength="2" value="${esc(l.mono)}">`) +
      field('column', `<select class="select" name="col">${state.columns.map((c, i) => opt(i, c.title, ci)).join('')}</select>`) + `</div>`,
    foot: (l.custom ? '<button class="btn btn--danger" type="button" data-do="delete">delete</button>' : '') +
      '<button class="btn" type="button" data-do="hide">hide</button><span class="grow"></span>' +
      '<button class="btn" type="button" data-close>cancel</button><button class="btn btn--primary" type="button" data-do="save">save</button>',
  });
  const val = n => $(`[name="${n}"]`, m).value.trim();
  m.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); $('[data-do="save"]', m).click(); } });
  $$('[data-do]', m).forEach(b => b.addEventListener('click', () => {
    const act = b.dataset.do;
    if (act === 'hide') { state.hidden.push(id); }
    if (act === 'delete') { if (!armed(b)) return; deleteLink(id); }
    if (act === 'save') {
      const name = val('name'), mono = val('mono').toLowerCase();
      if (!name) return $('[name="name"]', m).focus();
      if (l.custom) {
        const url = safeUrl(val('url'));
        if (!url) { const u = $('[name="url"]', m); u.setCustomValidity('an http(s) address'); u.reportValidity(); u.oninput = () => u.setCustomValidity(''); return; }
        state.custom[id] = { name, url, mono: mono || undefined };
      } else {
        const s = seedById.get(id), o = {};
        if (name !== s.name) o.name = name;
        if (mono && mono !== (s.mono || monoOf(s.name))) o.mono = mono;
        if (Object.keys(o).length) state.overrides[id] = o; else delete state.overrides[id];
      }
      const to = +val('col');
      if (to !== ci) { state.columns[ci].items = state.columns[ci].items.filter(x => x !== id); state.columns[to].items.push(id); }
    }
    save();
    renderCols();
    closeModal();
  }));
}

function deleteLink(id) {
  delete state.custom[id];
  state.columns.forEach(c => { c.items = c.items.filter(x => x !== id); });
  state.hidden = state.hidden.filter(x => x !== id);
}

// ---------------------------------------------------------------- hidden links modal
function openHiddenModal() {
  const draw = () => {
    const items = state.hidden.map(linkOf).filter(Boolean);
    return items.length
      ? `<ul class="list">${items.map(l => `<li data-id="${esc(l.id)}"><span class="hl-link__mono">${esc(l.mono)}</span>` +
        `<span><span class="hl-link__name">${esc(l.name)}</span><span class="hl-link__host">${esc(shownUrl(l.url))}</span></span>` +
        (locked() ? '<span></span>' : `<span class="actions">${l.custom ? '<button class="btn btn--sm btn--danger" type="button" data-do="delete">delete</button>' : ''}<button class="btn btn--sm" type="button" data-do="show">show</button></span>`) +
        `</li>`).join('')}</ul>` + (locked() ? '<p class="note">the layout is locked; switch to edit to restore these.</p>' : '')
      : '<p class="note">nothing hidden. hide a link with its … button.</p>';
  };
  const m = openModal({ title: 'hidden links', body: `<div data-list>${draw()}</div>`, foot: '<span class="grow"></span><button class="btn" type="button" data-close>done</button>' });
  m.addEventListener('click', e => {
    const b = e.target.closest('[data-do]');
    if (!b || locked()) return;
    const id = b.closest('li').dataset.id;
    if (b.dataset.do === 'show') state.hidden = state.hidden.filter(x => x !== id);
    if (b.dataset.do === 'delete') { if (!armed(b)) return; deleteLink(id); }
    save();
    renderCols();
    $('[data-list]', m).innerHTML = draw();
  });
}

// ---------------------------------------------------------------- column modal
function openColumnModal(ci) {
  const c = state.columns[ci];
  let tone = c.tone;
  const n = state.columns.length;
  const m = openModal({
    title: 'edit column',
    body: field('title', `<input class="input" name="title" value="${esc(c.title)}" maxlength="40">`) +
      `<div class="field"><span class="hl-label">header color</span>${swatches('tone', COL_TONES, tone)}</div>` +
      `<div class="field"><span class="hl-label">position</span><div class="tabs"><button type="button" data-move="-1"${ci === 0 ? ' disabled' : ''}>←</button><span class="note">${ci + 1} of ${n}</span><button type="button" data-move="1"${ci === n - 1 ? ' disabled' : ''}>→</button></div></div>`,
    foot: (n > 1 ? '<button class="btn btn--danger" type="button" data-do="delete">delete</button>' : '') +
      '<span class="grow"></span><button class="btn" type="button" data-close>cancel</button><button class="btn btn--primary" type="button" data-do="save">save</button>',
  });
  bindSeg(m, 'tone', v => { tone = v; });
  const commit = () => { c.title = $('[name="title"]', m).value.trim() || c.title; c.tone = tone; };
  $$('[data-move]', m).forEach(b => b.addEventListener('click', () => {
    commit();
    const to = ci + +b.dataset.move;
    state.columns.splice(to, 0, state.columns.splice(ci, 1)[0]);
    save(); renderCols(); openColumnModal(to);
  }));
  m.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); $('[data-do="save"]', m).click(); } });
  $$('[data-do]', m).forEach(b => b.addEventListener('click', () => {
    if (b.dataset.do === 'delete') {
      if (!armed(b)) return;
      const [gone] = state.columns.splice(ci, 1);
      state.columns[Math.max(0, ci - 1)].items.push(...gone.items);   // its links move next door
    } else commit();
    save(); renderCols(); closeModal();
  }));
}

function addColumn() {
  const used = state.columns.map(c => c.tone);
  const tone = COL_TONES.find(t => !used.includes(t)) || COL_TONES[state.columns.length % COL_TONES.length];
  state.columns.push({ id: uid('c'), title: 'new column', tone, items: [] });
  save();
  renderCols();
  openColumnModal(state.columns.length - 1);
}

// ---------------------------------------------------------------- panel editor
// pid: edit that panel. Otherwise a new one, inserted after panel `afterId` (or at the end).
function openPanelModal(pid, afterId) {
  const existing = pid ? state.panels.find(p => p.id === pid) : null;
  let pvTimer = null;
  const draft = normPanel(existing ? clone(existing) : { id: uid('p'), slides: [Object.assign({}, SLIDE_DEFAULTS, (seed.presets || [])[0] || {})] });
  let si = 0;
  const presets = seed.presets || [];

  const m = openModal({
    title: existing ? 'edit panel' : 'new panel',
    wide: true,
    body: `<div class="editor"><div class="editor__form" data-form></div>` +
      `<aside class="editor__preview"><span class="hl-label">preview · live</span><div data-preview></div><span class="field__hint">updates as you type. queries run through the portal: prometheus at /prom, loki at /loki.</span></aside></div>`,
    foot: (existing ? '<button class="btn btn--danger" type="button" data-do="delete">delete</button><button class="btn" type="button" data-do="dup">duplicate</button>' : '') +
      '<span class="grow"></span><button class="btn" type="button" data-close>cancel</button><button class="btn btn--primary" type="button" data-do="save">save</button>',
    onClose: () => { clearTimeout(pvTimer); stopTile(draft.id, { dataset: { preview: '1' } }); currentEditor = null; },
  });
  const form = $('[data-form]', m), pv = $('[data-preview]', m);

  const preview = (now) => {
    clearTimeout(pvTimer);
    pvTimer = setTimeout(() => {
      stopTile(draft.id, { dataset: { preview: '1' } });
      pv.innerHTML = tileHTML(draft, true);
      const t = $('.hl-tile', pv);
      t.dataset.preview = '1';
      t.style.height = tilePx(draft.h) + 'px';   // true height; width is the preview column
      runTile(draft, t);
      if (draft.slides.length > 1) { const rt = runtime.get(draft.id + ':preview'); if (rt && rt.show) rt.show(Math.min(si, draft.slides.length - 1)); }
    }, now ? 0 : 450);
  };
  currentEditor = { draft, refresh: () => preview(true) };

  const panelFields = () =>
    `<fieldset class="fieldset"><legend class="hl-label">panel</legend>` +
    `<div class="field"><span class="hl-label">type</span>${seg('kind', [['metric', 'metric'], ['status', 'status'], ['checks', 'checks'], ['logs', 'logs']], draft.kind)}</div>` +
    (draft.kind === 'logs' ? `<div class="field"><span class="hl-label">place</span>${seg('place', [['links', 'next to the links'], ['panels', 'with the panels']], draft.place)}` +
      `<span class="field__hint">next to the links: fills the empty cells after the last column (a row of its own when the row is full)</span></div>` : '') +
    `<div class="row">` +
    (docked(draft) ? '' : field('width', `<input class="input" name="wpx" type="number" min="${MIN_WPX}" step="${snapPx()}" value="${widthPx(draft.w)}">`, 'px at this window width (kept as a share of the row)')) +
    field('height', `<select class="select" name="h">${heightSteps(draft.h).map(n => opt(n, tilePx(n) + 'px', draft.h)).join('')}</select>`,
      `grid step ${snapPx()}px (layout → grid); or drag a panel's corner`) + `</div>` +
    `<div class="field"><span class="hl-label">color</span>${swatches('tone', TILE_TONES, draft.tone)}<span class="field__hint">purple is the hero tile; the design system keeps one per page, first in the row</span></div>` +
    `<div class="row">` + field('title', `<input class="input" name="title" value="${esc(draft.title)}" placeholder="${draft.kind === 'metric' ? 'shown when rotating' : draft.kind === 'logs' ? 'shown with one stream; empty = its label' : draft.kind}">`) +
    field('refresh', `<select class="select" name="refresh">${(draft.kind === 'logs' ? [5].concat(REFRESHES) : REFRESHES).map(r => opt(r, r < 60 ? r + 's' : r / 60 + 'm', draft.refresh)).join('')}</select>`) + `</div>` +
    (draft.kind === 'metric'
      ? `<div class="row"><div class="field"><span class="hl-label">number size</span>${seg('xl', [['0', 'regular'], ['1', 'big']], draft.xl ? '1' : '0')}</div>` +
        (draft.slides.length > 1 ? field('rotate every', `<select class="select" name="rotate">${[5, 6, 7, 8, 10, 15].map(r => opt(r, r + 's', draft.rotate)).join('')}</select>`) : '') + `</div>`
      : draft.kind === 'status' || draft.kind === 'logs' ? ''
      : field('only probes matching', `<input class="input" name="filter" value="${esc(draft.filter)}" placeholder="regex on the url, e.g. lan|git">`, 'blackbox https probes; empty = all of them')) +
    `</fieldset>`;

  const slideFields = () => {
    if (draft.kind !== 'metric') return '';
    const sl = draft.slides[si];
    const unitSel = UNITS.some(([v]) => v === sl.unit) ? sl.unit : 'custom';
    return `<fieldset class="fieldset"><legend class="hl-label">${draft.slides.length > 1 ? 'slides · rotate in one tile' : 'metric'}</legend>` +
      `<div class="tabs" role="tablist">${draft.slides.map((s, i) => `<button type="button" role="tab" data-tab="${i}" aria-selected="${i === si}" title="${esc(s.label)}">${i + 1}</button>`).join('')}` +
      `<button type="button" data-tab="add" title="add a slide (the tile rotates through them)">+</button>` +
      (draft.slides.length > 1 ? `<span class="grow"></span><button class="btn btn--sm btn--danger" type="button" data-do="rmslide">remove slide ${si + 1}</button>` : '') + `</div>` +
      field('start from a preset', `<select class="select" name="preset"><option value="">—</option>${presets.map((p, i) => opt(i, p.label, '')).join('')}</select>`) +
      field('label', `<input class="input" name="label" value="${esc(sl.label)}" placeholder="cpu · live">`, 'lowercase; metric · window') +
      field('promql', `<textarea class="textarea" name="query" spellcheck="false" placeholder="sum(rate(node_network_receive_bytes_total[2m]))">${esc(sl.query)}</textarea>`, '<span data-qhint>the first series is shown; wrap in sum()/max() to combine</span>') +
      `<div class="row">` +
      field('unit', `<select class="select" name="unit">${UNITS.map(([v, l]) => opt(v, l, unitSel)).join('')}</select>`) +
      (unitSel === 'custom' ? field('custom unit', `<input class="input" name="customUnit" value="${esc(sl.unit === 'custom' ? sl.customUnit || '' : sl.unit)}" placeholder="/min">`) : '') +
      field('decimals', `<select class="select" name="decimals">${[['', 'auto'], [0, '0'], [1, '1'], [2, '2'], [3, '3']].map(([v, l]) => opt(v, l, sl.decimals)).join('')}</select>`) +
      field('multiply by', `<input class="input" name="scale" inputmode="decimal" value="${esc(sl.scale)}">`) +
      `</div>` +
      `<div class="row"><div class="field"><span class="hl-label">history</span>${seg('chart', [['none', 'none'], ['line', 'line'], ['bg', 'background']], sl.chart)}</div>` +
      field('window', `<select class="select" name="range">${RANGES.map(r => opt(r, r, sl.range)).join('')}</select>`) + `</div>` +
      `<div class="row">` +
      (sl.chart === 'line' ? `<div class="field"><span class="hl-label">line color</span>${seg('color', [['1', 'accent'], ['2', 'pink']], String(sl.color))}</div>` +
        field('baseline', `<input class="input" name="baseline" inputmode="decimal" value="${esc(sl.baseline)}" placeholder="none">`, 'dashed reference line') : '') +
      `<label class="check"><input type="checkbox" name="delta"${sl.delta ? ' checked' : ''}> show change over the window</label>` +
      `</div></fieldset>`;
  };

  const statusFields = () => {
    if (draft.kind !== 'status') return '';
    const unitSel = UNITS.some(([v]) => v === draft.unit) ? draft.unit : 'custom';
    return `<fieldset class="fieldset"><legend class="hl-label">status · one row per series</legend>` +
      field('promql', `<textarea class="textarea" name="s_query" spellcheck="false" placeholder="up{job=&quot;node&quot;}">${esc(draft.query)}</textarea>`, '<span data-qhint>an instant vector; each series becomes a row</span>') +
      `<div class="row">` + field('row name from label', `<input class="input" name="name_label" value="${esc(draft.name_label)}" placeholder="instance">`, 'falls back to instance, then job') +
      field('rows shown', `<input class="input" name="rows" type="number" min="1" max="50" value="${esc(draft.rows)}">`, 'worst first') + `</div>` +
      `<div class="row"><div class="field"><span class="hl-label">worse when the value is</span>${seg('worse', [['below', 'below'], ['above', 'above']], draft.worse)}</div>` +
      field('warn', `<input class="input" name="warn" inputmode="decimal" value="${esc(draft.warn)}" placeholder="none">`) +
      field('bad', `<input class="input" name="bad" inputmode="decimal" value="${esc(draft.bad)}" placeholder="none">`) + `</div>` +
      `<p class="field__hint">${draft.worse === 'above' ? 'bad when value &gt; bad, warn when value &gt; warn' : 'bad when value &lt; bad, warn when value &lt; warn'}; values are compared before unit formatting.</p>` +
      `<div class="row">` +
      field('unit', `<select class="select" name="s_unit">${UNITS.map(([v, l]) => opt(v, l, unitSel)).join('')}</select>`) +
      (unitSel === 'custom' ? field('custom unit', `<input class="input" name="s_customUnit" value="${esc(draft.unit === 'custom' ? draft.customUnit || '' : draft.unit)}" placeholder="/min">`) : '') +
      field('decimals', `<select class="select" name="s_decimals">${[['', 'auto'], [0, '0'], [1, '1'], [2, '2'], [3, '3']].map(([v, l]) => opt(v, l, draft.decimals)).join('')}</select>`) +
      `</div></fieldset>`;
  };

  const logsFields = () => {
    if (draft.kind !== 'logs') return '';
    const st = draft.streams[si] || draft.streams[0];
    return `<fieldset class="fieldset"><legend class="hl-label">${draft.streams.length > 1 ? 'streams · tabs in one panel' : 'stream'}</legend>` +
      `<div class="tabs" role="tablist">${draft.streams.map((x, i) => `<button type="button" role="tab" data-ltab="${i}" aria-selected="${i === si}" title="${esc(x.label)}">${i + 1}</button>`).join('')}` +
      `<button type="button" data-ltab="add" title="add a stream (shown as tabs)">+</button>` +
      (draft.streams.length > 1 ? `<span class="grow"></span><button class="btn btn--sm btn--danger" type="button" data-do="rmstream">remove stream ${si + 1}</button>` : '') + `</div>` +
      field('label', `<input class="input" name="l_label" value="${esc(st.label)}" placeholder="errors">`, 'the tab name') +
      field('logql', `<textarea class="textarea" name="l_query" spellcheck="false" placeholder="{job=&quot;syslog&quot;} |~ &quot;(?i)error|fail&quot;">${esc(st.query)}</textarea>`,
        '<span data-qhint>a log query; newest lines first</span>') +
      `<div class="row">` +
      field('lines kept', `<input class="input" name="l_limit" type="number" min="1" max="${LOG_LIMIT_MAX}" value="${esc(st.limit)}">`, `at most ${LOG_LIMIT_MAX}`) +
      field('source label', `<input class="input" name="l_source" value="${esc(st.source)}" placeholder="auto">`, 'shown before each line; auto = appname, unit, container, hostname or job') +
      `</div><p class="field__hint">anyone who can open the page sees these lines: filter out what shouldn't be on a start page (user names, addresses).</p></fieldset>`;
  };

  const draw = () => {
    form.innerHTML = panelFields() + slideFields() + statusFields() + logsFields();
    bindSeg(form, 'kind', v => {
      draft.kind = v;
      si = 0;
      if (v === 'metric' && !draft.slides.length) draft.slides = [Object.assign({}, SLIDE_DEFAULTS)];
      if (v === 'status') Object.assign(draft, normPanel(Object.assign({ query: 'up', name_label: 'job', bad: 1 }, draft, { kind: 'status' })));
      if (v === 'logs') { Object.assign(draft, normPanel(Object.assign({}, draft, { kind: 'logs', h: Math.max(draft.h, 40), refresh: draft.refresh === 30 ? 10 : draft.refresh }))); }
      draw(); preview(true);
    });
    bindSeg(form, 'place', v => { draft.place = v; draw(); preview(true); });
    $$('[data-ltab]', form).forEach(b => b.addEventListener('click', () => {
      if (b.dataset.ltab === 'add') { draft.streams.push(Object.assign({}, LOG_STREAM_DEFAULTS)); si = draft.streams.length - 1; }
      else si = +b.dataset.ltab;
      draw(); preview(true);
    }));
    const rms = $('[data-do="rmstream"]', form);
    if (rms) rms.addEventListener('click', () => { draft.streams.splice(si, 1); si = Math.max(0, si - 1); draw(); preview(true); });
    bindSeg(form, 'worse', v => { draft.worse = v; draw(); preview(true); });
    bindSeg(form, 'xl', v => { draft.xl = v === '1'; preview(true); });
    bindSeg(form, 'tone', v => { draft.tone = v; preview(true); });
    bindSeg(form, 'chart', v => { draft.slides[si].chart = v; draw(); preview(true); });
    bindSeg(form, 'color', v => { draft.slides[si].color = +v; preview(true); });
    $$('[data-tab]', form).forEach(b => b.addEventListener('click', () => {
      if (b.dataset.tab === 'add') { draft.slides.push(Object.assign({}, SLIDE_DEFAULTS)); si = draft.slides.length - 1; }
      else si = +b.dataset.tab;
      draw(); preview(true);
    }));
    const rm = $('[data-do="rmslide"]', form);
    if (rm) rm.addEventListener('click', () => { draft.slides.splice(si, 1); si = Math.max(0, si - 1); draw(); preview(true); });
    testQuery();
  };

  form.addEventListener('input', e => {
    const t = e.target, n = t.name, sl = draft.slides[si];
    if (!n) return;
    if (draft.kind === 'logs' && n.startsWith('l_')) {
      const st = draft.streams[si];
      if (n === 'l_query') { st.query = t.value; testQuery(); }
      else if (n === 'l_limit') st.limit = t.value;
      else if (n === 'l_label') { st.label = t.value; const tab = $(`[data-ltab="${si}"]`, form); if (tab) tab.title = t.value; }
      else if (n === 'l_source') st.source = t.value.trim();
      preview(n === 'l_label');
      return;
    }
    if (draft.kind === 'status' && /^(s_|name_label$|rows$|warn$|bad$)/.test(n)) {
      if (n === 's_query') { draft.query = t.value; testQuery(); }
      else if (n === 's_unit') {
        if (t.value === 'custom') { draft.customUnit = draft.unit && !UNITS.some(([v]) => v === draft.unit) ? draft.unit : ''; draft.unit = 'custom'; }
        else { draft.unit = t.value; delete draft.customUnit; }
        draw(); preview(true);
        return;
      } else if (n === 's_customUnit') draft.customUnit = t.value;
      else if (n === 's_decimals') draft.decimals = t.value === '' ? '' : +t.value;
      else if (n === 'rows') draft.rows = t.value;
      else draft[n] = t.value;   // name_label, warn, bad
      preview();
      return;
    }
    if (n === 'title') draft.title = t.value;
    else if (n === 'refresh') draft.refresh = +t.value;
    else if (n === 'h') draft.h = +t.value;
    else if (n === 'wpx') { const cols = gridCols(); draft.w = shareOf(spanOf(Math.round((+t.value + GAP_PX) / colPx(cols)) / cols, cols), cols); }
    else if (n === 'rotate') draft.rotate = +t.value;
    else if (n === 'filter') draft.filter = t.value;
    else if (n === 'preset') {
      const p = presets[+t.value];
      if (!p) return;
      Object.assign(draft.slides[si], SLIDE_DEFAULTS, clone(p));
      draw(); preview(true);
      return;
    } else if (n === 'unit') {
      if (t.value === 'custom') { sl.customUnit = sl.unit && !UNITS.some(([v]) => v === sl.unit) ? sl.unit : ''; sl.unit = 'custom'; }
      else { sl.unit = t.value; delete sl.customUnit; }
      draw(); preview(true);
      return;
    } else if (n === 'customUnit') sl.customUnit = t.value;
    else if (n === 'decimals') sl.decimals = t.value === '' ? '' : +t.value;
    else if (n === 'scale') sl.scale = t.value;
    else if (n === 'range') sl.range = t.value;
    else if (n === 'baseline') sl.baseline = t.value;
    else if (n === 'delta') sl.delta = t.checked;
    else if (n === 'label' || n === 'query') sl[n] = t.value;
    if (n === 'query') testQuery();
    if (n === 'label') { const tab = $(`[data-tab="${si}"]`, form); if (tab) tab.title = t.value; }
    preview(n === 'label' || n === 'title');
  });

  // Inline feedback on the query: series count or the Prometheus error.
  let qTimer = null, qAbort = null;
  function testQuery() {
    const hint = $('[data-qhint]', form);
    if (!hint) return;
    clearTimeout(qTimer);
    qTimer = setTimeout(async () => {
      if (qAbort) qAbort.abort();
      qAbort = new AbortController();
      if (draft.kind === 'logs') {
        const st = draft.streams[si];
        if (!st.query.trim()) { hint.parentElement.dataset.state = ''; hint.textContent = 'a log query; newest lines first'; return; }
        try {
          const end = BigInt(Date.now()) * NS;
          const d = await loki('query_range', { query: st.query, start: String(end - BigInt(LOG_LOOKBACK_S) * 1000n * NS), end: String(end), limit: logLimit(st.limit), direction: 'backward' }, qAbort.signal);
          if (d.resultType !== 'streams') { hint.parentElement.dataset.state = 'error'; hint.textContent = 'a metric query; a log panel needs log lines'; return; }
          const n = d.result.reduce((a, s) => a + s.values.length, 0);
          const labels = [...new Set(d.result.flatMap(s => Object.keys(s.stream || {})))].sort();
          hint.parentElement.dataset.state = n ? 'ok' : 'error';
          hint.textContent = n ? `${n >= logLimit(st.limit) ? n + '+' : n} lines in the last ${LOG_LOOKBACK_S / 3600}h · labels: ${labels.join(', ') || 'none'}` : `no lines in the last ${LOG_LOOKBACK_S / 3600}h`;
        } catch (e) {
          if (e.name === 'AbortError') return;
          hint.parentElement.dataset.state = 'error';
          hint.textContent = String(e.message || e);
        }
        return;
      }
      if (draft.kind === 'status') {
        if (!draft.query.trim()) { hint.parentElement.dataset.state = ''; hint.textContent = 'an instant vector; each series becomes a row'; return; }
        try {
          const d = await prom('query', { query: draft.query }, qAbort.signal);
          if (d.resultType !== 'vector') { hint.parentElement.dataset.state = d.resultType === 'scalar' ? 'ok' : 'error'; hint.textContent = d.resultType === 'scalar' ? '1 value (a scalar has no labels)' : 'not an instant vector'; return; }
          const labels = [...new Set(d.result.flatMap(r => Object.keys(r.metric)).filter(k => k !== '__name__'))].sort();
          hint.parentElement.dataset.state = d.result.length ? 'ok' : 'error';
          hint.textContent = d.result.length ? `${d.result.length} series · labels: ${labels.join(', ') || 'none'}` : 'no series match (yet)';
        } catch (e) {
          if (e.name === 'AbortError') return;
          hint.parentElement.dataset.state = 'error';
          hint.textContent = String(e.message || e);
        }
        return;
      }
      const sl = draft.slides[si];
      if (!sl.query.trim()) { hint.parentElement.dataset.state = ''; hint.textContent = 'a promql expression returning a number'; return; }
      try {
        const d = await prom('query', { query: sl.query }, qAbort.signal);
        const n = d.resultType === 'vector' ? d.result.length : 1;
        hint.parentElement.dataset.state = n ? 'ok' : 'error';
        hint.textContent = n === 0 ? 'no series match (yet)' : n === 1 ? '1 series · ' + fmtText((d.resultType === 'scalar' ? +d.result[1] : +d.result[0].value[1]) * (Number(sl.scale) || 1), sl)
          : `${n} series · showing the first; wrap in sum() or max() to combine`;
      } catch (e) {
        if (e.name === 'AbortError') return;
        hint.parentElement.dataset.state = 'error';
        hint.textContent = String(e.message || e);
      }
    }, 500);
  }

  $$('[data-do]', m.querySelector('.hl-modal__foot')).forEach(b => b.addEventListener('click', () => {
    const i = existing ? state.panels.indexOf(existing) : -1;
    if (b.dataset.do === 'delete') { if (!armed(b)) return; state.panels.splice(i, 1); }
    if (b.dataset.do === 'dup') { const c = clone(draft); c.id = uid('p'); state.panels.splice(i + 1, 0, c); }
    if (b.dataset.do === 'save') {
      draft.slides.forEach(sl => { sl.scale = Number(sl.scale) || 1; sl.baseline = sl.baseline === '' || Number.isNaN(+sl.baseline) ? '' : +sl.baseline; });
      if (draft.kind !== 'metric') draft.slides = [];
      if (draft.kind !== 'status') STATUS_KEYS.forEach(k => delete draft[k]);
      if (draft.kind !== 'logs') LOG_KEYS.forEach(k => delete draft[k]);
      if (draft.kind === 'status' || draft.kind === 'logs') Object.assign(draft, normPanel(draft));
      const after = state.panels.findIndex(p => p.id === afterId);
      if (i >= 0) state.panels[i] = draft;
      else if (after >= 0) state.panels.splice(after + 1, 0, draft);
      else state.panels.push(draft);
    }
    save();
    closeModal();
    renderPanels();
  }));

  draw();
  preview(true);
}

// ---------------------------------------------------------------- layout modal (grid, export/import/reset)
function snapHint() {
  const cols = gridCols();
  return `resizing moves in ${snapPx()}px steps: heights exactly, widths by one of ${cols} columns (≈${Math.round(colPx(cols))}px at this window width, so rows stay flush). existing panels keep their size until you resize them.`;
}

function openLayoutModal() {
  const ro = locked();   // export only while locked
  const m = openModal({
    title: 'layout',
    body: `<p class="note">the layout is saved on the server (<code>state.json</code> in the portal's state volume) and shared by every browser that opens this page. the theme is per browser.</p>` +
      `<div class="field"><span class="hl-label">grid · resize step</span>` +
      (ro ? `<span class="note">${snapPx()}px</span>` : seg('snap', SNAPS.map(s => [s, s + 'px']), snapPx())) +
      `<span class="field__hint" data-snaphint>${snapHint()}</span></div>` +
      `<div class="row"><button class="btn" type="button" data-do="export">export json</button>` +
      (ro ? '' : `<label class="btn">import json<input type="file" accept="application/json,.json" hidden data-import></label>`) + `</div>` +
      (ro ? '<p class="note">the layout is locked; switch to edit to import or reset.</p>' : '') +
      `<span class="field__hint" data-msg></span>`,
    foot: (ro ? '' : '<button class="btn btn--danger" type="button" data-do="reset">reset to defaults</button>') +
      '<span class="grow"></span><button class="btn" type="button" data-close>done</button>',
  });
  const msg = $('[data-msg]', m);
  $('[data-do="export"]', m).addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' }));
    a.download = 'portal-layout-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  if (ro) return;
  bindSeg(m, 'snap', v => {
    state.snap = +v;
    save();
    layoutTiles();   // new column count; each panel keeps its share of the row
    $('[data-snaphint]', m).textContent = snapHint();
  });
  $('[data-import]', m).addEventListener('change', async e => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const s = JSON.parse(await f.text());
      if (!s || typeof s !== 'object' || !Array.isArray(s.columns)) throw new Error('not a portal layout');
      state = s; reconcile(state); save(); renderAll();
      msg.dataset.state = 'ok'; msg.textContent = 'imported ' + f.name;
    } catch (err) { msg.dataset.state = 'error'; msg.textContent = 'import failed: ' + err.message; }
  });
  $('[data-do="reset"]', m).addEventListener('click', e => {
    if (!armed(e.target)) return;
    state = freshState(); reconcile(state); save(); renderAll(); closeModal();
  });
}

// ---------------------------------------------------------------- theme, clock, keys
const root = document.documentElement, themeBtns = $$('.hl-toggle [data-set]');
const applyTheme = t => { root.setAttribute('data-theme', t); themeBtns.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.set === t))); };
const setTheme = t => { applyTheme(t); store.set(THEME_KEY, t); };
themeBtns.forEach(b => b.addEventListener('click', () => setTheme(b.dataset.set)));
applyTheme(store.get(THEME_KEY) === 'dark' ? 'dark' : 'light');

const clock = $('#clock');
const tickClock = () => { const d = new Date(); clock.textContent = d.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' }).toLowerCase() + '  ' + d.toTimeString().slice(0, 5); };
tickClock();
setInterval(tickClock, 10000);

document.addEventListener('keydown', e => {
  if (modal.open || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); q.focus(); }
  if (e.key === 't') setTheme(root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  if (e.key === 'h' && state) openHiddenModal();
});
$('#showhidden').addEventListener('click', () => state && openHiddenModal());
$('#addcol').addEventListener('click', () => state && !locked() && addColumn());
$('#addpanel').addEventListener('click', () => state && !locked() && openPanelModal(null));
$('#layout').addEventListener('click', () => state && openLayoutModal());
window.addEventListener('beforeunload', () => { if (dirty) flush(true); });

function renderAll() { renderCols(); renderPanels(); applyLock(); }
$$('.lock [data-lock]').forEach(b => b.addEventListener('click', () => setLocked(b.dataset.lock === '1')));

boot();
