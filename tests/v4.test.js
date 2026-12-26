import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createNote, updateNote, filterNotes, applyPrivateVisibility, categoryList, selectableCategories, privateOnlyCategories,
  addCustomCategory, getCustomCategories, normalizeCategory, UNCATEGORIZED, DEFAULT_CATEGORIES,
} from '../js/notes.js';
import { categoryFromFilename, resolveImportCategory, parseEnex } from '../js/enex.js';
import { GoogleDrive, getDriveFolderNames, setDriveFolderNames, driveFolderPath, LEGACY_FOLDER_NAME } from '../js/gdrive.js';

function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

// ---------- Google ドライブのフォルダ ----------

/** Drive API のふり。フォルダとファイルをメモリに持つ */
function fakeDrive({ legacy = false } = {}) {
  const files = new Map();
  let seq = 0;
  const add = (f) => { const id = 'id' + (++seq); files.set(id, { id, trashed: false, parents: [], ...f }); return id; };
  if (legacy) {
    const lf = add({ name: LEGACY_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder', parents: ['root'] });
    add({ name: 'note-old.json', mimeType: 'application/json', parents: [lf] });
  }
  const calls = [];
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchMock = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method || 'GET';
    calls.push({ method, url });
    if (u.pathname === '/drive/v3/files' && method === 'GET') {
      const q = u.searchParams.get('q') || '';
      let list = [...files.values()].filter((f) => !f.trashed);
      const name = /name='((?:[^'\\]|\\.)*)'/.exec(q);
      if (name) list = list.filter((f) => f.name === name[1].replace(/\\'/g, "'"));
      if (q.includes("mimeType='application/vnd.google-apps.folder'")) list = list.filter((f) => f.mimeType === 'application/vnd.google-apps.folder');
      const parent = /'((?:[^'\\]|\\.)*)' in parents/.exec(q);
      if (parent) list = list.filter((f) => f.parents.includes(parent[1]));
      return json({ files: list.map((f) => ({ id: f.id, name: f.name })) });
    }
    if (u.pathname === '/drive/v3/files' && method === 'POST') {
      const body = JSON.parse(opts.body);
      return json({ id: add({ name: body.name, mimeType: body.mimeType, parents: body.parents || ['root'] }) });
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
    if (m && method === 'PATCH') {
      const f = files.get(m[1]);
      const addP = u.searchParams.get('addParents');
      const remP = u.searchParams.get('removeParents');
      if (addP) f.parents.push(addP);
      if (remP) f.parents = f.parents.filter((p) => p !== remP);
      return json({ id: f.id, parents: f.parents });
    }
    return json({ error: 'unexpected ' + method + ' ' + url }, 500);
  };
  return { files, calls, fetchMock, add };
}

function driveClient() {
  const d = Object.create(GoogleDrive.prototype);
  d.token = 'tok'; d.expiresAt = Date.now() + 3600e3; d.folderId = null; d.parentFolderId = null; d.migrated = false;
  return d;
}

async function withEnv(fn, { storage = memStorage(), drive = fakeDrive() } = {}) {
  const prevFetch = globalThis.fetch;
  const prevLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  globalThis.fetch = drive.fetchMock;
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  try { return await fn(drive, storage); } finally {
    globalThis.fetch = prevFetch;
    if (prevLs) Object.defineProperty(globalThis, 'localStorage', prevLs); else delete globalThis.localStorage;
  }
}

test('ドライブ：フォルダ名の初期値は AppData / note-app、保存先の表示', async () => {
  await withEnv(async (_d, st) => {
    assert.deepEqual(getDriveFolderNames(st), { parentFolderName: 'AppData', appFolderName: 'note-app' });
    assert.equal(driveFolderPath(getDriveFolderNames(st)), 'マイドライブ / AppData / note-app');
    setDriveFolderNames({ parentFolderName: 'AppData', appFolderName: 'メモ' }, st);
    assert.equal(driveFolderPath(getDriveFolderNames(st)), 'マイドライブ / AppData / メモ');
    setDriveFolderNames({ parentFolderName: '', appFolderName: '' }, st);
    assert.deepEqual(getDriveFolderNames(st), { parentFolderName: 'AppData', appFolderName: 'note-app' });
  });
});

