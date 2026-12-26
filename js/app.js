// ノートアプリ本体（画面と操作）
import { NoteDB } from './db.js';
import {
  NOTE_TYPES, TIERS, DEFAULT_SETTINGS, createNote, updateNote, softDelete, filterNotes, sortNotes, allTags,
  displayTitle, parseTags, typeInfo, applyPrivateVisibility, tierInfo, formatYen, formatDate, newId, countBy,
} from './notes.js';
import { Vault } from './vault.js';
import { isProtectedBackup } from './crypto.js';
import { compressImage, formatBytes } from './images.js';
import {
  allGenres, genreInfo, filterPlacesByGenre, genreCounts, googleMapsNavUrl, overpassNearbyQuery, OVERPASS_URL,
  nominatimSearchUrl, nominatimReverseUrl, normalizeNominatim, normalizeOverpass, placeNoteInput, formatDistance,
  haversine, isValidCoord, roundCoord, slugGenre,
} from './map.js';
import { parseSharePayload, bookmarkInput, isValidUrl, imagesFromClipboard, hostOf } from './share.js';
import { cloudConfigured, loadFirebase, watchAuth, signInGoogle, signOutCloud, CloudStore } from './cloud.js';
import { GoogleDrive, driveConfigured } from './gdrive.js';
import {
  getFirebaseConfig, setFirebaseConfig, parseFirebaseConfigText, isFirebaseConfigured,
  getDriveClientId, setDriveClientId, isDriveConfigured,
} from './firebase-config.js';
import { SyncEngine } from './sync.js';
import { Dictation, isSpeechSupported, insertText } from './voice.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const db = new NoteDB();
const vault = new Vault(db);
const drive = new GoogleDrive();

const state = {
  notes: [],
  settings: { ...DEFAULT_SETTINGS },
  view: 'notes',
  selectedId: null,
  draft: null,          // 編集中のノート（保存前の新しいノートも含む）
  isNew: false,
  query: '',
  type: 'all',
  tier: 'all',
  genre: 'all',
  tag: '',
  trash: false,
  user: null,
  cloud: null,
  syncMsg: '',
  thumbUrls: new Map(),
  mapGenre: 'all',
  map: null,
  markers: null,
  tempMarker: null,
  here: null,
  leafletPromise: null,
  locked: false,
  showPrivate: false,   // プライベート表示のチェック（起動時はいつも OFF。保存しない）
};

let sync = null;
let saveTimer = null;

// ---------------- 基本 ----------------

function toast(msg, action) {
  $('.toast')?.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = '<span>' + esc(msg) + '</span>' + (action ? '<button type="button">' + esc(action.label) + '</button>' : '');
  if (action) $('button', el).onclick = () => { el.remove(); action.fn(); };
  document.body.appendChild(el);
  setTimeout(() => el.remove(), action ? 6000 : 2800);
}

async function loadSettings() {
  const s = await db.kvGet('settings', {});
  state.settings = { ...DEFAULT_SETTINGS, ...(s || {}) };
  if (state.settings.defaultTier !== 'drive') state.settings.defaultTier = 'private';
}
async function saveSettings() { await db.kvSet('settings', state.settings); }

async function reloadNotes() {
  state.notes = await db.getAllNotes();
}

function genres() { return allGenres(state.settings.customGenres); }
function ginfo(id) { return genreInfo(id, state.settings.customGenres); }

function tierBadge(tier) {
  const t = tierInfo(tier);
  return '<span class="badge ' + t.id + '">' + t.emoji + ' ' + esc(t.label) + '</span>';
}

/** 表示してよいノート（プライベート表示 OFF ならプライベートを除く） */
function shownNotes() {
  return applyPrivateVisibility(state.notes, state.showPrivate && vault.unlocked);
}

function visibleNotes() {
  return sortNotes(filterNotes(shownNotes(), {
    query: state.query, type: state.type, tier: state.tier, genre: state.genre, tag: state.tag, onlyDeleted: state.trash,
  }));
}

// ---------------- 添付 ----------------

async function thumbUrl(attId) {
  if (state.thumbUrls.has(attId)) return state.thumbUrls.get(attId);
  const att = await db.getAttachment(attId);
  if (!att?.blob) return '';
  const url = URL.createObjectURL(att.blob);
  state.thumbUrls.set(attId, url);
  return url;
}

async function addImageFiles(files, note = state.draft) {
  if (!note) return;
  const list = [...files].filter((f) => f && String(f.type || '').startsWith('image/'));
  if (!list.length) { toast('画像ファイルをえらんでください'); return; }
  toast('画像を圧縮しています…');
  for (const f of list) {
    const c = await compressImage(f);
    const id = newId('a');
    await db.putAttachment({ id, noteId: note.id, blob: c.blob, mime: c.mime, name: c.name });
    note.attachments = [...(note.attachments || []), { id, name: c.name, mime: c.mime, size: c.blob.size, width: c.width, height: c.height }];
  }
  if (note === state.draft) { await persistDraft(true); renderDetail(); }
}

async function removeAttachment(attId) {
  const note = state.draft;
  if (!note) return;
  note.attachments = (note.attachments || []).filter((a) => a.id !== attId);
  await db.deleteAttachment(attId);
  const u = state.thumbUrls.get(attId); if (u) URL.revokeObjectURL(u);
  state.thumbUrls.delete(attId);
  await persistDraft(true);
  renderDetail();
}

// ---------------- ノートの保存 ----------------

function draftIsEmpty(n) {
  return !n.title && !String(n.body || '').trim() && !(n.attachments || []).length && !n.url && !(n.place && (n.place.name || n.place.lat != null)) && !(n.receipt && (n.receipt.vendor || n.receipt.amount != null));
}

async function persistDraft(force = false) {
  const d = state.draft;
  if (!d) return;
  if (state.isNew && draftIsEmpty(d) && !force) return;
  d.updatedAt = Date.now();
  d._dirty = true;
  if (typeof d.tags === 'string') d.tags = parseTags(d.tags);
  if (d.receipt && typeof d.receipt.amount === 'string') d.receipt = { ...d.receipt, amount: d.receipt.amount === '' ? null : Number(d.receipt.amount) };
  await db.putNote(d);
  state.isNew = false;
  const i = state.notes.findIndex((n) => n.id === d.id);
  if (i >= 0) state.notes[i] = { ...d }; else state.notes.push({ ...d });
  const ss = $('.saved-state'); if (ss) ss.textContent = '保存しました ' + formatDate(d.updatedAt);
  sync?.schedule();
}

function scheduleSave() {
  clearTimeout(saveTimer);
  const ss = $('.saved-state'); if (ss) ss.textContent = '編集中…';
  saveTimer = setTimeout(() => persistDraft().then(() => { renderList(); renderSidebar(); }), 500);
}

async function flushSave() {
  clearTimeout(saveTimer);
  await persistDraft();
}

async function openNote(id) {
  await flushSave();
  const n = state.notes.find((x) => x.id === id) || (await db.getNote(id));
  if (!n) return;
  if (n.tier === 'private' && !vault.unlocked) { showLock(); return; }
  state.selectedId = id;
  state.draft = structuredClone(n);
  state.isNew = false;
  if (state.view !== 'notes') setView('notes');
  $('.main').classList.add('show-detail');
  renderList();
  renderDetail();
}

async function newNote(type = 'memo', extra = {}) {
  await flushSave();
  if (!vault.unlocked && state.settings.defaultTier === 'private' && extra.tier !== 'drive') {
    // ロック中でも通常ノートは作れる
  }
  const note = createNote({ type, ...extra }, state.settings);
  if (note.tier === 'private' && !vault.unlocked) note.tier = 'drive';
  state.draft = note;
  state.selectedId = note.id;
  state.isNew = true;
  state.trash = false;
  setView('notes');
  $('.main').classList.add('show-detail');
  renderDetail();
  renderList();
  setTimeout(() => { const t = $('.title-input'); if (t && !t.value && type === 'memo') t.focus(); }, 50);
  return note;
}

async function deleteCurrent() {
  const d = state.draft;
  if (!d) return;
  await flushSave();
  if (state.trash || d.deleted) {
    if (!confirm('このノートを完全に削除しますか？もとにもどせません。')) return;
    await db.deleteNoteHard(d.id);
    for (const a of d.attachments || []) await db.deleteAttachment(a.id);
    state.notes = state.notes.filter((n) => n.id !== d.id);
    closeDetail();
    toast('完全に削除しました');
    return;
  }
  if (state.isNew && draftIsEmpty(d)) { closeDetail(); return; }
  const del = { ...softDelete(d), _dirty: true };
  await db.putNote(del);
  const i = state.notes.findIndex((n) => n.id === d.id);
  if (i >= 0) state.notes[i] = del;
  closeDetail();
  renderAll();
  sync?.schedule();
  toast('ノートを削除しました', { label: 'もとにもどす', fn: async () => {
    const r = { ...del, deleted: false, deletedAt: null, updatedAt: Date.now(), _dirty: true };
    await db.putNote(r);
    await reloadNotes(); renderAll(); sync?.schedule();
  } });
}

async function restoreCurrent() {
  const d = state.draft;
  if (!d) return;
  const r = { ...d, deleted: false, deletedAt: null, updatedAt: Date.now(), _dirty: true };
  await db.putNote(r);
  await reloadNotes();
  state.draft = null; state.selectedId = null;
  $('.main').classList.remove('show-detail');
  renderAll();
  sync?.schedule();
  toast('もとにもどしました');
}

function noticePrivateHidden(note) {
  if (note && note.tier === 'private' && !note.deleted && !draftIsEmpty(note) && !(state.showPrivate && vault.unlocked)) {
    toast('🔒 プライベートに保存しました（表示するには右の「プライベート表示」をON）');
  }
}

function closeDetail() {
  noticePrivateHidden(state.draft);
  stopEditorDictation();
  state.draft = null; state.selectedId = null; state.isNew = false;
  $('.main').classList.remove('show-detail');
  renderDetail(); renderList();
}

// ---------------- 描画：全体 ----------------

