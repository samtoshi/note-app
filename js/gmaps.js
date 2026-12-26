// Google マップ（任意の API キー）と地図エンジンの選択。キーはこの端末の localStorage にだけ保存する。

export const GMAPS_KEY_STORAGE = 'note-app-gmaps-key';
export const MAP_ENGINE_STORAGE = 'note-app-map-engine';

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

export function getMapsKey(storage = globalThis.localStorage) { return String(safeGet(storage, GMAPS_KEY_STORAGE) || '').trim(); }
export function setMapsKey(key, storage = globalThis.localStorage) { safeSet(storage, GMAPS_KEY_STORAGE, String(key || '').trim()); }
export function getMapEnginePref(storage = globalThis.localStorage) { return normalizeEngine(safeGet(storage, MAP_ENGINE_STORAGE) || 'osm'); }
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

/** Google Places のテキスト検索（Promise） */
export function googleTextSearch(maps, map, query, location) {
  return new Promise((resolve, reject) => {
    if (!maps?.places?.PlacesService) { reject(new Error('Places が使えません')); return; }
    const svc = new maps.places.PlacesService(map);
    const req = { query, language: 'ja' };
    if (location) { req.location = location; req.radius = 5000; }
    svc.textSearch(req, (results, status) => {
      const S = maps.places.PlacesServiceStatus;
      if (status === S.OK || status === S.ZERO_RESULTS) resolve(results || []);
      else reject(new Error('Places ' + status));
    });
  });
}

/** Google Places の近くの検索（Promise） */
export function googleNearbySearch(maps, map, location, kind = 'all') {
  return new Promise((resolve, reject) => {
    if (!maps?.places?.PlacesService) { reject(new Error('Places が使えません')); return; }
    const svc = new maps.places.PlacesService(map);
    const type = kind === 'cafe' ? 'cafe' : kind === 'shop' ? 'store' : 'restaurant';
    svc.nearbySearch({ location, radius: 700, type, language: 'ja' }, (results, status) => {
      const S = maps.places.PlacesServiceStatus;
      if (status === S.OK || status === S.ZERO_RESULTS) resolve(results || []);
      else reject(new Error('Places ' + status));
    });
  });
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