test('ドライブ：ensureFolder は root に AppData を作り、その中に note-app を作る', async () => {
  await withEnv(async (fd) => {
    const d = driveClient();
    const id = await d.ensureFolder();
    const parent = [...fd.files.values()].find((f) => f.name === 'AppData');
    const child = fd.files.get(id);
    assert.ok(parent, '親フォルダができる');
    assert.deepEqual(parent.parents, ['root']);
    assert.equal(d.parentFolderId, parent.id);
    assert.equal(child.name, 'note-app');
    assert.deepEqual(child.parents, [parent.id]);
    // 2回目はキャッシュを使い、問い合わせない
    const n = fd.calls.length;
    assert.equal(await d.ensureFolder(), id);
    assert.equal(fd.calls.length, n);
    // 親フォルダの検索は 'root' in parents つき
    assert.ok(fd.calls.some((c) => new URL(c.url).searchParams.get('q') || ''.includes("'root' in parents") && new URL(c.url).searchParams.get('q') || ''.includes("name='AppData'")));
  });
});

test('ドライブ：すでにある AppData / note-app は作り直さず使う', async () => {
  const fd = fakeDrive();
  const p = fd.add({ name: 'AppData', mimeType: 'application/vnd.google-apps.folder', parents: ['root'] });
  const c = fd.add({ name: 'note-app', mimeType: 'application/vnd.google-apps.folder', parents: [p] });
  await withEnv(async () => {
    const d = driveClient();
    assert.equal(await d.ensureFolder(), c);
    assert.equal(fd.files.size, 2);
    assert.ok(!fd.calls.some((x) => x.method === 'POST'));
  }, { drive: fd });
});

test('ドライブ：以前の「ノートアプリ (note-app)」のファイルは新しいフォルダへ移す', async () => {
  const fd = fakeDrive({ legacy: true });
  await withEnv(async () => {
    const d = driveClient();
    const id = await d.ensureFolder();
    const old = [...fd.files.values()].find((f) => f.name === 'note-old.json');
    assert.deepEqual(old.parents, [id]);
  }, { drive: fd });
});

test('ドライブ：disconnect でフォルダ ID を忘れる', async () => {
  await withEnv(async () => {
    const d = driveClient();
    d.disconnect = GoogleDrive.prototype.disconnect;
    await d.ensureFolder();
    assert.ok(d.folderId && d.parentFolderId);
    d.disconnect();
    assert.equal(d.folderId, null);
    assert.equal(d.parentFolderId, null);
  });
});

// ---------- カテゴリー ----------

const catNotes = () => [
  createNote({ id: 'a', title: '通常1', tier: 'drive', category: '仕事' }),
  createNote({ id: 'b', title: '通常2', tier: 'drive', category: '' }),
  createNote({ id: 'c', title: '秘密1', tier: 'private', category: '秘密の分類' }),
  createNote({ id: 'd', title: '秘密2', tier: 'private', category: '仕事' }),
];

test('カテゴリー：ノートの項目として保存され、前後の空白は取れる', () => {
  const n = createNote({ title: 'x', category: '  読書・学習 ' });
  assert.equal(n.category, '読書・学習');
  assert.equal(createNote({ title: 'y' }).category, '');
  assert.equal(updateNote(n, { category: '生活' }).category, '生活');
  assert.equal(updateNote(n, { title: 'z' }).category, '読書・学習');
  assert.equal(normalizeCategory(null), '');
});

test('カテゴリー：絞りこみ（カテゴリー指定・未分類）と検索', () => {
  const ns = catNotes();
  assert.deepEqual(filterNotes(ns, { category: '仕事' }).map((n) => n.id), ['a', 'd']);
  assert.deepEqual(filterNotes(ns, { category: UNCATEGORIZED }).map((n) => n.id), ['b']);
  assert.equal(filterNotes(ns, { category: 'all' }).length, 4);
  assert.deepEqual(filterNotes(ns, { query: '秘密の分類' }).map((n) => n.id), ['c']);
});

