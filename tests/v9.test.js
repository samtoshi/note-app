import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BackNav } from '../js/back-nav.js';
import {
  PrivateViewGate, registerBiometric, verifyBiometric, getStoredCredentialId, b64urlDecode,
} from '../js/biometric.js';

const tick = () => new Promise((r) => setTimeout(r, 120));

// ---------------- 戻るボタン ----------------
function fakeHistory() {
  const h = {
    entries: [{ state: null }],
    i: 0,
    listeners: [],
    get state() { return h.entries[h.i].state; },
    pushState(state) { h.entries.splice(h.i + 1); h.entries.push({ state }); h.i++; },
    replaceState(state) { h.entries[h.i].state = state; },
    go(n) {
      const next = h.i + n;
      if (next < 0 || next >= h.entries.length) return;
      h.i = next;
      queueMicrotask(() => { for (const fn of h.listeners) fn({ state: h.entries[h.i].state }); });
    },
    back() { h.go(-1); },
    get length() { return h.entries.length; },
  };
  return h;
}

function setupNav() {
  const history = fakeHistory();
  const ui = { layers: [] };
  const closed = [];
  const nav = new BackNav({
    history,
    readLayers: () => ui.layers.slice(),
    closeLayer: (id) => {
      closed.push(id);
      const idx = ui.layers.lastIndexOf(id);
      if (idx >= 0) ui.layers.splice(idx, 1);
      // 設定・マップを閉じたらノート一覧へ（アプリ側の setView('notes') と同じ）
    },
  });
  history.listeners.push((e) => nav.onPopState(e));
  nav.start();
  return { history, ui, nav, closed };
}

test('v9 戻る：モーダルを開くと履歴が積まれ、戻るボタンでいちばん上のモーダルだけ閉じる', async () => {
  const { history, ui, nav, closed } = setupNav();
  assert.equal(history.length, 1);
  ui.layers = ['sheet'];
  nav.sync();
  assert.equal(history.length, 2, 'シートを開いたら pushState');
  assert.deepEqual(history.state, { noteAppLayer: 'sheet', noteAppDepth: 1 });
  ui.layers = ['sheet', 'lightbox'];
  nav.sync();
  assert.equal(history.length, 3);

  history.back(); // Android の戻る
  await tick();
  assert.deepEqual(closed, ['lightbox']);
  assert.deepEqual(ui.layers, ['sheet']);
  assert.deepEqual(nav.getStack ? nav.getStack() : nav.stack, ['sheet']);

  history.back();
  await tick();
  assert.deepEqual(closed, ['lightbox', 'sheet']);
  assert.deepEqual(ui.layers, []);
  assert.equal(history.i, 0, '根っこまで戻った。次の戻るでアプリを離れる');
});

test('v9 戻る：画面の × で閉じたら履歴も戻り、古い履歴が残らない', async () => {
  const { history, ui, nav, closed } = setupNav();
  ui.layers = ['detail'];
  nav.sync();
  ui.layers = ['detail', 'sheet'];
  nav.sync();
  assert.equal(nav.stack.length, 2);

  // × でシートを閉じる
  ui.layers = ['detail'];
  nav.sync();
  await tick();
  assert.deepEqual(closed, [], '自分で戻した popstate では画面を閉じない');
  assert.equal(history.i, 1);
  assert.deepEqual(nav.stack, ['detail']);

  // ← でノートを閉じる
  ui.layers = [];
  nav.sync();
  await tick();
  assert.deepEqual(closed, []);
  assert.equal(history.i, 0);
  assert.equal(history.state.noteAppDepth, 0, '根っこの履歴にもどっている');
  assert.deepEqual(nav.stack, []);
});

test('v9 戻る：マップタブで戻るとノートタブにもどる', async () => {
  const { history, ui, nav, closed } = setupNav();
  ui.layers = ['view:map'];
  nav.sync();
  assert.equal(history.state.noteAppLayer, 'view:map');
  // マップのピンのシート
  ui.layers = ['view:map', 'sheet'];
  nav.sync();
  history.back();
  await tick();
  assert.deepEqual(closed, ['sheet']);
  assert.deepEqual(ui.layers, ['view:map']);
  history.back();
  await tick();
  assert.deepEqual(closed, ['sheet', 'view:map']);
  assert.deepEqual(ui.layers, []);
  assert.equal(history.i, 0);
});

test('v9 戻る：設定タブも戻るでノートタブへ。上の層の入れかえでは履歴を増やさない', async () => {
  const { history, ui, nav, closed } = setupNav();
  ui.layers = ['view:settings'];
  nav.sync();
  ui.layers = ['view:settings', 'sheet'];
  nav.sync();
  const len = history.length;
  ui.layers = ['view:settings', 'lightbox']; // 同じ段数で上だけ入れかえ
  nav.sync();
  assert.equal(history.length, len);
  assert.equal(history.state.noteAppLayer, 'lightbox');
  ui.layers = ['view:settings'];
  nav.sync();
  await tick();
  history.back();
  await tick();
  assert.ok(closed.includes('view:settings'));
  assert.deepEqual(ui.layers, []);
});

test('v9 戻る：シートを閉じてすぐ別の画面を開いても履歴がずれない', async () => {
  const { history, ui, nav, closed } = setupNav();
  ui.layers = ['view:map', 'sheet'];
  nav.sync();
  // ピンの詳細から「ノートを開く」：シートとマップが閉じて、ノートが開く
  ui.layers = ['detail'];
  nav.sync();
  await tick();
  await tick();
  assert.deepEqual(closed, []);
  assert.deepEqual(nav.stack, ['detail']);
  assert.equal(history.state.noteAppDepth, 1);
  history.back();
  await tick();
  assert.deepEqual(closed, ['detail']);
  assert.equal(history.i, 0);
});

