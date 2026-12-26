import test from 'node:test';
import assert from 'node:assert/strict';
import { firefoxIntentUrl, externalLink, externalLinkAttrs, extractUrls, isAndroid } from '../js/links.js';
import { pinDraftInput, withPinComment, filterPlacesByGenre, suggestPlaceName } from '../js/map.js';
import { createNote, applyPrivateVisibility } from '../js/notes.js';
import { resolveMapEngine, fallbackEngine, normalizeEngine, isLikelyMapsKey, googleMapsScriptUrl, setMapsKey, getMapsKey, setMapEnginePref, getMapEnginePref, getStoredMapsKey, DEFAULT_GMAPS_KEY, DARK_GOOGLE_STYLE, normalizeGooglePlaces } from '../js/gmaps.js';
import { parseEnex, parseEnexDate, stripMediaMarks, enexNoteType, decodeEntities } from '../js/enex.js';

const ANDROID = 'Mozilla/5.0 (Linux; Android 16; Pixel 9 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

// ---------- Firefox intent ----------

test('Firefox intent：https の URL', () => {
  assert.equal(
    firefoxIntentUrl('https://example.com/path'),
    'intent://example.com/path#Intent;scheme=https;package=org.mozilla.firefox;S.browser_fallback_url=https%3A%2F%2Fexample.com%2Fpath;end',
  );
});

test('Firefox intent：http とクエリ', () => {
  const u = firefoxIntentUrl('http://example.com/path?q=1&r=2');
  assert.ok(u.startsWith('intent://example.com/path?q=1&r=2#Intent;scheme=http;'));
  assert.ok(u.includes('S.browser_fallback_url=' + encodeURIComponent('http://example.com/path?q=1&r=2')));
  assert.ok(u.endsWith(';end'));
});

test('Firefox intent：#フラグメントは %23 にして #Intent; を1つだけにする', () => {
  const orig = 'https://example.com/path?q=1#h';
  const u = firefoxIntentUrl(orig);
  assert.equal(u, 'intent://example.com/path?q=1%23h#Intent;scheme=https;package=org.mozilla.firefox;S.browser_fallback_url=' + encodeURIComponent(orig) + ';end');
  assert.equal(u.split('#').length - 1, 1);
  assert.equal(decodeURIComponent(u.match(/S\.browser_fallback_url=([^;]+);end$/)[1]), orig);
});

test('Firefox intent：パスの ; は intent の区切りとぶつからないように逃がす', () => {
  const u = firefoxIntentUrl('https://example.com/a;b');
  assert.ok(u.startsWith('intent://example.com/a%3Bb#Intent;'));
});

test('Android で設定 ON（初期値）なら Firefox の intent、新しいタブは開かない', () => {
  assert.equal(isAndroid(ANDROID), true);
  const l = externalLink('https://example.com/', { ua: ANDROID });
  assert.equal(l.firefox, true);
  assert.ok(l.href.startsWith('intent://example.com/'));
  assert.equal(l.target, '');
  assert.match(externalLinkAttrs('https://example.com/', { ua: ANDROID }), /^href="intent:\/\/example\.com\/#Intent;[^"]*" rel="noopener noreferrer" data-firefox="1"$/);
});

test('PC・iPhone ではそのまま https を新しいタブで開く', () => {
  for (const ua of [WINDOWS, IPHONE]) {
    const l = externalLink('https://example.com/path?q=1#h', { ua });
    assert.deepEqual(l, { href: 'https://example.com/path?q=1#h', target: '_blank', rel: 'noopener noreferrer', firefox: false });
  }
});

test('設定 OFF なら Android でもそのまま', () => {
  const l = externalLink('https://example.com/', { ua: ANDROID, openLinksInFirefox: false });
  assert.equal(l.href, 'https://example.com/');
  assert.equal(l.target, '_blank');
});

