import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateDeviceKeyBytes, importAesKey, deriveKeyFromPassphrase, encryptBytes, decryptBytes, encryptJSON, decryptJSON,
  randomBytes, toBase64, fromBase64, exportKeyBackup, importKeyBackup, isEnvelope, sameBytes, makeCheck, verifyCheck,
} from '../js/crypto.js';
import { Vault } from '../js/vault.js';
import { MemoryDB } from '../js/db.js';

const ITER = 1000; // テストを速くするため少ない回数（本番は 310000）

test('AES-GCM：文字列の暗号化と復号がもとにもどる', async () => {
  const key = await importAesKey(generateDeviceKeyBytes());
  const env = await encryptBytes(key, 'こんにちは、プライベートなメモ 🔒');
  assert.ok(isEnvelope(env));
  assert.equal(env.alg, 'AES-GCM');
  assert.ok(!env.data.includes('こんにちは'));
  assert.notEqual(env.data, toBase64(new TextEncoder().encode('こんにちは、プライベートなメモ 🔒')));
  assert.equal(new TextDecoder().decode(await decryptBytes(key, env)), 'こんにちは、プライベートなメモ 🔒');
});

test('AES-GCM：同じ内容でも毎回ちがう暗号文（IV がランダム）', async () => {
  const key = await importAesKey(generateDeviceKeyBytes());
  const a = await encryptBytes(key, 'same');
  const b = await encryptBytes(key, 'same');
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.data, b.data);
});

test('AES-GCM：ちがう鍵では復号できない', async () => {
  const k1 = await importAesKey(generateDeviceKeyBytes());
  const k2 = await importAesKey(generateDeviceKeyBytes());
  const env = await encryptBytes(k1, 'secret');
  await assert.rejects(() => decryptBytes(k2, env), (e) => e.code === 'decrypt-failed');
});

test('AES-GCM：書きかえられた暗号文は拒否される', async () => {
  const key = await importAesKey(generateDeviceKeyBytes());
  const env = await encryptBytes(key, 'tamper me');
  const bytes = fromBase64(env.data);
  bytes[0] ^= 0xff;
  await assert.rejects(() => decryptBytes(key, { ...env, data: toBase64(bytes) }), (e) => e.code === 'decrypt-failed');
});

test('バイナリ（添付画像）の暗号化と復号', async () => {
  const key = await importAesKey(generateDeviceKeyBytes());
  const bin = randomBytes(200_000);
  bin[0] = 0xff; bin[1] = 0xd8; // JPEG っぽく
  const env = await encryptBytes(key, bin, { kind: 'attachment', mime: 'image/jpeg' });
  const out = await decryptBytes(key, JSON.stringify(env));
  assert.ok(sameBytes(out, bin));
  assert.equal(env.mime, 'image/jpeg');
});

test('PBKDF2：同じ合言葉と salt なら同じ鍵、ちがう合言葉なら復号できない', async () => {
  const salt = randomBytes(16);
  const k1 = await deriveKeyFromPassphrase('ひみつの言葉', salt, ITER);
  const k2 = await deriveKeyFromPassphrase('ひみつの言葉', salt, ITER);
  const k3 = await deriveKeyFromPassphrase('ちがう言葉', salt, ITER);
  const env = await encryptJSON(k1, { title: '日記', body: '本文' }, { kdf: 'PBKDF2-SHA256', salt: toBase64(salt) });
  assert.deepEqual(await decryptJSON(k2, env), { title: '日記', body: '本文' });
  await assert.rejects(() => decryptJSON(k3, env), (e) => e.code === 'decrypt-failed');
  const k4 = await deriveKeyFromPassphrase('ひみつの言葉', randomBytes(16), ITER);
  await assert.rejects(() => decryptJSON(k4, env));
});

test('鍵の確認用データで、合言葉があっているか判定できる', async () => {
  const salt = randomBytes(16);
  const k = await deriveKeyFromPassphrase('pass-1234', salt, ITER);
  const check = await makeCheck(k);
  assert.equal(await verifyCheck(await deriveKeyFromPassphrase('pass-1234', salt, ITER), check), true);
  assert.equal(await verifyCheck(await deriveKeyFromPassphrase('pass-9999', salt, ITER), check), false);
});

test('端末鍵のバックアップ：書き出しと読みこみ（保護なし・合言葉つき）', async () => {
  const raw = generateDeviceKeyBytes();
  const plain = await exportKeyBackup(raw);
  assert.ok(sameBytes(await importKeyBackup(plain), raw));
  const prot = await exportKeyBackup(raw, { backupPassphrase: 'backup-pw' });
  assert.ok(!prot.includes(toBase64(raw)));
  await assert.rejects(() => importKeyBackup(prot), (e) => e.code === 'need-passphrase');
  await assert.rejects(() => importKeyBackup(prot, 'wrong'));
  assert.ok(sameBytes(await importKeyBackup(prot, 'backup-pw'), raw));
  await assert.rejects(() => importKeyBackup('{"fmt":"other"}'));
});

test('Vault：端末鍵は自動で解除、ロックと解除、バックアップの往復', async () => {
  const db = new MemoryDB();
  const v = new Vault(db);
  await v.init();
  assert.equal(v.mode, 'device');
  assert.equal(v.unlocked, true);
  const env = await encryptBytes(v.requireKey(), '端末の鍵で暗号化');
  const backup = await v.exportBackup();
  v.lock();
  assert.equal(v.unlocked, false);
  assert.throws(() => v.requireKey(), (e) => e.code === 'locked');
  await v.unlock();
  assert.equal(new TextDecoder().decode(await decryptBytes(v.requireKey(), env)), '端末の鍵で暗号化');

  // 別の端末に読みこむ
  const db2 = new MemoryDB();
  const v2 = new Vault(db2);
  await v2.init();
  await assert.rejects(() => decryptBytes(v2.requireKey(), env)); // 別の鍵
  await v2.importBackup(backup);
  assert.equal(new TextDecoder().decode(await decryptBytes(v2.requireKey(), env)), '端末の鍵で暗号化');

  // 再起動しても同じ鍵
  const v3 = new Vault(db);
  await v3.init();
  assert.equal(new TextDecoder().decode(await decryptBytes(v3.requireKey(), env)), '端末の鍵で暗号化');
});

test('Vault：合言葉モードは合言葉を保存せず、ロック後は正しい合言葉でだけ解除', async () => {
  const db = new MemoryDB();
  const v = new Vault(db);
  await v.init();
  await v.setPassphrase('my-passphrase');
  assert.equal(v.mode, 'passphrase');
  const stored = JSON.stringify(await db.kvGet('vault'));
  assert.ok(!stored.includes('my-passphrase'));
  assert.equal((await db.kvGet('vault')).deviceKey, undefined);
  const env = await encryptBytes(v.requireKey(), '合言葉で保護');
  v.lock();
  await assert.rejects(() => v.unlock('wrong-one'), (e) => e.code === 'wrong-passphrase');
  assert.equal(v.unlocked, false);
  await v.unlock('my-passphrase');
  assert.equal(new TextDecoder().decode(await decryptBytes(v.requireKey(), env)), '合言葉で保護');
  await assert.rejects(() => v.setPassphrase('abc'));
  const desc = v.keyDescriptor();
  assert.equal(desc.mode, 'passphrase');
  assert.ok(!JSON.stringify(desc).includes('my-passphrase'));
});
