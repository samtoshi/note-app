// ノートアプリ本体（画面と操作）
import { NoteDB } from './db.js';
import {
  NOTE_TYPES, TIERS, DEFAULT_SETTINGS, createNote, updateNote, softDelete, filterNotes, sortNotes, allTags,
  displayTitle, parseTags, typeInfo, applyPrivateVisibility, tierInfo, formatYen, formatDate, newId, countBy,
  normalizeCategory, getCustomCategories, addCustomCategory, categoryList, selectableCategories, privateOnlyCategories, UNCATEGORIZED,
} from './notes.js';
import { Vault } from './vault.js';
import { isProtectedBackup } from './crypto.js';
import { compressImage, formatBytes } from './images.js';
import {
  allGenres, genreInfo, filterPlacesByGenre, genreCounts, googleMapsNavUrl, overpassNearbyQuery, OVERPASS_URL,
  nominatimSearchUrl, nominatimReverseUrl, normalizeNominatim, normalizeOverpass, placeNoteInput, formatDistance,
  haversine, isValidCoord, roundCoord, slugGenre, guessGenre, pinDraftInput, withPinComment, suggestPlaceName,
} from './map.js';
import { externalLinkAttrs, extractUrls } from './links.js';
import { parseEnex, stripMediaMarks, enexNoteType, resolveImportCategory } from './enex.js';
import {
  resolveMapEngine, fallbackEngine, loadGoogleMaps,
  DARK_GOOGLE_STYLE, normalizeGooglePlaces, googleTextSearch, googleNearbySearch, googleReverseGeocode,
} from './gmaps.js';
import { parseGoogleMapsShare, resolveMapsSharePlace } from './maps-share.js';
import { parseSharePayload, bookmarkInput, isValidUrl, imagesFromClipboard, hostOf } from './share.js';
import { cloudConfigured, loadFirebase, watchAuth, signInGoogle, signOutCloud, CloudStore } from './cloud.js';
import { GoogleDrive, driveConfigured, getDriveFolderNames, setDriveFolderNames, driveFolderPath } from './gdrive.js';
import { categoryFromFilename } from './enex.js';
import {
  getFirebaseConfig, setFirebaseConfig, parseFirebaseConfigText, isFirebaseConfigured,
  getDriveClientId, setDriveClientId, isDriveConfigured,
} from './firebase-config.js';
import { SyncEngine } from './sync.js';
import { Dictation, isSpeechSupported, insertText } from './voice.js';
import {
  isSmartphoneDevice, PrivateViewGate, getStoredCredentialId, setStoredCredentialId, registerBiometric, PC_ONLY_MSG,
} from './biometric.js';
import { BackNav } from './back-nav.js';
import { APP_VERSION } from './version.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const db = new NoteDB();
const vault = new Vault(db);
const drive = new GoogleDrive();

// プライベートはスマホでだけ、指紋認証に成功したときだけ表示する
const PHONE = isSmartphoneDevice();
const privateGate = new PrivateViewGate({ isPhone: PHONE });
/** プライベートを表示してよいか */
function privateVisible() { return PHONE && privateGate.canShow && state.showPrivate; }
/** 新しいノートの保存先：PC ではいつも通常（Googleドライブ）。プライベートはスマホでだけ見られるため */
function defaultTierForDevice() {
  if (!PHONE) return 'drive';
  // スマホでも、プライベート表示が OFF のときは通常（Googleドライブ）で作る。
  // プライベートで作ると、保存して一覧にもどったときに見えなくなり「メモを作れない」ように見えるため
  if (!privateVisible()) return 'drive';
  return state.settings.defaultTier;
}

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
  category: 'all',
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
  mapEngine: 'osm',     // いま表示している地図（'osm' = Leaflet + Esri ダーク / 'google'）
  gmaps: null,
  savedMarkers: [],
  resultMarkerList: [],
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
  state.settings.openLinksInFirefox = state.settings.openLinksInFirefox !== false;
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
  return applyPrivateVisibility(state.notes, privateVisible());
}

function visibleNotes() {
  return sortNotes(filterNotes(shownNotes(), {
    query: state.query, type: state.type, tier: state.tier, genre: state.genre, tag: state.tag, category: state.category, onlyDeleted: state.trash,
  }));
}

// ---------------- 外部リンク（Android では Firefox で開く） ----------------

function linkOpts(extra = {}) {
  return { ua: navigator.userAgent, openLinksInFirefox: state.settings.openLinksInFirefox !== false, ...extra };
}
/** ウェブのリンク（ブックマーク・本文の URL）。Android では Firefox の intent になる */
function webLinkAttrs(url) { return externalLinkAttrs(url, linkOpts()); }
/** Google マップのナビは intent にしない（Android では Google マップアプリで開けるように） */
function mapsLinkAttrs(url) { return externalLinkAttrs(url, linkOpts({ firefox: false })); }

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
  if (n.tier === 'private' && !PHONE) { toast(PC_ONLY_MSG); return; }
  if (n.tier === 'private' && !vault.unlocked) { showLock(); return; }
  if (n.tier === 'private' && !privateVisible()) { toast('🔒 プライベートのノートは「プライベート表示」を ON（指紋認証）にすると見られます'); return; }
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
  const note = createNote({ type, ...extra, tier: extra.tier || defaultTierForDevice() }, state.settings);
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
  if (note && note.tier === 'private' && !note.deleted && !draftIsEmpty(note) && !(privateVisible())) {
    toast(PHONE ? '🔒 プライベートに保存しました（表示するには「プライベート表示」を ON にして指紋認証）' : '🔒 プライベートに保存しました（プライベートはスマホの指紋認証でだけ見られます）');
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
        ${PHONE ? `<label class="priv-toggle" id="priv-toggle-top" title="指紋認証に成功するとプライベートのノートとピンを表示します">
          <input type="checkbox" class="show-private"><span class="box"></span><span>プライベート表示</span>
        </label>` : `<button type="button" class="priv-toggle pc-private-lock" id="priv-toggle-top" title="プライベートはスマホ（指紋認証）からのみ閲覧できます">
          <span>🔒 スマホ専用</span>
        </button>`}
        <button class="btn icon" id="lock-btn" type="button" title="プライベートをロック">🔓</button>
        <button class="btn icon" id="settings-btn" type="button" title="設定">⚙️</button>
      </div>
    </header>
    <div class="main" id="main">
      <aside class="sidebar" id="sidebar"></aside>
      <section class="listpane">
        <div class="filters" id="filters"></div>
        <div class="catbar" id="catbar" aria-label="カテゴリーでしぼりこみ"></div>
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
            <button class="btn small" id="pin-btn" type="button">📌 現在地にピン止め</button>
          </div>
          <div class="genrebar" id="genrebar"></div>
        </div>
        <div class="mapwrap"><div id="map"></div><div class="hint-tap" id="hint-tap">地図をタップするとピンを置けます</div><div class="results hidden" id="results"></div></div>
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
        ${PHONE ? `<label class="priv-toggle" id="priv-toggle-bottom" title="指紋認証に成功するとプライベートのノートとピンを表示します">
          <input type="checkbox" class="show-private"><span class="box"></span><span>プライベート表示</span>
        </label>` : `<button type="button" class="priv-toggle pc-private-lock" id="priv-toggle-bottom" title="プライベートはスマホ（指紋認証）からのみ閲覧できます">
          <span>🔒 スマホ専用</span>
        </button>`}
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
  $$('.pc-private-lock').forEach((b) => b.addEventListener('click', () => toast(PC_ONLY_MSG)));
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
  $('#pin-btn').onclick = () => pinHere();
  const ps = $('#place-search');
  ps.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); searchPlaces(ps.value); } });
}

function renderAll() {
  syncPrivateToggles();
  renderSidebar(); renderFilters(); renderCategoryBar(); renderList(); renderDetail(); renderModeChip();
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
  if (v === 'map') initMap().then(() => { renderGenreBar(); drawSavedPins(); setTimeout(() => mapInvalidate(), 100); });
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
  const privOn = privateVisible();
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
    else { state.trash = false; state.type = 'all'; state.tier = 'all'; state.genre = 'all'; state.tag = ''; state.category = 'all'; }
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
    (privateVisible()) ? chip('🔒 プライベート', state.tier === 'private', 'data-tier="private"', 'private') : '',
    state.tag ? chip('# ' + esc(state.tag) + ' ✕', true, 'data-f="tag"') : '',
    state.genre !== 'all' ? chip(ginfo(state.genre).emoji + ' ' + esc(ginfo(state.genre).label) + ' ✕', true, 'data-f="genre"') : '',
  ].join('');
  $$('[data-type]', el).forEach((b) => b.onclick = () => { state.type = state.type === b.dataset.type ? 'all' : b.dataset.type; renderSidebar(); renderFilters(); renderList(); });
  $$('[data-tier]', el).forEach((b) => b.onclick = () => { state.tier = state.tier === b.dataset.tier ? 'all' : b.dataset.tier; renderSidebar(); renderFilters(); renderList(); });
  $('[data-f="reset"]', el).onclick = () => { state.type = 'all'; state.tier = 'all'; state.tag = ''; state.genre = 'all'; state.category = 'all'; renderSidebar(); renderFilters(); renderCategoryBar(); renderList(); };
  const tg = $('[data-f="tag"]', el); if (tg) tg.onclick = () => { state.tag = ''; renderSidebar(); renderFilters(); renderList(); };
  const gg = $('[data-f="genre"]', el); if (gg) gg.onclick = () => { state.genre = 'all'; renderSidebar(); renderFilters(); renderList(); };
}

function categoryBadge(n) {
  const c = normalizeCategory(n.category);
  return c ? '<span class="badge category" data-cat="' + esc(c) + '">🗂️ ' + esc(c) + '</span>' : '';
}