test('Google マップのナビは Android でも intent にしない', () => {
  const nav = 'https://www.google.com/maps/dir/?api=1&destination=35.6,139.6';
  const l = externalLink(nav, { ua: ANDROID, firefox: false });
  assert.equal(l.href, nav);
  assert.equal(l.target, '_blank');
});

test('http(s) 以外は書きかえない', () => {
  assert.equal(externalLink('mailto:a@example.com', { ua: ANDROID }).href, 'mailto:a@example.com');
  assert.equal(externalLink('docs/SETUP.md', { ua: ANDROID }).firefox, false);
});

test('本文の中の URL を取り出す', () => {
  assert.deepEqual(extractUrls('見て https://a.example/x。あと (https://b.example/y?z=1#h) と https://a.example/x'), ['https://a.example/x', 'https://b.example/y?z=1#h']);
  assert.deepEqual(extractUrls('リンクなし ftp://x'), []);
});

// ---------- ピンのコメントとプライベート ----------

test('新しいピンは保存先を指定しなければプライベート、コメントは本文に入る', () => {
  const input = pinDraftInput({ name: ' 喫茶テスト ', address: '東京都', lat: 35.12345678, lng: 139.6, genre: 'cafe', comment: '静かで良い' });
  const note = createNote(input);
  assert.equal(note.type, 'place');
  assert.equal(note.tier, 'private');
  assert.equal(note.body, '静かで良い');
  assert.equal(note.place.name, '喫茶テスト');
  assert.equal(note.place.lat, 35.123457);
  assert.equal(note.genre, 'cafe');
  assert.equal(createNote(pinDraftInput({ name: 'a', lat: 1, lng: 2, tier: 'drive' })).tier, 'drive');
});

test('ピンのコメントを書きかえると updatedAt が進み、ほかは変わらない', () => {
  const note = createNote(pinDraftInput({ name: '店', lat: 35, lng: 139, comment: '前のコメント', tier: 'drive' }), undefined, 1000);
  const upd = withPinComment(note, '新しいコメント', 2000);
  assert.equal(upd.body, '新しいコメント');
  assert.equal(upd.updatedAt, 2000);
  assert.equal(upd.id, note.id);
  assert.equal(upd.tier, 'drive');
  assert.deepEqual(upd.place, note.place);
  assert.equal(note.body, '前のコメント');
});

test('プライベートのピンはプライベート表示 OFF のとき地図に出ない', () => {
  const pins = [
    createNote(pinDraftInput({ name: '通常ピン', lat: 35.6, lng: 139.6, tier: 'drive', genre: 'cafe' })),
    createNote(pinDraftInput({ name: '秘密ピン', lat: 35.61, lng: 139.61, comment: '内緒', genre: 'cafe' })),
  ];
  assert.equal(pins[1].tier, 'private');
  assert.deepEqual(filterPlacesByGenre(applyPrivateVisibility(pins, false), 'all').map((n) => n.place.name), ['通常ピン']);
  assert.deepEqual(filterPlacesByGenre(applyPrivateVisibility(pins, true), 'cafe').map((n) => n.place.name), ['通常ピン', '秘密ピン']);
});

test('住所から場所名の候補', () => {
  assert.equal(suggestPlaceName('尾山台駅, 玉堤, 世田谷区'), '尾山台駅');
  assert.equal(suggestPlaceName('東京都世田谷区玉堤1丁目'), '');
});

// ---------- 地図エンジン ----------

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

test('地図エンジン：キーがなければ OpenStreetMap', () => {
  assert.deepEqual(resolveMapEngine({ engine: 'osm', key: '' }), { engine: 'osm', key: '', reason: '' });
  assert.deepEqual(resolveMapEngine({}), { engine: 'osm', key: '', reason: '' });
  assert.deepEqual(resolveMapEngine({ engine: 'google', key: '' }), { engine: 'osm', key: '', reason: 'no-key' });
  assert.deepEqual(resolveMapEngine({ engine: 'google', key: '  ' }), { engine: 'osm', key: '', reason: 'no-key' });
});

