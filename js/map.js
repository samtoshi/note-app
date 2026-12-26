// ジャンル別マイマップの部品（ジャンル・色・距離・座標・リンク）。Leaflet の読みこみは app.js で行う。

export const DEFAULT_GENRES = [
  { id: 'restaurant', label: 'レストラン', emoji: '🍽️', color: '#e4572e' },
  { id: 'cafe', label: 'カフェ', emoji: '☕', color: '#9c6644' },
  { id: 'sight', label: '観光・お出かけ', emoji: '🏞️', color: '#2a9d8f' },
  { id: 'shop', label: '買い物', emoji: '🛍️', color: '#7b5cd6' },
  { id: 'other', label: 'その他', emoji: '📌', color: '#5c6b7a' },
];

const EXTRA_COLORS = ['#d6336c', '#f08c00', '#1c7ed6', '#66a80f', '#c2255c', '#0b7285', '#862e9c', '#e67700'];

export function slugGenre(label) {
  const s = String(label || '').trim();
  return 'g_' + Array.from(s).map((c) => c.codePointAt(0).toString(36)).join('');
}

/** 標準ジャンル＋自分で追加したジャンル */
export function allGenres(custom = []) {
  const list = DEFAULT_GENRES.map((g) => ({ ...g }));
  (custom || []).forEach((c, i) => {
    const g = typeof c === 'string' ? { label: c } : c;
    if (!g || !g.label) return;
    const id = g.id || slugGenre(g.label);
    if (list.some((x) => x.id === id)) return;
    list.push({ id, label: g.label, emoji: g.emoji || '📍', color: g.color || EXTRA_COLORS[i % EXTRA_COLORS.length], custom: true });
  });
  return list;
}

export function genreInfo(id, custom = []) {
  const list = allGenres(custom);
  return list.find((g) => g.id === id) || list.find((g) => g.id === 'other');
}

/** OSM の種類からジャンルを推定 */
export function guessGenre(tags = {}) {
  const a = tags.amenity || '';
  const s = tags.shop || '';
  const t = tags.tourism || '';
  const l = tags.leisure || '';
  if (a === 'cafe' || s === 'coffee' || s === 'bakery' || a === 'ice_cream') return 'cafe';
  if (['restaurant', 'fast_food', 'bar', 'pub', 'food_court', 'izakaya'].includes(a)) return 'restaurant';
  if (t || ['park', 'garden', 'nature_reserve'].includes(l) || ['museum', 'theatre', 'cinema', 'arts_centre'].includes(a)) return 'sight';
  if (s) return 'shop';
  const cat = tags.category || '';
  const type = tags.type || '';
  if (cat === 'amenity' && type === 'cafe') return 'cafe';
  if (cat === 'amenity' && ['restaurant', 'fast_food', 'bar', 'pub'].includes(type)) return 'restaurant';
  if (cat === 'tourism' || type === 'attraction') return 'sight';
  if (cat === 'leisure' && ['park', 'garden', 'nature_reserve'].includes(type)) return 'sight';
  if (cat === 'shop') return 'shop';
  return 'other';
}