function renderCategoryBar() {
  const el = $('#catbar');
  if (!el) return;
  const base = filterNotes(shownNotes(), {
    query: state.query, type: state.type, tier: state.tier, genre: state.genre, tag: state.tag, onlyDeleted: state.trash,
  });
  const privOn = privateVisible();
  const { categories, uncategorized } = categoryList(base, getCustomCategories(), undefined, privOn ? [] : privateOnlyCategories(state.notes));
  const chip = (label, value, count) => '<button type="button" class="chip catchip' + (state.category === value ? ' active' : '') + '" data-cat="' + esc(value) + '">' + label + (count != null ? ' <span class="n">' + count + '</span>' : '') + '</button>';
  el.innerHTML = '<span class="catbar-label">🗂️</span>'
    + chip('すべて', 'all', base.length)
    + categories.map((c) => chip(esc(c.name), c.name, c.count)).join('')
    + chip('未分類', UNCATEGORIZED, uncategorized)
    + '<button type="button" class="chip catchip add" data-cat="__add">＋ カテゴリー</button>';
  $$('[data-cat]', el).forEach((b) => b.onclick = () => {
    const v = b.dataset.cat;
    if (v === '__add') {
      const name = normalizeCategory(prompt('追加するカテゴリー名（例：趣味、家族）'));
      if (!name) return;
      addCustomCategory(name);
      state.category = name;
    } else {
      state.category = state.category === v ? 'all' : v;
    }
    renderCategoryBar(); renderList();
  });
}

/** エディタ・ダイアログのカテゴリー選択（＋ 新規カテゴリー） */
function categorySelectHtml(current, id = 'f-category') {
  const cur = normalizeCategory(current);
  const opts = selectableCategories(state.notes, privateVisible(), getCustomCategories());
  if (cur && !opts.includes(cur)) opts.push(cur);
  return '<div class="cat-select"><select class="input" id="' + id + '" data-catsel aria-label="カテゴリー">'
    + '<option value=""' + (!cur ? ' selected' : '') + '>未分類</option>'
    + opts.map((c) => '<option value="' + esc(c) + '"' + (c === cur ? ' selected' : '') + '>' + esc(c) + '</option>').join('')
    + '<option value="__new">＋ 新規カテゴリー…</option></select></div>';
}

/** 選択が変わったら onChange(category)。新規作成なら名前を聞いて追加する */
function bindCategorySelect(root, id, onChange) {
  const sel = (typeof id === 'string' && id.startsWith('#')) ? $(id, root) : $('#' + id, root);
  if (!sel) return;
  let prev = sel.value;
  sel.onchange = () => {
    if (sel.value === '__new') {
      const name = normalizeCategory(prompt('新しいカテゴリー名'));
      if (!name) { sel.value = prev; return; }
      addCustomCategory(name);
      if (![...sel.options].some((o) => o.value === name)) {
        const o = document.createElement('option');
        o.value = name; o.textContent = name;
        sel.insertBefore(o, sel.querySelector('option[value="__new"]'));
      }
      sel.value = name;
    }
    prev = sel.value;
    onChange(normalizeCategory(sel.value));
    renderCategoryBar();
  };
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
      + categoryBadge(n)
      + (n.tags || []).slice(0, 3).map((x) => '<span class="tag">#' + esc(x) + '</span>').join('')
      + (n.url && isValidUrl(n.url) ? '<a class="card-link" ' + webLinkAttrs(n.url) + ' title="' + esc(n.url) + '">🔗 ' + esc(hostOf(n.url) || 'リンク') + '</a>' : '')
      + '</div></div>'
      + ((n.attachments || []).length ? '<img class="thumb" alt="" data-thumb="' + esc(n.attachments[0].id) + '">' : '')
      + '</article>';
  }).join('') + (hiddenCount ? '<div class="empty small">🔒 ロック中のプライベートノートが ' + hiddenCount + '件あります。<button class="btn small" type="button" id="unlock-inline">ロック解除</button></div>' : '');
  $$('.card', el).forEach((c) => c.onclick = () => openNote(c.dataset.id));
  $$('.card-link', el).forEach((a) => a.onclick = (e) => e.stopPropagation());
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
    el.innerHTML = '<div class="welcome"><div><div class="big">🗒️</div><p>ノートをえらぶか、＋ で新しく作成します</p><p class="small">新しいノートの保存先：' + tierInfo(defaultTierForDevice()).emoji + ' ' + esc(tierInfo(defaultTierForDevice()).long) + '</p></div></div>';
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
      ${d.type === 'bookmark' || d.url ? '<div class="link-box"><div class="field" style="margin:0"><label>URL</label><input id="f-url" type="url" inputmode="url" placeholder="https://" value="' + esc(d.url || '') + '"></div>' + (d.url && isValidUrl(d.url) ? '<div style="margin-top:6px"><a ' + webLinkAttrs(d.url) + '>🔗 ' + esc(d.url) + ' を開く</a></div>' : '') + '</div>' : ''}
      ${d.type === 'place' ? `<div class="place-box">
          <div class="grid2">
            <div class="field" style="margin:4px 0"><label>場所の名前</label><input id="f-place-name" value="${esc(place.name || '')}"></div>
            <div class="field" style="margin:4px 0"><label>ジャンル</label><select id="f-genre">${genreOpts}</select></div>
          </div>
          <div class="field" style="margin:4px 0"><label>住所</label><input id="f-place-address" value="${esc(place.address || '')}"></div>
          <div class="row small">
            ${isValidCoord(place.lat, place.lng) ? '<span class="muted">座標 ' + place.lat + ', ' + place.lng + '</span><a class="btn small" ' + mapsLinkAttrs(googleMapsNavUrl(place.lat, place.lng)) + '>🧭 Googleマップでナビ</a>' : '<span class="muted">座標はまだありません</span>'}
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
      <div class="body-links" id="body-links"></div>
      <div class="voice-status hidden" id="voice-status" aria-live="polite"><span class="rec-dot"></span><span class="voice-label">聞いています…</span><span class="voice-interim" id="voice-interim"></span><button type="button" class="btn small" id="voice-stop">停止</button></div>
      <div class="attachments" id="attachments"></div>
      <div class="field cat-field"><label for="f-category">カテゴリー</label>${categorySelectHtml(d.category)}</div>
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
  bind('#f-body', 'input', (e) => { d.body = e.target.value; autosize(e.target); scheduleSave(); renderBodyLinks(); });
  bind('#f-tags', 'input', (e) => { d.tags = e.target.value; scheduleSave(); });
  bindCategorySelect(el, 'f-category', (c) => { d.category = c; persistDraft(true).then(() => { renderList(); renderSidebar(); }); });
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
    if (t === 'private' && !PHONE) toast('🔒 プライベートに変更しました（プライベートはスマホの指紋認証でだけ見られます）');
    else toast(tierInfo(t).emoji + ' ' + tierInfo(t).long + ' に変更しました');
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
    if (isValidCoord(d.place?.lat, d.place?.lng)) mapSetView(d.place.lat, d.place.lng, 16);
    else { state.pinForNoteId = d.id; setHint(''); }
  });
  autosize($('#f-body', el));
  renderBodyLinks();
  await renderAttachments();
}

/** 本文の中の URL をリンクとして並べる（テキストエリアの中はリンクにできないため） */
function renderBodyLinks() {
  const box = $('#body-links');
  const d = state.draft;
  if (!box || !d) return;
  const urls = extractUrls([d.body, d.title].filter(Boolean).join('\n')).filter((u) => u !== d.url);
  box.innerHTML = urls.length
    ? '<span class="small muted">本文のリンク</span>' + urls.map((u) => '<a class="body-link" ' + webLinkAttrs(u) + '>🔗 ' + esc(u.length > 60 ? u.slice(0, 57) + '…' : u) + '</a>').join('')
    : '';
  box.classList.toggle('hidden', !urls.length);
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
let sheetCleanup = null;
function closeSheet() {
  const had = !!($('#sheet-bd') || $('#sheet'));
  $('#sheet-bd')?.remove(); $('#sheet')?.remove();
  const fn = sheetCleanup; sheetCleanup = null;
  if (had && fn) fn();
}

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
    else if (c === 'place') { setView('map'); toast('地図をタップすると、ピン止めとコメントができます'); }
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
  const def = defaultTierForDevice();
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
    <div class="field"><label for="rc-category">カテゴリー</label>${categorySelectHtml('', 'rc-category')}</div>
    <div class="field"><label>保存先</label>${tierSegHtml(def)}<span class="tier-note">経費として共有するなら ☁️ Googleドライブ、個人用なら 🔒 プライベート</span></div>
    <div class="actions"><button class="btn" type="button" id="rc-cancel">キャンセル</button><button class="btn primary" type="button" id="rc-save">保存</button></div>`);
  const getTier = bindTierSeg(sh);
  let rcCategory = '';
  bindCategorySelect(sh, 'rc-category', (c) => { rcCategory = c; });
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
    const note = createNote({ type: 'receipt', category: rcCategory, title: vendor ? vendor + (amount ? ' ' + formatYen(Number(amount)) : '') : '', body: memo, tags: $('#rc-tags', sh).value, tier, receipt: { date, vendor, amount } }, state.settings);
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
    if (tier === 'private' && !(privateVisible())) noticePrivateHidden(note);
    else toast('🧾 レシートを保存しました（' + tierInfo(tier).label + '）');
  };
}