// ---------------- 指紋認証と visibilitychange ----------------
function deferredBio({ registered = true } = {}) {
  let resolve;
  const bio = {
    registered,
    isRegistered() { return this.registered; },
    verify() { return new Promise((r) => { resolve = r; }); },
    register() { return new Promise((r) => { resolve = r; }); },
    finish(v = { ok: true }) { resolve(v); },
  };
  return bio;
}

test('v9 指紋：認証中に visibilitychange（hidden → visible）が起きても解除される', async () => {
  let t = 10000;
  const bio = deferredBio();
  const gate = new PrivateViewGate({ isPhone: true, bio });
  gate.now = () => t;
  const p = gate.requestUnlock();
  // Android の指紋ダイアログでページが隠れる
  assert.equal(gate.onVisibility(true), false);
  gate.onVisibility(false);
  bio.finish({ ok: true });
  const r = await p;
  assert.equal(r.shown, true);
  assert.equal(gate.unlocked, true);
  assert.equal(gate.canShow, true);
  // チェックボックス相当：canShow が true
});

test('v9 指紋：認証直後（猶予 1000ms 以内）の hidden では再ロックしない。猶予のあとなら OFF', async () => {
  let t = 50000;
  const bio = { isRegistered: () => true, register: async () => ({ ok: true }), verify: async () => ({ ok: true }) };
  const gate = new PrivateViewGate({ isPhone: true, bio });
  gate.now = () => t;
  await gate.requestUnlock();
  assert.equal(gate.unlocked, true);
  t += 300;
  assert.equal(gate.onVisibility(true), false, '猶予中はロックしない');
  assert.equal(gate.unlocked, true);
  t += 1000;
  assert.equal(gate.onVisibility(true), true, '猶予のあとはロックする');
  assert.equal(gate.unlocked, false);
  assert.equal(gate.canShow, false);
});

test('v9 指紋：登録（create）の最中に hidden になっても、登録成功でそのまま ON', async () => {
  const bio = deferredBio({ registered: false });
  const gate = new PrivateViewGate({ isPhone: true, bio });
  const p = gate.requestUnlock();
  gate.onVisibility(true);
  bio.finish({ ok: true });
  const r = await p;
  assert.equal(r.shown, true);
  assert.equal(r.registered, true);
  assert.equal(gate.canShow, true);
});

test('v9 指紋：認証がキャンセルされたら OFF のまま', async () => {
  const bio = deferredBio();
  const gate = new PrivateViewGate({ isPhone: true, bio });
  const p = gate.requestUnlock();
  gate.onVisibility(true);
  bio.finish({ ok: false, message: '指紋認証をキャンセルしました（プライベートは表示しません）' });
  const r = await p;
  assert.equal(r.shown, false);
  assert.equal(gate.canShow, false);
});

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

test('v9 WebAuthn：登録の user.id は 16 バイト、確認の allowCredentials は transports を固定しない', async () => {
  const storage = memStorage();
  let createOpts = null, getOpts = null;
  const rawId = new Uint8Array([9, 8, 7, 6]).buffer;
  const win = {
    location: { hostname: 'note-app-957fb.web.app' },
    PublicKeyCredential: { isUserVerifyingPlatformAuthenticatorAvailable: async () => true },
    navigator: { credentials: {
      create: async (o) => { createOpts = o; return { rawId }; },
      get: async (o) => { getOpts = o; const ad = new Uint8Array(37); ad[32] = 0x05; return { rawId, response: { authenticatorData: ad.buffer } }; },
    } },
  };
  assert.equal((await registerBiometric({ win, storage })).ok, true);
  const pk = createOpts.publicKey;
  assert.ok(pk.user.id instanceof Uint8Array);
  assert.equal(pk.user.id.length, 16);
  assert.equal(pk.challenge.length, 32);
  assert.equal(pk.rp.id, 'note-app-957fb.web.app');
  assert.equal(pk.authenticatorSelection.authenticatorAttachment, 'platform');
  assert.equal(pk.authenticatorSelection.userVerification, 'required');
  assert.ok(getStoredCredentialId(storage));

  assert.equal((await verifyBiometric({ win, storage })).ok, true);
  const ac = getOpts.publicKey.allowCredentials[0];
  assert.equal(ac.type, 'public-key');
  assert.deepEqual([...new Uint8Array(ac.id)], [...b64urlDecode(getStoredCredentialId(storage))]);
  assert.equal(ac.transports, undefined);

  win.navigator.credentials.get = async () => { const e = new Error('x'); e.name = 'UnknownError'; throw e; };
  const bad = await verifyBiometric({ win, storage });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /UnknownError/);
});

test('v9：privateVisible が自分自身を呼ばない（チェックが入らない原因）', () => {
  const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const m = app.match(/function privateVisible\(\) \{[^}]*\}/);
  assert.ok(m);
  assert.doesNotMatch(m[0].replace('function privateVisible()', ''), /privateVisible\(\)/);
  assert.match(app, /プライベート表示を解除しました/);
  assert.match(app, /from '\.\/back-nav\.js'/);
});

test('v9：サービスワーカーは v9 で back-nav.js をキャッシュする', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.match(sw, /const VERSION = 'v11'/);
  assert.ok(sw.includes("'js/back-nav.js'"));
});