function renderShell() {
  $('#app').innerHTML = `
  <div class="app">
    <header class="topbar">
      <div class="brand"><img src="icons/icon-192.png" alt=""><span>ノート</span></div>
      <div class="searchbox top-search">
        <span class="ico">🔍</span>
        <input id="search" type="search" placeholder="検索（タイトル・本文・タグ・店名・場所）" autocomplete="off" enterkeyhint="search">
        <button class="clear hidden" id="search-clear" type="button" aria-label="検索をクリア">✕</button>
      </div>
      <div class="top-actions">
        <span class="mode-chip" id="mode-chip">ローカルモード</span>
        <label class="priv-toggle" id="priv-toggle-top" title="チェックを入れるとプライベートのノートとピンを表示します">
          <input type="checkbox" class="show-private"><span class="box"></span><span>プライベート表示</span>
        </label>
        <button class="btn icon" id="lock-btn" type="button" title="プライベートをロック">🔓</button>
        <button class="btn icon" id="settings-btn" type="button" title="設定">⚙️</button>
      </div>
    </header>
    <div class="main" id="main">
      <aside class="sidebar" id="sidebar"></aside>
      <section class="listpane">
        <div class="filters" id="filters"></div>
        <div class="listhead"><span id="list-title">すべてのノート</span><span id="list-count"></span></div>
        <div class="notelist" id="notelist"></div>
      </section>
      <section class="detail" id="detail"></section>
      <section class="mappane" id="mappane">
        <div>
          <div class="maptools">
            <button class="btn small" id="locate-btn" type="button">📍 現在地</button>
            <div class="searchbox"><span class="ico">🔍</span><input id="place-search" type="search" placeholder="お店・場所を検索（例：尾山台 カフェ）" enterkeyhint="search"></div>
            <button class="btn small" id="nearby-btn" type="button">🍴 近くのお店</button>
            <button class="btn small" id="pin-btn" type="button">📌 地図をタップして追加</button>
          </div>
          <div class="genrebar" id="genrebar"></div>
        </div>
        <div class="mapwrap"><div id="map"></div><div class="hint-tap hidden" id="hint-tap">地図をタップしてピンを置いてください</div><div class="results hidden" id="results"></div></div>
      </section>
      <section class="settingspane" id="settingspane"></section>
    </div>
    <div class="dock" id="dock">
      <div class="dock-row dock-search">
        <div class="searchbox">
          <span class="ico">🔍</span>
          <input id="search-m" type="search" placeholder="検索" autocomplete="off" enterkeyhint="search">
          <button class="clear hidden" id="search-m-clear" type="button" aria-label="検索をクリア">✕</button>
        </div>
        <label class="priv-toggle" id="priv-toggle-bottom" title="チェックを入れるとプライベートのノートとピンを表示します">
          <input type="checkbox" class="show-private"><span class="box"></span><span>プライベート表示</span>
        </label>
      </div>
      <div class="dock-row dock-actions">
        <button type="button" class="dock-btn" data-dock="memo"><span class="e">＋</span>メモ</button>
        <button type="button" class="dock-btn mic" data-dock="voice"><span class="e">🎙️</span>音声</button>
        <button type="button" class="dock-btn" data-dock="receipt"><span class="e">🧾</span>レシート</button>
        <button type="button" class="dock-btn" data-dock="bookmark"><span class="e">🔖</span>URL</button>
        <button type="button" class="dock-btn" data-dock="map"><span class="e">🗺️</span>マップ</button>
      </div>
      <nav class="bottomnav" id="bottomnav">
        <button type="button" data-nav="notes"><span class="e">🗒️</span>ノート</button>
        <button type="button" data-nav="map"><span class="e">🗺️</span>マップ</button>
        <button type="button" class="plus" data-nav="new"><span class="e">＋</span>作成</button>
        <button type="button" data-nav="receipt"><span class="e">🧾</span>レシート</button>
        <button type="button" data-nav="settings"><span class="e">⚙️</span>設定</button>
      </nav>
    </div>
    <button class="fab" id="fab" type="button" aria-label="新しいノート">＋</button>
  </div>`;
  bindShell();
}

function setQuery(v, source) {
  state.query = v;
  for (const id of ['#search', '#search-m']) {
    const el = $(id);
    if (el && el !== source && el.value !== v) el.value = v;
  }
  $('#search-clear')?.classList.toggle('hidden', !v);
  $('#search-m-clear')?.classList.toggle('hidden', !v);
  if (state.view !== 'notes' && v) setView('notes');
  renderList();
}

function bindShell() {
  for (const [id, cid] of [['#search', '#search-clear'], ['#search-m', '#search-m-clear']]) {
    const s = $(id);
    s.addEventListener('input', () => setQuery(s.value, s));
    $(cid).onclick = () => { setQuery('', null); s.focus(); };
  }
  $$('.show-private').forEach((cb) => cb.addEventListener('change', () => setShowPrivate(cb.checked)));
  $$('[data-dock]').forEach((b) => b.onclick = () => {
    const a = b.dataset.dock;
    if (a === 'memo') newNote('memo');
    else if (a === 'voice') startVoiceMemo();
    else if (a === 'receipt') startReceipt();
    else if (a === 'bookmark') showBookmarkDialog();
    else if (a === 'map') setView(state.view === 'map' ? 'notes' : 'map');
  });
  $('#settings-btn').onclick = () => setView('settings');
  $('#lock-btn').onclick = () => { if (vault.unlocked && vault.mode === 'passphrase') { lockNow(); } else if (!vault.unlocked) showLock(); else setView('settings'); };
  $('#fab').onclick = () => showCreateMenu();
  $$('#bottomnav button').forEach((b) => b.onclick = () => {
    const n = b.dataset.nav;
    if (n === 'new') showCreateMenu();
    else if (n === 'receipt') startReceipt();
    else setView(n);
  });
  $('#locate-btn').onclick = () => locateMe();
  $('#nearby-btn').onclick = () => searchNearby();
  $('#pin-btn').onclick = () => { state.pinMode = !state.pinMode; $('#hint-tap').classList.toggle('hidden', !state.pinMode); $('#pin-btn').classList.toggle('primary', state.pinMode); };
  const ps = $('#place-search');
  ps.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); searchPlaces(ps.value); } });
}

function renderAll() {
  syncPrivateToggles();
  renderSidebar(); renderFilters(); renderList(); renderDetail(); renderModeChip();
  if (state.view === 'settings') renderSettings();
  if (state.view === 'map') { renderGenreBar(); drawSavedPins(); }
}

function setView(v) {
  state.view = v;
  const main = $('.main');
  main.classList.toggle('view-map', v === 'map');
  main.classList.toggle('view-settings', v === 'settings');
  if (v !== 'notes') main.classList.remove('show-detail');
  $$('#bottomnav button').forEach((b) => b.classList.toggle('active', b.dataset.nav === v));
  if (v === 'map') initMap().then(() => { renderGenreBar(); drawSavedPins(); setTimeout(() => state.map?.invalidateSize(), 100); });
  if (v === 'settings') renderSettings();
  syncPrivateToggles();
  renderSidebar();
}

function renderModeChip() {
  const chip = $('#mode-chip');
  if (!chip) return;
  const parts = [];
  if (state.user) parts.push('☁️ ' + (state.user.displayName || state.user.email || 'ログイン中'));
  if (drive.connected) parts.push('Googleドライブ接続');
  chip.textContent = parts.length ? parts.join('・') : 'ローカルモード';
  chip.classList.toggle('online', parts.length > 0);
  const lb = $('#lock-btn');
  if (lb) lb.textContent = vault.unlocked ? '🔓' : '🔒';
}

// ---------------- サイドバー・フィルタ ----------------

function renderSidebar() {
  const el = $('#sidebar');
  if (!el) return;
  const shown = shownNotes();
  const live = shown.filter((n) => !n.deleted);
  const tc = countBy(shown, 'type');
  const privOn = state.showPrivate && vault.unlocked;
  const pc = live.filter((n) => n.tier === 'private').length;
  const dc = live.filter((n) => n.tier === 'drive').length;
  const trashN = shown.filter((n) => n.deleted).length;
  const tags = allTags(shown).slice(0, 30);
  const gc = genreCounts(shown);
  const item = (label, count, active, attrs) => '<button type="button" class="side-item' + (active ? ' active' : '') + '" ' + attrs + '>' + label + (count != null ? '<span class="count">' + count + '</span>' : '') + '</button>';
  const notesView = state.view === 'notes';
  el.innerHTML = `
    <div class="side-new">
      <button class="btn primary block" type="button" data-new="memo">＋ 新しいノート</button>
      <button class="btn block mic-side" type="button" data-new="voice">🎙️ 音声でメモ</button>
      <div class="row" style="gap:6px">
        <button class="btn small" type="button" data-new="receipt" style="flex:1">🧾 レシート撮影</button>
        <button class="btn small" type="button" data-new="bookmark" style="flex:1">🔖 URL</button>
      </div>
    </div>
    <div class="side-section">
      ${item('🗒️ すべてのノート', live.length, notesView && !state.trash && state.type === 'all' && state.tier === 'all' && !state.tag && state.genre === 'all', 'data-filter="all"')}
      ${item('🗺️ マイマップ', null, state.view === 'map', 'data-view="map"')}
    </div>
    <div class="side-section"><div class="side-title">種類</div>
      ${NOTE_TYPES.map((t) => item(t.emoji + ' ' + t.label, tc[t.id] || 0, notesView && !state.trash && state.type === t.id, 'data-type="' + t.id + '"')).join('')}
    </div>
    <div class="side-section"><div class="side-title">保存先</div>
      ${item('☁️ Googleドライブ', dc, notesView && state.tier === 'drive', 'data-tier="drive"')}
      ${privOn ? item('🔒 プライベート', pc, notesView && state.tier === 'private', 'data-tier="private"') : ''}
    </div>
    <div class="side-section"><div class="side-title">マップのジャンル</div>
      ${genres().map((g) => item(g.emoji + ' ' + esc(g.label), gc[g.id] || 0, notesView && state.genre === g.id, 'data-genre="' + g.id + '"')).join('')}
    </div>
    ${tags.length ? '<div class="side-section"><div class="side-title">タグ</div>' + tags.map((t) => item('# ' + esc(t.tag), t.count, notesView && state.tag === t.tag, 'data-tag="' + esc(t.tag) + '"')).join('') + '</div>' : ''}
    <div class="side-section">
      ${item('🗑️ ゴミ箱', trashN, notesView && state.trash, 'data-filter="trash"')}
      ${item('⚙️ 設定', null, state.view === 'settings', 'data-view="settings"')}
    </div>`;
  $$('[data-new]', el).forEach((b) => b.onclick = () => { const t = b.dataset.new; if (t === 'voice') startVoiceMemo(); else if (t === 'receipt') startReceipt(); else if (t === 'bookmark') showBookmarkDialog(); else newNote('memo'); });
  $$('[data-view]', el).forEach((b) => b.onclick = () => setView(b.dataset.view));
  $$('[data-type]', el).forEach((b) => b.onclick = () => { state.trash = false; state.type = state.type === b.dataset.type ? 'all' : b.dataset.type; setView('notes'); renderAll(); });
  $$('[data-tier]', el).forEach((b) => b.onclick = () => { state.trash = false; state.tier = state.tier === b.dataset.tier ? 'all' : b.dataset.tier; setView('notes'); renderAll(); });
  $$('[data-genre]', el).forEach((b) => b.onclick = () => { state.trash = false; state.genre = state.genre === b.dataset.genre ? 'all' : b.dataset.genre; state.type = 'place'; setView('notes'); renderAll(); });
  $$('[data-tag]', el).forEach((b) => b.onclick = () => { state.trash = false; state.tag = state.tag === b.dataset.tag ? '' : b.dataset.tag; setView('notes'); renderAll(); });
  $$('[data-filter]', el).forEach((b) => b.onclick = () => {
    if (b.dataset.filter === 'trash') { state.trash = true; }
    else { state.trash = false; state.type = 'all'; state.tier = 'all'; state.genre = 'all'; state.tag = ''; }
    setView('notes'); renderAll();
  });
}