function showBookmarkDialog(prefill = {}) {
  const def = prefill.tier || defaultTierForDevice();
  const sh = sheet(`<h2>🔖 URLブックマーク</h2>
    <div class="field"><label>URL</label><input type="url" id="bm-url" inputmode="url" placeholder="https://" value="${esc(prefill.url || '')}"></div>
    <div class="row"><button class="btn small" type="button" id="bm-clip">📋 クリップボードから貼りつけ</button></div>
    <div class="field"><label>タイトル</label><input id="bm-title" value="${esc(prefill.title || '')}"></div>
    <div class="field"><label>メモ</label><textarea id="bm-body" rows="3">${esc(prefill.body || '')}</textarea></div>
    <div class="field"><label>タグ</label><input id="bm-tags"></div>
    <div class="field"><label for="bm-category">カテゴリー</label>${categorySelectHtml(prefill.category || '', 'bm-category')}</div>
    <div class="attachments" id="bm-preview"></div>
    <div class="field"><label>保存先</label>${tierSegHtml(def)}</div>
    <div class="actions"><button class="btn" type="button" id="bm-cancel">キャンセル</button><button class="btn primary" type="button" id="bm-save">保存</button></div>`);
  const getTier = bindTierSeg(sh);
  let bmCategory = normalizeCategory(prefill.category || '');
  bindCategorySelect(sh, 'bm-category', (c) => { bmCategory = c; });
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
    input.category = bmCategory;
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
    if (note.tier === 'private' && !(privateVisible())) noticePrivateHidden(note);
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
  if (hadParam) { u.searchParams.delete('shared'); history.replaceState(history.state, '', u.pathname + (u.search || '') + u.hash); }
  const fromQuery = shareFromQuery();
  if (!shares.length && fromQuery) shares = [fromQuery];
  if (!shares.length) { if (hadParam) toast('共有されたデータが見つかりませんでした'); return; }
  const s = shares[shares.length - 1];
  // Google マップの「共有」なら、マップのピン止め＆コメントのシートを開く
  const mapsShare = (s.files || []).length ? null : parseGoogleMapsShare(s);
  if (mapsShare) { await handleMapsShare(mapsShare); return; }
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

/** サービスワーカーを通らずに /share-target?title=…&text=…&url=… や ?share=1&… で開かれたとき（GET の共有） */
function shareFromQuery() {
  const u = new URL(location.href);
  const onTarget = /\/share-target\/?$/.test(u.pathname);
  const flagged = onTarget || u.searchParams.get('share') === '1';
  const title = u.searchParams.get('title') || '';
  const text = u.searchParams.get('text') || '';
  const url = u.searchParams.get('url') || '';
  if (!flagged || !(title || text || url)) return null;
  for (const k of ['title', 'text', 'url', 'share']) u.searchParams.delete(k);
  const path = onTarget ? u.pathname.replace(/share-target\/?$/, '') : u.pathname;
  history.replaceState(history.state, '', path + (u.search || '') + u.hash);
  return { title, text, url, files: [] };
}

/** 共有された場所を探す（Google Places → だめなら OpenStreetMap / Nominatim） */
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('時間切れ')), ms); }),
  ]);
}

async function searchPlacesForShare(q) {
  try { await withTimeout(initMap(), 12000); } catch (e) { console.warn(e); }
  const c = state.here || (state.map ? mapCenter() : null);
  if (isGoogleMap() && state.map) {
    try {
      const res = await withTimeout(googleTextSearch(state.gmaps, state.map, q, c), 10000);
      const items = normalizeGooglePlaces(res, c, guessGenreSafe, haversine);
      if (items.length) return items;
    } catch (e) { console.warn('Places 検索に失敗。OpenStreetMap で探します', e); }
  }
  const res = await fetch(nominatimSearchUrl(q, c ? { lat: c.lat, lng: c.lng } : {}), { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error('検索サービスが応答しません（' + res.status + '）');
  return normalizeNominatim(await res.json(), c);
}

/** Google マップから共有された場所：マップを開いて、ピン止め＆コメントのシートに名前・住所・座標・リンクを入れる */
async function handleMapsShare(parsed) {
  closeSheet();
  state.pendingMapsShare = null;
  setView('map');
  try { await initMap(); } catch (e) { console.warn(e); }
  const needsLookup = !(parsed.lat != null && parsed.lng != null && isValidCoord(parsed.lat, parsed.lng)) && !!parsed.searchQuery;
  if (needsLookup) {
    showResults('<div class="rhead"><span>Googleマップの場所を取得中...</span></div>');
    toast('Googleマップの場所を取得中...');
  }
  const place = await resolveMapsSharePlace(parsed, needsLookup ? searchPlacesForShare : null);
  hideResults();
  const hasCoord = place.lat != null && place.lng != null && isValidCoord(place.lat, place.lng);
  let shareHint = '';
  if (!hasCoord && place.resolvedBy == 'ambiguous') shareHint = '検索では共有された場所を特定できませんでした。「🔍 名前で検索」か「🗺️ 地図をタップ」でピンの位置を決めてください。';
  else if (!hasCoord) shareHint = '位置がまだ決まっていません。「🔍 名前で検索」か「🗺️ 地図をタップ」でピンの位置を決めてください。';
  else if (place.candidates.length > 1) shareHint = '検索で候補が複数見つかり、共有された名前・住所に合う候補にピンを置きました。ちがう場所なら検索か地図のタップで直せます。';
  const r = {
    name: place.name || '',
    address: place.address || '',
    lat: hasCoord ? place.lat : null,
    lng: hasCoord ? place.lng : null,
    genre: place.genre || 'other',
    mapsUrl: place.mapsUrl,
    searchQuery: parsed.searchQuery || '',
    shareHint,
    fromMapsShare: true,
  };
  if (hasCoord) {
    mapSetView(place.lat, place.lng, 17);
    await dropPinAndComment(r);
  } else {
    clearTempMarker();
    showPinSheet(r);
  }
  toast('Googleマップから共有された場所です。ジャンルとコメントを入れて保存してください');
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

const isGoogleMap = () => state.mapEngine === 'google' && !!state.gmaps;

async function lastMapView() {
  return (await db.kvGet('mapView', null)) || { lat: 35.6074, lng: 139.6687, zoom: 14 }; // 初期表示：尾山台あたり
}
function rememberMapView() {
  const c = mapCenter();
  const zoom = isGoogleMap() ? state.map.getZoom() : state.map.getZoom();
  db.kvSet('mapView', { lat: c.lat, lng: c.lng, zoom: zoom || 14 }).catch(() => {});
}

let mapInitPromise = null;
async function initMap() {
  if (state.map) return state.map;
  if (mapInitPromise) return mapInitPromise;
  mapInitPromise = (async () => {
    const choice = resolveMapEngine();
    if (choice.engine === 'google') {
      try {
        const maps = await loadGoogleMaps(choice.key);
        await createGoogleMap(maps);
        return state.map;
      } catch (e) {
        console.warn('Google マップを使えません', e);
        const fb = fallbackEngine(e.reason || 'load-failed');
        toast(fb.message);
        destroyMap();
      }
    }
    return createLeafletMap();
  })();
  try { return await mapInitPromise; } finally { mapInitPromise = null; }
}

async function createLeafletMap() {
  let L;
  try { L = await loadLeaflet(); } catch (e) { $('#map').innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; return null; }
  const last = await lastMapView();
  const map = L.map('map', { zoomControl: true }).setView([last.lat, last.lng], last.zoom || 14);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, maxNativeZoom: 16, attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, and the GIS user community' }).addTo(map);
  state.markers = L.layerGroup().addTo(map);
  map.on('moveend', rememberMapView);
  map.on('click', (e) => onMapClick({ lat: e.latlng.lat, lng: e.latlng.lng }));
  state.mapEngine = 'osm';
  state.map = map;
  updateEngineBadge();
  return map;
}

async function createGoogleMap(maps) {
  const last = await lastMapView();
  state.gmaps = maps;
  state.mapEngine = 'google';
  const map = new maps.Map($('#map'), {
    center: { lat: last.lat, lng: last.lng },
    zoom: last.zoom || 14,
    styles: DARK_GOOGLE_STYLE,
    backgroundColor: '#0b0d11',
    mapTypeControl: false,
    streetViewControl: false,
    fullscreenControl: false,
    clickableIcons: true,
    gestureHandling: 'greedy',
  });
  map.addListener('idle', rememberMapView);
  map.addListener('click', (e) => {
    if (e.placeId) e.stop?.(); // お店のアイコンをタップしても、その場所にピンを置く
    onMapClick({ lat: e.latLng.lat(), lng: e.latLng.lng() }, e.placeId || null);
  });
  state.map = map;
  // キーが不正・制限に合わないときは、あとから gm_authFailure が呼ばれる
  const prev = globalThis.gm_authFailure;
  globalThis.gm_authFailure = () => { if (typeof prev === 'function') prev(); switchToLeafletFallback('auth'); };
  updateEngineBadge();
  return map;
}

async function switchToLeafletFallback(reason) {
  if (state.mapEngine !== 'google') return;
  toast(fallbackEngine(reason).message);
  destroyMap();
  await createLeafletMap();
  renderGenreBar();
  drawSavedPins();
}

function destroyMap() {
  try { if (state.mapEngine === 'osm' && state.map?.remove) state.map.remove(); } catch { /* ignore */ }
  state.map = null;
  state.markers = null;
  state.savedMarkers = [];
  state.resultMarkerList = [];
  state.tempMarker = null;
  state.hereMarker = null;
  state.gmaps = null;
  state.mapEngine = 'osm';
  const el = $('#map');
  if (el) { el.innerHTML = ''; el.className = ''; el.removeAttribute('style'); el.removeAttribute('tabindex'); }
}

/** 設定で地図を変えたとき */
async function reloadMapEngine() {
  destroyMap();
  if (state.view === 'map') { await initMap(); renderGenreBar(); drawSavedPins(); }
}

function updateEngineBadge() {
  const el = $('#map-engine');
  if (el) el.textContent = state.mapEngine === 'google' ? 'Googleマップ' : 'OpenStreetMap';
}

// ---- 地図の操作（Leaflet / Google マップ共通） ----

function mapCenter() {
  if (!state.map) return state.here || { lat: 35.6074, lng: 139.6687 };
  const c = state.map.getCenter();
  return { lat: typeof c.lat === 'function' ? c.lat() : c.lat, lng: typeof c.lng === 'function' ? c.lng() : c.lng };
}
function mapSetView(lat, lng, zoom) {
  if (!state.map) return;
  if (isGoogleMap()) { state.map.setCenter({ lat, lng }); if (zoom) state.map.setZoom(zoom); }
  else state.map.setView([lat, lng], zoom || state.map.getZoom());
}
function mapFitBounds(points) {
  if (!state.map || !points.length) return;
  if (isGoogleMap()) {
    const b = new state.gmaps.LatLngBounds();
    points.forEach((p) => b.extend({ lat: p.lat, lng: p.lng }));
    state.map.fitBounds(b, 40);
    state.gmaps.event.addListenerOnce(state.map, 'idle', () => { if (state.map.getZoom() > 17) state.map.setZoom(17); });
  } else state.map.fitBounds(points.map((p) => [p.lat, p.lng]), { padding: [40, 40], maxZoom: 17 });
}
function mapInvalidate() {
  if (!state.map) return;
  if (isGoogleMap()) state.gmaps.event.trigger(state.map, 'resize');
  else state.map.invalidateSize();
}

function pinIcon(g, temp = false) {
  const L = globalThis.L;
  return L.divIcon({
    className: '',
    html: '<div class="pin' + (temp ? ' temp' : '') + '" style="background:' + (temp ? '#d4a64a' : g.color) + '"><span>' + (temp ? '➕' : g.emoji) + '</span></div>',
    iconSize: [30, 30], iconAnchor: [15, 30], popupAnchor: [0, -28],
  });
}

function googlePinSvg(color, temp = false) {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="34" height="44" viewBox="0 0 34 44">'
    + '<path d="M17 1.5C8.7 1.5 2 8.1 2 16.3 2 27.4 17 42.5 17 42.5S32 27.4 32 16.3C32 8.1 25.3 1.5 17 1.5z" fill="' + color + '" stroke="' + (temp ? '#eef1f6' : '#0b0d11') + '" stroke-width="2"' + (temp ? ' stroke-dasharray="4 3"' : '') + '/>'
    + '<circle cx="17" cy="16" r="6" fill="#0b0d11" fill-opacity=".55"/></svg>';
  return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);
}

/** 保存ピン・仮ピン・検索結果の丸を置く。戻り値は remove() を持つもの */
function addPinMarker(lat, lng, g, { temp = false, onClick = null, title = '' } = {}) {
  if (isGoogleMap()) {
    const maps = state.gmaps;
    const m = new maps.Marker({
      position: { lat, lng }, map: state.map, title,
      icon: { url: googlePinSvg(temp ? '#d4a64a' : g.color, temp), scaledSize: new maps.Size(34, 44), anchor: new maps.Point(17, 43) },
      zIndex: temp ? 999 : undefined,
    });
    if (onClick) m.addListener('click', onClick);
    return { remove: () => m.setMap(null) };
  }
  const L = globalThis.L;
  const m = L.marker([lat, lng], { icon: pinIcon(g, temp), title }).addTo(state.map);
  if (onClick) m.on('click', onClick);
  return { remove: () => m.remove() };
}

function addResultDot(lat, lng, color, onClick) {
  if (isGoogleMap()) {
    const m = new state.gmaps.Marker({
      position: { lat, lng }, map: state.map,
      icon: { path: state.gmaps.SymbolPath.CIRCLE, scale: 7, fillColor: color, fillOpacity: .85, strokeColor: '#0b0d11', strokeWeight: 2 },
    });
    if (onClick) m.addListener('click', onClick);
    return { remove: () => m.setMap(null) };
  }
  const m = globalThis.L.circleMarker([lat, lng], { radius: 7, color, fillOpacity: .8 }).addTo(state.map);
  if (onClick) m.on('click', onClick);
  return { remove: () => m.remove() };
}

function setTempMarker(lat, lng) {
  clearTempMarker();
  if (!state.map) return;
  state.tempMarker = addPinMarker(lat, lng, null, { temp: true });
}
function clearTempMarker() {
  if (state.tempMarker) { try { state.tempMarker.remove(); } catch { /* ignore */ } state.tempMarker = null; }
}

let pinSeq = 0;
async function drawSavedPins() {
  const map = state.map;
  if (!map) return;
  const seq = ++pinSeq;
  if (state.mapEngine === 'osm' && state.markers) state.markers.clearLayers();
  for (const m of state.savedMarkers) { try { m.remove(); } catch { /* ignore */ } }
  state.savedMarkers = [];
  // プライベート表示 OFF のときはプライベートのピンを出さない
  const places = filterPlacesByGenre(shownNotes(), state.mapGenre);
  for (const n of places) {
    const g = ginfo(n.genre);
    if (isGoogleMap()) {
      state.savedMarkers.push(addPinMarker(n.place.lat, n.place.lng, g, { title: displayTitle(n), onClick: () => showPinDetail(n.id) }));
    } else {
      const m = globalThis.L.marker([n.place.lat, n.place.lng], { icon: pinIcon(g), title: displayTitle(n) });
      m.on('click', () => showPinDetail(n.id));
      state.markers.addLayer(m);
    }
  }
  if (seq !== pinSeq) return;
}

function renderGenreBar() {
  const el = $('#genrebar');
  if (!el) return;
  const counts = genreCounts(shownNotes());
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  el.innerHTML = '<button type="button" class="chip' + (state.mapGenre === 'all' ? ' active' : '') + '" data-mg="all">すべて ' + total + '</button>'
    + genres().map((g) => '<button type="button" class="chip' + (state.mapGenre === g.id ? ' active' : '') + '" data-mg="' + g.id + '" style="' + (state.mapGenre === g.id ? 'background:' + g.color + ';border-color:' + g.color + ';color:#0b0d11' : 'border-color:' + g.color) + '">' + g.emoji + ' ' + esc(g.label) + ' ' + (counts[g.id] || 0) + '</button>').join('')
    + '<button type="button" class="chip" data-mg="__add">＋ ジャンル</button>'
    + '<span class="engine-badge small muted" id="map-engine"></span>';
  updateEngineBadge();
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

function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('この端末では位置情報が使えません')); return; }
    navigator.geolocation.getCurrentPosition((pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }), reject, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  });
}

