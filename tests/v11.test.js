import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isGoogleMapsUrl, parseGoogleMapsShare, extractCoordsFromMapsUrl, placeNameFromMapsUrl, resolveMapsSharePlace } from '../js/maps-share.js';
import { parseSharePayload } from '../js/share.js';
import { APP_VERSION } from '../js/version.js';
import { createNote } from '../js/notes.js';
import { pinDraftInput } from '../js/map.js';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('v11：Google マップの URL を見分ける', () => {
  for (const u of [
    'https://maps.app.goo.gl/AbCdEf123',
    'https://goo.gl/maps/AbCdEf123',
    'https://maps.google.com/?q=35.6,139.6',
    'https://maps.google.co.jp/?q=35.6,139.6',
    'https://www.google.com/maps/place/Foo',
    'https://www.google.co.jp/maps/place/Foo',
    'https://google.com/maps',
    'https://google.co.jp/maps/@35.6,139.6,15z',
  ]) assert.equal(isGoogleMapsUrl(u), true, u);
  for (const u of [
    'https://example.com/maps',
    'https://goo.gl/abc',
    'https://www.google.com/search?q=maps',
    'https://maps.example.com/maps',
    'not a url',
    '',
  ]) assert.equal(isGoogleMapsUrl(u), false, u);
});

test('v11：Android の Google マップ共有（text に名前・住所・maps.app.goo.gl、url は空）', () => {
  const p = parseGoogleMapsShare({
    title: '',
    text: 'スターバックス 尾山台店\n〒158-0086 東京都世田谷区尾山台3-1-1\nhttps://maps.app.goo.gl/xyz',
    url: '',
  });
  assert.ok(p);
  assert.equal(p.isMapsShare, true);
  assert.equal(p.mapsUrl, 'https://maps.app.goo.gl/xyz');
  assert.equal(p.name, 'スターバックス 尾山台店');
  assert.equal(p.address, '〒158-0086 東京都世田谷区尾山台3-1-1');
  assert.equal(p.searchQuery, 'スターバックス 尾山台店 〒158-0086 東京都世田谷区尾山台3-1-1');
  assert.equal(p.lat, null);
  assert.equal(p.lng, null);
});

test('v11：名前だけ＋短縮リンク、title に名前がある場合、定型文は取り除く', () => {
  const a = parseGoogleMapsShare({ text: 'スターバックス 尾山台店\nhttps://maps.app.goo.gl/xyz' });
  assert.equal(a.name, 'スターバックス 尾山台店');
  assert.equal(a.address, '');
  const b = parseGoogleMapsShare({ title: 'スターバックス 尾山台店', text: 'https://maps.app.goo.gl/xyz', url: '' });
  assert.equal(b.name, 'スターバックス 尾山台店');
  const c = parseGoogleMapsShare({ text: 'Google マップで共有\nhttps://goo.gl/maps/abc' });
  assert.equal(c.mapsUrl, 'https://goo.gl/maps/abc');
  assert.equal(c.name, '');
  const d = parseGoogleMapsShare({ text: 'Check out Starbucks on Google Maps https://maps.app.goo.gl/abc' });
  assert.equal(d.name, 'Starbucks');
});

test('v11：/maps/place/... の URL は !3d/!4d を @ より優先し、パスから名前を取る', () => {
  const url = 'https://www.google.com/maps/place/%E3%82%B9%E3%82%BF%E3%83%BC%E3%83%90%E3%83%83%E3%82%AF%E3%82%B9+%E5%B0%BE%E5%B1%B1%E5%8F%B0%E5%BA%97/@35.100000,139.100000,17z/data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d35.605123!4d139.653456';
  const p = parseGoogleMapsShare({ title: '', text: '', url });
  assert.equal(p.lat, 35.605123);
  assert.equal(p.lng, 139.653456);
  assert.equal(p.name, 'スターバックス 尾山台店');
  assert.equal(placeNameFromMapsUrl(url), 'スターバックス 尾山台店');
  // @ しかなければ表示の中心を使う
  const q = parseGoogleMapsShare({ url: 'https://www.google.com/maps/place/Foo/@35.6,139.65,17z' });
  assert.equal(q.lat, 35.6);
  assert.equal(q.lng, 139.65);
  assert.equal(q.name, 'Foo');
});