function renderFilters() {
  const el = $('#filters');
  if (!el) return;
  const chip = (label, active, attrs, cls = '') => '<button type="button" class="chip ' + cls + (active ? ' active' : '') + '" ' + attrs + '>' + label + '</button>';
  el.innerHTML = [
    chip('すべて', state.type === 'all' && state.tier === 'all' && !state.tag && state.genre === 'all', 'data-f="reset"'),
    ...NOTE_TYPES.map((t) => chip(t.emoji + ' ' + t.label, state.type === t.id, 'data-type="' + t.id + '"')),
    chip('☁️ Googleドライブ', state.tier === 'drive', 'data-tier="drive"', 'drive'),
    (state.showPrivate && vault.unlocked) ? chip('🔒 プライベート', state.tier === 'private', 'data-tier="private"', 'private') : '',
    state.tag ? chip('# ' + esc(state.tag) + ' ✕', true, 'data-f="tag"') : '',
    state.genre !== 'all' ? chip(ginfo(state.genre).emoji + ' ' + esc(ginfo(state.genre).label) + ' ✕', true, 'data-f="genre"') : '',
  ].join('');
  $$('[data-type]', el).forEach((b) => b.onclick = () => { state.type = state.type === b.dataset.type ? 'all' : b.dataset.type; renderSidebar(); renderFilters(); renderList(); });
  $$('[data-tier]', el).forEach((b) => b.onclick = () => { state.tier = state.tier === b.dataset.tier ? 'all' : b.dataset.tier; renderSidebar(); renderFilters(); renderList(); });
  $('[data-f="reset"]', el).onclick = () => { state.type = 'all'; state.tier = 'all'; state.tag = ''; state.genre = 'all'; renderSidebar(); renderFilters(); renderList(); };
  const tg = $('[data-f="tag"]', el); if (tg) tg.onclick = () => { state.tag = ''; renderSidebar(); renderFilters(); renderList(); };
  const gg = $('[data-f="genre"]', el); if (gg) gg.onclick = () => { state.genre = 'all'; renderSidebar(); renderFilters(); renderList(); };
}

function snippetOf(n) {
  if (n.type === 'receipt' && n.receipt) return [n.receipt.date, n.receipt.vendor, formatYen(n.receipt.amount), n.body].filter(Boolean).join(' ・ ');
  if (n.type === 'place' && n.place) return [n.place.address, n.body].filter(Boolean).join(' ・ ') || n.place.name || '';
  if (n.type === 'bookmark' && n.url) return [n.url, n.body].filter(Boolean).join(' ・ ');
  return String(n.body || '').replace(/\s+/g, ' ');
}

let listRenderSeq = 0;
async function renderList() {
  const el = $('#notelist');
  if (!el) return;
  const seq = ++listRenderSeq;
  let list = visibleNotes();
  const hiddenCount = 0;
  const title = state.trash ? 'ゴミ箱' : state.query ? '「' + state.query + '」の検索結果' : 'ノート';
  $('#list-title').textContent = title;
  $('#list-count').textContent = list.length + '件';
  if (!list.length) {
    el.innerHTML = '<div class="empty"><div class="big">' + (state.query ? '🔍' : '🗒️') + '</div><p>' + (state.query ? '見つかりませんでした' : state.trash ? 'ゴミ箱は空です' : 'ノートはまだありません。<br>＋ から作成できます。') + '</p>'
      + (hiddenCount ? '<p>🔒 ロック中のプライベートノートが ' + hiddenCount + '件あります。<button class="btn small" type="button" id="unlock-inline">ロック解除</button></p>' : '') + '</div>';
    $('#unlock-inline')?.addEventListener('click', showLock);
    return;
  }
  el.innerHTML = list.map((n) => {
    const t = typeInfo(n.type);
    const g = n.type === 'place' ? ginfo(n.genre) : null;
    return '<article class="card' + (n.id === state.selectedId ? ' active' : '') + '" data-id="' + esc(n.id) + '">'
      + '<div><h3>' + (n.pinned ? '📌 ' : '') + esc(displayTitle(n)) + '</h3>'
      + '<div class="snippet">' + esc(snippetOf(n)) + '</div>'
      + '<div class="meta"><span>' + esc(formatDate(n.updatedAt)) + '</span>'
      + '<span class="badge type">' + (g ? g.emoji : t.emoji) + ' ' + esc(g ? g.label : t.label) + '</span>'
      + tierBadge(n.tier)
      + (n.tags || []).slice(0, 3).map((x) => '<span class="tag">#' + esc(x) + '</span>').join('')
      + '</div></div>'
      + ((n.attachments || []).length ? '<img class="thumb" alt="" data-thumb="' + esc(n.attachments[0].id) + '">' : '')
      + '</article>';
  }).join('') + (hiddenCount ? '<div class="empty small">🔒 ロック中のプライベートノートが ' + hiddenCount + '件あります。<button class="btn small" type="button" id="unlock-inline">ロック解除</button></div>' : '');
  $$('.card', el).forEach((c) => c.onclick = () => openNote(c.dataset.id));
  $('#unlock-inline')?.addEventListener('click', showLock);
  for (const img of $$('img[data-thumb]', el)) {
    const u = await thumbUrl(img.dataset.thumb);
    if (seq !== listRenderSeq) return;
    if (u) img.src = u; else img.remove();
  }
}

// ---------------- ノート編集 ----------------

async function renderDetail() {
  const el = $('#detail');
  if (!el) return;
  const d = state.draft;
  if (!d) {
    el.innerHTML = '<div class="welcome"><div><div class="big">🗒️</div><p>ノートをえらぶか、＋ で新しく作成します</p><p class="small">新しいノートの保存先：' + tierInfo(state.settings.defaultTier).emoji + ' ' + esc(tierInfo(state.settings.defaultTier).long) + '</p></div></div>';
    return;
  }
  const tier = tierInfo(d.tier);
  const genreOpts = genres().map((g) => '<option value="' + g.id + '"' + ((d.genre || 'other') === g.id ? ' selected' : '') + '>' + g.emoji + ' ' + esc(g.label) + '</option>').join('');
  const place = d.place || {};
  const rc = d.receipt || {};
  el.innerHTML = `
  <div class="editor">
    <div class="editor-bar">
      <button class="btn icon back-btn" type="button" id="back-btn" aria-label="一覧にもどる">←</button>
      <select class="input" id="type-sel" style="width:auto;padding:5px 8px" aria-label="種類">
        ${NOTE_TYPES.map((t) => '<option value="' + t.id + '"' + (d.type === t.id ? ' selected' : '') + '>' + t.emoji + ' ' + t.label + '</option>').join('')}
      </select>
      <div class="seg" role="group" aria-label="保存先">
        <button type="button" data-tier-set="drive" class="${d.tier === 'drive' ? 'active drive' : ''}">☁️ 通常（Googleドライブ）</button>
        <button type="button" data-tier-set="private" class="${d.tier === 'private' ? 'active private' : ''}">🔒 プライベート</button>
      </div>
      <span class="spacer"></span>
      <span class="saved-state">${state.isNew ? '新しいノート' : '保存ずみ'}</span>
      ${d.deleted ? '<button class="btn small" type="button" id="restore-btn">もとにもどす</button>' : '<button class="btn icon small" type="button" id="pin-note" title="ピンどめ">' + (d.pinned ? '📌' : '📍') + '</button>'}
      <button class="btn icon small danger" type="button" id="delete-btn" title="削除">🗑️</button>
    </div>
    <div class="editor-body">
      <input class="title-input" id="f-title" placeholder="タイトル" value="${esc(d.title)}">
      <div class="row small muted">${tierBadge(d.tier)} <span>${d.tier === 'private' ? '端末で暗号化してからクラウドに保存します' : '通常のノートとして Google ドライブに保存します'}</span> ・ 更新 ${esc(new Date(d.updatedAt).toLocaleString('ja-JP'))}</div>
      ${d.type === 'bookmark' || d.url ? '<div class="link-box"><div class="field" style="margin:0"><label>URL</label><input id="f-url" type="url" inputmode="url" placeholder="https://" value="' + esc(d.url || '') + '"></div>' + (d.url && isValidUrl(d.url) ? '<div style="margin-top:6px"><a href="' + esc(d.url) + '" target="_blank" rel="noopener noreferrer">🔗 ' + esc(d.url) + ' を開く</a></div>' : '') + '</div>' : ''}
      ${d.type === 'place' ? `<div class="place-box">
          <div class="grid2">
            <div class="field" style="margin:4px 0"><label>場所の名前</label><input id="f-place-name" value="${esc(place.name || '')}"></div>
            <div class="field" style="margin:4px 0"><label>ジャンル</label><select id="f-genre">${genreOpts}</select></div>
          </div>
          <div class="field" style="margin:4px 0"><label>住所</label><input id="f-place-address" value="${esc(place.address || '')}"></div>
          <div class="row small">
            ${isValidCoord(place.lat, place.lng) ? '<span class="muted">座標 ' + place.lat + ', ' + place.lng + '</span><a class="btn small" target="_blank" rel="noopener" href="' + googleMapsNavUrl(place.lat, place.lng) + '">🧭 Googleマップでナビ</a>' : '<span class="muted">座標はまだありません</span>'}
            <button class="btn small" type="button" id="pick-on-map">🗺️ マップで位置を${isValidCoord(place.lat, place.lng) ? '見る' : '指定'}</button>
          </div>
        </div>` : ''}
      ${d.type === 'receipt' ? `<div class="receipt-box">
          <div class="grid2">
            <div class="field" style="margin:4px 0"><label>日付</label><input id="f-r-date" type="date" value="${esc(rc.date || '')}"></div>
            <div class="field" style="margin:4px 0"><label>金額（円）</label><input id="f-r-amount" type="number" inputmode="numeric" min="0" value="${rc.amount ?? ''}"></div>
          </div>
          <div class="field" style="margin:4px 0"><label>店名・支払先</label><input id="f-r-vendor" value="${esc(rc.vendor || '')}"></div>
        </div>` : ''}
      <textarea class="body-input" id="f-body" placeholder="${d.type === 'receipt' ? 'メモ（用途など）' : '本文'}">${esc(d.body)}</textarea>
      <div class="voice-status hidden" id="voice-status" aria-live="polite"><span class="rec-dot"></span><span class="voice-label">聞いています…</span><span class="voice-interim" id="voice-interim"></span><button type="button" class="btn small" id="voice-stop">停止</button></div>
      <div class="attachments" id="attachments"></div>
      <div class="field"><label>タグ（カンマや空白で区切る）</label><input id="f-tags" value="${esc((d.tags || []).join(', '))}" placeholder="例：仕事, アイデア"></div>
      <div class="tools">
        <label class="btn small">🖼️ 画像を追加<input type="file" accept="image/*" multiple hidden id="img-input"></label>
        ${d.type === 'receipt' ? '<label class="btn small">🧾 レシートを撮影<input type="file" accept="image/*" capture="environment" hidden id="cam-input"></label>' : '<label class="btn small">📷 カメラで撮影<input type="file" accept="image/*" capture="environment" hidden id="cam-input"></label>'}
        <button class="btn small mic-btn" type="button" id="mic-btn" aria-pressed="false">🎙️ 音声入力</button>
        <button class="btn small" type="button" id="paste-btn">📋 画像を貼りつけ</button>
        ${d.type !== 'place' ? '<button class="btn small" type="button" id="to-place">📍 場所にする</button>' : ''}
      </div>
    </div>
  </div>`;

  const bind = (sel, ev, fn) => { const x = $(sel, el); if (x) x.addEventListener(ev, fn); };
  bind('#back-btn', 'click', async () => { await flushSave(); if (state.isNew && draftIsEmpty(state.draft)) { /* 何もない */ } closeDetail(); renderSidebar(); });
  bind('#f-title', 'input', (e) => { d.title = e.target.value; scheduleSave(); });
  bind('#f-body', 'input', (e) => { d.body = e.target.value; autosize(e.target); scheduleSave(); });
  bind('#f-tags', 'input', (e) => { d.tags = e.target.value; scheduleSave(); });
  bind('#f-url', 'input', (e) => { d.url = e.target.value.trim(); scheduleSave(); });
  bind('#f-place-name', 'input', (e) => { d.place = { ...(d.place || {}), name: e.target.value }; scheduleSave(); });
  bind('#f-place-address', 'input', (e) => { d.place = { ...(d.place || {}), address: e.target.value }; scheduleSave(); });
  bind('#f-genre', 'change', (e) => { d.genre = e.target.value; persistDraft(true).then(() => { renderList(); renderSidebar(); }); });
  bind('#f-r-date', 'input', (e) => { d.receipt = { ...(d.receipt || {}), date: e.target.value }; scheduleSave(); });
  bind('#f-r-vendor', 'input', (e) => { d.receipt = { ...(d.receipt || {}), vendor: e.target.value }; scheduleSave(); });
  bind('#f-r-amount', 'input', (e) => { d.receipt = { ...(d.receipt || {}), amount: e.target.value }; scheduleSave(); });
  bind('#type-sel', 'change', async (e) => {
    const t = e.target.value;
    const patch = { type: t };
    if (t === 'place' && !d.place) patch.place = { name: d.title };
    if (t === 'place' && !d.genre) patch.genre = 'other';
    if (t === 'receipt' && !d.receipt) patch.receipt = {};
    Object.assign(d, updateNote(d, patch));
    await persistDraft(true); renderDetail(); renderList(); renderSidebar();
  });
  $$('[data-tier-set]', el).forEach((b) => b.onclick = async () => {
    const t = b.dataset.tierSet;
    if (t === d.tier) return;
    if (t === 'private' && !vault.unlocked) { toast('プライベートにするにはロックを解除してください'); return; }
    d.tier = t;
    for (const a of d.attachments || []) { const att = await db.getAttachment(a.id); if (att) await db.putAttachment({ ...att, _syncedPrivate: false, _syncedDrive: false }); }
    await persistDraft(true); renderDetail(); renderList(); renderSidebar();
    toast(tierInfo(t).emoji + ' ' + tierInfo(t).long + ' に変更しました');
  });
  bind('#pin-note', 'click', async () => { d.pinned = !d.pinned; await persistDraft(true); renderDetail(); renderList(); });
  bind('#delete-btn', 'click', deleteCurrent);
  bind('#restore-btn', 'click', restoreCurrent);
  bind('#img-input', 'change', (e) => addImageFiles(e.target.files));
  bind('#cam-input', 'change', (e) => addImageFiles(e.target.files));
  bind('#paste-btn', 'click', pasteImageFromClipboard);
  bind('#mic-btn', 'click', () => toggleEditorDictation());
  bind('#voice-stop', 'click', () => stopEditorDictation());
  bind('#to-place', 'click', async () => { Object.assign(d, updateNote(d, { type: 'place', place: d.place || { name: d.title }, genre: d.genre || 'other' })); await persistDraft(true); renderDetail(); });
  bind('#pick-on-map', 'click', async () => {
    await flushSave();
    setView('map');
    await initMap();
    if (isValidCoord(d.place?.lat, d.place?.lng)) state.map.setView([d.place.lat, d.place.lng], 16);
    else { state.pinForNoteId = d.id; state.pinMode = true; $('#hint-tap').classList.remove('hidden'); }
  });
  autosize($('#f-body', el));
  await renderAttachments();
}

