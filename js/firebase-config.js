// Firebase と Google ドライブの設定
// - 初期状態は "YOUR_..." のまま → アプリは「ローカルモード（この端末に保存）」で動きます
// - 設定のしかたは docs/SETUP.md を見てください
// - 設定画面から貼りつけた値は、この端末の中（localStorage）にだけ保存され、こちらの値より優先されます
// ※ Firebase の Web 設定値は公開されても大丈夫な設計です（守りはセキュリティルールで行います）

export const firebaseConfig = {
  apiKey: 'YOUR_API_KEY',
  authDomain: 'YOUR_PROJECT.firebaseapp.com',
  projectId: 'YOUR_PROJECT_ID',
  storageBucket: 'YOUR_PROJECT.firebasestorage.app',
  messagingSenderId: 'YOUR_SENDER_ID',
  appId: 'YOUR_APP_ID',
};

// Google ドライブ連携（Google Identity Services）の OAuth クライアント ID
export const googleDriveClientId = 'YOUR_GOOGLE_DRIVE_CLIENT_ID';

export const LS_FIREBASE = 'note-app:firebase-config';
export const LS_DRIVE = 'note-app:gdrive-client-id';

function ls() { try { return globalThis.localStorage || null; } catch { return null; } }

/** 設定画面に貼りつけた文字列（JSON か、Firebase の「const firebaseConfig = {...}」）から設定を読む */
export function parseFirebaseConfigText(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('設定の { … } が見つかりません');
  let body = s.slice(start, end + 1);
  let obj;
  try { obj = JSON.parse(body); }
  catch {
    // キーに引用符がない JS 形式にも対応
    body = body.replace(/([\{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":').replace(/'/g, '"').replace(/,\s*}/g, '}');
    try { obj = JSON.parse(body); } catch { throw new Error('設定を読み取れませんでした。Firebase の firebaseConfig をそのまま貼りつけてください'); }
  }
  if (!obj || typeof obj !== 'object') throw new Error('設定の形式が正しくありません');
  return obj;
}

export function isFirebaseConfigured(cfg) {
  return !!(cfg && cfg.apiKey && cfg.projectId && cfg.appId
    && !String(cfg.apiKey).startsWith('YOUR') && !String(cfg.projectId).startsWith('YOUR') && !String(cfg.appId).startsWith('YOUR'));
}

export function isDriveConfigured(id) {
  return !!(id && !String(id).startsWith('YOUR') && /\.apps\.googleusercontent\.com$/.test(String(id).trim()));
}

export function getFirebaseConfig() {
  try {
    const raw = ls()?.getItem(LS_FIREBASE);
    if (raw) { const c = JSON.parse(raw); if (isFirebaseConfigured(c)) return c; }
  } catch {}
  return firebaseConfig;
}

export function setFirebaseConfig(cfg) {
  if (cfg) ls()?.setItem(LS_FIREBASE, JSON.stringify(cfg)); else ls()?.removeItem(LS_FIREBASE);
}

export function getDriveClientId() {
  try { const v = ls()?.getItem(LS_DRIVE); if (isDriveConfigured(v)) return v.trim(); } catch {}
  return googleDriveClientId;
}

export function setDriveClientId(id) {
  if (id) ls()?.setItem(LS_DRIVE, String(id).trim()); else ls()?.removeItem(LS_DRIVE);
}
