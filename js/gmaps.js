// Google マップ（組みこみの API キー、または自分で入れた API キー）と地図エンジンの選択。
// 自分で入れたキーはこの端末の localStorage にだけ保存する。組みこみのキーはこのアプリの URL だけで使えるよう制限されている。

export const GMAPS_KEY_STORAGE = 'note-app-gmaps-key';
export const MAP_ENGINE_STORAGE = 'note-app-map-engine';

/** 組みこみの Google Maps API キー（note-app-957fb.web.app などの URL に制限ずみ）。どの端末でも最初から Google マップを使う */
export const DEFAULT_GMAPS_KEY = 'AIzaSyCjQQsF8nfr7odmHocKhg4oaCodp-tak3o';
/** 何も選んでいないときの地図 */
export const DEFAULT_MAP_ENGINE = 'google';

export const MAP_ENGINES = [
  { id: 'google', label: 'Googleマップ' },
  { id: 'osm', label: 'OpenStreetMap（無料・キー不要）' },
];

export function normalizeEngine(v) {
  return v === 'google' || v === 'osm' ? v : 'osm';
}

/** ざっくりしたキーの形チェック（Google の API キーは AIza で始まる39文字） */
export function isLikelyMapsKey(key) {
  return /^AIza[0-9A-Za-z_\-]{20,}$/.test(String(key || '').trim());
}

function safeGet(storage, k) { try { return storage?.getItem(k) ?? ''; } catch { return ''; } }
function safeSet(storage, k, v) { try { if (v) storage?.setItem(k, v); else storage?.removeItem(k); } catch { /* 保存できなくても動く */ } }

/** この端末に保存した自分の API キー（なければ空文字） */
export function getStoredMapsKey(storage = globalThis.localStorage) { return String(safeGet(storage, GMAPS_KEY_STORAGE) || '').trim(); }
/** 使う API キー。自分で入れたキーがあればそれ、なければ組みこみのキー */
export function getMapsKey(storage = globalThis.localStorage) { return getStoredMapsKey(storage) || DEFAULT_GMAPS_KEY; }
export function setMapsKey(key, storage = globalThis.localStorage) { safeSet(storage, GMAPS_KEY_STORAGE, String(key || '').trim()); }
/** 選んでいる地図。保存がなければ Google マップ（設定で OpenStreetMap にも変えられる） */
export function getMapEnginePref(storage = globalThis.localStorage) {
  const v = safeGet(storage, MAP_ENGINE_STORAGE);
  return v === 'google' || v === 'osm' ? v : DEFAULT_MAP_ENGINE;
}
export function setMapEnginePref(engine, storage = globalThis.localStorage) { safeSet(storage, MAP_ENGINE_STORAGE, normalizeEngine(engine)); }

/**
 * どの地図を使うか決める。
 * Google マップを選んでいてキーがあるときだけ Google。キーがなければ OpenStreetMap。
 */
export function resolveMapEngine({ engine, key } = {}) {
  const pref = normalizeEngine(engine);
  const k = String(key || '').trim();
  if (pref === 'google' && k) return { engine: 'google', key: k, reason: '' };
  if (pref === 'google' && !k) return { engine: 'osm', key: '', reason: 'no-key' };
  return { engine: 'osm', key: k, reason: '' };
}

/** Google マップが読みこめなかったときの切り替え先 */
export function fallbackEngine(reason = 'load-failed') {
  return { engine: 'osm', reason, message: 'Googleマップを読みこめなかったので、OpenStreetMap の地図で表示します' + (reason === 'auth' ? '（APIキーと制限を確認してください）' : '') };
}

export function googleMapsScriptUrl(key) {
  return 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(String(key || '').trim())
    + '&libraries=places&language=ja&region=JP&loading=async&callback=__noteAppGmapsReady';
}

