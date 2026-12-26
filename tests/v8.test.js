import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_GMAPS_KEY, getMapsKey, getStoredMapsKey, setMapsKey, getMapEnginePref, setMapEnginePref,
  resolveMapEngine, isLikelyMapsKey, googleTextSearch, googleNearbySearch, normalizeGooglePlaces, placeToLegacy,
} from '../js/gmaps.js';

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

test('v8：組みこみの API キーがあり、保存がなければ Google マップを使う', () => {
  assert.equal(DEFAULT_GMAPS_KEY, 'AIzaSyCjQQsF8nfr7odmHocKhg4oaCodp-tak3o');
  assert.equal(isLikelyMapsKey(DEFAULT_GMAPS_KEY), true);
  const st = memStorage();
  assert.equal(getMapsKey(st), DEFAULT_GMAPS_KEY);
  assert.equal(getMapEnginePref(st), 'google');
  const choice = resolveMapEngine({ engine: getMapEnginePref(st), key: getMapsKey(st) });
  assert.deepEqual(choice, { engine: 'google', key: DEFAULT_GMAPS_KEY, reason: '' });
});

test('v8：自分で入れたキーが優先され、設定で OpenStreetMap を選べば OpenStreetMap のまま', () => {
  const st = memStorage();
  setMapsKey('AIzaSyMyOwnKeyMyOwnKeyMyOwnKey12345', st);
  assert.equal(getMapsKey(st), 'AIzaSyMyOwnKeyMyOwnKeyMyOwnKey12345');
  setMapsKey('', st);
  assert.equal(getStoredMapsKey(st), '');
  assert.equal(getMapsKey(st), DEFAULT_GMAPS_KEY);
  setMapEnginePref('osm', st);
  assert.equal(getMapEnginePref(st), 'osm');
  assert.equal(resolveMapEngine({ engine: getMapEnginePref(st), key: getMapsKey(st) }).engine, 'osm');
  setMapEnginePref('google', st);
  assert.equal(getMapEnginePref(st), 'google');
});

const legacyResult = { name: '古い検索', formatted_address: '日本、東京都世田谷区', geometry: { location: { lat: () => 35.6, lng: () => 139.67 } }, place_id: 'old1', types: ['cafe'] };
const newPlace = { id: 'new1', displayName: '新しい検索', formattedAddress: '日本、東京都世田谷区尾山台', location: { lat: () => 35.61, lng: () => 139.66 }, types: ['restaurant'] };

test('v8：PlacesService が使えるときはそのまま使う', async () => {
  let called = 0;
  const maps = {
    places: {
      PlacesServiceStatus: { OK: 'OK', ZERO_RESULTS: 'ZERO_RESULTS' },
      PlacesService: class { constructor() {} textSearch(req, cb) { called++; cb([legacyResult], 'OK'); } nearbySearch(req, cb) { called++; cb([], 'ZERO_RESULTS'); } },
      Place: { searchByText: async () => { throw new Error('呼ばれないはず'); } },
    },
  };
  const r = await googleTextSearch(maps, {}, 'カフェ', { lat: 35.6, lng: 139.67 });
  assert.equal(r[0].name, '古い検索');
  const n = await googleNearbySearch(maps, {}, { lat: 35.6, lng: 139.67 }, 'cafe');
  assert.deepEqual(n, []);
  assert.equal(called, 2);
});

test('v8：PlacesService がエラー・使えないときは新しい Place で探す', async () => {
  const mapsErr = {
    places: {
      PlacesServiceStatus: { OK: 'OK', ZERO_RESULTS: 'ZERO_RESULTS' },
      PlacesService: class { textSearch(req, cb) { cb(null, 'REQUEST_DENIED'); } nearbySearch(req, cb) { cb(null, 'REQUEST_DENIED'); } },
      Place: {
        searchByText: async (req) => { assert.equal(req.textQuery, 'ラーメン'); return { places: [newPlace] }; },
        searchNearby: async (req) => { assert.deepEqual(req.includedPrimaryTypes, ['cafe']); return { places: [newPlace] }; },
      },
    },
  };
  const r = await googleTextSearch(mapsErr, {}, 'ラーメン', { lat: 35.6, lng: 139.67 });
  const items = normalizeGooglePlaces(r, null, () => 'other', null);
  assert.equal(items[0].name, '新しい検索');
  assert.equal(items[0].googlePlaceId, 'new1');
  assert.equal(items[0].lat, 35.61);
  const n = await googleNearbySearch(mapsErr, {}, { lat: 35.6, lng: 139.67 }, 'cafe');
  assert.equal(n[0].name, '新しい検索');

  // PlacesService そのものがない（新しい API だけ）
  const mapsNewOnly = { places: { Place: { searchByText: async () => ({ places: [newPlace] }) } } };
  assert.equal((await googleTextSearch(mapsNewOnly, {}, 'x', null))[0].place_id, 'new1');

  // importLibrary で読みこむ場合
  const mapsImport = { places: {}, importLibrary: async () => ({ Place: { searchByText: async () => ({ places: [newPlace] }) } }) };
  assert.equal((await googleTextSearch(mapsImport, {}, 'x', null))[0].name, '新しい検索');
});

test('v8：PlacesService も Place もだめなら reject（呼び出し側が OpenStreetMap で探す）', async () => {
  await assert.rejects(googleTextSearch({ places: {} }, {}, 'x', null));
  await assert.rejects(googleNearbySearch({}, {}, { lat: 1, lng: 2 }, 'all'));
  const mapsBothFail = {
    places: {
      PlacesService: class { textSearch(req, cb) { cb(null, 'OVER_QUERY_LIMIT'); } },
      Place: { searchByText: async () => { throw new Error('Place error'); } },
    },
  };
  await assert.rejects(googleTextSearch(mapsBothFail, {}, 'x', null));
  assert.equal(placeToLegacy({ displayName: { text: 'オブジェクト名' }, id: 'a' }).name, 'オブジェクト名');
  const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(app, /Places 検索に失敗。OpenStreetMap で探します/);
});

test('v8：サービスワーカーは v8', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.match(sw, /const VERSION = 'v8'/);
});