function autosize(t) { if (!t) return; t.style.height = 'auto'; t.style.height = Math.max(280, t.scrollHeight) + 'px'; }

let attSeq = 0;
async function renderAttachments() {
  const box = $('#attachments');
  const d = state.draft;
  if (!box || !d) return;
  const seq = ++attSeq;
  const atts = d.attachments || [];
  box.innerHTML = atts.map((a) => '<div class="att"><img alt="' + esc(a.name || '') + '" data-att="' + esc(a.id) + '"><button class="rm" type="button" data-rm="' + esc(a.id) + '" aria-label="画像を削除">✕</button><div class="sz">' + esc(formatBytes(a.size)) + '</div></div>').join('');
  $$('[data-rm]', box).forEach((b) => b.onclick = () => removeAttachment(b.dataset.rm));
  for (const img of $$('img[data-att]', box)) {
    const u = await thumbUrl(img.dataset.att);
    if (seq !== attSeq) return;
    if (u) { img.src = u; img.onclick = () => showLightbox(u); }
  }
}

function showLightbox(url) {
  const el = document.createElement('div');
  el.className = 'lightbox';
  el.innerHTML = '<img src="' + url + '" alt="">';
  el.onclick = () => el.remove();
  document.body.appendChild(el);
}

async function pasteImageFromClipboard() {
  try {
    if (navigator.clipboard?.read) {
      const items = await navigator.clipboard.read();
      const files = [];
      for (const it of items) {
        const t = it.types.find((x) => x.startsWith('image/'));
        if (t) files.push(new File([await it.getType(t)], 'clipboard.' + t.split('/')[1], { type: t }));
      }
      if (files.length) { await addImageFiles(files); return; }
      toast('クリップボードに画像がありません');
      return;
    }
  } catch (e) { /* 権限がないときは案内 */ }
  toast('Ctrl+V（スマホは長押し→貼り付け）で画像を貼りつけられます');
}

// ---------------- 作成メニュー・レシート・ブックマーク ----------------

function sheet(html) {
  closeSheet();
  const bd = document.createElement('div');
  bd.className = 'sheet-backdrop';
  bd.id = 'sheet-bd';
  const sh = document.createElement('div');
  sh.className = 'sheet';
  sh.id = 'sheet';
  sh.innerHTML = html;
  bd.onclick = closeSheet;
  document.body.append(bd, sh);
  return sh;
}
function closeSheet() { $('#sheet-bd')?.remove(); $('#sheet')?.remove(); }

function showCreateMenu() {
  const sh = sheet(`<h2>新しく作成</h2>
    <div class="menu-grid">
      <button class="btn" type="button" data-c="memo"><span class="e">📝</span>メモ</button>
      <button class="btn" type="button" data-c="receipt"><span class="e">🧾</span>レシート撮影</button>
      <button class="btn" type="button" data-c="bookmark"><span class="e">🔖</span>URLブックマーク</button>
      <button class="btn" type="button" data-c="place"><span class="e">📍</span>場所（マップ）</button>
      <button class="btn" type="button" data-c="paste"><span class="e">📋</span>画像を貼りつけ</button>
      <button class="btn" type="button" data-c="image"><span class="e">🖼️</span>画像つきメモ</button>
    </div>
    <div class="actions"><button class="btn" type="button" id="sheet-close">閉じる</button></div>`);
  $('#sheet-close', sh).onclick = closeSheet;
  $$('[data-c]', sh).forEach((b) => b.onclick = async () => {
    const c = b.dataset.c;
    closeSheet();
    if (c === 'receipt') startReceipt();
    else if (c === 'bookmark') showBookmarkDialog();
    else if (c === 'place') { setView('map'); toast('検索するか、地図をタップして場所を保存できます'); }
    else if (c === 'paste' || c === 'image') {
      await newNote('memo');
      if (c === 'paste') pasteImageFromClipboard(); else $('#img-input')?.click();
    } else newNote('memo');
  });
}

function tierSegHtml(current, name = 'tier') {
  return '<div class="seg" data-tierseg="' + name + '">'
    + '<button type="button" data-t="drive" class="' + (current === 'drive' ? 'active drive' : '') + '">☁️ 通常（Googleドライブ）</button>'
    + '<button type="button" data-t="private" class="' + (current === 'private' ? 'active private' : '') + '">🔒 プライベート</button></div>';
}
function bindTierSeg(root, onChange) {
  const seg = $('[data-tierseg]', root);
  if (!seg) return () => {};
  let cur = $('.active', seg)?.dataset.t || 'private';
  $$('button', seg).forEach((b) => b.onclick = () => {
    cur = b.dataset.t;
    $$('button', seg).forEach((x) => { x.className = x.dataset.t === cur ? 'active ' + cur : ''; });
    onChange?.(cur);
  });
  return () => cur;
}