function showHere(lat, lng) {
  state.here = { lat, lng };
  if (state.hereMarker) { try { state.hereMarker.remove(); } catch { /* ignore */ } }
  if (isGoogleMap()) {
    const m = new state.gmaps.Marker({
      position: { lat, lng }, map: state.map, title: '現在地',
      icon: { path: state.gmaps.SymbolPath.CIRCLE, scale: 8, fillColor: '#8aa4c8', fillOpacity: 1, strokeColor: '#eef1f6', strokeWeight: 3 },
    });
    state.hereMarker = { remove: () => m.setMap(null) };
  } else {
    state.hereMarker = globalThis.L.circleMarker([lat, lng], { radius: 8, color: '#eef1f6', weight: 3, fillColor: '#8aa4c8', fillOpacity: 1 }).addTo(state.map);
  }
}

function locateMe(thenNearby = false) {
  if (!navigator.geolocation) { toast('この端末では位置情報が使えません'); return; }
  toast('現在地を取得しています…');
  getPosition().then(async ({ lat, lng }) => {
    await initMap();
    showHere(lat, lng);
    mapSetView(lat, lng, 16);
    if (thenNearby) searchNearby();
  }, (err) => toast('現在地を取得できませんでした（' + (err.message || err.code) + '）'));
}

/** 「現在地にピン止め」：現在地に仮ピンを置いて、ピン止め＆コメントのシートを開く */
async function pinHere() {
  await initMap();
  if (!state.map) return;
  let pos = null;
  if (navigator.geolocation) {
    toast('現在地を取得しています…');
    try { pos = await getPosition(); showHere(pos.lat, pos.lng); } catch (e) { toast('現在地を取得できなかったので、地図の中心にピンを置きます'); }
  }
  const p = pos || mapCenter();
  mapSetView(p.lat, p.lng, 17);
  await dropPinAndComment({ lat: p.lat, lng: p.lng, name: '', genre: 'other' });
}

async function searchPlaces(q) {
  q = String(q || '').trim();
  if (!q) return;
  await initMap();
  if (!state.map) return;
  showResults('<div class="rhead"><span>検索中…</span></div>');
  const c = state.here || mapCenter();
  if (isGoogleMap()) {
    try {
      const res = await googleTextSearch(state.gmaps, state.map, q, c);
      const items = normalizeGooglePlaces(res, state.here || c, guessGenreSafe, haversine);
      showSearchResults(items, '「' + q + '」の検索結果');
      return;
    } catch (e) { console.warn('Places 検索に失敗。OpenStreetMap で探します', e); }
  }
  try {
    const res = await fetch(nominatimSearchUrl(q, { lat: c.lat, lng: c.lng }), { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('検索サービスが応答しません（' + res.status + '）');
    const items = normalizeNominatim(await res.json(), state.here || c);
    showSearchResults(items, '「' + q + '」の検索結果');
  } catch (e) { showResults('<div class="rhead"><span>検索できませんでした</span><button class="btn small" type="button" id="res-close">閉じる</button></div><div class="small muted" style="padding:6px 8px">' + esc(e.message) + '</div>'); $('#res-close').onclick = hideResults; }
}

function guessGenreSafe(tags) {
  try { return guessGenre(tags); } catch { return 'other'; }
}

async function searchNearby(kind = 'all') {
  await initMap();
  if (!state.map) return;
  const c = state.here || mapCenter();
  showResults('<div class="rhead"><span>近くのお店を探しています…</span></div>');
  if (isGoogleMap()) {
    try {
      const res = await googleNearbySearch(state.gmaps, state.map, c, kind);
      const items = normalizeGooglePlaces(res, c, guessGenreSafe, haversine).sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
      showSearchResults(items, '近くのお店・スポット');
      return;
    } catch (e) { console.warn('Places の近く検索に失敗。OpenStreetMap で探します', e); }
  }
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

function showResults(html) { const el = $('#results'); el.innerHTML = html; el.classList.remove('hidden'); }
function clearResultMarkers() {
  for (const m of state.resultMarkerList) { try { m.remove(); } catch { /* ignore */ } }
  state.resultMarkerList = [];
}
function hideResults() {
  $('#results').classList.add('hidden');
  clearResultMarkers();
}

function showSearchResults(items, title) {
  clearResultMarkers();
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
        + '<button class="btn small primary" type="button" data-save="' + i + '">📌 ピン止め</button></div>';
    }).join(''));
  $('#res-close').onclick = hideResults;
  items.forEach((r) => {
    state.resultMarkerList.push(addResultDot(r.lat, r.lng, ginfo(r.genre).color, () => openSearchResult(r)));
  });
  mapFitBounds(items);
  $$('[data-save]').forEach((b) => b.onclick = (e) => { e.stopPropagation(); openSearchResult(items[Number(b.dataset.save)]); });
  $$('.result').forEach((row) => row.onclick = () => openSearchResult(items[Number(row.dataset.ri)]));
}

function openSearchResult(r) {
  mapSetView(r.lat, r.lng, 17);
  const pending = state.pendingMapsShare;
  if (pending) {
    // Google マップから共有された場所の位置を検索で決めた：共有された名前とリンクは残す
    state.pendingMapsShare = null;
    dropPinAndComment({ ...r, name: pending.name || r.name, address: r.address || pending.address, mapsUrl: pending.mapsUrl, fromMapsShare: true, shareHint: '' });
    return;
  }
  dropPinAndComment({ ...r });
}

