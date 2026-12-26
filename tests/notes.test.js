import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createNote, updateNote, softDelete, filterNotes, sortNotes, parseTags, displayTitle, allTags, mergeNoteLists, DEFAULT_SETTINGS,
} from '../js/notes.js';
import { MemoryDB } from '../js/db.js';

test('新しいノートの保存先はデフォルトでプライベート', () => {
  const n = createNote({ title: 'a' });
  assert.equal(n.tier, 'private');
  assert.equal(DEFAULT_SETTINGS.defaultTier, 'private');
  assert.equal(createNote({ title: 'b' }, { defaultTier: 'drive' }).tier, 'drive');
  assert.equal(createNote({ title: 'c', tier: 'private' }, { defaultTier: 'drive' }).tier, 'private');
  assert.equal(createNote({ title: 'd', tier: 'bogus' }).tier, 'private');
});

test('CRUD：作成・読み出し・更新・削除（メモリ DB）', async () => {
  const db = new MemoryDB();
  const n = createNote({ title: '買い物', body: '牛乳', tags: '家事, 週末' }, DEFAULT_SETTINGS, 1000);
  await db.putNote(n);
  let got = await db.getNote(n.id);
  assert.equal(got.title, '買い物');
  assert.deepEqual(got.tags, ['家事', '週末']);

  const upd = updateNote(got, { body: '牛乳と卵', tags: '#家事 卵' }, 2000);
  await db.putNote(upd);
  got = await db.getNote(n.id);
  assert.equal(got.body, '牛乳と卵');
  assert.deepEqual(got.tags, ['家事', '卵']);
  assert.equal(got.createdAt, 1000);
  assert.equal(got.updatedAt, 2000);
  assert.equal(got.id, n.id);

  const del = softDelete(got, 3000);
  await db.putNote(del);
  assert.equal(filterNotes(await db.getAllNotes()).length, 0);
  assert.equal(filterNotes(await db.getAllNotes(), { onlyDeleted: true }).length, 1);

  await db.deleteNoteHard(n.id);
  assert.equal((await db.getAllNotes()).length, 0);
});

test('タグの整理', () => {
  assert.deepEqual(parseTags('#仕事、メモ  仕事,アイデア'), ['仕事', 'メモ', 'アイデア']);
  assert.deepEqual(parseTags(['a', 'a', ' b ']), ['a', 'b']);
  assert.deepEqual(parseTags(''), []);
});

const sample = () => [
  createNote({ id: '1', type: 'memo', title: '会議メモ', body: '来週の予定', tags: ['仕事'] }, DEFAULT_SETTINGS, 10),
  createNote({ id: '2', type: 'place', title: '', place: { name: 'カフェ・ド・尾山台', address: '東京都世田谷区尾山台', lat: 35.6, lng: 139.67 }, genre: 'cafe', body: '静か' }, DEFAULT_SETTINGS, 20),
  createNote({ id: '3', type: 'receipt', receipt: { vendor: 'セブンイレブン', amount: 1280, date: '2026-12-20' }, tier: 'drive', body: 'お茶' }, DEFAULT_SETTINGS, 30),
  createNote({ id: '4', type: 'bookmark', title: 'News', url: 'https://example.com/article', body: 'あとで読む', tier: 'drive' }, DEFAULT_SETTINGS, 40),
  createNote({ id: '5', type: 'place', place: { name: 'ラーメン店', lat: 35.61, lng: 139.66 }, genre: 'restaurant' }, DEFAULT_SETTINGS, 50),
];

test('検索：タイトル・本文・タグ・場所の名前・店名', () => {
  const ns = sample();
  assert.deepEqual(filterNotes(ns, { query: '会議' }).map((n) => n.id), ['1']);
  assert.deepEqual(filterNotes(ns, { query: '来週' }).map((n) => n.id), ['1']);
  assert.deepEqual(filterNotes(ns, { query: '仕事' }).map((n) => n.id), ['1']);
  assert.deepEqual(filterNotes(ns, { query: '尾山台' }).map((n) => n.id), ['2']);
  assert.deepEqual(filterNotes(ns, { query: 'セブン' }).map((n) => n.id), ['3']);
  assert.deepEqual(filterNotes(ns, { query: '1280' }).map((n) => n.id), ['3']);
  assert.deepEqual(filterNotes(ns, { query: 'example.com' }).map((n) => n.id), ['4']);
  // 全角・大文字小文字を区別しない
  assert.deepEqual(filterNotes(ns, { query: 'ｎｅｗｓ' }).map((n) => n.id), ['4']);
  // 複数語は AND
  assert.deepEqual(filterNotes(ns, { query: 'カフェ 静か' }).map((n) => n.id), ['2']);
  assert.equal(filterNotes(ns, { query: 'カフェ お茶' }).length, 0);
});

test('しぼりこみ：種類・ジャンル・保存先', () => {
  const ns = sample();
  assert.deepEqual(filterNotes(ns, { type: 'place' }).map((n) => n.id).sort(), ['2', '5']);
  assert.deepEqual(filterNotes(ns, { type: 'receipt' }).map((n) => n.id), ['3']);
  assert.deepEqual(filterNotes(ns, { genre: 'cafe' }).map((n) => n.id), ['2']);
  assert.deepEqual(filterNotes(ns, { tier: 'private' }).map((n) => n.id).sort(), ['1', '2', '5']);
  assert.deepEqual(filterNotes(ns, { tier: 'drive' }).map((n) => n.id).sort(), ['3', '4']);
  assert.deepEqual(filterNotes(ns, { tier: 'drive', type: 'bookmark' }).map((n) => n.id), ['4']);
  assert.deepEqual(filterNotes(ns, { tier: 'all', type: 'all' }).length, 5);
  assert.deepEqual(filterNotes(ns, { tag: '仕事' }).map((n) => n.id), ['1']);
});

test('並び順：ピンどめが先、そのあと更新が新しい順', () => {
  const ns = sample();
  ns[0].pinned = true;
  assert.deepEqual(sortNotes(ns).map((n) => n.id), ['1', '5', '4', '3', '2']);
});

test('表示タイトルとタグ一覧', () => {
  const ns = sample();
  assert.equal(displayTitle(ns[1]), 'カフェ・ド・尾山台');
  assert.equal(displayTitle(ns[2]), 'セブンイレブン');
  assert.equal(displayTitle(createNote({})), '無題のノート');
  assert.deepEqual(allTags(ns), [{ tag: '仕事', count: 1 }]);
});

test('レシートの金額は数値になる', () => {
  const n = createNote({ type: 'receipt', receipt: { vendor: '店', amount: '1,280円' } });
  assert.equal(n.receipt.amount, 1280);
  const m = updateNote(n, { receipt: { vendor: '店', amount: '' } });
  assert.equal(m.receipt.amount, null);
});

test('同期のマージ：新しい updatedAt が勝つ', () => {
  const a = { id: 'x', title: 'local', updatedAt: 10 };
  const b = { id: 'x', title: 'remote', updatedAt: 20 };
  const c = { id: 'y', title: 'only remote', updatedAt: 5 };
  const m = mergeNoteLists([a], [b, c]);
  assert.equal(m.find((n) => n.id === 'x').title, 'remote');
  assert.equal(m.length, 2);
  assert.equal(mergeNoteLists([b], [a]).find((n) => n.id === 'x').title, 'remote');
});
