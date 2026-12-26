import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SyncEngine } from '../js/sync.js';
import { MemoryDB } from '../js/db.js';
import { generateDeviceKeyBytes, importAesKey, decryptBytes } from '../js/crypto.js';
import { createNote } from '../js/notes.js';
import { isStorageEnabled, packEnvelope, unpackEnvelope, splitString, CHUNK_CHARS } from '../js/blobs.js';
import { firebaseConfig } from '../js/firebase-config.js';
import {
  isSmartphoneDevice, PrivateViewGate, b64urlEncode, b64urlDecode, getStoredCredentialId, setStoredCredentialId,
  registerBiometric, verifyBiometric, PC_ONLY_MSG,
} from '../js/biometric.js';

// ---------------- 偽のクラウド（Firestore のかわり。Storage の呼び出し回数を数える） ----------------
class FakeCloud {
  constructor({ storage = false, storageError = null } = {}) {
    this.docs = new Map();
    this.blobs = new Map();
    this.storage = storage;
    this.storageError = storageError;
    this.storageCalls = 0;
    this.storageFailed = false;
    this.objects = new Map();
  }
  async storageAvailable() { return this.storage && !this.storageFailed; }
  markStorageFailed() { this.storageFailed = true; }
  fail() { this.storageCalls++; const e = new Error('Firebase Storage: An unknown error occurred, please check the error payload for server response. (storage/unknown)'); e.code = 'storage/unknown'; throw e; }
  async uploadPrivate(path, bytes) { if (this.storageError) this.fail(); this.storageCalls++; this.objects.set(path, bytes); }
  async downloadPrivate(path) { if (this.storageError) this.fail(); this.storageCalls++; if (!this.objects.has(path)) { const e = new Error('not found'); e.code = 'storage/object-not-found'; throw e; } return this.objects.get(path); }
  async deletePrivate() { this.storageCalls++; }
  async listNotes() { return [...this.docs.entries()].map(([id, d]) => ({ id, ...structuredClone(d) })); }
  async putNoteDoc(id, data) { this.docs.set(id, structuredClone(data)); }
  async getMeta() { return null; }
  async putMeta() {}
  async putAttachmentEnv(attId, noteId, env, updatedAt) {
    const key = 'att-' + attId;
    const { meta, chunks } = packEnvelope(key, env);
    for (const k of [...this.blobs.keys()]) if (k.startsWith(key + '__')) this.blobs.delete(k);
    for (const c of chunks) this.blobs.set(c.id, { data: c.data, i: c.i, total: c.total });
    const doc = { tier: 'private', attachment: true, noteId, updatedAt, ...meta };
    if (!meta.enc) delete doc.enc;
    this.docs.set('att-' + attId, doc);
  }
  async getAttachmentEnv(attId) {
    const d = this.docs.get('att-' + attId);
    if (!d) return null;
    if (d.enc) return d.enc;
    if (!d.chunked) return null;
    const parts = [];
    for (let i = 0; i < d.chunks; i++) { const c = this.blobs.get(d.blobKey + '__' + i); if (c) parts.push(c); }
    return unpackEnvelope(d, parts);
  }
  async putNoteEnvChunked(noteId, env, baseDoc) {
    const key = 'note-' + noteId;
    const { meta, chunks } = packEnvelope(key, env);
    if (!chunks.length) { this.docs.set(noteId, { ...baseDoc, enc: env }); return; }
    for (const c of chunks) this.blobs.set(c.id, { data: c.data, i: c.i, total: c.total });
    this.docs.set(noteId, { ...baseDoc, ...meta });
  }
  async getNoteEnvChunked(d) {
    const parts = [];
    for (let i = 0; i < d.chunks; i++) { const c = this.blobs.get((d.blobKey || 'note-' + d.id) + '__' + i); if (c) parts.push(c); }
    return unpackEnvelope(d, parts);
  }
}

async function makeVault() {
  const key = await importAesKey(generateDeviceKeyBytes());
  return { key, unlocked: true, mode: 'device', meta: {}, requireKey() { return this.key; }, keyDescriptor() { return null; } };
}

