// プライベート表示の指紋認証（WebAuthn の端末内蔵認証：指紋・顔など）と「スマホ専用」の判定
// - プライベートのノートはスマホでだけ、指紋認証に成功したときだけ表示する
// - 登録した credentialId はこの端末の localStorage にだけ保存し、クラウドには同期しない
// - DOM には触らない（テストでは navigator / localStorage を差し替えられる）

export const BIO_CRED_KEY = 'note-app:biometric-credential';
export const PC_ONLY_MSG = 'プライベート情報はスマホ（指紋認証）からのみ閲覧できます';
export const UNSUPPORTED_MSG = 'このブラウザは指紋認証に対応していません。Chrome等のスマホブラウザで開いてください。';

/**
 * スマホかどうか。
 * - Android のスマホ（UA に Android と Mobile の両方）、iPhone / iPod、Windows Phone
 * - iPad・Android タブレット・PC（Windows / macOS / Linux / ChromeOS）は false
 * - 「PC 版サイト」を表示しているスマホは UA が PC になるが、userAgentData.mobile が true ならスマホとみなす
 * - タッチにもマウスにも対応しない環境（pointer が fine だけでタッチなし）はスマホとみなさない
 */
export function isSmartphoneDevice(nav = globalThis.navigator, win = globalThis) {
  if (!nav) return false;
  const ua = String(nav.userAgent || '');
  const touch = Number(nav.maxTouchPoints || 0);
  const uadMobile = nav.userAgentData && typeof nav.userAgentData.mobile === 'boolean' ? nav.userAgentData.mobile : null;
  // iPad（iPadOS の「デスクトップ用サイト」では Macintosh 扱い＋タッチあり）
  const isIPad = /iPad/.test(ua) || (/Macintosh/.test(ua) && touch > 1);
  if (isIPad) return false;
  let phone = false;
  if (/iPhone|iPod/.test(ua)) phone = true;
  else if (/Android/.test(ua) && /Mobile/.test(ua)) phone = true;
  else if (/Windows Phone|IEMobile/.test(ua)) phone = true;
  // Android スマホで「PC 版サイト」を表示しているとき：UA から Mobile が消えるが userAgentData.mobile は true のまま
  else if (/Android/.test(ua) && !/Mobile/.test(ua)) phone = uadMobile === true && touch > 0;
  if (!phone) return false;
  // PC のデスクトップ OS を名乗るものは除く（念のため）
  if (/Windows NT|CrOS/.test(ua) && !/Windows Phone/.test(ua)) return false;
  try {
    const mm = win && typeof win.matchMedia === 'function' ? win.matchMedia.bind(win) : null;
    if (mm) {
      const coarse = mm('(pointer: coarse)').matches;
      const fine = mm('(pointer: fine)').matches;
      // タッチできない（マウスだけ）の環境はスマホとみなさない
      if (!coarse && fine && touch === 0) return false;
    }
  } catch { /* matchMedia が使えなくても UA で判定する */ }
  return true;
}

function ls(storage) { try { return storage || globalThis.localStorage || null; } catch { return null; } }

export function getStoredCredentialId(storage) {
  try { return ls(storage)?.getItem(BIO_CRED_KEY) || ''; } catch { return ''; }
}
export function setStoredCredentialId(id, storage) {
  try { if (id) ls(storage)?.setItem(BIO_CRED_KEY, id); else ls(storage)?.removeItem(BIO_CRED_KEY); } catch { /* 保存できなくても今回は使える */ }
}