function todayLocal() {
  const d = new Date(); const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function startReceipt() {
  const def = state.settings.defaultTier;
  const sh = sheet(`<h2>🧾 レシート撮影</h2>
    <div class="attachments" id="rc-preview"></div>
    <div class="row">
      <label class="btn primary">📷 カメラで撮影<input type="file" accept="image/*" capture="environment" hidden id="rc-cam"></label>
      <label class="btn">🖼️ 画像をえらぶ<input type="file" accept="image/*" hidden id="rc-file"></label>
    </div>
    <div class="grid2">
      <div class="field"><label>日付</label><input type="date" id="rc-date" value="${todayLocal()}"></div>
      <div class="field"><label>金額（円）</label><input type="number" inputmode="numeric" id="rc-amount" min="0" placeholder="0"></div>
    </div>
    <div class="field"><label>店名・支払先</label><input id="rc-vendor" placeholder="例：コンビニ"></div>
    <div class="field"><label>メモ</label><input id="rc-memo" placeholder="例：会議のお茶"></div>
    <div class="field"><label>タグ</label><input id="rc-tags" placeholder="例：経費, 交通費"></div>
    <div class="field"><label>保存先</label>${tierSegHtml(def)}<span class="tier-note">経費として共有するなら ☁️ Googleドライブ、個人用なら 🔒 プライベート</span></div>
    <div class="actions"><button class="btn" type="button" id="rc-cancel">キャンセル</button><button class="btn primary" type="button" id="rc-save">保存</button></div>`);
  const getTier = bindTierSeg(sh);
  const files = [];
  const previews = [];
  const onFiles = async (fl) => {
    for (const f of fl) {
      const c = await compressImage(f);
      files.push(c);
      previews.push(URL.createObjectURL(c.blob));
    }
    $('#rc-preview', sh).innerHTML = files.map((c, i) => '<div class="att"><img src="' + previews[i] + '" alt=""><div class="sz">' + esc(formatBytes(c.blob.size)) + '</div></div>').join('');
  };
  $('#rc-cam', sh).onchange = (e) => onFiles(e.target.files);
  $('#rc-file', sh).onchange = (e) => onFiles(e.target.files);
  $('#rc-cancel', sh).onclick = closeSheet;
  $('#rc-save', sh).onclick = async () => {
    const vendor = $('#rc-vendor', sh).value.trim();
    const amount = $('#rc-amount', sh).value;
    const date = $('#rc-date', sh).value;
    const memo = $('#rc-memo', sh).value;
    const tier = getTier();
    if (!files.length && !vendor && !amount) { toast('レシートの写真か、店名・金額を入れてください'); return; }
    const note = createNote({ type: 'receipt', title: vendor ? vendor + (amount ? ' ' + formatYen(Number(amount)) : '') : '', body: memo, tags: $('#rc-tags', sh).value, tier, receipt: { date, vendor, amount } }, state.settings);
    for (const c of files) {
      const id = newId('a');
      await db.putAttachment({ id, noteId: note.id, blob: c.blob, mime: c.mime, name: c.name });
      note.attachments.push({ id, name: c.name, mime: c.mime, size: c.blob.size, width: c.width, height: c.height });
    }
    note._dirty = true;
    await db.putNote(note);
    await reloadNotes();
    closeSheet();
    renderAll();
    sync?.schedule();
    if (tier === 'private' && !(state.showPrivate && vault.unlocked)) noticePrivateHidden(note);
    else toast('🧾 レシートを保存しました（' + tierInfo(tier).label + '）');
  };
}

function showBookmarkDialog(prefill = {}) {
  const def = prefill.tier || state.settings.defaultTier;
  const sh = sheet(`<h2>🔖 URLブックマーク</h2>
    <div class="field"><label>URL</label><input type="url" id="bm-url" inputmode="url" placeholder="https://" value="${esc(prefill.url || '')}"></div>
    <div class="row"><button class="btn small" type="button" id="bm-clip">📋 クリップボードから貼りつけ</button></div>
    <div class="field"><label>タイトル</label><input id="bm-title" value="${esc(prefill.title || '')}"></div>
    <div class="field"><label>メモ</label><textarea id="bm-body" rows="3">${esc(prefill.body || '')}</textarea></div>
    <div class="field"><label>タグ</label><input id="bm-tags"></div>
    <div class="attachments" id="bm-preview"></div>
    <div class="field"><label>保存先</label>${tierSegHtml(def)}</div>
    <div class="actions"><button class="btn" type="button" id="bm-cancel">キャンセル</button><button class="btn primary" type="button" id="bm-save">保存</button></div>`);
  const getTier = bindTierSeg(sh);
  const imgs = [...(prefill.images || [])];
  const drawImgs = () => { $('#bm-preview', sh).innerHTML = imgs.map((c) => '<div class="att"><img src="' + c.url + '" alt=""><div class="sz">' + esc(formatBytes(c.blob.size)) + '</div></div>').join(''); };
  drawImgs();
  $('#bm-clip', sh).onclick = async () => {
    try { const t = await navigator.clipboard.readText(); if (t) { $('#bm-url', sh).value = t.trim(); } } catch { toast('クリップボードを読めませんでした。長押しで貼りつけてください'); }
  };
  $('#bm-cancel', sh).onclick = closeSheet;
  $('#bm-save', sh).onclick = async () => {
    let url = $('#bm-url', sh).value.trim();
    if (!url && !imgs.length) { toast('URL を入れてください'); return; }
    const input = bookmarkInput(url, { title: $('#bm-title', sh).value.trim(), body: $('#bm-body', sh).value, tags: $('#bm-tags', sh).value, tier: getTier() });
    if (url && !isValidUrl(input.url)) { toast('URL の形式を確認してください'); return; }
    if (!url) { input.url = ''; input.title = input.title || 'スクリーンショット'; }
    const note = createNote(input, state.settings);
    for (const c of imgs) {
      const id = newId('a');
      await db.putAttachment({ id, noteId: note.id, blob: c.blob, mime: c.mime, name: c.name });
      note.attachments.push({ id, name: c.name, mime: c.mime, size: c.blob.size, width: c.width, height: c.height });
    }
    note._dirty = true;
    await db.putNote(note);
    await reloadNotes();
    closeSheet();
    await openNote(note.id);
    renderSidebar();
    sync?.schedule();
    if (note.tier === 'private' && !(state.showPrivate && vault.unlocked)) noticePrivateHidden(note);
    else toast('🔖 ブックマークを保存しました');
  };
  if (prefill.sharedId) sh.dataset.shared = '1';
}

// ---------------- 共有ボタンから ----------------

async function handleShared() {
  let shares = [];
  try { shares = await db.takeShares(); } catch (e) { console.warn(e); }
  const u = new URL(location.href);
  const hadParam = u.searchParams.has('shared');
  if (hadParam) { u.searchParams.delete('shared'); history.replaceState(null, '', u.pathname + (u.search || '') + u.hash); }
  if (!shares.length) { if (hadParam) toast('共有されたデータが見つかりませんでした'); return; }
  const s = shares[shares.length - 1];
  const p = parseSharePayload(s);
  const images = [];
  for (const f of p.files || []) {
    const blob = f.blob instanceof Blob ? f.blob : new Blob([f.bytes || f.blob], { type: f.type || 'image/jpeg' });
    const c = await compressImage(new File([blob], f.name || 'shared.jpg', { type: f.type || blob.type }));
    images.push({ ...c, url: URL.createObjectURL(c.blob) });
  }
  if (p.url || images.length) {
    showBookmarkDialog({ url: p.url, title: p.title, body: p.body, images });
  } else {
    const note = await newNote('memo', { title: p.title, body: p.body });
    await persistDraft(true);
    renderList();
  }
  toast('共有された内容を受け取りました。保存先を確認して保存してください');
}

// ---------------- マップ ----------------

function loadLeaflet() {
  if (state.leafletPromise) return state.leafletPromise;
  state.leafletPromise = new Promise((resolve, reject) => {
    if (globalThis.L) { resolve(globalThis.L); return; }
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    document.head.appendChild(css);
    const s = document.createElement('script');
    s.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
    s.onload = () => resolve(globalThis.L);
    s.onerror = () => { state.leafletPromise = null; reject(new Error('地図を読みこめませんでした（オフライン？）')); };
    document.head.appendChild(s);
  });
  return state.leafletPromise;
}

async function initMap() {
  if (state.map) return state.map;
  let L;
  try { L = await loadLeaflet(); } catch (e) { $('#map').innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; return null; }
  const last = (await db.kvGet('mapView', null)) || { lat: 35.6074, lng: 139.6687, zoom: 14 }; // 初期表示：尾山台あたり
  const map = L.map('map', { zoomControl: true }).setView([last.lat, last.lng], last.zoom || 14);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, maxNativeZoom: 16, attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, and the GIS user community' }).addTo(map);
  state.markers = L.layerGroup().addTo(map);
  map.on('moveend', () => { const c = map.getCenter(); db.kvSet('mapView', { lat: c.lat, lng: c.lng, zoom: map.getZoom() }).catch(() => {}); });
  map.on('click', (e) => onMapClick(e.latlng));
  state.map = map;
  return map;
}

function pinIcon(g, temp = false) {
  const L = globalThis.L;
  return L.divIcon({
    className: '',
    html: '<div class="pin' + (temp ? ' temp' : '') + '" style="background:' + (temp ? '#333' : g.color) + '"><span>' + (temp ? '➕' : g.emoji) + '</span></div>',
    iconSize: [30, 30], iconAnchor: [15, 30], popupAnchor: [0, -28],
  });
}

let pinSeq = 0;
async function drawSavedPins() {
  const map = state.map;
  if (!map || !state.markers) return;
  const seq = ++pinSeq;
  state.markers.clearLayers();
  const L = globalThis.L;
  const places = filterPlacesByGenre(shownNotes(), state.mapGenre);
  for (const n of places) {
    const g = ginfo(n.genre);
    const m = L.marker([n.place.lat, n.place.lng], { icon: pinIcon(g), title: displayTitle(n) });
    m.bindPopup('<div class="popup"><h4>' + g.emoji + ' ' + esc(displayTitle(n)) + '</h4>'
      + (n.place.address ? '<div class="muted small">' + esc(n.place.address) + '</div>' : '')
      + (n.body ? '<div>' + esc(String(n.body).slice(0, 120)) + '</div>' : '')
      + '<div style="margin-top:4px">' + tierBadge(n.tier) + '</div>'
      + ((n.attachments || []).length ? '<img alt="" data-popthumb="' + esc(n.attachments[0].id) + '">' : '')
      + '<div class="acts"><a class="btn small primary" target="_blank" rel="noopener" href="' + googleMapsNavUrl(n.place.lat, n.place.lng) + '">🧭 Googleマップでナビ</a>'
      + '<button class="btn small" type="button" data-open-note="' + esc(n.id) + '">ノートを開く</button></div></div>', { autoPanPadding: [12, 12], maxWidth: 260 });
    m.on('popupopen', async (e) => {
      const root = e.popup.getElement();
      const img = $('[data-popthumb]', root);
      if (img) { const u = await thumbUrl(img.dataset.popthumb); if (u) img.src = u; }
      $('[data-open-note]', root)?.addEventListener('click', () => openNote(n.id));
    });
    state.markers.addLayer(m);
  }
  if (seq !== pinSeq) return;
}

function renderGenreBar() {
  const el = $('#genrebar');
  if (!el) return;
  const counts = genreCounts(shownNotes());
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  el.innerHTML = '<button type="button" class="chip' + (state.mapGenre === 'all' ? ' active' : '') + '" data-mg="all">すべて ' + total + '</button>'
    + genres().map((g) => '<button type="button" class="chip' + (state.mapGenre === g.id ? ' active' : '') + '" data-mg="' + g.id + '" style="' + (state.mapGenre === g.id ? 'background:' + g.color + ';border-color:' + g.color : '') + '">' + g.emoji + ' ' + esc(g.label) + ' ' + (counts[g.id] || 0) + '</button>').join('')
    + '<button type="button" class="chip" data-mg="__add">＋ ジャンル</button>';
  $$('[data-mg]', el).forEach((b) => b.onclick = () => {
    if (b.dataset.mg === '__add') { addGenrePrompt(); return; }
    state.mapGenre = b.dataset.mg; renderGenreBar(); drawSavedPins();
  });
}

function addGenrePrompt() {
  const label = prompt('追加するジャンル名（例：病院、ジム）');
  if (!label || !label.trim()) return;
  const emoji = (prompt('アイコンの絵文字（1つ）', '📍') || '📍').trim() || '📍';
  const id = slugGenre(label.trim());
  if (genres().some((g) => g.id === id)) { toast('同じジャンルがあります'); return; }
  state.settings.customGenres = [...(state.settings.customGenres || []), { id, label: label.trim(), emoji }];
  saveSettings().then(() => { renderGenreBar(); renderSidebar(); if (state.view === 'settings') renderSettings(); });
}

function locateMe(thenNearby = false) {
  if (!navigator.geolocation) { toast('この端末では位置情報が使えません'); return; }
  toast('現在地を取得しています…');
  navigator.geolocation.getCurrentPosition(async (pos) => {
    await initMap();
    const { latitude: lat, longitude: lng } = pos.coords;
    state.here = { lat, lng };
    const L = globalThis.L;
    if (state.hereMarker) state.hereMarker.remove();
    state.hereMarker = L.circleMarker([lat, lng], { radius: 8, color: '#fff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1 }).addTo(state.map);
    state.map.setView([lat, lng], 16);
    if (thenNearby) searchNearby();
  }, (err) => toast('現在地を取得できませんでした（' + (err.message || err.code) + '）'), { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
}

function mapCenter() {
  if (state.map) { const c = state.map.getCenter(); return { lat: c.lat, lng: c.lng }; }
  return state.here || { lat: 35.6074, lng: 139.6687 };
}

async function searchPlaces(q) {
  q = String(q || '').trim();
  if (!q) return;
  await initMap();
  showResults('<div class="rhead"><span>検索中…</span></div>');
  const c = state.here || mapCenter();
  try {
    const res = await fetch(nominatimSearchUrl(q, { lat: c.lat, lng: c.lng }), { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('検索サービスが応答しません（' + res.status + '）');
    const items = normalizeNominatim(await res.json(), state.here || c);
    showSearchResults(items, '「' + q + '」の検索結果');
  } catch (e) { showResults('<div class="rhead"><span>検索できませんでした</span><button class="btn small" type="button" id="res-close">閉じる</button></div><div class="small muted" style="padding:6px 8px">' + esc(e.message) + '</div>'); $('#res-close').onclick = hideResults; }
}

async function searchNearby(kind = 'all') {
  await initMap();
  const c = state.here || mapCenter();
  showResults('<div class="rhead"><span>近くのお店を探しています…</span></div>');
  try {
    const res = await fetch(OVERPASS_URL, { method: 'POST', body: 'data=' + encodeURIComponent(overpassNearbyQuery(c.lat, c.lng, 700, kind)), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    if (!res.ok) throw new Error('Overpass ' + res.status);
    const items = normalizeOverpass(await res.json(), c);
    showSearchResults(items, '近くのお店・スポット');
  } catch (e) {
    // Overpass がだめなら Nominatim で近くを探す
    try {
      const res = await fetch(nominatimSearchUrl(kind === 'cafe' ? 'カフェ' : kind === 'shop' ? '店' : 'レストラン', { lat: c.lat, lng: c.lng, limit: 20 }));
      const items = normalizeNominatim(await res.json(), c).sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
      showSearchResults(items, '近くのお店・スポット');
    } catch (e2) { showResults('<div class="rhead"><span>近くのお店を探せませんでした</span><button class="btn small" type="button" id="res-close">閉じる</button></div>'); $('#res-close').onclick = hideResults; }
  }
}

let resultMarkers = null;
function showResults(html) { const el = $('#results'); el.innerHTML = html; el.classList.remove('hidden'); }
function hideResults() {
  $('#results').classList.add('hidden');
  if (resultMarkers) { resultMarkers.remove(); resultMarkers = null; }
}

function showSearchResults(items, title) {
  const L = globalThis.L;
  if (resultMarkers) resultMarkers.remove();
  resultMarkers = L.layerGroup().addTo(state.map);
  if (!items.length) {
    showResults('<div class="rhead"><span>' + esc(title) + '：見つかりませんでした</span><button class="btn small" type="button" id="res-close">閉じる</button></div>');
    $('#res-close').onclick = hideResults;
    return;
  }
  showResults('<div class="rhead"><span>' + esc(title) + '（' + items.length + '件）</span><button class="btn small" type="button" id="res-close">閉じる</button></div>'
    + items.map((r, i) => {
      const g = ginfo(r.genre);
      return '<div class="result" data-ri="' + i + '"><span style="font-size:22px">' + g.emoji + '</span>'
        + '<div><div class="nm">' + esc(r.name) + '</div><div class="ad">' + esc([r.distance != null ? formatDistance(r.distance) : '', r.address].filter(Boolean).join(' ・ ')) + '</div></div>'
        + '<button class="btn small primary" type="button" data-save="' + i + '">保存</button></div>';
    }).join(''));
  $('#res-close').onclick = hideResults;
  const bounds = [];
  items.forEach((r, i) => {
    bounds.push([r.lat, r.lng]);
    const m = L.circleMarker([r.lat, r.lng], { radius: 7, color: ginfo(r.genre).color, fillOpacity: .8 }).addTo(resultMarkers);
    m.on('click', () => showSavePlaceSheet(r));
  });
  if (bounds.length) state.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 17 });
  $$('[data-save]').forEach((b) => b.onclick = (e) => { e.stopPropagation(); showSavePlaceSheet(items[Number(b.dataset.save)]); });
  $$('.result').forEach((row) => row.onclick = () => { const r = items[Number(row.dataset.ri)]; state.map.setView([r.lat, r.lng], 17); });
}

async function onMapClick(latlng) {
  if (state.pinForNoteId) {
    const id = state.pinForNoteId;
    state.pinForNoteId = null; state.pinMode = false; $('#hint-tap').classList.add('hidden');
    const n = state.notes.find((x) => x.id === id);
    if (n) {
      const addr = await reverseAddress(latlng.lat, latlng.lng);
      const upd = { ...n, place: { ...(n.place || {}), lat: roundCoord(latlng.lat), lng: roundCoord(latlng.lng), address: n.place?.address || addr }, updatedAt: Date.now(), _dirty: true };
      await db.putNote(upd);
      await reloadNotes();
      await openNote(id);
      sync?.schedule();
    }
    return;
  }
  if (!state.pinMode) return;
  state.pinMode = false;
  $('#hint-tap').classList.add('hidden');
  $('#pin-btn').classList.remove('primary');
  if (state.tempMarker) state.tempMarker.remove();
  state.tempMarker = globalThis.L.marker([latlng.lat, latlng.lng], { icon: pinIcon(null, true) }).addTo(state.map);
  const addr = await reverseAddress(latlng.lat, latlng.lng);
  showSavePlaceSheet({ name: '', address: addr, lat: latlng.lat, lng: latlng.lng, genre: 'other' }, true);
}

async function reverseAddress(lat, lng) {
  try {
    const res = await fetch(nominatimReverseUrl(lat, lng));
    if (!res.ok) return '';
    const j = await res.json();
    return String(j.display_name || '').replace(/,\s*日本$/, '');
  } catch { return ''; }
}

function showSavePlaceSheet(r, manual = false) {
  const def = state.settings.defaultTier;
  const sh = sheet(`<h2>📍 場所を保存</h2>
    <div class="field"><label>名前</label><input id="pl-name" value="${esc(r.name || '')}" placeholder="${manual ? 'この場所の名前' : ''}"></div>
    <div class="field"><label>住所</label><input id="pl-address" value="${esc(r.address || '')}"></div>
    <div class="grid2">
      <div class="field"><label>ジャンル</label><select id="pl-genre">${genres().map((g) => '<option value="' + g.id + '"' + ((r.genre || 'other') === g.id ? ' selected' : '') + '>' + g.emoji + ' ' + esc(g.label) + '</option>').join('')}</select></div>
      <div class="field"><label>座標</label><input value="${roundCoord(r.lat)}, ${roundCoord(r.lng)}" readonly></div>
    </div>
    <div class="field"><label>メモ</label><textarea id="pl-memo" rows="3" placeholder="感想・おすすめメニューなど"></textarea></div>
    <div class="field"><label>写真</label><div class="row"><label class="btn small">📷 撮影<input type="file" accept="image/*" capture="environment" hidden id="pl-cam"></label><label class="btn small">🖼️ 画像をえらぶ<input type="file" accept="image/*" multiple hidden id="pl-file"></label></div><div class="attachments" id="pl-preview"></div></div>
    <div class="field"><label>タグ</label><input id="pl-tags"></div>
    <div class="field"><label>保存先</label>${tierSegHtml(def)}</div>
    <div class="actions"><a class="btn" target="_blank" rel="noopener" href="${googleMapsNavUrl(r.lat, r.lng)}">🧭 Googleマップでナビ</a><button class="btn" type="button" id="pl-cancel">キャンセル</button><button class="btn primary" type="button" id="pl-save">保存</button></div>`);
  const getTier = bindTierSeg(sh);
  const imgs = [];
  const onFiles = async (fl) => {
    for (const f of fl) { const c = await compressImage(f); imgs.push({ ...c, url: URL.createObjectURL(c.blob) }); }
    $('#pl-preview', sh).innerHTML = imgs.map((c) => '<div class="att"><img src="' + c.url + '" alt=""></div>').join('');
  };
  $('#pl-cam', sh).onchange = (e) => onFiles(e.target.files);
  $('#pl-file', sh).onchange = (e) => onFiles(e.target.files);
  $('#pl-cancel', sh).onclick = () => { closeSheet(); if (state.tempMarker) { state.tempMarker.remove(); state.tempMarker = null; } };
  $('#pl-save', sh).onclick = async () => {
    const name = $('#pl-name', sh).value.trim();
    const input = placeNoteInput({ ...r, name: name || r.name || '名前のない場所', address: $('#pl-address', sh).value.trim() }, { genre: $('#pl-genre', sh).value, memo: $('#pl-memo', sh).value, tier: getTier() });
    input.tags = $('#pl-tags', sh).value;
    const note = createNote(input, state.settings);
    for (const c of imgs) {
      const id = newId('a');
      await db.putAttachment({ id, noteId: note.id, blob: c.blob, mime: c.mime, name: c.name });
      note.attachments.push({ id, name: c.name, mime: c.mime, size: c.blob.size, width: c.width, height: c.height });
    }
    note._dirty = true;
    await db.putNote(note);
    await reloadNotes();
    closeSheet();
    if (state.tempMarker) { state.tempMarker.remove(); state.tempMarker = null; }
    hideResults();
    renderGenreBar(); drawSavedPins(); renderSidebar();
    sync?.schedule();
    if (note.tier === 'private' && !(state.showPrivate && vault.unlocked)) noticePrivateHidden(note);
    else toast('📍 ' + displayTitle(note) + ' を保存しました（' + tierInfo(note.tier).label + '）');
  };
  if (manual) setTimeout(() => $('#pl-name', sh).focus(), 50);
}


// ---------------- プライベート表示のチェック ----------------

function syncPrivateToggles() {
  const on = state.showPrivate && vault.unlocked;
  $$('.show-private').forEach((cb) => { cb.checked = on; });
  $$('.priv-toggle').forEach((l) => l.classList.toggle('on', on));
  document.body.classList.toggle('private-shown', on);
}

async function setShowPrivate(on) {
  if (on && !vault.unlocked) {
    state.showPrivate = true; // 解除できたら表示する
    syncPrivateToggles();
    showLock();
    return;
  }
  state.showPrivate = !!on;
  if (!state.showPrivate) {
    if (state.tier === 'private') state.tier = 'all';
    if (state.draft?.tier === 'private') { await flushSave(); state.draft = null; state.selectedId = null; $('.main').classList.remove('show-detail'); }
  }
  syncPrivateToggles();
  renderAll();
}

// ---------------- 音声入力 ----------------

let editorDictation = null;
let dictBase = null; // 認識中の挿入位置
let voiceMemoActive = false;

function setMicState(on) {
  const b = $('#mic-btn');
  if (b) { b.classList.toggle('recording', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); b.textContent = on ? '⏹ 停止' : '🎙️ 音声入力'; }
  $('#voice-status')?.classList.toggle('hidden', !on);
  $$('.dock-btn.mic').forEach((x) => x.classList.toggle('recording', on && voiceMemoActive));
}

function ensureSpeech() {
  if (!isSpeechSupported()) {
    toast('このブラウザは音声入力に対応していません。Android の Chrome か、PC の Chrome / Edge をお使いください');
    return false;
  }
  return true;
}

function toggleEditorDictation() {
  if (editorDictation?.listening) { stopEditorDictation(); return; }
  if (!ensureSpeech() || !state.draft) return;
  const ta = $('#f-body');
  const d = state.draft;
  dictBase = { start: ta ? ta.selectionStart : null, end: ta ? ta.selectionEnd : null };
  editorDictation = new Dictation({
    onStart: () => setMicState(true),
    onInterim: (t) => { const el = $('#voice-interim'); if (el) el.textContent = t || ''; },
    onFinal: (t) => {
      if (!state.draft || state.draft !== d) return;
      const r = insertText(d.body, t, dictBase.start, dictBase.end);
      d.body = r.text;
      dictBase = { start: r.caret, end: r.caret };
      const box = $('#f-body');
      if (box) { box.value = d.body; box.setSelectionRange(r.caret, r.caret); autosize(box); }
      scheduleSave();
    },
    onError: (msg) => { if (msg) toast(msg); },
    onEnd: () => {
      setMicState(false); editorDictation = null; voiceMemoActive = false;
      $$('.dock-btn.mic').forEach((x) => x.classList.remove('recording'));
      persistDraft().then(() => { renderList(); renderSidebar(); });
    },
  });
  editorDictation.start();
  setMicState(true);
}

function stopEditorDictation() {
  if (editorDictation) { editorDictation.stop(); }
  setMicState(false);
}

// 下のドック・サイドバーの「音声」：新しいメモを作ってすぐ聞き取りを始める
async function startVoiceMemo() {
  if (!ensureSpeech()) return;
  await newNote('memo');
  voiceMemoActive = true;
  const ta = $('#f-body');
  if (ta) ta.setSelectionRange(ta.value.length, ta.value.length);
  toggleEditorDictation();
  if (!editorDictation) voiceMemoActive = false;
}

// ---------------- ロック ----------------

function lockNow() {
  flushSave().then(() => {
    vault.lock();
    state.showPrivate = false;
    if (state.draft?.tier === 'private') closeDetail();
    syncPrivateToggles();
    renderAll();
    showLock();
  });
}

function showLock() {
  if ($('.lockscreen')) return;
  const pass = vault.mode === 'passphrase';
  const el = document.createElement('div');
  el.className = 'lockscreen';
  el.innerHTML = '<div class="lockcard"><div class="big">🔒</div><h2>プライベートはロック中</h2>'
    + (pass ? '<p class="small muted">合言葉を入れてロックを解除してください</p><input class="input" type="password" id="lock-pass" autocomplete="current-password" placeholder="合言葉"><p class="small" id="lock-err" style="color:var(--danger)"></p><div class="row" style="justify-content:center"><button class="btn" type="button" id="lock-skip">通常ノートだけ見る</button><button class="btn primary" type="button" id="lock-open">解除</button></div>'
      : '<p class="small muted">この端末の鍵で保護されています</p><div class="row" style="justify-content:center"><button class="btn" type="button" id="lock-skip">通常ノートだけ見る</button><button class="btn primary" type="button" id="lock-open">解除</button></div>')
    + '</div>';
  document.body.appendChild(el);
  const open = async () => {
    try {
      await vault.unlock(pass ? $('#lock-pass', el).value : '');
      el.remove();
      syncPrivateToggles();
      renderAll();
      sync?.schedule();
    } catch (e) { const er = $('#lock-err', el); if (er) er.textContent = e.message; }
  };
  $('#lock-open', el).onclick = open;
  $('#lock-pass', el)?.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
  $('#lock-skip', el).onclick = () => { state.showPrivate = false; el.remove(); syncPrivateToggles(); renderAll(); };
  setTimeout(() => $('#lock-pass', el)?.focus(), 50);
}

// ---------------- 設定 ----------------

function renderSettings() {
  const el = $('#settingspane');
  if (!el) return;
  const fbCfg = getFirebaseConfig();
  const fbOk = isFirebaseConfigured(fbCfg);
  const drId = getDriveClientId();
  const drOk = isDriveConfigured(drId);
  const privOn = state.showPrivate && vault.unlocked;
  const live = shownNotes().filter((n) => !n.deleted);
  const priv = live.filter((n) => n.tier === 'private').length;
  el.innerHTML = '<div class="settings-inner">'
    + '<div class="panel"><h2>⚙️ 設定</h2><p class="small muted">ノート ' + live.length + '件（☁️ Googleドライブ ' + (live.length - priv) + '件' + (privOn ? ' ・ 🔒 プライベート ' + priv + '件' : '') + '）</p>'
    + '<div class="field"><label>プライベートの表示</label><label class="priv-toggle inline"><input type="checkbox" class="show-private"' + (state.showPrivate ? ' checked' : '') + '><span class="box"></span><span>プライベート表示</span></label>'
    + '<span class="tier-note">チェックを入れると、プライベートのノートとマップのピンを表示します。アプリを開いたときはいつも OFF です。</span></div>'
    + '<div class="field"><label>新しいノートの保存先（デフォルト）</label><div class="seg" id="def-tier">'
    + '<button type="button" data-t="drive" class="' + (state.settings.defaultTier === 'drive' ? 'active drive' : '') + '">☁️ 通常（Googleドライブ）</button>'
    + '<button type="button" data-t="private" class="' + (state.settings.defaultTier === 'private' ? 'active private' : '') + '">🔒 プライベート（暗号化）</button></div>'
    + '<span class="tier-note">初期値はプライベートです。ノートごとにあとから変更できます。</span></div></div>'

    + '<div class="panel"><h2>🔐 暗号化とロック</h2>'
    + '<div class="kv"><span>方式</span><b>' + (vault.mode === 'passphrase' ? '合言葉（PBKDF2 → AES-GCM 256）' : 'この端末の鍵（AES-GCM 256）') + '</b></div>'
    + '<div class="kv"><span>状態</span><b>' + (vault.unlocked ? '🔓 解除中' : '🔒 ロック中') + '</b></div>'
    + '<p class="small muted">プライベートのノートと画像は、クラウドに送る前にこの端末で暗号化します。合言葉と鍵は端末の外に出ません。</p>'
    + '<div class="row">'
    + (vault.unlocked ? '<button class="btn small" type="button" id="st-lock">🔒 ロックする</button>' : '<button class="btn small" type="button" id="st-unlock">🔓 ロック解除</button>')
    + (vault.mode === 'device'
      ? '<button class="btn small" type="button" id="st-setpass">合言葉を設定する</button><button class="btn small" type="button" id="st-export">🔑 鍵をバックアップ</button><button class="btn small" type="button" id="st-import">📥 鍵を読みこむ</button>'
      : '<button class="btn small" type="button" id="st-setpass">合言葉を変更する</button><button class="btn small" type="button" id="st-device">端末の鍵にもどす</button>')
    + '</div>'
    + (vault.mode === 'device' ? '<label class="row small"><input type="checkbox" id="st-lockstart"' + (vault.lockOnStart ? ' checked' : '') + '> アプリを開いたときにロックしておく（ほかの人に見られたくないとき）</label>' : '<p class="small muted">別の端末で見るときは、同じ合言葉を入れてください。</p>')
    + '</div>'

    + '<div class="panel"><h2>☁️ Google ログインと同期</h2>'
    + '<div class="kv"><span>Firebase（ログイン・プライベートの同期）</span><b>' + (fbOk ? '設定ずみ' : '未設定') + '</b></div>'
    + '<div class="kv"><span>Google ログイン</span><b>' + (state.user ? esc(state.user.email || state.user.displayName || 'ログイン中') : '未ログイン') + '</b></div>'
    + '<div class="kv"><span>Google ドライブ（通常ノート）</span><b>' + (drOk ? (drive.connected ? '接続中' : '設定ずみ・未接続') : '未設定') + '</b></div>'
    + '<div class="kv"><span>同期の状態</span><b id="sync-state">' + esc(state.syncMsg || (fbOk || drOk ? '待機中' : 'ローカルモード（この端末に保存）')) + '</b></div>'
    + '<div class="row">'
    + (fbOk ? (state.user ? '<button class="btn small" type="button" id="st-signout">ログアウト</button>' : '<button class="btn small primary" type="button" id="st-signin">Google でログイン</button>') : '')
    + (drOk ? (drive.connected ? '<button class="btn small" type="button" id="st-drivedisc">ドライブとの接続を切る</button>' : '<button class="btn small" type="button" id="st-driveconn">Google ドライブに接続</button>') : '')
    + ((fbOk && state.user) || drive.connected ? '<button class="btn small" type="button" id="st-sync">今すぐ同期</button>' : '')
    + '</div>'
    + (!fbOk && !drOk ? '<p class="small muted">いまはローカルモードです。ノートはこの端末の中に保存され、暗号化も使えます。複数の端末で使うには、下の設定を入れてください。</p>' : '')
    + '<h3>Firebase の設定を貼りつけ</h3>'
    + '<textarea class="input" id="st-fbcfg" rows="5" placeholder="Firebase コンソールの firebaseConfig（{ apiKey: ..., projectId: ... }）を貼りつけ">' + (fbOk ? esc(JSON.stringify(fbCfg, null, 2)) : '') + '</textarea>'
    + '<h3>Google ドライブの OAuth クライアント ID</h3>'
    + '<input class="input" id="st-driveid" placeholder="xxxxxxxx.apps.googleusercontent.com" value="' + (drOk ? esc(drId) : '') + '">'
    + '<div class="row"><button class="btn small primary" type="button" id="st-savecfg">設定を保存</button><button class="btn small" type="button" id="st-clearcfg">設定を消してローカルモードにもどす</button></div>'
    + '<p class="small">手順は <a href="docs/SETUP.md" target="_blank" rel="noopener">docs/SETUP.md</a> を見てください。貼りつけた設定はこの端末の中にだけ保存されます。</p>'
    + '</div>'

    + '<div class="panel"><h2>🏷️ マップのジャンル</h2><div class="row">'
    + genres().map((g) => '<span class="chip" style="border-color:' + g.color + '">' + g.emoji + ' ' + esc(g.label) + (g.custom ? ' <a href="#" data-delgenre="' + g.id + '" aria-label="削除">✕</a>' : '') + '</span>').join('')
    + '</div><div class="row"><button class="btn small" type="button" id="st-addgenre">＋ ジャンルを追加</button></div></div>'

    + '<div class="panel"><h2>📲 スマホの共有ボタンから保存</h2>'
    + '<p class="small">ホーム画面に追加（インストール）したあと、Android の共有メニューに「ノート」が出ます。ブラウザやスクショ画面から共有すると、URL や画像をこのアプリで受け取れます。PC では Ctrl+V で画像を貼りつけられます。</p></div>'

    + '<div class="panel"><h2>💾 バックアップ（この端末）</h2>'
    + '<div class="row"><button class="btn small" type="button" id="st-expjson">ノートを書き出す（JSON）</button><label class="btn small">読みこむ（JSON）<input type="file" accept="application/json,.json" hidden id="st-impjson"></label></div>'
    + '<p class="small muted">書き出したファイルにはノートの中身がそのまま入ります。大切に保管してください。</p>'
    + '<div class="row"><button class="btn small danger" type="button" id="st-wipe">この端末のノートをすべて消す</button></div></div>'

    + '<div class="panel"><h2>ℹ️ このアプリについて</h2><p class="small muted">個人用ノートアプリ（PWA）。データはこの端末の IndexedDB に保存され、リポジトリには入りません。地図は OpenStreetMap / Leaflet を使っています。</p></div>'
    + '</div>';

  $$('.show-private', el).forEach((cb) => cb.addEventListener('change', () => setShowPrivate(cb.checked)));
  $$('#def-tier button', el).forEach((b) => b.onclick = async () => { state.settings.defaultTier = b.dataset.t; await saveSettings(); renderSettings(); toast('デフォルトの保存先を ' + tierInfo(b.dataset.t).long + ' にしました'); });
  $('#st-lock', el)?.addEventListener('click', () => { if (vault.mode === 'device' && !vault.lockOnStart) { vault.setLockOnStart(true); } lockNow(); });
  $('#st-unlock', el)?.addEventListener('click', showLock);
  $('#st-lockstart', el)?.addEventListener('change', async (e) => { await vault.setLockOnStart(e.target.checked); });
  $('#st-setpass', el)?.addEventListener('click', setPassphraseDialog);
  $('#st-export', el)?.addEventListener('click', exportKeyDialog);
  $('#st-import', el)?.addEventListener('click', importKeyDialog);
  $('#st-device', el)?.addEventListener('click', async () => {
    if (!vault.unlocked) { toast('先にロックを解除してください'); return; }
    if (!confirm('合言葉をやめて、この端末の鍵で暗号化するようにします。よろしいですか？')) return;
    await vault.useDeviceKey();
    await sync?.markPrivateDirty(); sync?.schedule();
    renderSettings(); toast('端末の鍵にもどしました。鍵のバックアップを取っておいてください');
  });
  $('#st-signin', el)?.addEventListener('click', async () => { try { await signInGoogle(); } catch (e) { toast('ログインできませんでした：' + e.message); } });
  $('#st-signout', el)?.addEventListener('click', async () => { try { await signOutCloud(); toast('ログアウトしました'); } catch (e) { toast(e.message); } });
  $('#st-driveconn', el)?.addEventListener('click', async () => { try { await drive.connect(); toast('Google ドライブに接続しました'); renderSettings(); renderModeChip(); sync?.sync().then(() => reloadNotes().then(renderAll)); } catch (e) { toast(e.message); } });
  $('#st-drivedisc', el)?.addEventListener('click', () => { drive.disconnect(); renderSettings(); renderModeChip(); });
  $('#st-sync', el)?.addEventListener('click', async () => { await sync?.sync(); await reloadNotes(); renderAll(); });
  $('#st-savecfg', el)?.addEventListener('click', async () => {
    try {
      const txt = $('#st-fbcfg', el).value.trim();
      if (txt) { const cfg = parseFirebaseConfigText(txt); if (!isFirebaseConfigured(cfg)) throw new Error('Firebase の設定に apiKey / projectId / appId が必要です'); setFirebaseConfig(cfg); }
      const did = $('#st-driveid', el).value.trim();
      if (did) { if (!isDriveConfigured(did)) throw new Error('クライアント ID は …apps.googleusercontent.com の形です'); setDriveClientId(did); }
      toast('設定を保存しました。再読みこみします');
      setTimeout(() => location.reload(), 800);
    } catch (e) { toast(e.message); }
  });
  $('#st-clearcfg', el)?.addEventListener('click', () => { if (!confirm('この端末に貼りつけたクラウド設定を消しますか？（ノートは消えません）')) return; setFirebaseConfig(null); setDriveClientId(null); location.reload(); });
  $('#st-addgenre', el)?.addEventListener('click', addGenrePrompt);
  $$('[data-delgenre]', el).forEach((a) => a.onclick = async (e) => {
    e.preventDefault();
    state.settings.customGenres = (state.settings.customGenres || []).filter((g) => (g.id || slugGenre(g.label)) !== a.dataset.delgenre);
    await saveSettings(); renderSettings();
  });
  $('#st-expjson', el)?.addEventListener('click', exportJson);
  $('#st-impjson', el)?.addEventListener('change', (e) => importJson(e.target.files[0]));
  $('#st-wipe', el)?.addEventListener('click', async () => {
    if (!confirm('この端末のノート・画像・設定をすべて消します。クラウドにあるものは消えません。よろしいですか？')) return;
    if (!confirm('本当に消しますか？')) return;
    await db.clearAll();
    location.reload();
  });
}

function setPassphraseDialog() {
  if (!vault.unlocked) { toast('先にロックを解除してください'); return; }
  const sh = sheet('<h2>🔑 合言葉' + (vault.mode === 'passphrase' ? 'を変更' : 'を設定') + '</h2>'
    + '<p class="small muted">合言葉から鍵をつくります（PBKDF2）。合言葉は保存されません。忘れるとプライベートのノートを復号できなくなるので、必ず控えてください。</p>'
    + '<div class="field"><label>合言葉（4文字以上）</label><input type="password" id="pp-1" autocomplete="new-password"></div>'
    + '<div class="field"><label>もう一度</label><input type="password" id="pp-2" autocomplete="new-password"></div>'
    + '<div class="actions"><button class="btn" type="button" id="pp-cancel">キャンセル</button><button class="btn primary" type="button" id="pp-ok">設定する</button></div>');
  $('#pp-cancel', sh).onclick = closeSheet;
  $('#pp-ok', sh).onclick = async () => {
    const a = $('#pp-1', sh).value, b = $('#pp-2', sh).value;
    if (a !== b) { toast('合言葉が一致しません'); return; }
    try {
      await vault.setPassphrase(a);
      await sync?.markPrivateDirty(); sync?.schedule();
      closeSheet(); renderSettings(); renderModeChip();
      toast('合言葉を設定しました');
    } catch (e) { toast(e.message); }
  };
}

function downloadText(text, filename, type = 'application/json') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function exportKeyDialog() {
  if (!vault.unlocked) { toast('先にロックを解除してください'); return; }
  const sh = sheet('<h2>🔑 鍵のバックアップ</h2>'
    + '<p class="small muted">別の端末でプライベートのノートを読むために使います。バックアップ合言葉を入れると、書き出すファイル自体も暗号化されます（おすすめ）。</p>'
    + '<div class="field"><label>バックアップ合言葉（任意）</label><input type="password" id="kb-pass" autocomplete="new-password"></div>'
    + '<textarea class="input" id="kb-text" rows="5" readonly placeholder="ここにバックアップが表示されます"></textarea>'
    + '<div class="actions"><button class="btn" type="button" id="kb-close">閉じる</button><button class="btn" type="button" id="kb-copy">コピー</button><button class="btn" type="button" id="kb-dl">ファイルに保存</button><button class="btn primary" type="button" id="kb-make">バックアップを作る</button></div>');
  $('#kb-close', sh).onclick = closeSheet;
  $('#kb-make', sh).onclick = async () => { try { $('#kb-text', sh).value = await vault.exportBackup($('#kb-pass', sh).value); } catch (e) { toast(e.message); } };
  $('#kb-copy', sh).onclick = async () => { const t = $('#kb-text', sh).value; if (!t) return; try { await navigator.clipboard.writeText(t); toast('コピーしました'); } catch { $('#kb-text', sh).select(); } };
  $('#kb-dl', sh).onclick = () => { const t = $('#kb-text', sh).value; if (t) downloadText(t, 'note-app-key-backup.json'); };
}

function importKeyDialog() {
  const sh = sheet('<h2>📥 鍵のバックアップを読みこむ</h2>'
    + '<p class="small muted">この端末の鍵を、バックアップの鍵に置きかえます。この端末で前の鍵で暗号化したプライベートのノートは読めなくなることがあります。</p>'
    + '<div class="field"><label>バックアップの内容</label><textarea class="input" id="ki-text" rows="5"></textarea></div>'
    + '<div class="field"><label>ファイルから</label><input type="file" id="ki-file" accept="application/json,.json,text/plain"></div>'
    + '<div class="field"><label>バックアップ合言葉（設定した場合）</label><input type="password" id="ki-pass"></div>'
    + '<div class="actions"><button class="btn" type="button" id="ki-cancel">キャンセル</button><button class="btn primary" type="button" id="ki-ok">読みこむ</button></div>');
  $('#ki-cancel', sh).onclick = closeSheet;
  $('#ki-file', sh).onchange = async (e) => { const f = e.target.files[0]; if (f) $('#ki-text', sh).value = await f.text(); };
  $('#ki-ok', sh).onclick = async () => {
    const t = $('#ki-text', sh).value;
    try {
      if (isProtectedBackup(t) && !$('#ki-pass', sh).value) { toast('バックアップ合言葉を入れてください'); return; }
      await vault.importBackup(t, $('#ki-pass', sh).value);
      closeSheet();
      await sync?.sync();
      await reloadNotes(); renderAll();
      toast('鍵を読みこみました');
    } catch (e) { toast('読みこめませんでした：' + e.message); }
  };
}

async function exportJson() {
  const notes = await db.getAllNotes();
  const atts = [];
  for (const a of await db.allAttachments()) {
    const bytes = new Uint8Array(await a.blob.arrayBuffer());
    let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    atts.push({ id: a.id, noteId: a.noteId, mime: a.mime, name: a.name, data: btoa(s) });
  }
  downloadText(JSON.stringify({ app: 'note-app', v: 1, exportedAt: new Date().toISOString(), notes, attachments: atts, settings: state.settings }, null, 1), 'note-app-backup-' + todayLocal() + '.json');
}

async function importJson(file) {
  if (!file) return;
  try {
    const j = JSON.parse(await file.text());
    if (j.app !== 'note-app' || !Array.isArray(j.notes)) throw new Error('このアプリのバックアップではありません');
    for (const n of j.notes) await db.putNote({ ...n, _dirty: true });
    for (const a of j.attachments || []) {
      const bin = atob(a.data); const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      await db.putAttachment({ id: a.id, noteId: a.noteId, mime: a.mime, name: a.name, blob: new Blob([u8], { type: a.mime || 'image/jpeg' }) });
    }
    await reloadNotes(); renderAll(); sync?.schedule();
    toast(j.notes.length + '件のノートを読みこみました');
  } catch (e) { toast('読みこめませんでした：' + e.message); }
}

// ---------------- クラウド ----------------

async function initCloud() {
  sync = new SyncEngine({
    db, vault, drive,
    getCloud: () => state.cloud,
    onStatus: (s) => { state.syncMsg = s.message + (s.error ? '：' + s.error : ''); const x = $('#sync-state'); if (x) x.textContent = state.syncMsg; },
  });
  if (cloudConfigured()) {
    try {
      await loadFirebase();
      await watchAuth((user) => {
        state.user = user || null;
        state.cloud = user ? new CloudStore(user.uid) : null;
        renderModeChip();
        if (state.view === 'settings') renderSettings();
        if (user) sync.sync().then(() => reloadNotes().then(renderAll));
      });
    } catch (e) {
      console.warn('Firebase を初期化できませんでした。ローカルモードで続けます', e);
    }
  }
  if (drive.connected) sync.sync().then(() => reloadNotes().then(renderAll));
  window.addEventListener('online', () => sync.schedule(500));
}

// ---------------- 起動 ----------------

async function boot() {
  renderShell();
  try {
    await db.open();
    await loadSettings();
    await vault.init();
    await reloadNotes();
  } catch (e) {
    console.error(e);
    toast('端末の保存領域を開けませんでした：' + e.message);
  }
  renderAll();
  setView('notes');
  if (!vault.unlocked) showLock();

  // 画像の貼りつけ（Ctrl+V / 長押し→貼り付け）
  document.addEventListener('paste', async (e) => {
    const imgs = imagesFromClipboard(e.clipboardData);
    if (!imgs.length) return;
    e.preventDefault();
    if (!state.draft || state.view !== 'notes') await newNote('memo', { title: 'スクリーンショット' });
    closeSheet();
    await addImageFiles(imgs);
    toast('画像を貼りつけました');
  });

  window.addEventListener('beforeunload', () => { if (state.draft) persistDraft(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'shared') handleShared(); });
  }
  await handleShared();
  const params = new URLSearchParams(location.search);
  if (params.get('new') === 'memo') { history.replaceState(null, '', location.pathname); await newNote('memo'); }
  if (params.get('action') === 'receipt') { history.replaceState(null, '', location.pathname); startReceipt(); }
  initCloud();
}

boot();
