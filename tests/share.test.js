import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSharePayload, extractUrl, bookmarkInput, isValidUrl, hostOf } from '../js/share.js';
import { parseFirebaseConfigText, isFirebaseConfigured, isDriveConfigured } from '../js/firebase-config.js';
import { fitSize } from '../js/images.js';

test('共有：URL つきの共有はブックマークになる', () => {
  const p = parseSharePayload({ title: '記事タイトル', text: '', url: 'https://example.com/a' });
  assert.equal(p.type, 'bookmark');
  assert.equal(p.url, 'https://example.com/a');
  assert.equal(p.title, '記事タイトル');
});

test('共有：text の中の URL を取り出す（Android Chrome は url を text に入れることがある）', () => {
  const p = parseSharePayload({ title: '', text: 'おもしろい記事 https://example.com/news?id=1 をチェック', url: '' });
  assert.equal(p.url, 'https://example.com/news?id=1');
  assert.equal(p.body, 'おもしろい記事  をチェック'.replace('  ', ' '));
  assert.equal(p.type, 'bookmark');
  assert.equal(extractUrl('見て https://a.example/x。'), 'https://a.example/x');
});

test('共有：スクリーンショット（画像だけ）', () => {
  const p = parseSharePayload({ files: [{ name: 'Screenshot.png', type: 'image/png', blob: {} }, { name: 'a.pdf', type: 'application/pdf' }] });
  assert.equal(p.files.length, 1);
  assert.equal(p.type, 'bookmark');
  assert.equal(p.title, 'スクリーンショット');
  assert.equal(p.hasContent, true);
});

test('共有：テキストだけならメモ', () => {
  const p = parseSharePayload({ text: '買い物メモ\n牛乳' });
  assert.equal(p.type, 'memo');
  assert.equal(p.title, '買い物メモ');
  assert.equal(parseSharePayload({}).hasContent, false);
});

test('ブックマークの手入力', () => {
  const b = bookmarkInput('example.com/page');
  assert.equal(b.url, 'https://example.com/page');
  assert.equal(b.title, 'example.com');
  assert.equal(b.type, 'bookmark');
  assert.equal(isValidUrl('https://example.com'), true);
  assert.equal(isValidUrl('javascript:alert(1)'), false);
  assert.equal(hostOf('https://www.example.co.jp/a'), 'example.co.jp');
});

test('Firebase 設定の貼りつけを読み取る', () => {
  const js = `const firebaseConfig = {
  apiKey: "AIzaXXX",
  authDomain: "demo.firebaseapp.com",
  projectId: "demo",
  storageBucket: "demo.firebasestorage.app",
  messagingSenderId: "123",
  appId: "1:123:web:abc",
};`;
  const cfg = parseFirebaseConfigText(js);
  assert.equal(cfg.projectId, 'demo');
  assert.equal(isFirebaseConfigured(cfg), true);
  assert.equal(isFirebaseConfigured(parseFirebaseConfigText('{"apiKey":"YOUR_API_KEY","projectId":"YOUR_PROJECT_ID","appId":"YOUR_APP_ID"}')), false);
  assert.equal(isFirebaseConfigured(null), false);
  assert.throws(() => parseFirebaseConfigText('なにもない'));
  assert.equal(isDriveConfigured('123-abc.apps.googleusercontent.com'), true);
  assert.equal(isDriveConfigured('YOUR_GOOGLE_DRIVE_CLIENT_ID'), false);
});

test('画像の縮小サイズ', () => {
  assert.deepEqual(fitSize(4000, 3000, 1600), { width: 1600, height: 1200 });
  assert.deepEqual(fitSize(800, 600, 1600), { width: 800, height: 600 });
  assert.deepEqual(fitSize(1000, 3000, 1500), { width: 500, height: 1500 });
});