async function onMapClick(latlng, placeId = null) {
  if (state.pendingMapsShare) {
    const pending = state.pendingMapsShare;
    state.pendingMapsShare = null;
    setHint('');
    await dropPinAndComment({ ...pending, lat: latlng.lat, lng: latlng.lng, shareHint: '' });
    return;
  }
  if (state.pinForNoteId) {
    const id = state.pinForNoteId;
    state.pinForNoteId = null;
    setHint('');
    const n = state.notes.find((x) => x.id === id);
    if (n) {
      const info = await reversePlace(latlng.lat, latlng.lng);
      const upd = { ...n, place: { ...(n.place || {}), lat: roundCoord(latlng.lat), lng: roundCoord(latlng.lng), address: n.place?.address || info.address }, updatedAt: Date.now(), _dirty: true };
      await db.putNote(upd);
      await reloadNotes();
      await openNote(id);
      sync?.schedule();
    }
    return;
  }
  let name = '';
  if (placeId && isGoogleMap() && state.gmaps.places?.PlacesService) {
    name = await new Promise((resolve) => {
      try {
        new state.gmaps.places.PlacesService(state.map).getDetails({ placeId, fields: ['name'] }, (r, st) => resolve(st === 'OK' && r?.name ? r.name : ''));
      } catch { resolve(''); }
    });
  }
  await dropPinAndComment({ lat: latlng.lat, lng: latlng.lng, name, genre: 'other', fromTap: true });
}

function setHint(text) {
  const h = $('#hint-tap');
  if (!h) return;
  if (state.pinForNoteId) { h.textContent = '地図をタップして、このノートの位置を指定してください'; h.classList.remove('hidden'); return; }
  if (state.pendingMapsShare) { h.textContent = '地図をタップして、共有された場所のピンの位置を決めてください'; h.classList.remove('hidden'); return; }
  h.textContent = text || '地図をタップするとピンを置けます';
  h.classList.remove('hidden');
}

/** 住所と場所名の候補を調べる（Google マップのときは Geocoder、だめなら Nominatim） */
async function reversePlace(lat, lng) {
  if (isGoogleMap()) {
    const r = await googleReverseGeocode(state.gmaps, lat, lng);
    if (r.address) return r;
  }
  try {
    const res = await fetch(nominatimReverseUrl(lat, lng));
    if (!res.ok) return { name: '', address: '' };
    const j = await res.json();
    return { name: j.name || '', address: String(j.display_name || '').replace(/,\s*日本$/, '') };
  } catch { return { name: '', address: '' }; }
}
async function reversePlaceOsm(lat, lng) {
  try {
    const res = await fetch(nominatimReverseUrl(lat, lng));
    if (!res.ok) return { name: '', address: '' };
    const j = await res.json();
    return { name: j.name || '', address: String(j.display_name || '').replace(/,\s*日本$/, '') };
  } catch { return { name: '', address: '' }; }
}
async function reverseAddress(lat, lng) { return (await reversePlace(lat, lng)).address; }

/** 仮ピンを置いて「ピン止め＆コメント」シートを開く */
async function dropPinAndComment(r) {
  hideResults();
  setTempMarker(r.lat, r.lng);
  showPinSheet(r);
  if (!r.address || !r.name) {
    // Google マップ共有のときは Geocoding API（未有効だとコンソールにエラーが出る）を使わず Nominatim で調べる
    const info = r.fromMapsShare ? await reversePlaceOsm(r.lat, r.lng) : await reversePlace(r.lat, r.lng);
    const sh = $('#sheet');
    if (!sh || sh.dataset.pin !== 'new') return;
    const addr = $('#pl-address', sh);
    if (addr && !addr.value && info.address) addr.value = info.address;
    const nm = $('#pl-name', sh);
    if (nm && !nm.value) {
      const cand = r.name || info.name || suggestPlaceName(info.address);
      if (cand) nm.value = cand;
    }
  }
}

function genreChipsHtml(current) {
  return '<div class="genre-chips" id="pl-genres" role="radiogroup" aria-label="ジャンル">'
    + genres().map((g) => '<button type="button" role="radio" class="gchip' + ((current || 'other') === g.id ? ' active' : '') + '" data-g="' + esc(g.id) + '" aria-checked="' + ((current || 'other') === g.id) + '" style="--gc:' + g.color + '"><span class="dot"></span>' + g.emoji + ' ' + esc(g.label) + '</button>').join('')
    + '<button type="button" class="gchip add" data-g="__add">＋ ジャンル</button></div>';
}
function bindGenreChips(root) {
  const box = $('#pl-genres', root);
  let cur = $('.gchip.active', box)?.dataset.g || 'other';
  const bind = () => $$('.gchip', box).forEach((b) => b.onclick = () => {
    if (b.dataset.g === '__add') {
      const label = prompt('追加するジャンル名（例：病院、ジム）');
      if (!label || !label.trim()) return;
      const id = slugGenre(label.trim());
      if (!genres().some((g) => g.id === id)) {
        state.settings.customGenres = [...(state.settings.customGenres || []), { id, label: label.trim(), emoji: '📍' }];
        saveSettings();
      }
      cur = id;
      box.outerHTML = genreChipsHtml(cur);
      bind();
      return;
    }
    cur = b.dataset.g;
    $$('.gchip', box).forEach((x) => { x.classList.toggle('active', x.dataset.g === cur); x.setAttribute('aria-checked', String(x.dataset.g === cur)); });
  });
  bind();
  return () => cur;
}

// ---- シートの中の音声入力（コメント用） ----
let sheetDictation = null;
function bindSheetMic(sh, btnSel, taSel, statusSel) {
  const btn = $(btnSel, sh);
  const ta = $(taSel, sh);
  if (!btn || !ta) return;
  btn.onclick = () => {
    if (sheetDictation?.listening) { sheetDictation.stop(); return; }
    if (!ensureSpeech()) return;
    stopEditorDictation();
    let base = { start: ta.selectionStart ?? ta.value.length, end: ta.selectionEnd ?? ta.value.length };
    const status = $(statusSel, sh);
    sheetDictation = new Dictation({
      onStart: () => { btn.classList.add('recording'); btn.textContent = '⏹ 停止'; status?.classList.remove('hidden'); },
      onInterim: (t) => { const el = status && $('.voice-interim', status); if (el) el.textContent = t || ''; },
      onFinal: (t) => {
        const r = insertText(ta.value, t, base.start, base.end);
        ta.value = r.text;
        base = { start: r.caret, end: r.caret };
        ta.dispatchEvent(new Event('input'));
      },
      onError: (msg) => { if (msg) toast(msg); },
      onEnd: () => { btn.classList.remove('recording'); btn.textContent = '🎙️ 音声'; status?.classList.add('hidden'); sheetDictation = null; },
    });
    sheetDictation.start();
  };
}
function stopSheetDictation() { if (sheetDictation) { try { sheetDictation.stop(); } catch { /* ignore */ } sheetDictation = null; } }