test('v11：maps.google.com/?q=緯度,経度 と query / ll / center', () => {
  const p = parseGoogleMapsShare({ url: 'https://maps.google.com/?q=35.605,139.653' });
  assert.equal(p.lat, 35.605);
  assert.equal(p.lng, 139.653);
  assert.equal(p.name, '');
  assert.equal(extractCoordsFromMapsUrl('https://www.google.com/maps/search/?api=1&query=35.1,139.2').lat, 35.1);
  assert.equal(extractCoordsFromMapsUrl('https://maps.google.co.jp/?ll=35.2,139.3').lng, 139.3);
  assert.equal(extractCoordsFromMapsUrl('https://www.google.com/maps?center=-33.8,151.2').lat, -33.8);
  // 範囲外は使わない
  assert.equal(extractCoordsFromMapsUrl('https://maps.google.com/?q=135.605,139.653'), null);
  assert.equal(extractCoordsFromMapsUrl('https://maps.google.com/?q=35.605,239.653'), null);
});

test('v11：Google マップ以外の共有は null（ブックマークのまま）', () => {
  assert.equal(parseGoogleMapsShare({ title: '記事', text: '', url: 'https://example.com/a' }), null);
  assert.equal(parseGoogleMapsShare({ text: 'おもしろい記事 https://example.com/news?id=1' }), null);
  assert.equal(parseGoogleMapsShare({}), null);
  assert.equal(parseGoogleMapsShare(), null);
  const b = parseSharePayload({ title: '記事タイトル', text: '', url: 'https://example.com/a' });
  assert.equal(b.type, 'bookmark');
});

test('v11：短縮リンクは検索で座標と住所を補う（先頭の候補）', async () => {
  const parsed = parseGoogleMapsShare({ text: 'スターバックス 尾山台店\nhttps://maps.app.goo.gl/xyz' });
  const calls = [];
  const search = async (q) => {
    calls.push(q);
    return [
      { name: 'スターバックス コーヒー 尾山台店', address: '東京都世田谷区尾山台3丁目', lat: 35.6061, lng: 139.6542, genre: 'cafe' },
      { name: '別の候補', address: '', lat: 35.7, lng: 139.7 },
    ];
  };
  const r = await resolveMapsSharePlace(parsed, search);
  assert.deepEqual(calls, ['スターバックス 尾山台店']);
  assert.equal(r.lat, 35.6061);
  assert.equal(r.lng, 139.6542);
  assert.equal(r.address, '東京都世田谷区尾山台3丁目');
  assert.equal(r.name, 'スターバックス 尾山台店');
  assert.equal(r.genre, 'cafe');
  assert.equal(r.mapsUrl, 'https://maps.app.goo.gl/xyz');
  assert.equal(r.candidates.length, 2);
  assert.equal(r.resolvedBy, 'search');
});

test('v11：検索が失敗・0件でも名前と mapsUrl は残る', async () => {
  const parsed = parseGoogleMapsShare({ text: 'スターバックス 尾山台店\n〒158-0086 東京都世田谷区尾山台\nhttps://maps.app.goo.gl/xyz' });
  const fail = await resolveMapsSharePlace(parsed, async () => { throw new Error('offline'); });
  assert.equal(fail.lat, null);
  assert.equal(fail.lng, null);
  assert.equal(fail.name, 'スターバックス 尾山台店');
  assert.equal(fail.address, '〒158-0086 東京都世田谷区尾山台');
  assert.equal(fail.mapsUrl, 'https://maps.app.goo.gl/xyz');
  const none = await resolveMapsSharePlace(parsed, async () => []);
  assert.equal(none.lat, null);
  assert.equal(none.name, 'スターバックス 尾山台店');
  assert.equal(none.mapsUrl, 'https://maps.app.goo.gl/xyz');
});

test('v11：URL に座標があれば検索しない。共有された住所は検索結果で上書きしない', async () => {
  let called = 0;
  const parsed = parseGoogleMapsShare({ url: 'https://maps.google.com/?q=35.605,139.653', text: 'どこか' });
  const r = await resolveMapsSharePlace(parsed, async () => { called++; return []; });
  assert.equal(called, 0);
  assert.equal(r.lat, 35.605);
  assert.equal(r.resolvedBy, 'url');
  const p2 = parseGoogleMapsShare({ text: '店\n〒158-0086 東京都世田谷区尾山台\nhttps://maps.app.goo.gl/x' });
  const r2 = await resolveMapsSharePlace(p2, async () => [{ name: '店', address: '別の住所', lat: 35, lng: 139 }]);
  assert.equal(r2.address, '〒158-0086 東京都世田谷区尾山台');
});

