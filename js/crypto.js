// 端末の中だけで行う暗号化（Web Crypto API）
// - AES-GCM 256ビット
// - 合言葉からは PBKDF2（SHA-256）で鍵をつくる。合言葉も鍵も端末の外には出さない
// - 合言葉を使わないときは、この端末だけで作った鍵（IndexedDB にだけ保存）を使う
// ブラウザでも Node（テスト）でも動くように、DOM には触らない。

const subtle = globalThis.crypto?.subtle;
export const PBKDF2_ITERATIONS = 310000;
export const FORMAT = 'note-app-enc';
export const VERSION = 1;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function randomBytes(n) {
  const b = new Uint8Array(n);
  // getRandomValues は1回 65,536 バイトまで
  for (let i = 0; i < n; i += 65536) globalThis.crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536)));
  return b;
}

export function toBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(b64) {
  const s = atob(String(b64 || ''));
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
  return u8;
}

export function toBase64Url(bytes) {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromBase64Url(s) {
  let t = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4) t += '=';
  return fromBase64(t);
}

/** 新しい端末鍵（32バイト） */
export function generateDeviceKeyBytes() { return randomBytes(32); }

/** 生の32バイトから AES-GCM の鍵をつくる */
export async function importAesKey(raw, extractable = false) {
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (u8.length !== 32) throw new Error('鍵の長さが正しくありません');
  return subtle.importKey('raw', u8, { name: 'AES-GCM' }, extractable, ['encrypt', 'decrypt']);
}

/** 合言葉から AES-GCM の鍵をつくる（PBKDF2） */
export async function deriveKeyFromPassphrase(passphrase, salt, iterations = PBKDF2_ITERATIONS) {
  if (!passphrase) throw new Error('合言葉が空です');
  const base = await subtle.importKey('raw', enc.encode(String(passphrase).normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt instanceof Uint8Array ? salt : new Uint8Array(salt), iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * バイト列を暗号化して、保存用の入れもの（JSON にできるオブジェクト）にする
 * meta には salt や kdf など、復号に必要な公開情報を入れる（秘密は入れない）
 */
export async function encryptBytes(key, data, meta = {}) {
  const iv = randomBytes(12);
  const plain = typeof data === 'string' ? enc.encode(data) : (data instanceof Uint8Array ? data : new Uint8Array(data));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  return { fmt: FORMAT, v: VERSION, alg: 'AES-GCM', ...meta, iv: toBase64(iv), data: toBase64(ct) };
}

export function isEnvelope(obj) {
  return !!(obj && typeof obj === 'object' && obj.fmt === FORMAT && obj.iv && typeof obj.data === 'string');
}

/** 復号。鍵がちがう・中身が書きかえられているときは例外 */
export async function decryptBytes(key, envelope) {
  const e = typeof envelope === 'string' ? JSON.parse(envelope) : envelope;
  if (!isEnvelope(e)) throw new Error('暗号化されたデータではありません');
  try {
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(e.iv) }, key, fromBase64(e.data));
    return new Uint8Array(pt);
  } catch {
    const err = new Error('復号できませんでした（鍵がちがうか、データが壊れています）');
    err.code = 'decrypt-failed';
    throw err;
  }
}

export async function encryptJSON(key, obj, meta = {}) {
  return encryptBytes(key, JSON.stringify(obj), meta);
}

export async function decryptJSON(key, envelope) {
  return JSON.parse(dec.decode(await decryptBytes(key, envelope)));
}

export async function decryptText(key, envelope) {
  return dec.decode(await decryptBytes(key, envelope));
}

// ---------- 鍵の確認用（合言葉・鍵があっているかを、中身を読まずに確かめる） ----------

const CHECK_TEXT = 'note-app-key-check-v1';

export async function makeCheck(key) { return encryptBytes(key, CHECK_TEXT); }

export async function verifyCheck(key, check) {
  try { return (await decryptText(key, check)) === CHECK_TEXT; } catch { return false; }
}

// ---------- 鍵のバックアップ（書き出し・読みこみ） ----------

/**
 * 端末鍵をバックアップ用の文字列にする。
 * バックアップ合言葉を入れたときは、その合言葉で暗号化してから書き出す。
 */
export async function exportKeyBackup(rawKey, { backupPassphrase = '', label = '' } = {}) {
  const createdAt = new Date().toISOString();
  if (backupPassphrase) {
    const salt = randomBytes(16);
    const k = await deriveKeyFromPassphrase(backupPassphrase, salt);
    const env = await encryptBytes(k, rawKey, { kdf: 'PBKDF2-SHA256', salt: toBase64(salt), iter: PBKDF2_ITERATIONS });
    return JSON.stringify({ fmt: 'note-app-key-backup', v: 1, protected: true, createdAt, label, env });
  }
  return JSON.stringify({ fmt: 'note-app-key-backup', v: 1, protected: false, createdAt, label, key: toBase64Url(rawKey) });
}

export function isProtectedBackup(text) {
  try { return !!JSON.parse(String(text).trim()).protected; } catch { return false; }
}

/** バックアップ文字列から端末鍵（32バイト）を取り出す */
export async function importKeyBackup(text, backupPassphrase = '') {
  let obj;
  try { obj = JSON.parse(String(text).trim()); } catch { throw new Error('バックアップの形式が正しくありません'); }
  if (!obj || obj.fmt !== 'note-app-key-backup') throw new Error('バックアップの形式が正しくありません');
  let raw;
  if (obj.protected) {
    if (!backupPassphrase) { const e = new Error('バックアップの合言葉が必要です'); e.code = 'need-passphrase'; throw e; }
    const k = await deriveKeyFromPassphrase(backupPassphrase, fromBase64(obj.env.salt), obj.env.iter || PBKDF2_ITERATIONS);
    raw = await decryptBytes(k, obj.env);
  } else {
    raw = fromBase64Url(obj.key);
  }
  if (raw.length !== 32) throw new Error('鍵の長さが正しくありません');
  return raw;
}

/** 2つの鍵が同じか（バックアップ確認用） */
export function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