function engine(db, vault, cloud) {
  return new SyncEngine({ db, vault, getCloud: () => cloud, drive: { connected: false } });
}

test('Firebase Storage は標準で無効（storageBucket があっても使わない）', () => {
  assert.equal(firebaseConfig.enableStorage, false);
  assert.equal(isStorageEnabled(firebaseConfig), false);
  assert.equal(isStorageEnabled({ storageBucket: 'x.firebasestorage.app' }), false);
  assert.equal(isStorageEnabled({ storageBucket: 'x', enableStorage: true }), true);
  const cloudSrc = readFileSync(new URL('../js/cloud.js', import.meta.url), 'utf8');
  assert.ok(cloudSrc.includes('if (isStorageEnabled(cfg))'), 'Storage は enableStorage のときだけ読みこむ');
  assert.ok(!cloudSrc.includes('if (cfg.storageBucket) {'));
});

test('プライベートの添付は Firestore に保存し、Firebase Storage は呼ばない', async () => {
  const vault = await makeVault();
  const dbA = new MemoryDB();
  const cloud = new FakeCloud({ storage: false });
  const data = new Uint8Array(5000).map((_, i) => i % 251);
  const note = createNote({ id: 'n1', title: '秘密', body: 'ほんぶん', tier: 'private' });
  note.attachments = [{ id: 'a1', name: 'p.jpg', mime: 'image/jpeg' }];
  note._dirty = true;
  await dbA.putNote(note);
  await dbA.putAttachment({ id: 'a1', noteId: 'n1', blob: new Blob([data], { type: 'image/jpeg' }), mime: 'image/jpeg', name: 'p.jpg' });
  const r = await engine(dbA, vault, cloud).sync();
  assert.equal(r.error, '');
  assert.equal(cloud.storageCalls, 0);
  const attDoc = cloud.docs.get('att-a1');
  assert.ok(attDoc && attDoc.enc, '添付は Firestore の att- ドキュメントに入る');
  assert.ok(!JSON.stringify(attDoc).includes('ほんぶん'));

  // 別の端末で受けとる
  const dbB = new MemoryDB();
  const r2 = await engine(dbB, vault, cloud).sync();
  assert.equal(r2.error, '');
  assert.equal(cloud.storageCalls, 0);
  const got = await dbB.getAttachment('a1');
  assert.ok(got, '添付を受けとれる');
  assert.deepEqual(new Uint8Array(await got.blob.arrayBuffer()), data);
  assert.equal((await dbB.getNote('n1')).title, '秘密');
});

test('大きい添付は Firestore の blobs に分けて保存し、もとにもどる', async () => {
  const vault = await makeVault();
  const dbA = new MemoryDB();
  const cloud = new FakeCloud();
  // 暗号化＋base64 で 700KB をこえる大きさ（ランダムなので圧縮できない）
  const big = new Uint8Array(900_000);
  for (let i = 0; i < big.length; i += 65536) crypto.getRandomValues(big.subarray(i, Math.min(big.length, i + 65536)));
  const note = createNote({ id: 'n2', title: '大きい添付', tier: 'private' });
  note.attachments = [{ id: 'big1', name: 'big.bin', mime: 'application/octet-stream' }];
  note._dirty = true;
  await dbA.putNote(note);
  await dbA.putAttachment({ id: 'big1', noteId: 'n2', blob: new Blob([big]), mime: 'application/octet-stream', name: 'big.bin' });
  const r = await engine(dbA, vault, cloud).sync();
  assert.equal(r.error, '');
  const d = cloud.docs.get('att-big1');
  assert.equal(d.chunked, true);
  assert.ok(d.chunks >= 2);
  assert.ok(!d.enc);
  for (const b of cloud.blobs.values()) assert.ok(b.data.length <= CHUNK_CHARS);
  assert.ok(JSON.stringify(d).length < 1000, '本体ドキュメントは小さい');

  const dbB = new MemoryDB();
  const r2 = await engine(dbB, vault, cloud).sync();
  assert.equal(r2.error, '');
  const got = await dbB.getAttachment('big1');
  assert.ok(got);
  const out = new Uint8Array(await got.blob.arrayBuffer());
  assert.equal(out.length, big.length);
  assert.ok(out.every((v, i) => v === big[i]));
});

