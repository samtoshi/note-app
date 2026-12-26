// 暗号化の鍵の管理（ロック・解除・合言葉・端末鍵・バックアップ）
// 鍵の情報は IndexedDB の kv 'vault' にだけ保存する。合言葉そのものは保存しない。
import {
  generateDeviceKeyBytes, importAesKey, deriveKeyFromPassphrase, randomBytes, toBase64, fromBase64,
  makeCheck, verifyCheck, exportKeyBackup, importKeyBackup, PBKDF2_ITERATIONS,
} from './crypto.js';

const VAULT_KEY = 'vault';

export class Vault {
  /** @param db kvGet/kvSet を持つ保存 */
  constructor(db) {
    this.db = db;
    this.meta = null;
    this.key = null;      // 使える状態の CryptoKey
    this.raw = null;      // 端末鍵モードのときの生の鍵（バックアップ用）
    this.listeners = new Set();
  }

  onChange(fn) { this.listeners.add(fn); }
  emit() { for (const f of this.listeners) try { f(this); } catch {} }

  async init() {
    let meta = await this.db.kvGet(VAULT_KEY, null);
    if (!meta) {
      const raw = generateDeviceKeyBytes();
      const key = await importAesKey(raw, false);
      meta = { mode: 'device', deviceKey: toBase64(raw), check: await makeCheck(key), createdAt: Date.now(), lockOnStart: false };
      await this.db.kvSet(VAULT_KEY, meta);
    }
    this.meta = meta;
    if (meta.mode === 'device' && !meta.lockOnStart) await this.unlockDevice();
    this.emit();
    return this;
  }

  get mode() { return this.meta?.mode || 'device'; }
  get unlocked() { return !!this.key; }
  get lockOnStart() { return !!this.meta?.lockOnStart; }

  async saveMeta() { await this.db.kvSet(VAULT_KEY, this.meta); }

  async unlockDevice() {
    if (this.mode !== 'device') return false;
    this.raw = fromBase64(this.meta.deviceKey);
    this.key = await importAesKey(this.raw);
    this.emit();
    return true;
  }

  /** 合言葉で解除 */
  async unlock(passphrase) {
    if (this.mode === 'device') return this.unlockDevice();
    const key = await deriveKeyFromPassphrase(passphrase, fromBase64(this.meta.salt), this.meta.iter || PBKDF2_ITERATIONS);
    if (!(await verifyCheck(key, this.meta.check))) { const e = new Error('合言葉がちがいます'); e.code = 'wrong-passphrase'; throw e; }
    this.key = key;
    this.raw = null;
    this.emit();
    return true;
  }

  lock() {
    this.key = null;
    this.raw = null;
    this.emit();
  }

  requireKey() {
    if (!this.key) { const e = new Error('ロックされています'); e.code = 'locked'; throw e; }
    return this.key;
  }

  /** 合言葉を設定（または変更）。呼び出し側で、既存のプライベートノートを新しい鍵で送り直す */
  async setPassphrase(passphrase) {
    if (!passphrase || String(passphrase).length < 4) throw new Error('合言葉は4文字以上にしてください');
    const salt = randomBytes(16);
    const key = await deriveKeyFromPassphrase(passphrase, salt);
    this.meta = { ...this.meta, mode: 'passphrase', salt: toBase64(salt), iter: PBKDF2_ITERATIONS, check: await makeCheck(key), deviceKey: undefined, updatedAt: Date.now() };
    delete this.meta.deviceKey;
    await this.saveMeta();
    this.key = key;
    this.raw = null;
    this.emit();
  }

  /** 合言葉をやめて、端末鍵にもどす */
  async useDeviceKey() {
    const raw = generateDeviceKeyBytes();
    const key = await importAesKey(raw);
    this.meta = { mode: 'device', deviceKey: toBase64(raw), check: await makeCheck(key), createdAt: Date.now(), lockOnStart: false };
    await this.saveMeta();
    this.raw = raw;
    this.key = key;
    this.emit();
  }

  async setLockOnStart(v) {
    this.meta = { ...this.meta, lockOnStart: !!v };
    await this.saveMeta();
    this.emit();
  }

  /** 端末鍵のバックアップ文字列（合言葉モードでは合言葉そのものがバックアップなので不可） */
  async exportBackup(backupPassphrase = '') {
    if (this.mode !== 'device') throw new Error('合言葉モードでは、合言葉を忘れないように控えてください（鍵の書き出しはありません）');
    if (!this.raw) throw new Error('ロックを解除してから書き出してください');
    return exportKeyBackup(this.raw, { backupPassphrase, label: 'note-app' });
  }

  /** バックアップから端末鍵を読みこむ（この端末の鍵を置きかえる） */
  async importBackup(text, backupPassphrase = '') {
    const raw = await importKeyBackup(text, backupPassphrase);
    const key = await importAesKey(raw);
    this.meta = { mode: 'device', deviceKey: toBase64(raw), check: await makeCheck(key), createdAt: Date.now(), lockOnStart: false, importedAt: Date.now() };
    await this.saveMeta();
    this.raw = raw;
    this.key = key;
    this.emit();
    return true;
  }

  /** 同期で使う鍵の情報（秘密は含めない） */
  keyDescriptor() {
    if (!this.meta) return null;
    return this.mode === 'passphrase'
      ? { mode: 'passphrase', salt: this.meta.salt, iter: this.meta.iter, check: this.meta.check }
      : { mode: 'device', check: this.meta.check };
  }
}