/** 新しいピン：ピン止め＆コメント */
function showPinSheet(r) {
  const hasCoord = r.lat != null && r.lng != null && isValidCoord(r.lat, r.lng);
  const shareHtml = r.fromMapsShare
    ? '<div class="small muted" id="pl-share-src">🗺️ Googleマップから共有' + (r.mapsUrl ? ' ・ <a ' + mapsLinkAttrs(r.mapsUrl) + '>リンクを開く</a>' : '') + '</div>'
      + (r.shareHint ? '<div class="small" id="pl-share-hint" style="margin:4px 0">' + esc(r.shareHint) + '</div>' : '')
      + (!hasCoord || r.shareHint ? '<div class="row" style="margin:4px 0"><button class="btn small" type="button" id="pl-share-search">🔍 名前で検索</button><button class="btn small" type="button" id="pl-share-tap">🗺️ 地図をタップして位置を決める</button></div>' : '')
    : '';
  const sh = sheet('<h2>📌 ピン止め＆コメント</h2>' + shareHtml
    + '<div class="field"><label for="pl-name">場所名</label><input id="pl-name" value="' + esc(r.name || '') + '" placeholder="この場所の名前"></div>'
    + '<div class="field"><label>ジャンル</label>' + genreChipsHtml(r.genre || 'other') + '</div>'
    + '<div class="field"><div class="label-row"><label for="pl-memo">コメント</label><button type="button" class="btn small mic-btn" id="pl-mic">🎙️ 音声</button></div>'
    + '<textarea id="pl-memo" class="comment-input" rows="4" placeholder="感想・おすすめ・メモなど"></textarea>'
    + '<div class="voice-status hidden" id="pl-voice" aria-live="polite"><span class="rec-dot"></span><span class="voice-label">聞いています…</span><span class="voice-interim"></span></div></div>'
    + '<details class="pin-more"><summary>住所・写真・タグ</summary>'
    + '<div class="field"><label for="pl-address">住所</label><input id="pl-address" value="' + esc(r.address || '') + '"></div>'
    + '<div class="field"><label>写真</label><div class="row"><label class="btn small">📷 撮影<input type="file" accept="image/*" capture="environment" hidden id="pl-cam"></label><label class="btn small">🖼️ 画像をえらぶ<input type="file" accept="image/*" multiple hidden id="pl-file"></label></div><div class="attachments" id="pl-preview"></div></div>'
    + '<div class="field"><label for="pl-tags">タグ</label><input id="pl-tags"></div>' + '<div class="field"><label for="pl-category">カテゴリー</label>' + categorySelectHtml('', 'pl-category') + '</div>'
    + '<div class="small muted">' + (hasCoord ? '座標 ' + roundCoord(r.lat) + ', ' + roundCoord(r.lng) : '座標はまだありません') + '</div>'
    + (r.mapsUrl ? '<div class="small" style="margin-top:4px"><a ' + mapsLinkAttrs(r.mapsUrl) + '>🔗 共有された Googleマップのリンクを開く</a></div>' : '') + '</details>'
    + '<div class="field"><label>保存先</label>' + tierSegHtml('private') + '</div>'
    + '<div class="actions">' + (hasCoord ? '<a class="btn" ' + mapsLinkAttrs(r.mapsUrl || googleMapsNavUrl(r.lat, r.lng)) + '>🧭 Googleマップで開く</a>' : (r.mapsUrl ? '<a class="btn" ' + mapsLinkAttrs(r.mapsUrl) + '>🧭 Googleマップで開く</a>' : '')) + '<button class="btn" type="button" id="pl-cancel">キャンセル</button><button class="btn primary" type="button" id="pl-save">📌 保存</button></div>');
  sh.dataset.pin = 'new';
  sh.classList.add('pin-sheet');
  sheetCleanup = () => { stopSheetDictation(); clearTempMarker(); };
  const getTier = bindTierSeg(sh);
  const getGenre = bindGenreChips(sh);
  let plCategory = '';
  bindCategorySelect(sh, 'pl-category', (c) => { plCategory = c; });
  bindSheetMic(sh, '#pl-mic', '#pl-memo', '#pl-voice');
  const imgs = [];
  const onFiles = async (fl) => {
    for (const f of fl) { const c = await compressImage(f); imgs.push({ ...c, url: URL.createObjectURL(c.blob) }); }
    $('#pl-preview', sh).innerHTML = imgs.map((c) => '<div class="att"><img src="' + c.url + '" alt=""></div>').join('');
  };
  $('#pl-cam', sh).onchange = (e) => onFiles(e.target.files);
  $('#pl-file', sh).onchange = (e) => onFiles(e.target.files);
  $('#pl-cancel', sh).onclick = () => { state.pendingMapsShare = null; closeSheet(); };
  const shareSearch = $('#pl-share-search', sh);
  if (shareSearch) shareSearch.onclick = async () => {
    const q = String(r.searchQuery || $('#pl-name', sh).value || r.name || '').trim();
    state.pendingMapsShare = { ...r, name: $('#pl-name', sh).value.trim() || r.name, address: $('#pl-address', sh).value.trim() || r.address };
    sheetCleanup = null;
    closeSheet();
    clearTempMarker();
    if (!q) { setHint(''); toast('地図をタップして位置を決めてください'); return; }
    const ps = $('#place-search');
    if (ps) ps.value = q;
    await searchPlaces(q);
  };
  const shareTap = $('#pl-share-tap', sh);
  if (shareTap) shareTap.onclick = () => {
    state.pendingMapsShare = { ...r, name: $('#pl-name', sh).value.trim() || r.name, address: $('#pl-address', sh).value.trim() || r.address };
    sheetCleanup = null;
    closeSheet();
    clearTempMarker();
    setHint('');
  };
  $('#pl-save', sh).onclick = async () => {
    stopSheetDictation();
    const name = $('#pl-name', sh).value.trim();
    const input = pinDraftInput({
      ...r, lat: hasCoord ? r.lat : null, lng: hasCoord ? r.lng : null,
      name: name || r.name || '名前のない場所', address: $('#pl-address', sh).value.trim(),
      genre: getGenre(), comment: $('#pl-memo', sh).value, tier: getTier(),
    });
    if (r.mapsUrl) input.url = r.mapsUrl; // 共有された Google マップのリンクを残す
    input.tags = $('#pl-tags', sh).value;
    input.category = plCategory;
    const note = createNote(input, state.settings);
    if (!hasCoord && note.place) { note.place.lat = null; note.place.lng = null; } // 位置が決まっていない共有は座標なしで保存
    if (note.tier === 'private' && !vault.unlocked) { toast('プライベートに保存するにはロックを解除してください'); return; }
    for (const c of imgs) {
      const id = newId('a');
      await db.putAttachment({ id, noteId: note.id, blob: c.blob, mime: c.mime, name: c.name });
      note.attachments.push({ id, name: c.name, mime: c.mime, size: c.blob.size, width: c.width, height: c.height });
    }
    note._dirty = true;
    await db.putNote(note);
    await reloadNotes();
    sheetCleanup = null;
    state.pendingMapsShare = null;
    closeSheet();
    clearTempMarker();
    hideResults();
    renderGenreBar(); drawSavedPins(); renderSidebar(); renderList();
    sync?.schedule();
    if (note.tier === 'private' && !(privateVisible())) noticePrivateHidden(note);
    else toast('📌 ' + displayTitle(note) + ' をピン止めしました（' + tierInfo(note.tier).label + '）');
  };
}

/** 保存ずみのピン：詳細カード（コメントをその場で編集して保存できる） */
async function showPinDetail(id) {
  const n = state.notes.find((x) => x.id === id);
  if (!n) return;
  if (n.tier === 'private' && !(privateVisible())) return;
  const g = ginfo(n.genre);
  const sh = sheet('<div class="pin-detail-head"><h2>' + g.emoji + ' ' + esc(displayTitle(n)) + '</h2>'
    + '<div class="row small"><span class="badge genre" style="--gc:' + g.color + '">' + g.emoji + ' ' + esc(g.label) + '</span>' + tierBadge(n.tier) + '</div>'
    + (n.place?.address ? '<div class="small muted pin-addr">📍 ' + esc(n.place.address) + '</div>' : '') + '</div>'
    + ((n.attachments || []).length ? '<div class="attachments" id="pd-atts">' + n.attachments.map((a) => '<div class="att"><img alt="" data-pdatt="' + esc(a.id) + '"></div>').join('') + '</div>' : '')
    + '<div class="field"><div class="label-row"><label for="pd-comment">コメント</label><button type="button" class="btn small mic-btn" id="pd-mic">🎙️ 音声</button></div>'
    + '<textarea id="pd-comment" class="comment-input" rows="4" placeholder="コメントを追加…">' + esc(n.body || '') + '</textarea>'
    + '<div class="voice-status hidden" id="pd-voice" aria-live="polite"><span class="rec-dot"></span><span class="voice-label">聞いています…</span><span class="voice-interim"></span></div></div>'
    + '<div class="actions pin-actions"><a class="btn" ' + mapsLinkAttrs(googleMapsNavUrl(n.place.lat, n.place.lng)) + '>🧭 Googleマップで開く</a>'
    + '<button class="btn" type="button" id="pd-open">🗒️ ノート詳細を開く</button>'
    + '<button class="btn" type="button" id="pd-close">閉じる</button>'
    + '<button class="btn primary" type="button" id="pd-save">コメントを保存</button></div>');
  sh.dataset.pin = 'detail';
  sh.classList.add('pin-sheet');
  sheetCleanup = () => stopSheetDictation();
  bindSheetMic(sh, '#pd-mic', '#pd-comment', '#pd-voice');
  for (const img of $$('img[data-pdatt]', sh)) { const u = await thumbUrl(img.dataset.pdatt); if (u) { img.src = u; img.onclick = () => showLightbox(u); } }
  $('#pd-close', sh).onclick = () => closeSheet();
  $('#pd-open', sh).onclick = () => { closeSheet(); openNote(n.id); };
  $('#pd-save', sh).onclick = async () => {
    stopSheetDictation();
    const comment = $('#pd-comment', sh).value;
    const cur = state.notes.find((x) => x.id === n.id) || n;
    const upd = { ...withPinComment(cur, comment), _dirty: true };
    await db.putNote(upd);
    if (state.draft?.id === n.id) { state.draft.body = comment; const b = $('#f-body'); if (b) b.value = comment; }
    await reloadNotes();
    closeSheet();
    renderList();
    toast('💬 コメントを保存しました');
  };
}


// ---------------- プライベート表示のチェック ----------------

function syncPrivateToggles() {
  const on = privateVisible();
  $$('.show-private').forEach((cb) => { cb.checked = on; });
  $$('.priv-toggle').forEach((l) => l.classList.toggle('on', on));
  document.body.classList.toggle('private-shown', on);
}

async function setShowPrivate(on) {
  if (!PHONE) {
    // PC ではプライベートを表示できない
    state.showPrivate = false;
    privateGate.lock();
    syncPrivateToggles();
    if (on) toast(PC_ONLY_MSG);
    return;
  }
  if (on) {
    // 指紋の登録（未登録なら）または指紋の確認。成功したときだけ ON
    syncPrivateToggles(); // 認証が終わるまでは OFF のまま見せる
    const wasRegistered = !!getStoredCredentialId();
    if (!wasRegistered) toast('指紋認証を登録します。指紋センサーに触れてください');
    let r;
    try {
      r = await privateGate.requestUnlock();
    } catch (e) {
      r = { shown: false, message: '指紋認証に失敗しました' + (e?.name ? '（' + e.name + '）' : '') };
    }
    if (!r.shown) {
      state.showPrivate = false;
      syncPrivateToggles();
      toast(r.message || (r.reason === 'busy' ? '指紋認証の確認中です' : '指紋認証できませんでした（プライベートは表示しません）'));
      return;
    }
    if (!vault.unlocked) {
      if (vault.mode === 'device') {
        try { await vault.unlockDevice(); } catch (e) { toast(e.message); }
      }
      if (!vault.unlocked) {
        // 合言葉モードでロック中：指紋のあとに合言葉を入れてもらう
        state.showPrivate = true;
        syncPrivateToggles();
        showLock();
        return;
      }
    }
    state.showPrivate = true;
    privateGate.unlocked = true;
    syncPrivateToggles();
    $$('.show-private').forEach((cb) => { cb.checked = true; });
    renderAll();
    syncPrivateToggles();
    $$('.show-private').forEach((cb) => { cb.checked = privateVisible(); });
    sync?.schedule();
    toast(r.registered ? '指紋認証を登録しました。プライベート表示を解除しました' : 'プライベート表示を解除しました');
    return;
  }
  state.showPrivate = false;
  privateGate.lock();
  if (state.tier === 'private') state.tier = 'all';
  if (state.draft?.tier === 'private') { await flushSave(); state.draft = null; state.selectedId = null; $('.main').classList.remove('show-detail'); }
  if ($('#sheet')?.dataset.pin === 'detail' && $('#sheet .badge.private')) closeSheet();
  syncPrivateToggles();
  renderAll();
}

/** 画面が隠れたらプライベート表示を OFF にもどす（もどってきたらまた指紋認証） */
function relockPrivateView() {
  // 指紋認証の画面が出ている間と、認証直後の猶予中は OFF にもどさない（Android の指紋ダイアログ対策）
  if (privateGate.promptActive) { privateGate.onVisibility(true); return; }
  const was = privateGate.onVisibility(true);
  if (!state.showPrivate && !was) return;
  state.showPrivate = false;
  if (state.tier === 'private') state.tier = 'all';
  if (state.draft?.tier === 'private') {
    flushSave().then(() => { state.draft = null; state.selectedId = null; $('.main')?.classList.remove('show-detail'); renderAll(); });
  }
  if ($('#sheet')?.dataset.pin === 'detail' && $('#sheet .badge.private')) closeSheet();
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
    privateGate.lock();
    if (state.draft?.tier === 'private') closeDetail();
    syncPrivateToggles();
    renderAll();
    showLock();
  });
}

