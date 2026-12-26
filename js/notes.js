// ノートのデータ・検索・しぼりこみ（画面に依存しない。テストからも使う）

export const NOTE_TYPES = [
  { id: 'memo', label: 'メモ', emoji: '📝' },
  { id: 'place', label: '場所', emoji: '📍' },
  { id: 'bookmark', label: 'ブックマーク', emoji: '🔖' },
  { id: 'receipt', label: 'レシート', emoji: '🧾' },
];
export const TYPE_IDS = NOTE_TYPES.map((t) => t.id);

export const TIERS = [
  { id: 'private', label: 'プライベート', emoji: '🔒', long: 'プライベート（暗号化）' },
  { id: 'drive', label: 'Googleドライブ', emoji: '☁️', long: '通常（Googleドライブ）' },
];

export const DEFAULT_SETTINGS = {
  defaultTier: 'private',
  customGenres: [],
  autoLockMinutes: 0,
};

export function typeInfo(id) { return NOTE_TYPES.find((t) => t.id === id) || NOTE_TYPES[0]; }
export function tierInfo(id) { return TIERS.find((t) => t.id === id) || TIERS[0]; }

export function newId(prefix = 'n') {
  const r = globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  return prefix + '_' + Date.now().toString(36) + r;
}

export function normalizeTier(tier, fallback = 'private') {
  return tier === 'drive' || tier === 'private' ? tier : (fallback === 'drive' ? 'drive' : 'private');
}