test('チャンクの分割と結合（packEnvelope / unpackEnvelope）', () => {
  const env = { data: 'x'.repeat(50) };
  const p1 = packEnvelope('k', env, 1000);
  assert.equal(p1.chunks.length, 0);
  assert.deepEqual(unpackEnvelope(p1.meta), env);
  const p2 = packEnvelope('k', env, 10);
  assert.ok(p2.chunks.length > 1);
  assert.equal(p2.meta.enc, undefined);
  assert.deepEqual(unpackEnvelope(p2.meta, p2.chunks), env);
  assert.equal(unpackEnvelope(p2.meta, p2.chunks.slice(1)), null, '足りないときは null');
  assert.deepEqual(splitString('abcdef', 4), ['abcd', 'ef']);
});

test('Storage を有効にしていても storage/* エラーなら Firestore に切りかえて、同期エラーにしない', async () => {
  const vault = await makeVault();
  const dbA = new MemoryDB();
  const cloud = new FakeCloud({ storage: true, storageError: true });
  const data = new Uint8Array([1, 2, 3, 4, 5]);
  const note = createNote({ id: 'n3', title: 'ひみつ', tier: 'private' });
  note.attachments = [{ id: 'a3', name: 'x', mime: 'image/png' }];
  note._dirty = true;
  await dbA.putNote(note);
  await dbA.putAttachment({ id: 'a3', noteId: 'n3', blob: new Blob([data]), mime: 'image/png' });
  const r = await engine(dbA, vault, cloud).sync();
  assert.equal(r.error, '', '同期エラーにならない');
  assert.ok(cloud.storageCalls >= 1);
  assert.equal(cloud.storageFailed, true);
  assert.ok(cloud.docs.get('n3').enc, 'ノート本体は Firestore に');
  assert.ok(cloud.docs.get('att-a3').enc, '添付も Firestore に');

  const dbB = new MemoryDB();
  const cloudB = new FakeCloud({ storage: true, storageError: true });
  cloudB.docs = cloud.docs; cloudB.blobs = cloud.blobs;
  const r2 = await engine(dbB, vault, cloudB).sync();
  assert.equal(r2.error, '');
  const got = await dbB.getAttachment('a3');
  assert.deepEqual(new Uint8Array(await got.blob.arrayBuffer()), data);
});

// ---------------- スマホ判定 ----------------
const UA = {
  pixel: 'Mozilla/5.0 (Linux; Android 15; Pixel 9 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36',
  androidPhone: 'Mozilla/5.0 (Linux; Android 13; SC-51C) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  ipadDesktop: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  androidTablet: 'Mozilla/5.0 (Linux; Android 14; SM-X910) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  win: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  linux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  androidDesktopSite: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};
const nav = (ua, extra = {}) => ({ userAgent: ua, maxTouchPoints: 5, ...extra });

test('isSmartphoneDevice：Android スマホ・iPhone は true', () => {
  assert.equal(isSmartphoneDevice(nav(UA.pixel), {}), true);
  assert.equal(isSmartphoneDevice(nav(UA.androidPhone), {}), true);
  assert.equal(isSmartphoneDevice(nav(UA.iphone), {}), true);
});

test('isSmartphoneDevice：macOS / Windows / Linux の PC は false', () => {
  assert.equal(isSmartphoneDevice(nav(UA.mac, { maxTouchPoints: 0 }), {}), false);
  assert.equal(isSmartphoneDevice(nav(UA.win, { maxTouchPoints: 0 }), {}), false);
  assert.equal(isSmartphoneDevice(nav(UA.win, { maxTouchPoints: 10 }), {}), false, 'タッチつき Windows PC でも PC');
  assert.equal(isSmartphoneDevice(nav(UA.linux, { maxTouchPoints: 0 }), {}), false);
});