function showLock() {
  if (!PHONE) { toast(PC_ONLY_MSG); return; } // PC ではプライベートを解除できない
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
  $('#lock-skip', el).onclick = () => { state.showPrivate = false; privateGate.lock(); el.remove(); syncPrivateToggles(); renderAll(); };
  setTimeout(() => $('#lock-pass', el)?.focus(), 50);
}

// ---------------- 設定 ----------------


function bindTierSegNamed(root, name) {
  const seg = $('[data-tierseg="' + name + '"]', root);
  if (!seg) return () => 'private';
  let cur = $('.active', seg)?.dataset.t || 'private';
  $$('button', seg).forEach((b) => b.onclick = () => {
    cur = b.dataset.t;
    $$('button', seg).forEach((x) => { x.className = x.dataset.t === cur ? 'active ' + cur : ''; });
  });
  return () => cur;
}

// ---------------- Evernote（.enex）の取りこみ ----------------

let enexSummary = '';
let enexCatMode = 'filename';
let enexCatCustom = '';

async function importEnexFiles(files, tier = 'private', catOpt = { mode: 'filename', custom: '' }) {
  const prog = $('#st-enex-progress');
  const fill = $('#st-enex-fill');
  const msg = $('#st-enex-msg');
  const result = $('#st-enex-result');
  if (tier === 'private' && !vault.unlocked) { toast('プライベートに取りこむにはロックを解除してください'); return; }
  prog?.classList.remove('hidden');
  if (result) result.textContent = '';
  const setProg = (done, total, text) => { if (fill) fill.style.width = (total ? Math.round(done / total * 100) : 0) + '%'; if (msg) msg.textContent = text; };
  let imported = 0, images = 0, skippedFiles = 0, places = 0, bookmarks = 0;
  const catCounts = new Map();
  const errors = [];
  const parsed = [];
  for (const f of files) {
    try {
      const r = await parseEnex(await f.text());
      if (r.error) { errors.push(f.name + '：' + r.error); continue; }
      parsed.push(...r.notes.map((n) => ({ ...n, category: resolveImportCategory(f.name, catOpt) })));
    } catch (e) { errors.push(f.name + '：読みこめませんでした'); }
  }
  const total = parsed.length;
  setProg(0, total, '取りこみ中… 0 / ' + total);
  for (let i = 0; i < parsed.length; i++) {
    const n = parsed[i];
    try {
      const type = enexNoteType(n);
      const input = {
        type,
        title: n.title,
        body: stripMediaMarks(n.body),
        tags: n.tags,
        tier,
        category: n.category || '',
        url: n.url || '',
        createdAt: n.createdAt || Date.now(),
        updatedAt: n.updatedAt || n.createdAt || Date.now(),
      };
      if (type === 'place') {
        input.place = { name: n.title, address: '', lat: n.lat, lng: n.lng };
        input.genre = 'other';
        places++;
      }
      if (type === 'bookmark') bookmarks++;
      const note = createNote(input, state.settings);
      note.createdAt = input.createdAt;
      note.updatedAt = input.updatedAt;
      for (const img of n.images) {
        try {
          const file = new File([img.bytes], img.name || 'evernote.jpg', { type: img.mime });
          const c = await compressImage(file);
          const id = newId('a');
          await db.putAttachment({ id, noteId: note.id, blob: c.blob, mime: c.mime, name: c.name });
          note.attachments.push({ id, name: c.name, mime: c.mime, size: c.blob.size, width: c.width, height: c.height });
          images++;
        } catch (e) { skippedFiles++; }
      }
      skippedFiles += n.skipped.length;
      note._dirty = true;
      await db.putNote(note);
      imported++;
      if (note.category) {
        catCounts.set(note.category, (catCounts.get(note.category) || 0) + 1);
        addCustomCategory(note.category);
      }
    } catch (e) { errors.push((n.title || '無題') + '：' + e.message); }
    setProg(i + 1, total, '取りこみ中… ' + (i + 1) + ' / ' + total);
    if (i % 5 === 4) await new Promise((r) => setTimeout(r, 0));
  }
  await reloadNotes();
  sync?.schedule();
  const parts = [imported + '件のノートを取り込みました（' + tierInfo(tier).emoji + ' ' + tierInfo(tier).label + '）'];
  if (images) parts.push('画像 ' + images + '枚');
  if (places) parts.push('位置情報つき ' + places + '件（マップに表示）');
  if (bookmarks) parts.push('ブックマーク ' + bookmarks + '件');
  for (const [c, k] of catCounts) parts.push('カテゴリー「' + c + '」に ' + k + '件取り込みました');
  if (skippedFiles) parts.push('画像以外の添付 ' + skippedFiles + '件は取りこんでいません');
  if (errors.length) parts.push('読めなかったもの：' + errors.join('、'));
  let summary = parts.join(' ・ ');
  if (imported && tier === 'private' && !(privateVisible())) {
    summary += '。🔒 プライベートのノートは、右の「プライベート表示」を ON にすると表示されます';
  }
  enexSummary = summary;
  renderAll();
  const res2 = $('#st-enex-result');
  if (res2) { res2.textContent = summary; res2.scrollIntoView({ block: 'nearest' }); }
  const prog2 = $('#st-enex-progress');
  prog2?.classList.remove('hidden');
  setProg(total, total, imported ? '完了' : '取りこめるノートがありませんでした');
  toast(imported ? '🐘 ' + imported + '件のノートを取り込みました' : '取りこめるノートがありませんでした');
}