test('地図エンジン：Google を選んでキーがあれば Google。キーがあっても OpenStreetMap を選べる', () => {
  assert.deepEqual(resolveMapEngine({ engine: 'google', key: 'AIzaTest' }), { engine: 'google', key: 'AIzaTest', reason: '' });
  assert.equal(resolveMapEngine({ engine: 'osm', key: 'AIzaTest' }).engine, 'osm');
  assert.equal(normalizeEngine('bing'), 'osm');
});

test('地図エンジン：読みこめないときは OpenStreetMap に切りかえる案内', () => {
  const fb = fallbackEngine('auth');
  assert.equal(fb.engine, 'osm');
  assert.match(fb.message, /OpenStreetMap/);
  assert.match(fb.message, /APIキー/);
});

test('APIキーと地図の選択は localStorage に保存する', () => {
  const st = memStorage();
  assert.equal(getStoredMapsKey(st), '');
  assert.equal(getMapsKey(st), DEFAULT_GMAPS_KEY);
  assert.equal(getMapEnginePref(st), 'google');
  setMapsKey('  AIzaSyExampleExampleExampleExample1234 ', st);
  setMapEnginePref('google', st);
  assert.equal(getMapsKey(st), 'AIzaSyExampleExampleExampleExample1234');
  assert.equal(getMapEnginePref(st), 'google');
  setMapsKey('', st);
  assert.equal(getStoredMapsKey(st), '');
  assert.equal(getMapsKey(st), DEFAULT_GMAPS_KEY);
  assert.equal(isLikelyMapsKey('AIzaSyExampleExampleExampleExample1234'), true);
  assert.equal(isLikelyMapsKey('hello'), false);
});

test('Google マップの読みこみ URL とダークスタイル', () => {
  const u = googleMapsScriptUrl('AIza X');
  assert.ok(u.startsWith('https://maps.googleapis.com/maps/api/js?key=AIza%20X'));
  assert.ok(u.includes('libraries=places'));
  assert.ok(u.includes('language=ja'));
  assert.ok(DARK_GOOGLE_STYLE.some((s) => s.elementType === 'geometry' && s.stylers[0].color === '#131720'));
});

test('Google Places の結果を共通の形にする', () => {
  const items = normalizeGooglePlaces([
    { name: 'カフェA', formatted_address: '日本、〒158-0086 東京都世田谷区尾山台', place_id: 'p1', types: ['cafe', 'food'], geometry: { location: { lat: () => 35.6, lng: () => 139.66 } } },
    { name: '店B', vicinity: '世田谷区', types: ['shoe_store'], geometry: { location: { lat: 35.61, lng: 139.67 } } },
    { name: '座標なし' },
  ], { lat: 35.6, lng: 139.66 }, () => 'other', () => 123);
  assert.equal(items.length, 2);
  assert.equal(items[0].genre, 'cafe');
  assert.equal(items[0].address, '東京都世田谷区尾山台');
  assert.equal(items[0].distance, 123);
  assert.equal(items[1].genre, 'shop');
});