/** オブシディアン／チャコール＋アンバーゴールドに合わせたダークスタイル */
export const DARK_GOOGLE_STYLE = [
  { elementType: 'geometry', stylers: [{ color: '#131720' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#9aa4b5' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#0b0d11' }] },
  { featureType: 'administrative', elementType: 'geometry.stroke', stylers: [{ color: '#34405a' }] },
  { featureType: 'administrative.land_parcel', elementType: 'labels.text.fill', stylers: [{ color: '#6b7587' }] },
  { featureType: 'landscape.man_made', elementType: 'geometry', stylers: [{ color: '#161b25' }] },
  { featureType: 'poi', elementType: 'geometry', stylers: [{ color: '#1b212e' }] },
  { featureType: 'poi', elementType: 'labels.text.fill', stylers: [{ color: '#b8a27a' }] },
  { featureType: 'poi.park', elementType: 'geometry', stylers: [{ color: '#16211d' }] },
  { featureType: 'poi.park', elementType: 'labels.text.fill', stylers: [{ color: '#7f9a86' }] },
  { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#222a3a' }] },
  { featureType: 'road', elementType: 'geometry.stroke', stylers: [{ color: '#1b212e' }] },
  { featureType: 'road', elementType: 'labels.text.fill', stylers: [{ color: '#8b95a7' }] },
  { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#2e3749' }] },
  { featureType: 'road.highway', elementType: 'geometry.stroke', stylers: [{ color: '#3a3322' }] },
  { featureType: 'road.highway', elementType: 'labels.text.fill', stylers: [{ color: '#d4a64a' }] },
  { featureType: 'transit', elementType: 'geometry', stylers: [{ color: '#1b212e' }] },
  { featureType: 'transit.station', elementType: 'labels.text.fill', stylers: [{ color: '#c9a45c' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#07090d' }] },
  { featureType: 'water', elementType: 'labels.text.fill', stylers: [{ color: '#4f5d75' }] },
];

let loadPromise = null;
let loadedKey = '';

/** Google Maps JavaScript API を読みこむ。失敗・キー不正なら reject */
export function loadGoogleMaps(key, { timeoutMs = 15000 } = {}) {
  const k = String(key || '').trim();
  if (!k) return Promise.reject(new Error('Google マップの API キーがありません'));
  if (globalThis.google?.maps?.Map && loadedKey === k) return Promise.resolve(globalThis.google.maps);
  if (loadPromise && loadedKey === k) return loadPromise;
  loadedKey = k;
  loadPromise = new Promise((resolve, reject) => {
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (globalThis.gm_authFailure === authFail) globalThis.gm_authFailure = undefined;
      if (err) { loadPromise = null; reject(err); } else resolve(globalThis.google.maps);
    };
    const authFail = () => finish(Object.assign(new Error('Google マップの API キーが正しくないか、このサイトでは使えません'), { reason: 'auth' }));
    globalThis.gm_authFailure = authFail;
    const timer = setTimeout(() => finish(new Error('Google マップの読みこみに時間がかかっています')), timeoutMs);
    globalThis.__noteAppGmapsReady = () => {
      if (globalThis.google?.maps?.Map) finish(null); else finish(new Error('Google マップを読みこめませんでした'));
    };
    const s = document.createElement('script');
    s.src = googleMapsScriptUrl(k);
    s.async = true;
    s.onerror = () => finish(new Error('Google マップを読みこめませんでした（オフライン？）'));
    document.head.appendChild(s);
  });
  return loadPromise;
}

function latLngOf(loc) {
  if (!loc) return null;
  const lat = typeof loc.lat === 'function' ? loc.lat() : loc.lat;
  const lng = typeof loc.lng === 'function' ? loc.lng() : loc.lng;
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

/** Places / Geocoder の結果を共通の形に */
export function normalizeGooglePlaces(results, origin = null, guessGenre = () => 'other', distance = null) {
  return (results || []).map((r) => {
    const p = latLngOf(r.geometry?.location);
    if (!p) return null;
    const types = r.types || [];
    let genre = 'other';
    if (types.includes('cafe') || types.includes('bakery')) genre = 'cafe';
    else if (types.some((t) => ['restaurant', 'bar', 'meal_takeaway', 'food'].includes(t))) genre = 'restaurant';
    else if (types.some((t) => ['tourist_attraction', 'museum', 'park', 'amusement_park', 'zoo', 'aquarium', 'art_gallery'].includes(t))) genre = 'sight';
    else if (types.some((t) => t === 'store' || t.endsWith('_store') || t === 'shopping_mall' || t === 'supermarket')) genre = 'shop';
    else genre = guessGenre({ category: types[0] || '' });
    return {
      source: 'google',
      osmId: null,
      googlePlaceId: r.place_id || null,
      name: r.name || String(r.formatted_address || r.vicinity || '').split(/[,、]/)[0],
      address: String(r.formatted_address || r.vicinity || '').replace(/^日本、?/, '').replace(/〒\d{3}-\d{4}\s*/, ''),
      lat: p.lat, lng: p.lng,
      category: types[0] || '',
      genre,
      distance: origin && distance ? distance(origin.lat, origin.lng, p.lat, p.lng) : null,
    };
  }).filter(Boolean);
}

/** 新しい Places API（Place）の結果を、古い PlacesService の結果と同じ形にする */
export function placeToLegacy(p) {
  if (!p) return null;
  const dn = p.displayName;
  const name = typeof dn === 'string' ? dn : (dn?.text || p.name || '');
  return {
    name,
    formatted_address: p.formattedAddress || p.formatted_address || '',
    geometry: { location: p.location },
    place_id: p.id || p.place_id || null,
    types: p.types || [],
  };
}

const PLACE_FIELDS = ['id', 'displayName', 'formattedAddress', 'location', 'types'];

function legacyTextSearch(maps, map, query, location) {
  return new Promise((resolve, reject) => {
    if (!maps?.places?.PlacesService) { reject(new Error('Places が使えません')); return; }
    try {
      const svc = new maps.places.PlacesService(map);
      const req = { query, language: 'ja' };
      if (location) { req.location = location; req.radius = 5000; }
      svc.textSearch(req, (results, status) => {
        const S = maps.places.PlacesServiceStatus || {};
        if (status === (S.OK ?? 'OK') || status === (S.ZERO_RESULTS ?? 'ZERO_RESULTS')) resolve(results || []);
        else reject(new Error('Places ' + status));
      });
    } catch (e) { reject(e); }
  });
}

function legacyNearbySearch(maps, map, location, type) {
  return new Promise((resolve, reject) => {
    if (!maps?.places?.PlacesService) { reject(new Error('Places が使えません')); return; }
    try {
      const svc = new maps.places.PlacesService(map);
      svc.nearbySearch({ location, radius: 700, type, language: 'ja' }, (results, status) => {
        const S = maps.places.PlacesServiceStatus || {};
        if (status === (S.OK ?? 'OK') || status === (S.ZERO_RESULTS ?? 'ZERO_RESULTS')) resolve(results || []);
        else reject(new Error('Places ' + status));
      });
    } catch (e) { reject(e); }
  });
}

async function newPlaceClass(maps) {
  let Place = maps?.places?.Place;
  if (typeof Place?.searchByText !== 'function' && typeof maps?.importLibrary === 'function') {
    try { Place = (await maps.importLibrary('places'))?.Place; } catch { /* 読みこめなければ使えない */ }
  }
  return Place || null;
}

/**
 * Google Places のテキスト検索（Promise）。
 * 古い PlacesService が使えない・エラーのときは新しい Place.searchByText を試す。
 * どちらもだめなら reject（呼び出し側が OpenStreetMap / Nominatim で探す）。
 */
export async function googleTextSearch(maps, map, query, location) {
  let firstErr;
  try { return await legacyTextSearch(maps, map, query, location); } catch (e) { firstErr = e; }
  const Place = await newPlaceClass(maps);
  if (typeof Place?.searchByText !== 'function') throw firstErr;
  const req = { textQuery: String(query || ''), fields: PLACE_FIELDS, language: 'ja', region: 'jp' };
  if (location) req.locationBias = { center: location, radius: 5000 };
  const { places } = await Place.searchByText(req);
  return (places || []).map(placeToLegacy).filter(Boolean);
}

/**
 * Google Places の近くの検索（Promise）。
 * 古い PlacesService が使えない・エラーのときは新しい Place.searchNearby を試す。
 * どちらもだめなら reject（呼び出し側が OpenStreetMap / Overpass で探す）。
 */
export async function googleNearbySearch(maps, map, location, kind = 'all') {
  const type = kind === 'cafe' ? 'cafe' : kind === 'shop' ? 'store' : 'restaurant';
  let firstErr;
  try { return await legacyNearbySearch(maps, map, location, type); } catch (e) { firstErr = e; }
  const Place = await newPlaceClass(maps);
  if (typeof Place?.searchNearby !== 'function') throw firstErr;
  const req = { fields: PLACE_FIELDS, locationRestriction: { center: location, radius: 700 }, language: 'ja', region: 'jp', maxResultCount: 20 };
  if (kind === 'shop') req.includedTypes = ['store']; else req.includedPrimaryTypes = [type];
  const { places } = await Place.searchNearby(req);
  return (places || []).map(placeToLegacy).filter(Boolean);
}

/** 逆ジオコーディング（住所と、あれば場所の名前） */
export function googleReverseGeocode(maps, lat, lng) {
  return new Promise((resolve) => {
    try {
      const gc = new maps.Geocoder();
      gc.geocode({ location: { lat, lng }, language: 'ja' }, (results, status) => {
        if (status !== 'OK' || !results?.length) { resolve({ name: '', address: '' }); return; }
        const r = results[0];
        const address = String(r.formatted_address || '').replace(/^日本、?/, '').replace(/〒\d{3}-\d{4}\s*/, '');
        const poi = results.find((x) => (x.types || []).some((t) => ['point_of_interest', 'establishment', 'premise'].includes(t)));
        const name = poi ? String(poi.address_components?.[0]?.long_name || '') : '';
        resolve({ name, address });
      });
    } catch { resolve({ name: '', address: '' }); }
  });
}