function renderSettings() {
  const el = $('#settingspane');
  if (!el) return;
  const fbCfg = getFirebaseConfig();
  const fbOk = isFirebaseConfigured(fbCfg);
  const drId = getDriveClientId();
  const drOk = isDriveConfigured(drId);
  const privOn = privateVisible();
  const live = shownNotes().filter((n) => !n.deleted);
  const priv = live.filter((n) => n.tier === 'private').length;
  el.innerHTML = '<div class="settings-inner">'
    + '<div class="panel"><h2>⚙️ 設定</h2><div class="kv app-version" id="st-version"><span>バージョン</span><b>' + esc(APP_VERSION) + '</b></div><p class="small muted">ノート ' + live.length + '件（☁️ Googleドライブ ' + (live.length - priv) + '件' + (privOn ? ' ・ 🔒 プライベート ' + priv + '件' : '') + '）</p>'
    + (PHONE
      ? '<div class="field"><label>プライベートの表示</label><label class="priv-toggle inline"><input type="checkbox" class="show-private"' + (privateVisible() ? ' checked' : '') + '><span class="box"></span><span>プライベート表示</span></label>'
        + '<span class="tier-note">ON にすると指紋認証を求めます。成功したときだけ、プライベートのノートとマップのピンを表示します。アプリを開いたとき・画面を離れたときはいつも OFF です。</span></div>'
        + '<div class="field"><label>指紋認証（このスマホ）</label><div class="kv"><span>指紋認証</span><b>' + (getStoredCredentialId() ? '登録済み' : '未登録') + '</b></div>'
        + '<div class="row"><button class="btn small" type="button" id="st-bio-reg">' + (getStoredCredentialId() ? '指紋認証を再登録' : '指紋認証を登録') + '</button>'
        + (getStoredCredentialId() ? '<button class="btn small" type="button" id="st-bio-reset">この端末の指紋認証を解除</button>' : '') + '</div>'
        + '<span class="tier-note">指紋の登録はこのスマホの中にだけ保存され、ほかの端末には同期されません。</span></div>'
      : '<div class="field"><label>プライベートの表示</label><div class="kv"><span>プライベート表示</span><b>🔒 スマホ専用（PCでは閲覧不可）</b></div>'
        + '<span class="tier-note">プライベートのノートとピンは、スマホで指紋認証したときだけ見られます。PC では表示できません。</span></div>')
    + '<div class="field"><label>新しいノートの保存先（デフォルト）</label><div class="seg" id="def-tier">'
    + '<button type="button" data-t="drive" class="' + (state.settings.defaultTier === 'drive' ? 'active drive' : '') + '">☁️ 通常（Googleドライブ）</button>'
    + '<button type="button" data-t="private" class="' + (state.settings.defaultTier === 'private' ? 'active private' : '') + '">🔒 プライベート（暗号化）</button></div>'
    + '<span class="tier-note">' + (PHONE ? '初期値はプライベートです。ノートごとにあとから変更できます。' : 'PC では新しいノートは通常（Googleドライブ）で作ります。プライベートのノートはスマホでだけ見られます。') + '</span></div></div>'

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
    + '<div class="kv"><span>Google ドライブの保存先</span><b id="st-drivepath">' + esc(driveFolderPath()) + '</b></div>'
    + '<details class="pin-more"><summary>保存先フォルダの名前を変える</summary><div class="grid2">'
    + '<div class="field"><label for="st-driveparent">親フォルダ（ほかのアプリと共通）</label><input id="st-driveparent" value="' + esc(getDriveFolderNames().parentFolderName) + '"></div>'
    + '<div class="field"><label for="st-driveapp">このアプリのフォルダ</label><input id="st-driveapp" value="' + esc(getDriveFolderNames().appFolderName) + '"></div></div>'
    + '<div class="row"><button class="btn small" type="button" id="st-drivefolder-save">フォルダ名を保存</button></div>'
    + '<p class="small muted">通常（Googleドライブ）のノートは、マイドライブの親フォルダの中にある、このアプリ用のフォルダに保存します。前の保存先（「ノートアプリ (note-app)」や「アプリDATA / note-app」）に保存したファイルは、次に同期したときに新しいフォルダへ移します。</p></details>'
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
    + '<div class="row"><button class="btn small primary" type="button" id="st-savecfg">設定を保存</button><button class="btn small" type="button" id="st-clearcfg">貼りつけた設定を消して組み込みの設定にもどす</button></div>'
    + '<p class="small">手順は <a href="docs/SETUP.md" target="_blank" rel="noopener">docs/SETUP.md</a> を見てください。貼りつけた設定はこの端末の中にだけ保存されます。</p>'
    + '</div>'

    + '<div class="panel"><h2>🔗 リンクの開き方</h2>'
    + '<label class="row"><input type="checkbox" id="st-firefox"' + (state.settings.openLinksInFirefox ? ' checked' : '') + '> AndroidでリンクをFirefoxで開く</label>'
    + '<p class="small muted">Android では、ブックマークや本文の中のウェブのリンクを Firefox で開きます（Android の intent を使います）。Firefox が入っていないときは、いつも使っているブラウザで自動的に開きます。PC や iPhone では関係ありません。「Googleマップでナビ」は Google マップアプリで開けるよう、そのままにしています。</p>'
    + '<p class="small muted">いまの端末：' + (/Android/i.test(navigator.userAgent) ? 'Android' : 'Android 以外') + '</p></div>'

    + '<div class="panel"><h2>🗺️ 地図</h2><div class="kv"><span>地図</span><b id="st-map-status">Googleマップ</b></div>'
    + '<p class="small muted">地図はいつも Googleマップで表示します。読みこめないとき（オフラインなど）だけ、一時的に OpenStreetMap の地図で表示します。</p></div>'

    + '<div class="panel"><h2>🐘 Evernote（.enex）取り込み</h2>'
    + '<p class="small muted">Evernote でノートブックを「エクスポート」して作った .enex ファイルを取りこめます。複数まとめてえらべます。タイトル・本文・タグ・作成日・画像・元の URL・位置情報（地図のピン）を引き継ぎます。</p>'
    + '<div class="field"><label>取りこんだノートの保存先</label>' + tierSegHtml('private', 'enex') + '</div>'
    + '<div class="field"><label>カテゴリー分類</label><div class="cat-modes" id="st-enex-catmode">'
    + [['filename', 'ファイル名をカテゴリーにする'], ['custom', 'カテゴリーを指定する'], ['none', '未分類のまま']].map(([v, l]) => '<label class="row small"><input type="radio" name="enex-catmode" value="' + v + '"' + (enexCatMode === v ? ' checked' : '') + '> ' + l + '</label>').join('')
    + '</div>'
    + '<div class="row" id="st-enex-catcustom"' + (enexCatMode === 'custom' ? '' : ' style="display:none"') + '><input class="input" id="st-enex-catname" list="st-enex-catlist" placeholder="カテゴリー名（例：仕事）" value="' + esc(enexCatCustom) + '"><datalist id="st-enex-catlist">' + selectableCategories(state.notes, privateVisible(), getCustomCategories()).map((c) => '<option value="' + esc(c) + '"></option>').join('') + '</datalist></div>'
    + '<span class="tier-note">Evernote はノートブックごとに1つの .enex ファイルで書き出すので、初期値ではファイル名（例：仕事.enex → 「仕事」）をカテゴリーにします。Evernote のタグはそのままタグとして残ります。</span></div>'
    + '<div class="row"><label class="btn small primary">📂 .enex ファイルをえらぶ<input type="file" accept=".enex,application/xml,text/xml" multiple hidden id="st-enex"></label></div>'
    + '<div class="enex-progress hidden" id="st-enex-progress"><div class="bar"><div class="fill" id="st-enex-fill"></div></div><div class="small" id="st-enex-msg"></div></div>'
    + '<div class="small" id="st-enex-result">' + esc(enexSummary) + '</div></div>'

    + '<div class="panel"><h2>🏷️ マップのジャンル</h2><div class="row">'
    + genres().map((g) => '<span class="chip" style="border-color:' + g.color + '">' + g.emoji + ' ' + esc(g.label) + (g.custom ? ' <a href="#" data-delgenre="' + g.id + '" aria-label="削除">✕</a>' : '') + '</span>').join('')
    + '</div><div class="row"><button class="btn small" type="button" id="st-addgenre">＋ ジャンルを追加</button></div></div>'

    + '<div class="panel"><h2>📲 スマホの共有ボタンから保存</h2>'
    + '<p class="small">ホーム画面に追加（インストール）したあと、Android の共有メニューに「ノート」が出ます。ブラウザやスクショ画面から共有すると、URL や画像をこのアプリで受け取れます。PC では Ctrl+V で画像を貼りつけられます。</p></div>'

    + '<div class="panel"><h2>💾 バックアップ（この端末）</h2>'
    + '<div class="row"><button class="btn small" type="button" id="st-expjson">ノートを書き出す（JSON）</button><label class="btn small">読みこむ（JSON）<input type="file" accept="application/json,.json" hidden id="st-impjson"></label></div>'
    + '<p class="small muted">書き出したファイルにはノートの中身がそのまま入ります。大切に保管してください。</p>'
    + '<div class="row"><button class="btn small danger" type="button" id="st-wipe">この端末のノートをすべて消す</button></div></div>'

    + '<div class="panel"><h2>ℹ️ このアプリについて</h2><p class="small muted">個人用ノートアプリ（PWA）。データはこの端末の IndexedDB に保存され、リポジトリには入りません。地図は Googleマップを使っています。</p></div>'
    + '</div>';

  $$('.show-private', el).forEach((cb) => cb.addEventListener('change', () => setShowPrivate(cb.checked)));
  $('#st-bio-reg', el)?.addEventListener('click', async () => {
    if (!PHONE) { toast(PC_ONLY_MSG); return; }
    toast('指紋認証を登録します。指紋センサーに触れてください');
    const r = await registerBiometric();
    if (r.ok) { state.showPrivate = false; privateGate.lock(); toast('指紋認証を登録しました'); }
    else toast(r.message || '指紋認証を登録できませんでした');
    syncPrivateToggles(); renderSettings();
  });
  $('#st-bio-reset', el)?.addEventListener('click', () => {
    if (!confirm('この端末の指紋認証の登録を消しますか？次にプライベート表示を ON にするとき、もう一度登録します。')) return;
    setStoredCredentialId('');
    state.showPrivate = false; privateGate.lock();
    syncPrivateToggles(); renderSettings(); renderAll();
    toast('この端末の指紋認証の登録を消しました');
  });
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
  $('#st-clearcfg', el)?.addEventListener('click', () => { if (!confirm('この端末に貼りつけた Firebase / Google ドライブの設定を消して、アプリに組み込みの設定（Firebase と Google ドライブ）にもどします。ノートは消えません。よろしいですか？')) return; setFirebaseConfig(null); setDriveClientId(null); location.reload(); });
  $('#st-firefox', el)?.addEventListener('change', async (e) => {
    state.settings.openLinksInFirefox = e.target.checked;
    await saveSettings();
    renderDetail(); renderList();
    toast(e.target.checked ? 'Android ではリンクを Firefox で開きます' : 'リンクはいつも使っているブラウザで開きます');
  });
  const enexTier = bindTierSegNamed(el, 'enex');
  $$('input[name="enex-catmode"]', el).forEach((r) => r.addEventListener('change', () => {
    enexCatMode = r.value;
    const box = $('#st-enex-catcustom', el);
    if (box) box.style.display = enexCatMode === 'custom' ? '' : 'none';
  }));
  $('#st-enex-catname', el)?.addEventListener('input', (e) => { enexCatCustom = e.target.value; });
  $('#st-enex', el)?.addEventListener('change', async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (files.length) await importEnexFiles(files, enexTier(), { mode: enexCatMode, custom: enexCatCustom });
  });
  $('#st-drivefolder-save', el)?.addEventListener('click', () => {
    const names = setDriveFolderNames({ parentFolderName: $('#st-driveparent', el).value, appFolderName: $('#st-driveapp', el).value });
    drive.resetFolders();
    renderSettings();
    toast('保存先を ' + driveFolderPath(names) + ' にしました');
    if (drive.connected) sync?.sync().then(() => reloadNotes().then(renderAll));
  });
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


// ---------------- Android の戻るボタン ----------------
// 開いているシート・画像・ロック画面・ノート・検索結果・マップ／設定を、戻るボタンで 1 つずつ閉じる。
// 何も開いていないノート一覧でだけ、戻るボタンでアプリを離れる。

function readOpenLayers() {
  const layers = [];
  if (state.view === 'map' || state.view === 'settings') layers.push('view:' + state.view);
  const main = $('.main');
  if (state.view === 'notes' && state.draft && main?.classList.contains('show-detail')) layers.push('detail');
  const results = $('#results');
  if (state.view === 'map' && results && !results.classList.contains('hidden')) layers.push('results');
  if ($('#sheet')) layers.push('sheet');
  if ($('.lightbox')) layers.push('lightbox');
  if ($('.lockscreen')) layers.push('lock');
  return layers;
}

function closeLayerFromBack(id) {
  if (id === 'lock') {
    const el = $('.lockscreen');
    if (el) { state.showPrivate = false; privateGate.lock(); el.remove(); syncPrivateToggles(); renderAll(); }
    return;
  }
  if (id === 'lightbox') { $$('.lightbox').forEach((x) => x.remove()); return; }
  if (id === 'sheet') { closeSheet(); return; }
  if (id === 'results') { hideResults(); return; }
  if (id === 'detail') {
    // 編集中の内容は保存してから一覧へ（← ボタンと同じ）
    flushSave();
    closeDetail();
    renderSidebar();
    return;
  }
  if (id === 'view:map' || id === 'view:settings') { setView('notes'); }
}

const backNav = new BackNav({
  history,
  readLayers: readOpenLayers,
  closeLayer: closeLayerFromBack,
});

function setupBackNav() {
  backNav.start();
  window.addEventListener('popstate', (e) => { backNav.onPopState(e); });
  const mo = new MutationObserver(() => backNav.requestSync());
  mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
}

// ---------------- 起動 ----------------

async function boot() {
  renderShell();
  setupBackNav();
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
  if (!vault.unlocked && PHONE) showLock();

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
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { flushSave(); relockPrivateView(); } });
  window.addEventListener('pagehide', () => relockPrivateView());

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'shared') handleShared(); });
  }
  await handleShared();
  const params = new URLSearchParams(location.search);
  if (params.get('new') === 'memo') { history.replaceState(history.state, '', location.pathname); await newNote('memo'); }
  if (params.get('action') === 'receipt') { history.replaceState(history.state, '', location.pathname); startReceipt(); }
  initCloud();
}

boot();