/** タグを配列にそろえる（「a, b　c」や #つき も可） */
export function parseTags(input) {
  const arr = Array.isArray(input) ? input : String(input || '').split(/[,、，\s]+/);
  const out = [];
  for (const t of arr) {
    const s = String(t || '').trim().replace(/^#/, '');
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function num(v) {
  if (v === '' || v == null) return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[,，円¥\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function todayStr(now = Date.now()) {
  const d = new Date(now);
  const p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/**
 * 新しいノートをつくる。保存先を指定しなければ、設定のデフォルト（初期値はプライベート）
 */
export function createNote(input = {}, settings = DEFAULT_SETTINGS, now = Date.now()) {
  const type = TYPE_IDS.includes(input.type) ? input.type : 'memo';
  const note = {
    id: input.id || newId('n'),
    type,
    title: String(input.title || '').trim(),
    body: String(input.body || ''),
    tags: parseTags(input.tags),
    tier: normalizeTier(input.tier, settings?.defaultTier),
    genre: input.genre || null,
    category: normalizeCategory(input.category),
    place: null,
    url: input.url ? String(input.url).trim() : '',
    receipt: null,
    attachments: Array.isArray(input.attachments) ? input.attachments.map((a) => ({ ...a })) : [],
    pinned: !!input.pinned,
    createdAt: input.createdAt || now,
    updatedAt: input.updatedAt || now,
    deleted: !!input.deleted,
    deletedAt: input.deletedAt || null,
  };
  if (type === 'place' || input.place) note.place = normalizePlace(input.place || {});
  if (type === 'place' && !note.genre) note.genre = 'other';
  if (type === 'receipt' || input.receipt) {
    const r = input.receipt || {};
    note.receipt = { date: r.date || todayStr(now), vendor: String(r.vendor || '').trim(), amount: num(r.amount) };
  }
  return note;
}

export function normalizePlace(p = {}) {
  const lat = num(p.lat), lng = num(p.lng);
  return {
    name: String(p.name || '').trim(),
    address: String(p.address || '').trim(),
    lat: lat != null && lat >= -90 && lat <= 90 ? lat : null,
    lng: lng != null && lng >= -180 && lng <= 180 ? lng : null,
    osmId: p.osmId || null,
    category: p.category || '',
  };
}

/** 変更をあてた新しいノート（updatedAt を更新） */
export function updateNote(note, patch = {}, now = Date.now()) {
  const next = { ...note, ...patch, id: note.id, createdAt: note.createdAt, updatedAt: now };
  if (patch.tags !== undefined) next.tags = parseTags(patch.tags);
  if (patch.type !== undefined && !TYPE_IDS.includes(patch.type)) next.type = note.type;
  if (patch.tier !== undefined) next.tier = normalizeTier(patch.tier, note.tier);
  if (patch.place !== undefined) next.place = patch.place ? normalizePlace(patch.place) : null;
  if (patch.receipt !== undefined) {
    next.receipt = patch.receipt ? { date: patch.receipt.date || '', vendor: String(patch.receipt.vendor || '').trim(), amount: num(patch.receipt.amount) } : null;
  }
  if (patch.title !== undefined) next.title = String(patch.title).trim();
  if (patch.category !== undefined) next.category = normalizeCategory(patch.category);
  return next;
}

export function softDelete(note, now = Date.now()) {
  return { ...note, deleted: true, deletedAt: now, updatedAt: now };
}

/** 一覧に出すタイトル（空なら本文や店名から） */
export function displayTitle(note) {
  if (note.title) return note.title;
  if (note.type === 'place' && note.place?.name) return note.place.name;
  if (note.type === 'receipt' && note.receipt?.vendor) return note.receipt.vendor;
  const first = String(note.body || '').split('\n').map((s) => s.trim()).find(Boolean);
  if (first) return first.slice(0, 40);
  if (note.url) return note.url;
  return '無題のノート';
}

export function normalizeText(s) {
  return String(s || '').normalize('NFKC').toLowerCase();
}

/** 検索対象の文字列 */
export function searchHaystack(note) {
  return normalizeText([
    note.title, note.body, (note.tags || []).join(' '), note.url,
    note.place?.name, note.place?.address, note.place?.category, note.category,
    note.receipt?.vendor, note.receipt?.amount != null ? String(note.receipt.amount) : '', note.receipt?.date,
    ...(note.attachments || []).map((a) => a.name),
  ].filter(Boolean).join('\n'));
}

/** 空白区切りの語をすべて含むもの（AND） */
export function matchesQuery(note, query) {
  const terms = normalizeText(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = searchHaystack(note);
  return terms.every((t) => hay.startsWith('#') ? (note.tags || []).some((tag) => normalizeText(tag) === t.slice(1)) : hay.includes(t));
}

/**
 * 検索としぼりこみ
 * filters: { query, type, genre, tier, tag, includeDeleted, onlyDeleted }
 */
export function filterNotes(notes, filters = {}) {
  const { query = '', type = 'all', genre = 'all', tier = 'all', tag = '', category = 'all', includeDeleted = false, onlyDeleted = false } = filters;
  return (notes || []).filter((n) => {
    if (onlyDeleted ? !n.deleted : (!includeDeleted && n.deleted)) return false;
    if (type && type !== 'all' && n.type !== type) return false;
    if (tier && tier !== 'all' && n.tier !== tier) return false;
    if (genre && genre !== 'all' && (n.genre || (n.type === 'place' ? 'other' : '')) !== genre) return false;
    if (tag && !(n.tags || []).includes(tag)) return false;
    if (category && category !== 'all') {
      const c = normalizeCategory(n.category);
      if (category === UNCATEGORIZED) { if (c) return false; }
      else if (c !== category) return false;
    }
    return matchesQuery(n, query);
  });
}

/**
 * プライベート表示のチェックが OFF のときは、プライベートのノートを取り除く（一覧・検索・マップ・件数の共通ルール）
 */
export function applyPrivateVisibility(notes, showPrivate = false) {
  if (showPrivate) return [...(notes || [])];
  return (notes || []).filter((n) => n.tier !== 'private');
}

/** プライベート表示 OFF のときに隠れるプライベートのノートがあるか */
export function countHiddenPrivate(notes, showPrivate = false) {
  if (showPrivate) return 0;
  return (notes || []).filter((n) => n.tier === 'private').length;
}

/** ピンどめ → 更新が新しい順 */
export function sortNotes(notes) {
  return [...notes].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
}

export function allTags(notes) {
  const m = new Map();
  for (const n of notes || []) if (!n.deleted) for (const t of n.tags || []) m.set(t, (m.get(t) || 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ja')).map(([tag, count]) => ({ tag, count }));
}

export function countBy(notes, key) {
  const m = {};
  for (const n of notes || []) { if (n.deleted) continue; const k = n[key] || ''; m[k] = (m[k] || 0) + 1; }
  return m;
}

/** 同期のマージ：同じ id は updatedAt が新しいほう（同じなら削除を優先） */
export function mergeNoteLists(local, remote) {
  const m = new Map();
  for (const n of local || []) m.set(n.id, n);
  for (const r of remote || []) {
    const l = m.get(r.id);
    if (!l) { m.set(r.id, r); continue; }
    const ru = r.updatedAt || 0, lu = l.updatedAt || 0;
    if (ru > lu || (ru === lu && r.deleted && !l.deleted)) m.set(r.id, { ...r });
  }
  return [...m.values()];
}

/** クラウドに送るノート（添付の中身は別ファイル。ここでは情報だけ） */
export function noteForCloud(note) {
  const { _dirty, _local, ...rest } = note;
  return rest;
}

export function formatYen(n) {
  if (n == null || n === '') return '';
  return '¥' + Number(n).toLocaleString('ja-JP');
}

export function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const p = (x) => String(x).padStart(2, '0');
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return p(d.getHours()) + ':' + p(d.getMinutes());
  if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '/' + d.getDate();
  return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
}

// ---------------- カテゴリー ----------------

/** カテゴリーの絞りこみで「未分類」を表す値 */
export const UNCATEGORIZED = '__none__';

/** 最初から用意しておくカテゴリー */
export const DEFAULT_CATEGORIES = ['仕事', '生活', 'アイデア', '読書・学習', '買い物・グルメ', '経費'];

export const CUSTOM_CATEGORIES_KEY = 'note-app-categories';

/** カテゴリー名をそろえる（前後の空白を取り、長すぎるものは切る） */
export function normalizeCategory(c) {
  return String(c ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().slice(0, 40);
}

function readCustom(storage) {
  try {
    const v = JSON.parse(storage?.getItem(CUSTOM_CATEGORIES_KEY) || '[]');
    return Array.isArray(v) ? v.map(normalizeCategory).filter(Boolean) : [];
  } catch { return []; }
}

/** 自分で追加したカテゴリー（localStorage） */
export function getCustomCategories(storage = globalThis.localStorage) { return readCustom(storage); }

export function addCustomCategory(name, storage = globalThis.localStorage) {
  const c = normalizeCategory(name);
  if (!c) return readCustom(storage);
  const list = readCustom(storage);
  if (!list.includes(c) && !DEFAULT_CATEGORIES.includes(c)) list.push(c);
  try { storage?.setItem(CUSTOM_CATEGORIES_KEY, JSON.stringify(list)); } catch { /* 保存できなくても動く */ }
  return list;
}

export function removeCustomCategory(name, storage = globalThis.localStorage) {
  const c = normalizeCategory(name);
  const list = readCustom(storage).filter((x) => x !== c);
  try { storage?.setItem(CUSTOM_CATEGORIES_KEY, JSON.stringify(list)); } catch { /* ignore */ }
  return list;
}

/**
 * カテゴリーの一覧と件数。
 * notes には applyPrivateVisibility を通したあとのノートを渡す（プライベート表示 OFF ならプライベートを含まない）。
 * 標準カテゴリー ＋ 自分で追加したカテゴリー ＋ 表示中のノートについているカテゴリー。
 * 非表示のプライベートノートにしかないカテゴリーは、プライベート表示 OFF のとき出てこない。
 */
export function categoryList(visibleNotes, custom = [], defaults = DEFAULT_CATEGORIES, hiddenOnly = []) {
  const counts = new Map();
  let uncategorized = 0;
  for (const n of visibleNotes || []) {
    if (n.deleted) continue;
    const c = normalizeCategory(n.category);
    if (!c) { uncategorized++; continue; }
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  const names = [];
  const hide = new Set((hiddenOnly || []).map(normalizeCategory));
  for (const c of [...defaults, ...(custom || []).map(normalizeCategory), ...counts.keys()]) {
    if (c && !names.includes(c) && !(hide.has(c) && !counts.has(c))) names.push(c);
  }
  return { categories: names.map((name) => ({ name, count: counts.get(name) || 0 })), uncategorized };
}

/**
 * 選択肢に出すカテゴリー（エディタ・ダイアログ用）。
 * 非表示のプライベートノートにしか使われていないカテゴリーは、プライベート表示 OFF のとき出さない。
 */
export function selectableCategories(allNotes, showPrivate, custom = [], defaults = DEFAULT_CATEGORIES) {
  const live = (allNotes || []).filter((n) => !n.deleted);
  const visible = applyPrivateVisibility(live, showPrivate);
  const visibleCats = new Set(visible.map((n) => normalizeCategory(n.category)).filter(Boolean));
  const hiddenOnly = new Set(live.filter((n) => n.tier === 'private').map((n) => normalizeCategory(n.category)).filter((c) => c && !visibleCats.has(c)));
  const out = [];
  for (const c of [...defaults, ...(custom || []).map(normalizeCategory), ...visibleCats]) {
    if (!c || out.includes(c)) continue;
    if (!showPrivate && hiddenOnly.has(c) && !defaults.includes(c)) continue;
    out.push(c);
  }
  return out;
}

/** プライベートのノートにしか付いていないカテゴリー（プライベート表示 OFF のときに隠す対象） */
export function privateOnlyCategories(allNotes) {
  const live = (allNotes || []).filter((n) => !n.deleted);
  const open = new Set(live.filter((n) => n.tier !== 'private').map((n) => normalizeCategory(n.category)).filter(Boolean));
  return [...new Set(live.filter((n) => n.tier === 'private').map((n) => normalizeCategory(n.category)).filter((c) => c && !open.has(c)))];
}