export function b64urlEncode(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function b64urlDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function randomChallenge() {
  const a = new Uint8Array(32);
  (globalThis.crypto || {}).getRandomValues?.(a);
  return a;
}

export function webAuthnSupported(win = globalThis) {
  return !!(win && win.PublicKeyCredential && win.navigator?.credentials?.create && win.navigator?.credentials?.get);
}

/** 端末内蔵の認証（指紋など）が使えるか */
export async function platformAuthenticatorAvailable(win = globalThis) {
  if (!webAuthnSupported(win)) return false;
  try {
    const f = win.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable;
    if (typeof f === 'function') return !!(await f.call(win.PublicKeyCredential));
  } catch { return false; }
  return true;
}

function rpId(win) {
  const h = win?.location?.hostname || '';
  return h && h !== '' ? h : undefined;
}

export function errMessage(e, action) {
  const name = e?.name || '';
  if (name === 'NotAllowedError' || name === 'AbortError') {
    return action === 'register'
      ? '指紋認証の登録をキャンセルしました'
      : '指紋認証をキャンセルしました（プライベートは表示しません）。登録が無効になっている場合は、設定の「指紋認証を再登録」からやり直してください';
  }
  if (name === 'NotSupportedError') return UNSUPPORTED_MSG;
  if (name === 'SecurityError') return 'このページでは指紋認証を使えません（SecurityError：https で開いているか確認してください）';
  if (name === 'InvalidStateError') return 'この端末にはすでに登録があります（InvalidStateError）。設定の「指紋認証を再登録」からやり直してください';
  return '指紋認証に失敗しました' + (name ? '（' + name + '）' : '') + (e?.message ? '：' + e.message : '');
}

/** 指紋認証を登録する（端末の指紋センサーに触れてもらう）。成功したら credentialId を返す */
export async function registerBiometric({ win = globalThis, storage } = {}) {
  if (!webAuthnSupported(win)) return { ok: false, message: UNSUPPORTED_MSG };
  if (!(await platformAuthenticatorAvailable(win))) return { ok: false, message: UNSUPPORTED_MSG };
  try {
    const userId = randomChallenge().slice(0, 16);
    const rp = { name: 'ノートアプリ' };
    const id = rpId(win); if (id) rp.id = id;
    const cred = await win.navigator.credentials.create({
      publicKey: {
        challenge: randomChallenge(),
        rp,
        user: { id: userId, name: 'note-app-owner', displayName: 'ノートアプリ' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
        timeout: 60000,
        attestation: 'none',
      },
    });
    if (!cred || !cred.rawId) return { ok: false, message: '指紋認証を登録できませんでした' };
    const cid = b64urlEncode(cred.rawId);
    setStoredCredentialId(cid, storage);
    return { ok: true, credentialId: cid, registered: true };
  } catch (e) {
    return { ok: false, message: errMessage(e, 'register'), error: e };
  }
}

/** 登録ずみの指紋で本人確認する。毎回かならず指紋などの確認を求める（userVerification: required） */
export async function verifyBiometric({ win = globalThis, storage } = {}) {
  if (!webAuthnSupported(win)) return { ok: false, message: UNSUPPORTED_MSG };
  const cid = getStoredCredentialId(storage);
  if (!cid) return { ok: false, notRegistered: true, message: '指紋認証が登録されていません' };
  try {
    const pk = {
      challenge: randomChallenge(),
      allowCredentials: [{ type: 'public-key', id: b64urlDecode(cid) }],
      userVerification: 'required',
      timeout: 60000,
    };
    const id = rpId(win); if (id) pk.rpId = id;
    const assertion = await win.navigator.credentials.get({ publicKey: pk });
    if (!assertion) return { ok: false, message: '指紋認証に失敗しました' };
    // 本人確認（UV）フラグが立っているかを念のため確かめる
    try {
      const flags = new Uint8Array(assertion.response.authenticatorData)[32];
      if ((flags & 0x04) === 0) return { ok: false, message: '指紋認証（本人確認）ができませんでした' };
    } catch { /* authenticatorData が読めない場合はブラウザの結果を信じる */ }
    return { ok: true };
  } catch (e) {
    return { ok: false, message: errMessage(e, 'verify'), error: e };
  }
}

/**
 * プライベート表示の状態
 * - PC：いつも locked（開けない）
 * - スマホ：指紋の登録（未登録なら）→ 指紋の確認に成功したときだけ unlocked
 * - 画面が隠れたら（visibilitychange hidden）また locked
 */
export class PrivateViewGate {
  constructor({ isPhone, bio }) {
    this.isPhone = !!isPhone;
    this.bio = bio || { isRegistered: () => !!getStoredCredentialId(), register: () => registerBiometric(), verify: () => verifyBiometric() };
    this.unlocked = false;
    this.busy = false;
    this.hiddenDuringBusy = false;
    // Android では指紋認証の画面（BiometricPrompt）が出ている間、ページが hidden になったり
    // pagehide が起きたりする。その間と、認証が終わった直後の少しの間は自動ロックしない
    this.biometricInFlight = false;
    this.graceUntil = 0;
    this.graceMs = 1000;
    this.now = () => Date.now();
  }

  /** 指紋認証の画面が出ている最中か、終わった直後の猶予中か */
  get promptActive() {
    return this.busy || this.biometricInFlight || this.now() < this.graceUntil;
  }

  get canShow() { return this.isPhone && this.unlocked; }

  /** プライベート表示を ON にしたいとき。結果 { shown, message, registered } */
  async requestUnlock() {
    if (!this.isPhone) { this.unlocked = false; return { shown: false, reason: 'pc', message: PC_ONLY_MSG }; }
    if (this.busy) return { shown: false, reason: 'busy', message: '' };
    this.busy = true;
    this.biometricInFlight = true;
    this.hiddenDuringBusy = false;
    let registered = false;
    try {
      let r;
      if (!this.bio.isRegistered()) {
        r = await this.bio.register();
        registered = !!r?.ok;
      } else {
        r = await this.bio.verify();
        if (!r?.ok && r?.notRegistered) { r = await this.bio.register(); registered = !!r?.ok; }
      }
      if (!r?.ok) { this.unlocked = false; return { shown: false, message: r?.message || '指紋認証に失敗しました（プライベートは表示しません）' }; }
      // 認証の画面が出ている間に hidden になっても、指紋認証そのものが成功していれば解除する
      // （Android の指紋ダイアログはページを hidden にするため、ここで取り消すとチェックが入らない）
      this.unlocked = true;
      this.graceUntil = this.now() + this.graceMs;
      return { shown: true, registered, hiddenDuringBusy: this.hiddenDuringBusy };
    } catch (e) {
      this.unlocked = false;
      return { shown: false, message: errMessage(e, 'verify') };
    } finally {
      this.busy = false;
      this.biometricInFlight = false;
      if (this.unlocked) this.graceUntil = Math.max(this.graceUntil, this.now() + this.graceMs);
    }
  }

  lock() { this.unlocked = false; this.graceUntil = 0; }

  /** visibilitychange など。hidden なら再ロックし、true（ロックした）を返す */
  onVisibility(hidden) {
    if (!hidden) return false;
    if (this.busy || this.biometricInFlight) {
      // 指紋認証の画面による hidden。認証は取り消さない
      this.hiddenDuringBusy = true;
      return false;
    }
    if (this.now() < this.graceUntil) {
      // 認証が終わった直後に、ダイアログが閉じるときの hidden が遅れて届くことがある
      return false;
    }
    const was = this.unlocked;
    this.unlocked = false;
    return was;
  }
}