export function isValidCoord(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

/** 2点間の距離（メートル） */
export function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function formatDistance(m) {
  if (m == null || !Number.isFinite(m)) return '';
  return m < 1000 ? Math.round(m) + 'm' : (m / 1000).toFixed(m < 10000 ? 1 : 0) + 'km';
}

export function roundCoord(x, digits = 6) {
  const f = 10 ** digits;
  return Math.round(Number(x) * f) / f;
}

/** 場所ノートのうち、座標があるもの */
export function placeNotes(notes) {
  return (notes || []).filter((n) => !n.deleted && n.type === 'place' && n.place && isValidCoord(n.place.lat, n.place.lng));
}

/** ジャンルでしぼる（'all' か空なら全部）。複数指定も可 */
export function filterPlacesByGenre(notes, genre = 'all') {
  const places = placeNotes(notes);
  if (!genre || genre === 'all' || (Array.isArray(genre) && !genre.length)) return places;
  const set = new Set(Array.isArray(genre) ? genre : [genre]);
  return places.filter((n) => set.has(n.genre || 'other'));
}

export function genreCounts(notes) {
  const m = {};
  for (const n of placeNotes(notes)) { const g = n.genre || 'other'; m[g] = (m[g] || 0) + 1; }
  return m;
}

export function googleMapsNavUrl(lat, lng, name = '') {
  if (!isValidCoord(lat, lng)) return '';
  return 'https://www.google.com/maps/dir/?api=1&destination=' + lat + ',' + lng;
}

export function googleMapsSearchUrl(query) {
  return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(query);
}

/** 近くのお店を探す Overpass クエリ */
export function overpassNearbyQuery(lat, lng, radius = 600, kind = 'all') {
  const around = '(around:' + Math.round(radius) + ',' + roundCoord(lat) + ',' + roundCoord(lng) + ')';
  const parts = [];
  if (kind === 'all' || kind === 'restaurant') parts.push('nwr' + around + '[amenity~"^(restaurant|fast_food|bar|pub|food_court|izakaya)$"]');
  if (kind === 'all' || kind === 'cafe') parts.push('nwr' + around + '[amenity~"^(cafe|ice_cream)$"]', 'nwr' + around + '[shop~"^(bakery|coffee)$"]');
  if (kind === 'all' || kind === 'sight') parts.push('nwr' + around + '[tourism~"^(attraction|museum|viewpoint|gallery|zoo|theme_park)$"]', 'nwr' + around + '[leisure~"^(park|garden)$"]');
  if (kind === 'all' || kind === 'shop') parts.push('nwr' + around + '[shop][shop!~"^(bakery|coffee)$"]');
  return '[out:json][timeout:20];(' + parts.join(';') + ';);out center tags 80;';
}

export const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
export const NOMINATIM_URL = 'https://nominatim.openstreetmap.org';

export function nominatimSearchUrl(q, { lat, lng, limit = 12 } = {}) {
  const p = new URLSearchParams({ q, format: 'jsonv2', addressdetails: '1', limit: String(limit), 'accept-language': 'ja' });
  if (isValidCoord(lat, lng)) {
    const d = 0.05;
    p.set('viewbox', [lng - d, lat + d, lng + d, lat - d].join(','));
  }
  return NOMINATIM_URL + '/search?' + p.toString();
}

export function nominatimReverseUrl(lat, lng) {
  return NOMINATIM_URL + '/reverse?' + new URLSearchParams({ lat: String(lat), lon: String(lng), format: 'jsonv2', 'accept-language': 'ja', zoom: '18' }).toString();
}

function shortAddress(tags = {}, display = '') {
  if (display) return display.replace(/,\s*日本$/, '');
  return [tags['addr:province'] || tags['addr:state'], tags['addr:city'], tags['addr:suburb'], tags['addr:quarter'], tags['addr:block_number'], tags['addr:housenumber']].filter(Boolean).join('');
}

/** Nominatim の結果を共通の形に */
export function normalizeNominatim(items, origin = null) {
  return (items || []).map((it) => {
    const lat = Number(it.lat), lng = Number(it.lon);
    const name = it.name || String(it.display_name || '').split(',')[0];
    return {
      source: 'nominatim',
      osmId: it.osm_type && it.osm_id ? it.osm_type[0] + it.osm_id : null,
      name,
      address: shortAddress({}, it.display_name || ''),
      lat, lng,
      category: [it.category, it.type].filter(Boolean).join(':'),
      genre: guessGenre({ category: it.category, type: it.type }),
      distance: origin && isValidCoord(origin.lat, origin.lng) ? haversine(origin.lat, origin.lng, lat, lng) : null,
    };
  }).filter((p) => isValidCoord(p.lat, p.lng));
}

/** Overpass の結果を共通の形に（近い順） */
export function normalizeOverpass(json, origin = null) {
  const out = [];
  for (const el of json?.elements || []) {
    const lat = el.lat ?? el.center?.lat, lng = el.lon ?? el.center?.lon;
    if (!isValidCoord(lat, lng)) continue;
    const tags = el.tags || {};
    const name = tags['name:ja'] || tags.name || tags['name:en'];
    if (!name) continue;
    out.push({
      source: 'overpass',
      osmId: el.type[0] + el.id,
      name,
      address: shortAddress(tags),
      lat, lng,
      category: tags.amenity || tags.shop || tags.tourism || tags.leisure || '',
      genre: guessGenre(tags),
      distance: origin && isValidCoord(origin.lat, origin.lng) ? haversine(origin.lat, origin.lng, lat, lng) : null,
    });
  }
  if (origin) out.sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
  return out;
}

/** 検索結果から場所ノートの入力をつくる */
export function placeNoteInput(result, { genre, memo = '', tier } = {}) {
  return {
    type: 'place',
    title: result.name || '',
    body: memo,
    genre: genre || result.genre || 'other',
    tier,
    place: { name: result.name || '', address: result.address || '', lat: roundCoord(result.lat), lng: roundCoord(result.lng), osmId: result.osmId || null, category: result.category || '' },
  };
}

// ---------------- ピン止めとコメント ----------------

/**
 * ピン止めシートの入力から場所ノートの入力をつくる。
 * 保存先を指定しなければプライベート。
 */
export function pinDraftInput({ name = '', address = '', lat, lng, genre = 'other', comment = '', tier = 'private', osmId = null, category = '' } = {}) {
  const nm = String(name || '').trim();
  return {
    type: 'place',
    title: nm,
    body: String(comment ?? ''),
    genre: genre || 'other',
    tier: tier === 'drive' ? 'drive' : 'private',
    place: { name: nm, address: String(address || '').trim(), lat: roundCoord(lat), lng: roundCoord(lng), osmId, category },
  };
}

/** 保存ずみのピンのコメント（本文）を書きかえた新しいノート */
export function withPinComment(note, comment, now = Date.now()) {
  return { ...note, body: String(comment ?? ''), updatedAt: now };
}

/** ピンの詳細カードに出すコメント */
export function pinComment(note) {
  return String(note?.body || '');
}

/** 逆ジオコーディングの住所から、場所名の候補（最初の部分）を取り出す */
export function suggestPlaceName(address) {
  const s = String(address || '').trim();
  if (!s) return '';
  const first = s.split(/[,、]/)[0].trim();
  // 「東京都世田谷区…」のような住所そのものは名前にしない
  if (/[都道府県].*[市区町村]|\d/.test(first)) return '';
  return first;
}
