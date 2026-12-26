import test from 'node:test';
import assert from 'node:assert/strict';
import { createNote, filterNotes, applyPrivateVisibility, countHiddenPrivate, allTags } from '../js/notes.js';
import { genreCounts, filterPlacesByGenre } from '../js/map.js';
import {
  isSpeechSupported, getSpeechRecognitionCtor, splitResults, insertText, speechErrorMessage, Dictation,
} from '../js/voice.js';

const notes = () => [
  createNote({ id: 'a', title: '通常メモ', body: '会議', tier: 'drive' }),
  createNote({ id: 'b', title: '秘密メモ', body: '会議の本音', tier: 'private' }),
  createNote({ id: 'c', type: 'place', title: '通常カフェ', tier: 'drive', genre: 'cafe', place: { name: '通常カフェ', lat: 35.6, lng: 139.6 } }),
  createNote({ id: 'd', type: 'place', title: '秘密カフェ', tier: 'private', genre: 'cafe', place: { name: '秘密カフェ', lat: 35.61, lng: 139.61 } }),
];

test('プライベート表示 OFF（デフォルト）ではプライベートのノートを出さない', () => {
  const ns = notes();
  assert.deepEqual(applyPrivateVisibility(ns).map((n) => n.id), ['a', 'c']);
  assert.deepEqual(applyPrivateVisibility(ns, false).map((n) => n.id), ['a', 'c']);
  assert.equal(countHiddenPrivate(ns), 2);
});

test('プライベート表示 ON では全部出す', () => {
  const ns = notes();
  assert.deepEqual(applyPrivateVisibility(ns, true).map((n) => n.id), ['a', 'b', 'c', 'd']);
  assert.equal(countHiddenPrivate(ns, true), 0);
});

test('検索・マップ・件数でもプライベートは OFF のとき隠れる', () => {
  const hidden = applyPrivateVisibility(notes(), false);
  assert.deepEqual(filterNotes(hidden, { query: '会議' }).map((n) => n.id), ['a']);
  assert.deepEqual(filterNotes(hidden, { query: '秘密' }).map((n) => n.id), []);
  assert.deepEqual(filterPlacesByGenre(hidden, 'cafe').map((n) => n.id), ['c']);
  assert.deepEqual(genreCounts(hidden), { cafe: 1 });
  const shown = applyPrivateVisibility(notes(), true);
  assert.deepEqual(filterNotes(shown, { query: '会議' }).map((n) => n.id).sort(), ['a', 'b']);
  assert.deepEqual(genreCounts(shown), { cafe: 2 });
});

test('新しいノートの保存先は引き続きプライベートがデフォルト', () => {
  assert.equal(createNote({ title: 'x' }).tier, 'private');
});

test('タグ一覧も表示中のノートだけで数える', () => {
  const ns = [createNote({ id: 't1', tags: ['仕事'], tier: 'drive' }), createNote({ id: 't2', tags: ['秘密'], tier: 'private' })];
  assert.deepEqual(allTags(applyPrivateVisibility(ns, false)).map((t) => t.tag), ['仕事']);
});

test('音声入力：対応しているかを判定', () => {
  assert.equal(isSpeechSupported({}), false);
  assert.equal(isSpeechSupported({ webkitSpeechRecognition: function () {} }), true);
  assert.equal(isSpeechSupported({ SpeechRecognition: function () {} }), true);
  assert.equal(typeof getSpeechRecognitionCtor({}), 'object');
});

test('音声入力：確定した文と途中の文を分ける', () => {
  const ev = {
    resultIndex: 0,
    results: [
      Object.assign([{ transcript: 'こんにちは' }], { isFinal: true }),
      Object.assign([{ transcript: 'きょうは' }], { isFinal: false }),
    ],
  };
  assert.deepEqual(splitResults(ev), { finalText: 'こんにちは', interim: 'きょうは' });
  assert.deepEqual(splitResults({}), { finalText: '', interim: '' });
});

test('音声入力：カーソル位置に差しこむ', () => {
  assert.deepEqual(insertText('abc', 'X', 1, 1), { text: 'aXbc', caret: 2 });
  assert.deepEqual(insertText('abc', 'X', 1, 3), { text: 'aX', caret: 2 });
  assert.deepEqual(insertText('abc', 'X'), { text: 'abcX', caret: 4 });
  assert.deepEqual(insertText('', 'メモ'), { text: 'メモ', caret: 2 });
});

test('音声入力：エラーを日本語の案内にする', () => {
  assert.match(speechErrorMessage('not-allowed'), /許可/);
  assert.match(speechErrorMessage('network'), /つながりません/);
  assert.equal(speechErrorMessage('aborted'), '');
});

test('音声入力：未対応のときはエラーにせず案内する', () => {
  let msg = '';
  const d = new Dictation({ onError: (m) => { msg = m; } }, {});
  assert.equal(d.supported, false);
  assert.equal(d.start(), false);
  assert.match(msg, /対応していません/);
});

test('音声入力：対応ブラウザでは ja-JP・途中結果ありで開始し、結果を渡す', () => {
  let created = null;
  class FakeRec {
    constructor() { created = this; }
    start() { this.onstart?.(); }
    stop() { this.onend?.(); }
  }
  const finals = []; const interims = [];
  const d = new Dictation({ onFinal: (t) => finals.push(t), onInterim: (t) => interims.push(t) }, { SpeechRecognition: FakeRec });
  assert.equal(d.start(), true);
  assert.equal(created.lang, 'ja-JP');
  assert.equal(created.interimResults, true);
  created.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: 'テスト' }], { isFinal: false })] });
  created.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: 'テストです' }], { isFinal: true })] });
  assert.deepEqual(finals, ['テストです']);
  assert.equal(interims[0], 'テスト');
  d.stop();
  assert.equal(d.listening, false);
});
