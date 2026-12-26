import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BackNav } from '../js/back-nav.js';
import { APP_VERSION } from '../js/version.js';
import { DEFAULT_GMAPS_KEY, getMapsKey, getMapEnginePref, resolveMapEngine, setMapsKey, setMapEnginePref } from '../js/gmaps.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 実際のブラウザに近い履歴：go() の popstate はあとから（タスクとして）届く。
// さらに、戻っている途中に pushState すると、その push が戻りの移動で打ち消される（競合）こともある、という厳しい動きも再現できる。
function fakeHistory({ raceDropsPush = false } = {}) {
  const h = {
    entries: [{ state: null }],
    i: 0,
    listeners: [],
    pending: null,
    calls: [],
    get state() { return h.entries[h.i].state; },
    pushState(state) {
      h.calls.push('push');
      if (raceDropsPush && h.pending) { h.pendingDropped = true; h.entries[h.i].state = state; return; }
      h.entries.splice(h.i + 1); h.entries.push({ state }); h.i++;
    },
    replaceState(state) { h.calls.push('replace'); h.entries[h.i].state = state; },
    go(n) {
      h.calls.push('go' + n);
      const next = h.i + n;
      if (next < 0 || next >= h.entries.length) return;
      h.pending = next;
      setTimeout(() => {
        h.i = h.pending; h.pending = null;
        for (const fn of h.listeners) fn({ state: h.entries[h.i].state });
      }, 5);
    },
    back() { h.go(-1); },
  };
  return h;
}

function setup(opts) {
  const history = fakeHistory(opts);
  const ui = { layers: [] };
  const closed = [];
  const nav = new BackNav({
    history,
    readLayers: () => ui.layers.slice(),
    closeLayer: (id) => { closed.push(id); const idx = ui.layers.lastIndexOf(id); if (idx >= 0) ui.layers.splice(idx, 1); },
  });
  history.listeners.push((e) => nav.onPopState(e));
  nav.start();
  return { history, ui, nav, closed };
}

for (const raceDropsPush of [false, true]) {
  for (const next of ['detail', 'sheet', 'view:map']) {
    test('v10 戻る：作成メニュー → ' + next + ' に切りかえても、あとから届く popstate で閉じない（競合再現=' + raceDropsPush + '）', async () => {
      const { history, ui, nav, closed } = setup({ raceDropsPush });
      ui.layers = ['sheet'];
      nav.sync();
      assert.equal(history.i, 1);
      // 「メモ」などをタップ：シートが閉じ、少しあとで次の画面が開く（newNote は保存処理を待つ）
      ui.layers = [];
      nav.sync();
      await wait(10);
      ui.layers = [next];
      nav.sync();
      await wait(600);
      assert.deepEqual(closed, [], '新しく開いた画面が閉じられていない');
      assert.deepEqual(ui.layers, [next]);
      assert.deepEqual(nav.stack, [next]);
      assert.equal(history.i, 1, '履歴は 1 段');
      assert.equal(history.state.noteAppLayer, next);
      assert.equal(history.calls.filter((c) => c.startsWith('go')).length, 0, '途中で history.go を呼ばない');
      // Android の戻るで新しい画面が閉じ、アプリは離れない
      history.back();
      await wait(30);
      assert.deepEqual(closed, [next]);
      assert.deepEqual(ui.layers, []);
      assert.equal(history.i, 0);
    });
  }
}

test('v10 戻る：シートを × で閉じただけなら、少しあとで履歴も根っこにもどる', async () => {
  const { history, ui, nav, closed } = setup();
  ui.layers = ['sheet'];
  nav.sync();
  ui.layers = [];
  nav.sync();
  await wait(200);
  await wait(30);
  assert.deepEqual(closed, []);
  assert.equal(history.i, 0);
  assert.deepEqual(nav.stack, []);
});

test('v10 戻る：シートを閉じた直後（履歴を戻す前）に Android の戻るを押しても、履歴がずれない', async () => {
  const { history, ui, nav, closed } = setup();
  ui.layers = ['detail'];
  nav.sync();
  ui.layers = ['detail', 'sheet'];
  nav.sync();
  ui.layers = ['detail'];
  nav.sync(); // 閉じた直後。まだ待っている
  history.back(); // ユーザーの戻る
  await wait(30);
  assert.deepEqual(closed, ['sheet'], 'もう閉じたシートのぶんの戻りとして扱う');
  assert.deepEqual(ui.layers, ['detail']);
  assert.deepEqual(nav.stack, ['detail']);
  await wait(200);
  assert.equal(history.i, 1);
  history.back();
  await wait(30);
  assert.deepEqual(ui.layers, []);
  assert.equal(history.i, 0);
});

test('v10：APP_VERSION は sw.js の VERSION と同じ v10', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const m = sw.match(/const VERSION = '([^']+)'/);
  assert.equal(APP_VERSION, 'v10');
  assert.equal(m[1], APP_VERSION);
  assert.match(sw, /'js\/version\.js'/);
});

test('v10：設定にバージョンを表示し、Google マップの APIキー欄・地図の選択はない', () => {
  const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(app, /id="st-version"><span>バージョン<\/span><b>' \+ esc\(APP_VERSION\)/);
  assert.doesNotMatch(app, /st-gmapskey|st-gmaps-save|st-gmaps-clear|id="st-engine"/);
  assert.doesNotMatch(app, /Google Maps APIキー/);
  assert.match(app, /id="st-map-status">Googleマップ/);
  assert.match(app, /resolveMapEngine\(\)/);
});

test('v10：地図はいつも組みこみのキーの Google マップ', () => {
  const st = { getItem: () => 'osm', setItem() {}, removeItem() {} };
  setMapEnginePref('osm', st);
  setMapsKey('', st);
  assert.equal(getMapEnginePref(st), 'google');
  assert.equal(getMapsKey(st), DEFAULT_GMAPS_KEY);
  assert.deepEqual(resolveMapEngine({ engine: 'osm', key: '' }), { engine: 'google', key: DEFAULT_GMAPS_KEY, reason: '' });
});

test('v10：スマホでプライベート表示が OFF のときは、新しいメモを通常（Googleドライブ）で作る', () => {
  const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const fn = app.slice(app.indexOf('function defaultTierForDevice()'), app.indexOf('function defaultTierForDevice()') + 400);
  assert.match(fn, /if \(!privateVisible\(\)\) return 'drive';/);
});