test('isSmartphoneDevice：タブレットは false、PC 版サイトの Android スマホは userAgentData で判定', () => {
  assert.equal(isSmartphoneDevice(nav(UA.ipad), {}), false);
  assert.equal(isSmartphoneDevice(nav(UA.ipadDesktop), {}), false);
  assert.equal(isSmartphoneDevice(nav(UA.androidTablet, { userAgentData: { mobile: false } }), {}), false);
  assert.equal(isSmartphoneDevice(nav(UA.androidDesktopSite, { userAgentData: { mobile: true } }), {}), true);
  assert.equal(isSmartphoneDevice(nav(UA.androidDesktopSite, { userAgentData: { mobile: false } }), {}), false);
});

test('isSmartphoneDevice：マウスだけの環境（タッチなし・fine pointer）は false', () => {
  const win = { matchMedia: (q) => ({ matches: q.includes('fine') }) };
  assert.equal(isSmartphoneDevice(nav(UA.pixel, { maxTouchPoints: 0 }), win), false);
  const touchWin = { matchMedia: (q) => ({ matches: q.includes('coarse') }) };
  assert.equal(isSmartphoneDevice(nav(UA.pixel), touchWin), true);
});

// ---------------- 指紋認証の状態 ----------------
function fakeBio({ registered = true, result = { ok: true }, regResult = { ok: true } } = {}) {
  return {
    registered, calls: [],
    isRegistered() { return this.registered; },
    async register() { this.calls.push('register'); if (regResult.ok) this.registered = true; return regResult; },
    async verify() { this.calls.push('verify'); return result; },
  };
}

test('プライベート表示：PC では開けない', async () => {
  const bio = fakeBio();
  const g = new PrivateViewGate({ isPhone: false, bio });
  const r = await g.requestUnlock();
  assert.equal(r.shown, false);
  assert.equal(r.message, PC_ONLY_MSG);
  assert.equal(g.canShow, false);
  assert.deepEqual(bio.calls, [], 'PC では指紋認証も呼ばない');
});

test('プライベート表示：スマホでは指紋の確認が必要。成功したら表示', async () => {
  const bio = fakeBio();
  const g = new PrivateViewGate({ isPhone: true, bio });
  assert.equal(g.canShow, false, 'はじめは OFF');
  const r = await g.requestUnlock();
  assert.equal(r.shown, true);
  assert.deepEqual(bio.calls, ['verify']);
  assert.equal(g.canShow, true);
});

test('プライベート表示：未登録なら登録してから表示', async () => {
  const bio = fakeBio({ registered: false });
  const g = new PrivateViewGate({ isPhone: true, bio });
  const r = await g.requestUnlock();
  assert.deepEqual(bio.calls, ['register']);
  assert.equal(r.shown, true);
  assert.equal(r.registered, true);
});

test('プライベート表示：キャンセル・失敗・登録キャンセルでは OFF のまま', async () => {
  const g1 = new PrivateViewGate({ isPhone: true, bio: fakeBio({ result: { ok: false, message: '指紋認証をキャンセルしました（プライベートは表示しません）' } }) });
  const r1 = await g1.requestUnlock();
  assert.equal(r1.shown, false);
  assert.match(r1.message, /キャンセル/);
  assert.equal(g1.canShow, false);

  const g2 = new PrivateViewGate({ isPhone: true, bio: fakeBio({ registered: false, regResult: { ok: false, message: '指紋認証の登録をキャンセルしました' } }) });
  assert.equal((await g2.requestUnlock()).shown, false);
  assert.equal(g2.canShow, false);

  const throwing = { isRegistered: () => true, verify: async () => { throw new Error('boom'); }, register: async () => ({ ok: true }) };
  const g3 = new PrivateViewGate({ isPhone: true, bio: throwing });
  assert.equal((await g3.requestUnlock()).shown, false);
  assert.equal(g3.canShow, false);
});