test('v11：保存したピンは共有された Google マップのリンク（url）を残せる', () => {
  const input = pinDraftInput({ name: 'スターバックス 尾山台店', address: '東京都世田谷区尾山台', lat: 35.6061, lng: 139.6542, genre: 'cafe', comment: 'おいしい' });
  input.url = 'https://maps.app.goo.gl/xyz';
  const note = createNote(input, {});
  assert.equal(note.type, 'place');
  assert.equal(note.url, 'https://maps.app.goo.gl/xyz');
  assert.equal(note.genre, 'cafe');
  assert.equal(note.body, 'おいしい');
  assert.equal(note.place.lat, 35.6061);
});

test('v11：APP_VERSION は sw.js の VERSION と同じ v11、maps-share.js はキャッシュ対象', () => {
  const sw = read('sw.js');
  const m = sw.match(/const VERSION = '([^']+)'/);
  assert.equal(APP_VERSION, 'v11');
  assert.equal(m[1], APP_VERSION);
  assert.match(sw, /'\.\/js\/maps-share\.js'|'js\/maps-share\.js'/);
});

test('v11：共有の受け取りは POST と GET の両方、アプリは Google マップ共有をピン止めシートへ', () => {
  const sw = read('sw.js');
  assert.match(sw, /e\.request\.method === 'POST'/);
  assert.match(sw, /handleShareTargetGet/);
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.share_target.method, 'POST');
  assert.equal(manifest.share_target.params.title, 'title');
  assert.equal(manifest.share_target.params.text, 'text');
  assert.equal(manifest.share_target.params.url, 'url');
  const app = read('js/app.js');
  assert.match(app, /parseGoogleMapsShare\(s\)/);
  assert.match(app, /handleMapsShare\(mapsShare\)/);
  assert.match(app, /Googleマップの場所を取得中\.\.\./);
  assert.match(app, /if \(r\.mapsUrl\) input\.url = r\.mapsUrl/);
  assert.match(app, /shareFromQuery/);
});

test('v11：検索候補が共有された名前・住所と合わなければ、別の場所にピンを置かない', async () => {
  const parsed = parseGoogleMapsShare({ text: 'スターバックス 尾山台店\n〒158-0086 東京都世田谷区尾山台3-1-1\nhttps://maps.app.goo.gl/xyz' });
  const r = await resolveMapsSharePlace(parsed, async () => [
    { name: 'スターバックス コーヒー 奥沢2丁目店', address: '〒158-0083 東京都世田谷区奥沢２丁目３８−９', lat: 35.6073471, lng: 139.6710992 },
    { name: 'ドトールコーヒーショップ 尾山台店', address: '〒158-0086 東京都世田谷区尾山台３丁目３４−８', lat: 35.6069199, lng: 139.6533136 },
  ]);
  assert.equal(r.lat, null);
  assert.equal(r.lng, null);
  assert.equal(r.resolvedBy, 'ambiguous');
  assert.equal(r.name, 'スターバックス 尾山台店');
  assert.equal(r.address, '〒158-0086 東京都世田谷区尾山台3-1-1');
  assert.equal(r.mapsUrl, 'https://maps.app.goo.gl/xyz');
  assert.equal(r.candidates.length, 2);
});

test('v11：住所がなくても、名前（ブランド）が合う候補を選ぶ', async () => {
  const parsed = parseGoogleMapsShare({ text: 'ドトール 尾山台店\nhttps://maps.app.goo.gl/posttest' });
  const r = await resolveMapsSharePlace(parsed, async () => [
    { name: 'ドトールコーヒーショップ 尾山台店', address: '東京都世田谷区尾山台３丁目３４−８', lat: 35.60692, lng: 139.653314 },
  ]);
  assert.equal(r.lat, 35.60692);
  assert.equal(r.resolvedBy, 'search');
  const p2 = parseGoogleMapsShare({ text: 'ローソン 尾山台店\nhttps://maps.app.goo.gl/gettest' });
  const r2 = await resolveMapsSharePlace(p2, async () => [
    { name: 'セブン-イレブン 世田谷尾山台店', address: '東京都世田谷区尾山台', lat: 35.60, lng: 139.65 },
    { name: 'ローソン 世田谷尾山台店', address: '東京都世田谷区等々力', lat: 35.6056, lng: 139.6525 },
  ]);
  assert.equal(r2.lat, 35.6056);
});