// ---------- Evernote .enex ----------

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const ENEX = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd">
<en-export export-date="20261201T000000Z" application="Evernote" version="10.0">
  <note>
    <title>買い物 &amp; 予定</title>
    <content><![CDATA[<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd">
<en-note><div>一行目</div><div>二行目<br/>二行目の続き</div><ul><li>牛乳</li><li>パン</li></ul><ol><li>最初</li></ol><div><en-todo checked="true"/>済んだこと</div><div><en-todo checked="false"/>やること</div><div><a href="https://example.com/a">参考</a>&nbsp;&lt;メモ&gt;</div><div><en-media hash="abc" type="image/png"/></div></en-note>]]></content>
    <created>20250102T030405Z</created>
    <updated>20250103T000000Z</updated>
    <tag>家事</tag>
    <tag>家事</tag>
    <tag>買い物</tag>
    <note-attributes>
      <source-url>https://example.com/a</source-url>
      <latitude>35.6074</latitude>
      <longitude>139.6687</longitude>
    </note-attributes>
    <resource>
      <data encoding="base64">${PNG}</data>
      <mime>image/png</mime>
      <resource-attributes><file-name>photo.png</file-name></resource-attributes>
    </resource>
    <resource>
      <data encoding="base64">JVBERi0xLjQK</data>
      <mime>application/pdf</mime>
      <resource-attributes><file-name>doc.pdf</file-name></resource-attributes>
    </resource>
  </note>
  <note>
    <title>ウェブ記事</title>
    <content><![CDATA[<en-note><div>あとで読む</div></en-note>]]></content>
    <created>20240601T120000Z</created>
    <tag>記事</tag>
    <note-attributes><source-url>https://news.example.com/123</source-url><latitude>0</latitude><longitude>0</longitude></note-attributes>
  </note>
</en-export>`;

test('enex：タイトル・タグ・日時・URL・位置情報', async () => {
  const { notes, error } = await parseEnex(ENEX);
  assert.equal(error, undefined);
  assert.equal(notes.length, 2);
  const n = notes[0];
  assert.equal(n.title, '買い物 & 予定');
  assert.deepEqual(n.tags, ['家事', '買い物']);
  assert.equal(new Date(n.createdAt).toISOString(), '2025-01-02T03:04:05.000Z');
  assert.equal(new Date(n.updatedAt).toISOString(), '2025-01-03T00:00:00.000Z');
  assert.equal(n.url, 'https://example.com/a');
  assert.equal(n.lat, 35.6074);
  assert.equal(n.lng, 139.6687);
  assert.equal(enexNoteType(n), 'place');
});

test('enex：ENML を改行・箇条書き・チェックボックスつきのテキストにする', async () => {
  const { notes } = await parseEnex(ENEX);
  const body = stripMediaMarks(notes[0].body);
  assert.equal(body, '一行目\n二行目\n二行目の続き\n• 牛乳\n• パン\n1. 最初\n[x] 済んだこと\n[ ] やること\n参考 https://example.com/a <メモ>');
  assert.ok(!body.includes('\uFFFC'));
  assert.ok(!notes[0].body.includes('en-note'));
});

test('enex：画像は base64 を戻し、画像以外の添付は skipped に入れる', async () => {
  const { notes } = await parseEnex(ENEX);
  assert.equal(notes[0].images.length, 1);
  const img = notes[0].images[0];
  assert.equal(img.mime, 'image/png');
  assert.equal(img.name, 'photo.png');
  assert.deepEqual([...img.bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.deepEqual(notes[0].skipped, [{ mime: 'application/pdf', name: 'doc.pdf' }]);
});

test('enex：URL つきで本文が短いノートはブックマーク、位置 0,0 は位置なし', async () => {
  const { notes } = await parseEnex(ENEX);
  const b = notes[1];
  assert.equal(b.url, 'https://news.example.com/123');
  assert.equal(b.lat, null);
  assert.equal(b.lng, null);
  assert.equal(b.updatedAt, b.createdAt);
  assert.equal(enexNoteType(b), 'bookmark');
  assert.equal(enexNoteType({ url: 'https://x.example', body: 'あ'.repeat(300), lat: null, lng: null }), 'memo');
});

test('enex：日時の変換と、enex でないファイル', async () => {
  assert.equal(new Date(parseEnexDate('20261231T235959Z')).toISOString(), '2026-12-31T23:59:59.000Z');
  assert.equal(parseEnexDate(''), null);
  assert.equal(decodeEntities('&lt;a&gt;&#x3042;&#12354;'), '<a>ああ');
  const r = await parseEnex('{"not":"enex"}');
  assert.equal(r.notes.length, 0);
  assert.ok(r.error);
});