test('プライベート表示：画面が隠れたら（visibilitychange hidden）また OFF', async () => {
  const g = new PrivateViewGate({ isPhone: true, bio: fakeBio() });
  await g.requestUnlock();
  assert.equal(g.canShow, true);
  g.graceUntil = 0; // 認証直後の猶予（v9）を過ぎたあと
  g.onVisibility(false);
  assert.equal(g.canShow, true, '表示されただけでは変えない');
  assert.equal(g.onVisibility(true), true);
  assert.equal(g.canShow, false);
  // もどってきても OFF のまま。もう一度指紋認証が必要
  g.onVisibility(false);
  assert.equal(g.canShow, false);
});

test('プライベート表示：認証中に画面が隠れても（Android の指紋ダイアログ）、成功したら ON（v9 で変更）', async () => {
  let gate;
  const bio = { isRegistered: () => true, register: async () => ({ ok: true }), verify: async () => { gate.onVisibility(true); return { ok: true }; } };
  gate = new PrivateViewGate({ isPhone: true, bio });
  const r = await gate.requestUnlock();
  assert.equal(r.shown, true);
  assert.equal(gate.canShow, true);
});

// ---------------- WebAuthn の呼び出し内容 ----------------
function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

test('WebAuthn：登録は platform ＋ userVerification required、確認も userVerification required', async () => {
  const storage = memStorage();
  let createOpts = null, getOpts = null;
  const rawId = new Uint8Array([1, 2, 3, 250, 251, 252]).buffer;
  const win = {
    location: { hostname: 'samtoshi.github.io' },
    PublicKeyCredential: { isUserVerifyingPlatformAuthenticatorAvailable: async () => true },
    navigator: { credentials: {
      create: async (o) => { createOpts = o; return { rawId }; },
      get: async (o) => { getOpts = o; const ad = new Uint8Array(37); ad[32] = 0x05; return { rawId, response: { authenticatorData: ad.buffer } }; },
    } },
  };
  const reg = await registerBiometric({ win, storage });
  assert.equal(reg.ok, true);
  const pk = createOpts.publicKey;
  assert.equal(pk.authenticatorSelection.authenticatorAttachment, 'platform');
  assert.equal(pk.authenticatorSelection.userVerification, 'required');
  assert.equal(pk.authenticatorSelection.residentKey, 'preferred');
  assert.deepEqual(pk.rp, { name: 'ノートアプリ', id: 'samtoshi.github.io' });
  assert.deepEqual(pk.pubKeyCredParams.map((p) => p.alg), [-7, -257]);
  assert.equal(getStoredCredentialId(storage), b64urlEncode(rawId));
  assert.deepEqual([...b64urlDecode(getStoredCredentialId(storage))], [1, 2, 3, 250, 251, 252]);

  const v = await verifyBiometric({ win, storage });
  assert.equal(v.ok, true);
  assert.equal(getOpts.publicKey.userVerification, 'required');
  assert.equal(getOpts.publicKey.rpId, 'samtoshi.github.io');
  assert.deepEqual([...new Uint8Array(getOpts.publicKey.allowCredentials[0].id)], [1, 2, 3, 250, 251, 252]);

  // キャンセル
  win.navigator.credentials.get = async () => { const e = new Error('cancel'); e.name = 'NotAllowedError'; throw e; };
  const c = await verifyBiometric({ win, storage });
  assert.equal(c.ok, false);
  assert.match(c.message, /キャンセル/);

  // 未対応
  const u = await registerBiometric({ win: { navigator: {} }, storage: memStorage() });
  assert.equal(u.ok, false);
  assert.equal(u.message, 'このブラウザは指紋認証に対応していません。Chrome等のスマホブラウザで開いてください。');
  setStoredCredentialId('', storage);
  assert.equal(getStoredCredentialId(storage), '');
});

test('サービスワーカーは v9 で、新しいモジュールをキャッシュする', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.match(sw, /const VERSION = 'v10'/);
  assert.ok(sw.includes("'js/biometric.js'"));
  assert.ok(sw.includes("'js/blobs.js'"));
});
