import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allGenres, genreInfo, guessGenre, haversine, formatDistance, filterPlacesByGenre, placeNotes, genreCounts,
  googleMapsNavUrl, overpassNearbyQuery, normalizeNominatim, normalizeOverpass, placeNoteInput, isValidCoord, slugGenre,
} from '../js/map.js';
import { createNote } from '../js/notes.js';

const places = [
  createNote({ id: 'p1', type: 'place', genre: 'cafe', place: { name: 'A', lat: 35.607, lng: 139.669 } }),
  createNote({ id: 'p2', type: 'place', genre: 'restaurant', place: { name: 'B', lat: 35.61, lng: 139.67 } }),
  createNote({ id: 'p3', type: 'place', place: { name: 'C', lat: 35.62, lng: 139.66 } }),
  createNote({ id: 'p4', type: 'place', genre: 'cafe', place: { name: '座標なし' } }),
  createNote({ id: 'm1', type: 'memo', title: 'メモ' }),
  { ...createNote({ id: 'p5', type: 'place', genre: 'cafe', place: { name: '削除', lat: 35, lng: 139 } }), deleted: true },
];

test('ジャンル：標準の5つと追加ジャンル', () => {
  const g = allGenres();
  assert.deepEqual(g.map((x) => x.id), ['restaurant', 'cafe', 'sight', 'shop', 'other']);
  const g2 = allGenres([{ label: '病院', emoji: '🏥' }]);
  assert.equal(g2.length, 6);
  assert.equal(g2[5].label, '病院');
  assert.equal(g2[5].id, slugGenre('病院'));
  assert.ok(g2[5].color);
  assert.equal(genreInfo('unknown', []).id, 'other');
});

test('ジャンルのしぼりこみ：座標のある場所ノートだけ', () => {
  assert.deepEqual(placeNotes(places).map((n) => n.id), ['p1', 'p2', 'p3']);
  assert.deepEqual(filterPlacesByGenre(places, 'all').map((n) => n.id), ['p1', 'p2', 'p3']);
  assert.deepEqual(filterPlacesByGenre(places, 'cafe').map((n) => n.id), ['p1']);
  assert.deepEqual(filterPlacesByGenre(places, 'other').map((n) => n.id), ['p3']);
  assert.deepEqual(filterPlacesByGenre(places, ['cafe', 'restaurant']).map((n) => n.id), ['p1', 'p2']);
  assert.deepEqual(genreCounts(places), { cafe: 1, restaurant: 1, other: 1 });
});

test('距離の計算', () => {
  // 東京駅〜新宿駅 およそ 6.3km
  const d = haversine(35.6812, 139.7671, 35.6896, 139.7006);
  assert.ok(d > 5800 && d < 6800, 'distance=' + d);
  assert.equal(haversine(35, 139, 35, 139), 0);
  assert.equal(formatDistance(350), '350m');
  assert.equal(formatDistance(1234), '1.2km');
});

test('座標のチェックと Google マップのナビリンク', () => {
  assert.equal(isValidCoord(35, 139), true);
  assert.equal(isValidCoord(95, 139), false);
  assert.equal(isValidCoord(null, 139), false);
  const url = googleMapsNavUrl(35.607, 139.669);
  assert.ok(url.startsWith('https://www.google.com/maps/dir/?api=1&destination=35.607,139.669'));
  assert.equal(googleMapsNavUrl(null, null), '');
});

test('Overpass クエリと結果の変換', () => {
  const q = overpassNearbyQuery(35.607, 139.669, 500, 'cafe');
  assert.ok(q.includes('around:500,35.607,139.669'));
  assert.ok(q.includes('cafe'));
  assert.ok(!q.includes('restaurant'));
  const items = normalizeOverpass({ elements: [
    { type: 'node', id: 1, lat: 35.61, lon: 139.67, tags: { name: '遠いレストラン', amenity: 'restaurant' } },
    { type: 'node', id: 2, lat: 35.6071, lon: 139.6691, tags: { name: '近いカフェ', amenity: 'cafe' } },
    { type: 'way', id: 3, center: { lat: 35.608, lon: 139.668 }, tags: { name: '本屋', shop: 'books' } },
    { type: 'node', id: 4, lat: 35.6, lon: 139.6, tags: { amenity: 'cafe' } },
  ] }, { lat: 35.607, lng: 139.669 });
  assert.deepEqual(items.map((x) => x.name), ['近いカフェ', '本屋', '遠いレストラン']);
  assert.deepEqual(items.map((x) => x.genre), ['cafe', 'shop', 'restaurant']);
  assert.equal(items[1].osmId, 'w3');
});

test('Nominatim の結果の変換とジャンル推定', () => {
  const items = normalizeNominatim([{ lat: '35.6', lon: '139.6', name: '公園', display_name: '公園, 世田谷区, 東京都, 日本', category: 'leisure', type: 'park', osm_type: 'way', osm_id: 9 }]);
  assert.equal(items[0].genre, 'sight');
  assert.equal(items[0].lat, 35.6);
  assert.equal(guessGenre({ amenity: 'cafe' }), 'cafe');
  assert.equal(guessGenre({ shop: 'convenience' }), 'shop');
  assert.equal(guessGenre({}), 'other');
});

test('検索結果から場所ノートの入力をつくる', () => {
  const input = placeNoteInput({ name: 'カフェA', address: '尾山台', lat: 35.6071234567, lng: 139.6691234567, osmId: 'n1' }, { memo: 'おいしい' });
  assert.equal(input.type, 'place');
  assert.equal(input.genre, 'other');
  assert.equal(input.place.lat, 35.607123);
  const note = createNote(input);
  assert.equal(note.tier, 'private');
  assert.equal(note.place.name, 'カフェA');
  assert.equal(note.body, 'おいしい');
  const n2 = createNote(placeNoteInput({ name: 'B', lat: 1, lng: 2, genre: 'cafe' }, { genre: 'shop', tier: 'drive' }));
  assert.equal(n2.genre, 'shop');
  assert.equal(n2.tier, 'drive');
});