test('カテゴリー：一覧は標準カテゴリー＋追加したカテゴリー＋ノートのカテゴリー、件数つき', () => {
  const shown = applyPrivateVisibility(catNotes(), true);
  const { categories, uncategorized } = categoryList(shown, ['趣味']);
  const names = categories.map((c) => c.name);
  for (const d of DEFAULT_CATEGORIES) assert.ok(names.includes(d));
  assert.ok(names.includes('趣味'));
  assert.ok(names.includes('秘密の分類'));
  assert.equal(categories.find((c) => c.name === '仕事').count, 2);
  assert.equal(uncategorized, 1);
});

test('カテゴリー：プライベートにしかないカテゴリーは、プライベート表示 OFF のとき出てこない', () => {
  const all = catNotes();
  const hidden = applyPrivateVisibility(all, false);
  const off = categoryList(hidden, ['秘密の分類'], undefined, privateOnlyCategories(all));
  assert.ok(!off.categories.some((c) => c.name === '秘密の分類'));
  assert.equal(off.categories.find((c) => c.name === '仕事').count, 1);
  assert.deepEqual(privateOnlyCategories(all), ['秘密の分類']);
  assert.ok(!selectableCategories(all, false, ['秘密の分類']).includes('秘密の分類'));
  const on = categoryList(applyPrivateVisibility(all, true), ['秘密の分類'], undefined, []);
  assert.ok(on.categories.some((c) => c.name === '秘密の分類'));
  assert.ok(selectableCategories(all, true, ['秘密の分類']).includes('秘密の分類'));
});

test('カテゴリー：追加したカテゴリーは localStorage に保存し、重複しない', () => {
  const st = memStorage();
  addCustomCategory('趣味', st);
  addCustomCategory(' 趣味 ', st);
  addCustomCategory('仕事', st); // 標準カテゴリーは追加しない
  addCustomCategory('', st);
  assert.deepEqual(getCustomCategories(st), ['趣味']);
});

// ---------- Evernote のカテゴリー分類 ----------

test('enex：ファイル名からカテゴリーを作る', () => {
  assert.equal(categoryFromFilename('仕事.enex'), '仕事');
  assert.equal(categoryFromFilename('読書・学習.ENEX'), '読書・学習');
  assert.equal(categoryFromFilename('/download/生活 .enex'), '生活');
});

test('enex：分類のしかた（ファイル名 / 指定 / 未分類）', () => {
  assert.equal(resolveImportCategory('仕事.enex'), '仕事');
  assert.equal(resolveImportCategory('仕事.enex', { mode: 'filename' }), '仕事');
  assert.equal(resolveImportCategory('仕事.enex', { mode: 'custom', custom: ' アイデア ' }), 'アイデア');
  assert.equal(resolveImportCategory('仕事.enex', { mode: 'none' }), '');
});

test('enex：Evernote のタグはタグとして残る', async () => {
  const xml = '<en-export><note><title>t</title><content><![CDATA[<en-note><div>b</div></en-note>]]></content><tag>会議</tag><tag>資料</tag></note></en-export>';
  const { notes } = await parseEnex(xml);
  assert.deepEqual(notes[0].tags, ['会議', '資料']);
  const note = createNote({ title: notes[0].title, tags: notes[0].tags, category: resolveImportCategory('仕事.enex') });
  assert.equal(note.category, '仕事');
  assert.deepEqual(note.tags, ['会議', '資料']);
});

test('ドライブ：v4 の「アプリDATA / note-app」にあるファイルは AppData / note-app へ移す', async () => {
  const fd = fakeDrive();
  const prev = fd.add({ name: 'アプリDATA', mimeType: 'application/vnd.google-apps.folder', parents: ['root'] });
  const prevApp = fd.add({ name: 'note-app', mimeType: 'application/vnd.google-apps.folder', parents: [prev] });
  fd.add({ name: 'note-v4.json', mimeType: 'application/json', parents: [prevApp] });
  await withEnv(async () => {
    const d = driveClient();
    const id = await d.ensureFolder();
    const parent = fd.files.get(fd.files.get(id).parents[0]);
    assert.equal(parent.name, 'AppData');
    const f = [...fd.files.values()].find((x) => x.name === 'note-v4.json');
    assert.deepEqual(f.parents, [id]);
  }, { drive: fd });
});
